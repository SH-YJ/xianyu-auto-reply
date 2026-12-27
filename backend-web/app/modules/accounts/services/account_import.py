"""
账号数据导入服务

功能：
1. 解析导出的Excel文件（openpyxl）
2. 按Sheet逐一导入数据到数据库（upsert逻辑）
3. 支持两种模式：保存（按Excel状态）/ 保存并全部启用
4. 返回导入统计结果
"""
from __future__ import annotations

import json
from io import BytesIO
from typing import Any

from loguru import logger
from sqlalchemy import bindparam, select, text
from sqlalchemy.ext.asyncio import AsyncSession

from common.models.xy_account import XYAccount
from common.models.card import Card
from common.models.card_item_relation import CardItemRelation
from common.models.xy_keyword_rule import XYKeywordRule
from common.models.default_reply import DefaultReply
from common.models.xy_catalog_item import XYCatalogItem
from common.models.confirm_receipt_message import ConfirmReceiptMessage
from common.models.auto_rate_config import AutoRateConfig
from common.utils.temporal.time_utils import get_beijing_now_naive


def _parse_bool(value: str | None) -> bool:
    """解析布尔值：'是'/True/'true'/'1' → True，其余 → False"""
    if value is None:
        return False
    v = str(value).strip().lower()
    return v in ("是", "true", "1", "yes")


def _parse_int(value: str | None, default: int = 0) -> int:
    """解析整数，失败返回默认值"""
    if value is None or str(value).strip() == "":
        return default
    try:
        return int(float(str(value).strip()))
    except (ValueError, TypeError):
        return default


def _parse_str(value: Any) -> str:
    """解析字符串，None → 空字符串"""
    if value is None:
        return ""
    return str(value).strip()


def _parse_json(value: str | None) -> Any:
    """解析JSON字符串，失败返回None"""
    if not value or str(value).strip() == "":
        return None
    try:
        return json.loads(str(value))
    except (json.JSONDecodeError, TypeError):
        return None


def _read_sheet_rows(wb, sheet_name: str) -> list[dict[str, str]]:
    """读取Sheet为字典列表（表头作为key）"""
    if sheet_name not in wb.sheetnames:
        return []
    ws = wb[sheet_name]
    rows = list(ws.iter_rows(values_only=True))
    if len(rows) < 2:
        return []
    headers = [str(h or "").strip() for h in rows[0]]
    result = []
    for row in rows[1:]:
        row_dict = {}
        for i, header in enumerate(headers):
            if not header:
                continue
            val = row[i] if i < len(row) else None
            row_dict[header] = str(val).strip() if val is not None else ""
        # 跳过全空行
        if any(v for v in row_dict.values()):
            result.append(row_dict)
    return result


class AccountImportService:
    """账号数据导入服务"""

    def __init__(self, session: AsyncSession, owner_id: int):
        self.session = session
        self.owner_id = owner_id
        self.inserted = 0
        self.updated = 0
        self.started = 0
        self.failed = 0
        self.errors: list[str] = []
        # 导入过程中的映射缓存
        self._account_id_to_pk: dict[str, int] = {}
        self._card_name_spec_to_id: dict[str, int] = {}

    async def import_accounts(
        self,
        file_content: bytes,
        enable_all: bool = False,
    ) -> dict:
        """导入账号数据

        Args:
            file_content: Excel文件内容
            enable_all: 是否全部启用

        Returns:
            导入结果统计
        """
        from openpyxl import load_workbook
        try:
            wb = load_workbook(BytesIO(file_content), read_only=True, data_only=True)
        except Exception as e:
            return {
                "success": False,
                "message": f"Excel文件解析失败: {str(e)}",
                "data": None,
            }

        try:
            # 按顺序导入各Sheet
            await self._import_accounts_basic(wb, enable_all)
            await self._import_account_switches(wb)
            await self._import_ai_settings(wb)
            await self._import_catalog_items(wb)
            await self._import_cards(wb)
            await self._import_card_item_relations(wb)
            await self._import_keyword_rules(wb)
            await self._import_default_replies(wb)
            await self._import_message_filters(wb)
            await self._import_confirm_receipt(wb)
            await self._import_auto_rate(wb)

            # 启动需要启用的账号
            accounts_to_start = await self._get_accounts_to_start(enable_all)
            for account_id, cookie in accounts_to_start:
                try:
                    await self._start_account(account_id, cookie)
                    self.started += 1
                except Exception as e:
                    self.errors.append(f"账号 {account_id} 启动失败: {str(e)}")

        except Exception as e:
            logger.error(f"导入过程异常: {e}")
            self.errors.append(f"导入异常: {str(e)}")

        message = (
            f"导入完成：新增 {self.inserted} 个，更新 {self.updated} 个，"
            f"启动 {self.started} 个，失败 {self.failed} 个"
        )
        return {
            "success": True,
            "message": message,
            "data": {
                "inserted": self.inserted,
                "updated": self.updated,
                "started": self.started,
                "failed": self.failed,
                "errors": self.errors[:20],  # 最多返回20条错误
            },
        }

    # ==================== 各Sheet导入逻辑 ====================

    async def _import_accounts_basic(self, wb, enable_all: bool) -> None:
        """导入账号基本信息

        性能：循环前一次预载本用户已有账号与 Sheet 涉及的全局账号ID，
        循环内纯内存判断，最后一次 commit（老实现每行 2 次 SELECT + 1 次 flush）。
        """
        rows = _read_sheet_rows(wb, "账号基本信息")
        if not rows:
            return

        # 本用户已有账号：account_id -> ORM 对象（新插入的账号也会加入该映射，
        # 使 Sheet 内重复出现的账号ID与原实现的「插入后可查到并更新」行为一致）
        accounts_by_id: dict[str, XYAccount] = {
            a.account_id: a
            for a in (await self.session.execute(
                select(XYAccount).where(XYAccount.owner_id == self.owner_id)
            )).scalars().all()
        }
        # 全局唯一校验：本 Sheet 涉及的账号ID中已被任何用户占用的
        sheet_ids = {_parse_str(row.get("账号ID")) for row in rows}
        sheet_ids.discard("")
        taken_ids: set[str] = set()
        if sheet_ids:
            taken_ids = set((await self.session.execute(
                select(XYAccount.account_id).where(XYAccount.account_id.in_(sheet_ids))
            )).scalars().all())

        for row in rows:
            account_id = _parse_str(row.get("账号ID"))
            if not account_id:
                continue

            cookie = _parse_str(row.get("Cookie"))
            if not cookie:
                self.errors.append(f"账号 {account_id}: Cookie为空，跳过")
                self.failed += 1
                continue

            # 确定状态
            status = _parse_str(row.get("状态")) or "active"
            if enable_all:
                status = "active"

            existing = accounts_by_id.get(account_id)

            if existing:
                # 更新
                existing.cookie = cookie
                existing.status = status
                existing.remark = _parse_str(row.get("备注")) or existing.remark
                existing.username = _parse_str(row.get("用户名")) or existing.username
                existing.login_password = _parse_str(row.get("登录密码")) or existing.login_password
                existing.pause_duration = _parse_int(row.get("暂停时长(秒)"), existing.pause_duration)
                existing.message_expire_time = _parse_int(row.get("相同消息等待时间(秒)"), existing.message_expire_time)
                existing.show_browser = _parse_bool(row.get("显示浏览器"))
                existing.proxy_type = _parse_str(row.get("代理类型")) or existing.proxy_type
                existing.proxy_host = _parse_str(row.get("代理地址")) or existing.proxy_host
                existing.proxy_port = _parse_int(row.get("代理端口"), existing.proxy_port or 0) or None
                existing.proxy_user = _parse_str(row.get("代理用户名")) or existing.proxy_user
                existing.proxy_pass = _parse_str(row.get("代理密码")) or existing.proxy_pass
                if enable_all:
                    existing.disable_reason = None
                self.updated += 1
            elif account_id in taken_ids:
                # 全局唯一校验：account_id 若已被其他用户占用，跳过并记录错误（不插入，避免触发唯一约束）
                self.errors.append(f"账号 {account_id}: 账号ID已被其他用户占用，跳过")
                self.failed += 1
                continue
            else:
                # 新增
                account = XYAccount(
                    owner_id=self.owner_id,
                    account_id=account_id,
                    cookie=cookie,
                    login_method="import",
                    status=status,
                    remark=_parse_str(row.get("备注")),
                    username=_parse_str(row.get("用户名")),
                    login_password=_parse_str(row.get("登录密码")),
                    pause_duration=_parse_int(row.get("暂停时长(秒)"), 10),
                    message_expire_time=_parse_int(row.get("相同消息等待时间(秒)"), 3600),
                    show_browser=_parse_bool(row.get("显示浏览器")),
                    proxy_type=_parse_str(row.get("代理类型")) or "none",
                    proxy_host=_parse_str(row.get("代理地址")) or None,
                    proxy_port=_parse_int(row.get("代理端口"), 0) or None,
                    proxy_user=_parse_str(row.get("代理用户名")) or None,
                    proxy_pass=_parse_str(row.get("代理密码")) or None,
                )
                self.session.add(account)
                accounts_by_id[account_id] = account
                taken_ids.add(account_id)
                self.inserted += 1

        await self.session.commit()

        # commit（含 flush）后统一填充 PK 映射，供后续 Sheet 导入使用
        for account_id, account in accounts_by_id.items():
            if account.id and account_id not in self._account_id_to_pk:
                self._account_id_to_pk[account_id] = account.id

    async def _import_account_switches(self, wb) -> None:
        """导入账号开关配置"""
        rows = _read_sheet_rows(wb, "账号开关配置")
        if not rows:
            return
        # 一次预载本用户已有账号，循环内纯内存查找
        accounts_by_id: dict[str, XYAccount] = {
            a.account_id: a
            for a in (await self.session.execute(
                select(XYAccount).where(XYAccount.owner_id == self.owner_id)
            )).scalars().all()
        }
        for row in rows:
            account_id = _parse_str(row.get("账号ID"))
            if not account_id:
                continue
            account = accounts_by_id.get(account_id)
            if not account:
                continue

            account.scheduled_redelivery = _parse_bool(row.get("定时补发货"))
            account.scheduled_rate = _parse_bool(row.get("定时补评价"))
            account.auto_polish = _parse_bool(row.get("商品擦亮"))
            # 自动发货模式已改为商品级（auto_delivery_mode），账号级 4 个发货开关不再导入；
            # 兼容旧模板：旧列存在时忽略，避免误改账号表遗留字段
            account.auto_red_flower = _parse_bool(row.get("自动求小红花"))
            account.delivery_disabled = _parse_bool(row.get("禁止发货"))
            account.delivery_disabled_reason = _parse_str(row.get("禁止发货原因")) or None
            account.auto_close_order = _parse_bool(row.get("主动关闭订单"))
            account.delivery_only_card_after_close = _parse_bool(row.get("关闭后发卡券"))
            excluded = _parse_json(row.get("禁止发货排除商品"))
            if isinstance(excluded, list):
                account.delivery_disabled_excluded_items = excluded

        await self.session.commit()

    async def _import_ai_settings(self, wb) -> None:
        """导入AI回复设置"""
        from common.services.ai.ai_provider_service import (
            AI_PROVIDER_DEFAULT_BASE_URLS,
            DEFAULT_AI_BASE_URL,
            get_default_ai_base_url,
            normalize_ai_provider_type,
        )
        from common.services.ai.ai_url_validation import ensure_public_http_url

        rows = _read_sheet_rows(wb, "AI回复设置")
        if not rows:
            return
        accounts_by_id: dict[str, XYAccount] = {
            a.account_id: a
            for a in (await self.session.execute(
                select(XYAccount).where(XYAccount.owner_id == self.owner_id)
            )).scalars().all()
        }
        for row in rows:
            account_id = _parse_str(row.get("账号ID"))
            if not account_id:
                continue
            ai_json = _parse_json(row.get("AI回复设置JSON"))
            if not ai_json:
                continue
            if not isinstance(ai_json, dict):
                logger.warning(f"账号 {account_id}: AI回复设置JSON不是对象，跳过导入")
                self.errors.append(f"账号 {account_id}: AI回复设置格式无效，跳过导入")
                continue
            account = accounts_by_id.get(account_id)
            if not account:
                continue

            # 导入前校验 AI 地址字段：与保存接口一致，防止通过导入绕过 SSRF 防护。
            # 仅校验非空且非官方默认地址的值（默认地址无需 DNS 解析，避免离线导入失败）。
            provider_type = normalize_ai_provider_type(
                ai_json.get("provider_type"),
                ai_json.get("base_url"),
                ai_json.get("model_name"),
            )
            default_urls = {
                str(url).rstrip("/").lower()
                for url in (*AI_PROVIDER_DEFAULT_BASE_URLS.values(), DEFAULT_AI_BASE_URL)
                if url
            }
            default_urls.add(str(get_default_ai_base_url(provider_type)).rstrip("/").lower())
            url_error = None
            for field_name in (
                "base_url",
                "provider_base_url",
                "api_url",
                "image_base_url",
                "text_base_url",
            ):
                raw_url = ai_json.get(field_name)
                if not isinstance(raw_url, str) or not raw_url.strip():
                    continue
                candidate = raw_url.strip()
                if candidate.rstrip("/").lower() in default_urls:
                    continue
                try:
                    await ensure_public_http_url(candidate, "AI接口地址")
                except ValueError as exc:
                    url_error = f"{field_name} {exc}"
                    break
            if url_error:
                logger.warning(
                    f"账号 {account_id}: AI回复设置地址校验未通过，跳过导入: {url_error}"
                )
                self.errors.append(
                    f"账号 {account_id}: AI回复设置地址校验未通过，跳过导入: {url_error}"
                )
                continue

            metadata = account.metadata_json or {}
            metadata["ai_reply_settings"] = ai_json
            account.metadata_json = metadata

        await self.session.commit()

    async def _import_catalog_items(self, wb) -> None:
        """导入商品目录"""
        rows = _read_sheet_rows(wb, "商品目录")
        if not rows:
            return
        # 一次预载涉及账号的已有商品：(account_pk, item_id) -> ORM 对象
        items_by_key: dict[tuple[int, str], XYCatalogItem] = {}
        pks = set(self._account_id_to_pk.values())
        if pks:
            for item in (await self.session.execute(
                select(XYCatalogItem).where(XYCatalogItem.account_pk.in_(pks))
            )).scalars().all():
                items_by_key.setdefault((item.account_pk, item.item_id), item)

        for row in rows:
            account_id = _parse_str(row.get("账号ID"))
            item_id = _parse_str(row.get("商品ID"))
            if not account_id or not item_id:
                continue
            account_pk = self._account_id_to_pk.get(account_id)
            if not account_pk:
                continue

            key = (account_pk, item_id)
            existing = items_by_key.get(key)

            if existing:
                existing.title = _parse_str(row.get("标题")) or existing.title
                existing.price = _parse_str(row.get("价格")) or existing.price
                existing.ai_prompt = _parse_str(row.get("AI提示词")) or existing.ai_prompt
            else:
                item = XYCatalogItem(
                    owner_id=self.owner_id,
                    account_pk=account_pk,
                    item_id=item_id,
                    title=_parse_str(row.get("标题")),
                    price=_parse_str(row.get("价格")),
                    ai_prompt=_parse_str(row.get("AI提示词")) or None,
                    created_at=get_beijing_now_naive(),
                )
                self.session.add(item)
                items_by_key[key] = item

        await self.session.commit()

    async def _import_cards(self, wb) -> None:
        """导入卡券"""
        rows = _read_sheet_rows(wb, "卡券")
        if not rows:
            return
        # 一次预载本用户全部卡券：(名称, 规格值或'') -> ORM 对象
        # （NULL 与空串规格视为同一个键，与原查询的回退条件一致；
        #   新插入的卡券也加入映射，保持 Sheet 内重复行的更新语义）
        cards_by_key: dict[tuple[str, str], Card] = {}
        for card in (await self.session.execute(
            select(Card).where(Card.user_id == self.owner_id)
        )).scalars().all():
            cards_by_key.setdefault((card.name or '', card.spec_value or ''), card)

        for row in rows:
            name = _parse_str(row.get("卡券名称"))
            if not name:
                continue
            card_type = _parse_str(row.get("类型")) or "text"
            spec_value = _parse_str(row.get("规格值"))

            key = (name, spec_value)
            existing = cards_by_key.get(key)

            if existing:
                existing.type = card_type
                existing.enabled = _parse_bool(row.get("启用"))
                existing.delay_seconds = _parse_int(row.get("延迟秒数"), 0)
                existing.is_multi_spec = _parse_bool(row.get("多规格"))
                existing.spec_name = _parse_str(row.get("规格名")) or existing.spec_name
                existing.spec_value = spec_value or existing.spec_value
                existing.api_config = _parse_str(row.get("API配置")) or existing.api_config
                existing.text_content = _parse_str(row.get("文本内容")) or existing.text_content
                existing.data_content = _parse_str(row.get("数据内容")) or existing.data_content
                existing.image_url = _parse_str(row.get("图片URL")) or existing.image_url
                existing.image_urls = _parse_str(row.get("多图片URL")) or existing.image_urls
            else:
                card = Card(
                    user_id=self.owner_id,
                    name=name,
                    type=card_type,
                    enabled=_parse_bool(row.get("启用")),
                    delay_seconds=_parse_int(row.get("延迟秒数"), 0),
                    is_multi_spec=_parse_bool(row.get("多规格")),
                    spec_name=_parse_str(row.get("规格名")) or None,
                    spec_value=spec_value or None,
                    api_config=_parse_str(row.get("API配置")) or None,
                    text_content=_parse_str(row.get("文本内容")) or None,
                    data_content=_parse_str(row.get("数据内容")) or None,
                    image_url=_parse_str(row.get("图片URL")) or None,
                    image_urls=_parse_str(row.get("多图片URL")) or None,
                )
                self.session.add(card)
                cards_by_key[key] = card

        await self.session.commit()

        # 补充映射：查询所有该用户的卡券
        stmt = select(Card.id, Card.name, Card.spec_value).where(Card.user_id == self.owner_id)
        result = await self.session.execute(stmt)
        for card_id, card_name, card_spec in result.all():
            key = f"{card_name}|{card_spec or ''}"
            self._card_name_spec_to_id[key] = card_id

    async def _import_card_item_relations(self, wb) -> None:
        """导入卡券商品关联"""
        rows = _read_sheet_rows(wb, "卡券商品关联")
        if not rows:
            return
        # 一次预载涉及卡券的已有关联 (card_id, item_id) 集合（新增关联也会加入，
        # 保持原 autoflush 下 Sheet 内重复行可查到并跳过的语义）
        card_ids_used = {
            cid for cid in self._card_name_spec_to_id.values() if cid
        }
        existing_pairs: set[tuple[int, str]] = set()
        if card_ids_used:
            pair_rows = (await self.session.execute(
                select(CardItemRelation.card_id, CardItemRelation.item_id).where(
                    CardItemRelation.user_id == self.owner_id,
                    CardItemRelation.card_id.in_(card_ids_used),
                )
            )).all()
            existing_pairs = {(r[0], r[1]) for r in pair_rows}

        for row in rows:
            card_name = _parse_str(row.get("卡券名称"))
            item_id = _parse_str(row.get("商品ID"))
            if not card_name or not item_id:
                continue

            # 查找卡券ID（先精确匹配名称，不带规格）
            card_id = None
            for key, cid in self._card_name_spec_to_id.items():
                if key.startswith(f"{card_name}|"):
                    card_id = cid
                    break
            if not card_id:
                continue

            # 检查是否已存在（内存集合）
            if (card_id, item_id) in existing_pairs:
                continue  # 已存在，跳过

            source = _parse_str(row.get("来源")) or "own"
            rel = CardItemRelation(
                user_id=self.owner_id,
                card_id=card_id,
                item_id=item_id,
                source=source,
            )
            self.session.add(rel)
            existing_pairs.add((card_id, item_id))

        await self.session.commit()

    async def _import_keyword_rules(self, wb) -> None:
        """导入关键词规则"""
        rows = _read_sheet_rows(wb, "关键词规则")
        if not rows:
            return
        # 一次预载涉及账号的已有规则：(account_pk, 关键词, 商品ID或'') -> ORM 对象
        # （NULL 与空串商品ID视为同一个键，与原查询的回退条件一致）
        rules_by_key: dict[tuple[int, str, str], XYKeywordRule] = {}
        pks = set(self._account_id_to_pk.values())
        if pks:
            for rule in (await self.session.execute(
                select(XYKeywordRule).where(XYKeywordRule.account_pk.in_(pks))
            )).scalars().all():
                rules_by_key.setdefault(
                    (rule.account_pk, rule.keyword, rule.item_id or ''), rule
                )

        for row in rows:
            account_id = _parse_str(row.get("账号ID"))
            keyword = _parse_str(row.get("关键词"))
            if not account_id or not keyword:
                continue
            account_pk = self._account_id_to_pk.get(account_id)
            if not account_pk:
                continue

            item_id = _parse_str(row.get("商品ID")) or None
            key = (account_pk, keyword, item_id or '')
            existing = rules_by_key.get(key)

            if existing:
                existing.reply_content = _parse_str(row.get("回复内容")) or existing.reply_content
                existing.reply_type = _parse_str(row.get("回复类型")) or existing.reply_type
                existing.image_url = _parse_str(row.get("图片URL")) or existing.image_url
                existing.location_name = _parse_str(row.get("定位名称")) or existing.location_name
                existing.location_longitude = _parse_str(row.get("经度")) or existing.location_longitude
                existing.location_latitude = _parse_str(row.get("纬度")) or existing.location_latitude
                existing.location_title = _parse_str(row.get("位置标题")) or existing.location_title
                existing.location_subtitle = _parse_str(row.get("位置副标题")) or existing.location_subtitle
                existing.priority = _parse_int(row.get("优先级"), existing.priority)
                existing.is_active = _parse_bool(row.get("启用"))
            else:
                rule = XYKeywordRule(
                    owner_id=self.owner_id,
                    account_pk=account_pk,
                    keyword=keyword,
                    reply_content=_parse_str(row.get("回复内容")) or None,
                    reply_type=_parse_str(row.get("回复类型")) or "text",
                    image_url=_parse_str(row.get("图片URL")) or None,
                    location_name=_parse_str(row.get("定位名称")) or None,
                    location_longitude=_parse_str(row.get("经度")) or None,
                    location_latitude=_parse_str(row.get("纬度")) or None,
                    location_title=_parse_str(row.get("位置标题")) or None,
                    location_subtitle=_parse_str(row.get("位置副标题")) or None,
                    item_id=item_id,
                    priority=_parse_int(row.get("优先级"), 100),
                    is_active=_parse_bool(row.get("启用")),
                )
                self.session.add(rule)
                rules_by_key[key] = rule

        await self.session.commit()

    async def _import_default_replies(self, wb) -> None:
        """导入默认回复"""
        from common.utils.xianyu.default_reply_api import validate_api_url

        rows = _read_sheet_rows(wb, "默认回复")
        if not rows:
            return
        # 一次预载 Sheet 涉及账号的已有默认回复：(账号ID, 商品ID或'') -> ORM 对象
        replies_by_key: dict[tuple[str, str], DefaultReply] = {}
        sheet_account_ids = {_parse_str(row.get("账号ID")) for row in rows}
        sheet_account_ids.discard("")
        if sheet_account_ids:
            for reply in (await self.session.execute(
                select(DefaultReply).where(DefaultReply.account_id.in_(sheet_account_ids))
            )).scalars().all():
                replies_by_key.setdefault((reply.account_id, reply.item_id or ''), reply)

        for row in rows:
            account_id = _parse_str(row.get("账号ID"))
            if not account_id:
                continue
            api_url = _parse_str(row.get("API地址"))
            if api_url:
                valid, err = validate_api_url(api_url)
                if not valid:
                    logger.warning(
                        f"账号 {account_id}: 默认回复API地址校验未通过，跳过导入: {err}"
                    )
                    self.errors.append(
                        f"账号 {account_id}: 默认回复API地址校验未通过，跳过导入: {err}"
                    )
                    continue
            item_id = _parse_str(row.get("商品ID")) or None
            key = (account_id, item_id)
            existing = replies_by_key.get(key)

            if existing:
                existing.enabled = _parse_bool(row.get("启用"))
                existing.reply_content = _parse_str(row.get("回复内容")) or existing.reply_content
                existing.reply_image = _parse_str(row.get("回复图片")) or existing.reply_image
                existing.reply_once = _parse_bool(row.get("仅回复一次"))
                existing.reply_type = _parse_str(row.get("回复类型")) or existing.reply_type or "text"
                existing.api_url = api_url or existing.api_url
                api_timeout = _parse_int(row.get("API超时"))
                if api_timeout:
                    existing.api_timeout = api_timeout
                existing.location_name = _parse_str(row.get("\u5b9a\u4f4d\u540d\u79f0")) or existing.location_name
                existing.location_longitude = _parse_str(row.get("\u7ecf\u5ea6")) or existing.location_longitude
                existing.location_latitude = _parse_str(row.get("\u7eac\u5ea6")) or existing.location_latitude
                existing.location_title = _parse_str(row.get("\u4f4d\u7f6e\u6807\u9898")) or existing.location_title
                existing.location_subtitle = _parse_str(row.get("\u4f4d\u7f6e\u526f\u6807\u9898")) or existing.location_subtitle
            else:
                reply = DefaultReply(
                    account_id=account_id,
                    item_id=item_id,
                    enabled=_parse_bool(row.get("启用")),
                    reply_content=_parse_str(row.get("回复内容")) or None,
                    reply_image=_parse_str(row.get("回复图片")) or None,
                    reply_once=_parse_bool(row.get("仅回复一次")),
                    reply_type=_parse_str(row.get("回复类型")) or "text",
                    api_url=api_url or None,
                    api_timeout=_parse_int(row.get("API超时")) or 80,
                )
                reply.location_name = _parse_str(row.get("\u5b9a\u4f4d\u540d\u79f0")) or None
                reply.location_longitude = _parse_str(row.get("\u7ecf\u5ea6")) or None
                reply.location_latitude = _parse_str(row.get("\u7eac\u5ea6")) or None
                reply.location_title = _parse_str(row.get("\u4f4d\u7f6e\u6807\u9898")) or None
                reply.location_subtitle = _parse_str(row.get("\u4f4d\u7f6e\u526f\u6807\u9898")) or None
                self.session.add(reply)
                replies_by_key[key] = reply

        await self.session.commit()

    async def _import_message_filters(self, wb) -> None:
        """导入消息过滤规则"""
        rows = _read_sheet_rows(wb, "消息过滤规则")
        if not rows:
            return
        # 一次预载 Sheet 涉及账号的已有过滤规则三元组（新增行也加入集合，
        # 保持原 autoflush 下 Sheet 内重复行可查到并跳过的语义）
        sheet_account_ids = {_parse_str(row.get("账号ID")) for row in rows}
        sheet_account_ids.discard("")
        existing_triples: set[tuple[str, str, str]] = set()
        if sheet_account_ids:
            check_rows = (await self.session.execute(
                text(
                    "SELECT account_id, keyword, filter_type FROM xy_message_filters "
                    "WHERE account_id IN :ids"
                ).bindparams(bindparam("ids", expanding=True)),
                {"ids": list(sheet_account_ids)},
            )).all()
            existing_triples = {(r[0], r[1], r[2]) for r in check_rows}

        inserts: list[dict] = []
        for row in rows:
            account_id = _parse_str(row.get("账号ID"))
            keyword = _parse_str(row.get("关键词"))
            filter_type = _parse_str(row.get("过滤类型"))
            if not account_id or not keyword or not filter_type:
                continue

            key = (account_id, keyword, filter_type)
            if key in existing_triples:
                continue  # 已存在，跳过

            enabled = _parse_bool(row.get("启用"))
            inserts.append({
                "account_id": account_id, "keyword": keyword,
                "filter_type": filter_type, "enabled": 1 if enabled else 0,
            })
            existing_triples.add(key)

        if inserts:
            insert_sql = text("""
                INSERT INTO xy_message_filters (account_id, keyword, filter_type, enabled)
                VALUES (:account_id, :keyword, :filter_type, :enabled)
            """)
            await self.session.execute(insert_sql, inserts)  # executemany 一次往返

        await self.session.commit()

    async def _import_confirm_receipt(self, wb) -> None:
        """导入确认收货消息"""
        rows = _read_sheet_rows(wb, "确认收货消息")
        if not rows:
            return
        msgs_by_account: dict[str, ConfirmReceiptMessage] = {}
        sheet_account_ids = {_parse_str(row.get("账号ID")) for row in rows}
        sheet_account_ids.discard("")
        if sheet_account_ids:
            for msg in (await self.session.execute(
                select(ConfirmReceiptMessage).where(ConfirmReceiptMessage.account_id.in_(sheet_account_ids))
            )).scalars().all():
                msgs_by_account.setdefault(msg.account_id, msg)

        for row in rows:
            account_id = _parse_str(row.get("账号ID"))
            if not account_id:
                continue

            existing = msgs_by_account.get(account_id)

            if existing:
                existing.enabled = _parse_bool(row.get("启用"))
                existing.message_content = _parse_str(row.get("消息内容")) or existing.message_content
                existing.message_image = _parse_str(row.get("消息图片")) or existing.message_image
            else:
                msg = ConfirmReceiptMessage(
                    account_id=account_id,
                    enabled=_parse_bool(row.get("启用")),
                    message_content=_parse_str(row.get("消息内容")) or None,
                    message_image=_parse_str(row.get("消息图片")) or None,
                )
                self.session.add(msg)
                msgs_by_account[account_id] = msg

        await self.session.commit()

    async def _import_auto_rate(self, wb) -> None:
        """导入自动评价配置"""
        from common.services.ai.ai_url_validation import ensure_public_http_url

        rows = _read_sheet_rows(wb, "自动评价配置")
        if not rows:
            return
        rates_by_account: dict[str, AutoRateConfig] = {}
        sheet_account_ids = {_parse_str(row.get("账号ID")) for row in rows}
        sheet_account_ids.discard("")
        if sheet_account_ids:
            for cfg in (await self.session.execute(
                select(AutoRateConfig).where(AutoRateConfig.account_id.in_(sheet_account_ids))
            )).scalars().all():
                rates_by_account.setdefault(cfg.account_id, cfg)

        for row in rows:
            account_id = _parse_str(row.get("账号ID"))
            if not account_id:
                continue

            # 自动评价 API 地址运行时未再做公网校验，导入时同样兜底防 SSRF
            api_url = _parse_str(row.get("API地址"))
            if api_url:
                try:
                    await ensure_public_http_url(api_url, "评价API地址")
                except ValueError as exc:
                    logger.warning(
                        f"账号 {account_id}: 自动评价API地址校验未通过，跳过导入: {exc}"
                    )
                    self.errors.append(
                        f"账号 {account_id}: 自动评价API地址校验未通过，跳过导入: {exc}"
                    )
                    continue

            existing = rates_by_account.get(account_id)

            if existing:
                existing.enabled = _parse_bool(row.get("启用"))
                existing.rate_type = _parse_str(row.get("评价类型")) or existing.rate_type
                existing.text_content = _parse_str(row.get("评价内容")) or existing.text_content
                existing.api_url = api_url or existing.api_url
            else:
                cfg = AutoRateConfig(
                    account_id=account_id,
                    enabled=_parse_bool(row.get("启用")),
                    rate_type=_parse_str(row.get("评价类型")) or "text",
                    text_content=_parse_str(row.get("评价内容")) or None,
                    api_url=api_url or None,
                )
                self.session.add(cfg)
                rates_by_account[account_id] = cfg

        await self.session.commit()

    # ==================== 启动逻辑 ====================

    async def _get_accounts_to_start(self, enable_all: bool) -> list[tuple[str, str]]:
        """获取需要启动的账号列表 [(account_id, cookie)]"""
        stmt = select(XYAccount.account_id, XYAccount.cookie, XYAccount.status).where(
            XYAccount.owner_id == self.owner_id,
            XYAccount.account_id.in_(list(self._account_id_to_pk.keys())),
        )
        result = await self.session.execute(stmt)
        accounts_to_start = []
        for account_id, cookie, status in result.all():
            if not cookie or not cookie.strip():
                continue
            if enable_all or status == "active":
                accounts_to_start.append((account_id, cookie))
        return accounts_to_start

    async def _start_account(self, account_id: str, cookie: str) -> None:
        """启动单个账号的WebSocket任务"""
        from app.core.websocket_client import websocket_client
        result = await websocket_client.start_account(account_id, cookie, self.owner_id)
        if isinstance(result, dict) and not result.get("success", True):
            raise Exception(result.get("message", "启动失败"))
