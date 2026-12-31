"""
商品服务

功能：
1. 商品目录CRUD操作
2. 商品信息更新（标题、价格、描述等）
3. 商品列表查询
4. 批量删除商品
"""
from __future__ import annotations

import asyncio
import json
from datetime import datetime, timezone
from decimal import Decimal, ROUND_HALF_UP, InvalidOperation
from typing import Any, Dict, Optional, Set

from loguru import logger
from sqlalchemy import delete, select, update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm.attributes import flag_modified

from common.db.redis_client import distributed_lock
from common.utils.xianyu.item_info_manager import extract_want_count
from common.utils.account.cookie_refresh import save_account_cookies_delta
from common.models.xy_account import XYAccount
from common.models.xy_catalog_item import XYCatalogItem
from common.models.default_reply import DefaultReply
from common.models.card import Card
from common.models.item_auto_relist_rule import ItemAutoRelistRule
from common.models.xy_faq_item import VoucherFaqItem


async def update_item_shelf_status(
    session: AsyncSession,
    account_id: str,
    item_ids: list[str],
    status: str,
) -> int:
    """更新本地商品的在售状态（on_sale-在售 / off_shelf-已下架）。

    只更新本地记录，不请求闲鱼接口；调用方在平台调用成功后再调用本函数。

    Args:
        session: 数据库会话
        account_id: 闲鱼账号ID（Cookie ID）
        item_ids: 闲鱼商品ID列表
        status: on_sale / off_shelf

    Returns:
        实际更新的记录数
    """
    if not item_ids or status not in ("on_sale", "off_shelf"):
        return 0

    account_pks = select(XYAccount.id).where(XYAccount.account_id == account_id)
    stmt = (
        update(XYCatalogItem)
        .where(
            XYCatalogItem.account_pk.in_(account_pks),
            XYCatalogItem.item_id.in_(item_ids),
        )
        .values(item_status=status)
    )
    result = await session.execute(stmt)
    return result.rowcount or 0


# 「已售出」分组的最大翻页数：已售列表按成交时间倒序，正常情况下每次同步
# 只需第一页即可覆盖上次同步后新成交的商品，限制页数避免历史订单带来过多请求。
SOLD_SYNC_MAX_PAGES = 3

# 鱼小铺「下架和售出」合并列表的最大翻页数。该分组包含全部历史下架/成交商品，
# 数量可能很大；列表按下架（成交）时间倒序，新下架的商品总在前面，且遇到整页
# 商品均已入库且无字段变更时提前停止，实际请求通常只有 1~2 页。
SELLER_OFF_SHELF_SYNC_MAX_PAGES = 10


def resolve_local_item_status(item: dict) -> str:
    """把平台商品状态映射为本地状态。

    平台 itemStatus：0-在售，1-已售出，-2-已下架，-1-已删除。
    本地只有 on_sale/off_shelf 两态，非在售统一落到 off_shelf，
    具体文案由 item_status_desc 区分（如「已售出」）。
    """
    raw = str(item.get("item_status", "0")).strip().lower()
    return "on_sale" if raw in ("", "0", "0.0", "on_sale") else "off_shelf"


class ItemService:
    """Read/write operations for catalog items."""

    def __init__(self, session: AsyncSession):
        self.session = session
        # 账号是否鱼小铺的实例级缓存，避免同一请求内对同一账号重复调用 preget 检测
        self._fish_shop_cache: dict[str, bool] = {}

    async def _resolve_item_fetch_manager(self, account: XYAccount):
        """按账号类型选择商品抓取器：鱼小铺走卖家平台接口，普通账号走个人版接口。

        参照单品发布界面的能力检测（detect_publish_account_capability，优先调用鱼小铺卖家后台
        mtop.idle.pc.backend.idleitem.preget，不可用时回落个人版 mtop.idle.pc.idleitem.preget）
        判定是否开通鱼小铺；检测失败/无法识别时回退个人版接口。

        Args:
            account: 账号对象。
        Returns:
            与 ItemInfoManager 接口对齐的抓取器实例（ItemInfoManager 或 SellerItemInfoManager）。
        """
        from common.utils.xianyu.item_info_manager import ItemInfoManager
        from common.services.publish.xianyu_seller_item_client import SellerItemInfoManager

        is_fish_shop = self._fish_shop_cache.get(account.account_id)
        if is_fish_shop is None:
            is_fish_shop = await self._detect_is_fish_shop(account)
            self._fish_shop_cache[account.account_id] = is_fish_shop

        if is_fish_shop:
            logger.info(f"账号[{account.account_id}]为鱼小铺，使用卖家平台接口获取商品")
            return SellerItemInfoManager(
                account.account_id, account.cookie, owner_id=account.owner_id
            )

        logger.info(f"账号[{account.account_id}]为普通账号，使用个人版接口获取商品")
        return ItemInfoManager(account.account_id, account.cookie)

    async def _detect_is_fish_shop(self, account: XYAccount) -> bool:
        """读取本地账号属性判定是否开通鱼小铺；本地未检测时实时探测一次并落库。

        属性统一落库在 xy_accounts.account_type（登录时检测/账号管理页手动刷新，
        见 common/services/account_capability_service.py），这里只是分流前的读取；
        本地未检测时 resolve 内部回退实时探测，失败或无法识别时回退为普通账号（False）。

        注意：实时探测过程中 mtop 可能因令牌过期而刷新 _m_h5_tk。这里把探测返回的 cookies_str
        与账号对象当前 Cookie 比较，只把变化的字段在行锁保护下合并写回数据库，并同步内存账号对象。
        否则紧随其后的商品抓取仍用旧令牌，会白跑一次「令牌过期→重试」。
        """
        from common.services.accounts.account_capability_service import resolve_publish_capability

        try:
            capability = await resolve_publish_capability(account)
        except Exception as exc:
            logger.warning(
                f"账号[{account.account_id}]鱼小铺属性读取异常，回退个人版接口获取商品: {exc}"
            )
            return False

        await self._sync_account_cookie(account, capability.get("cookies_str"))

        if not capability.get("success"):
            logger.warning(
                f"账号[{account.account_id}]鱼小铺属性获取失败，回退个人版接口获取商品: "
                f"{capability.get('message') or '未知原因'}"
            )
            return False

        return bool(capability.get("is_fish_shop"))

    @staticmethod
    async def _sync_account_cookie(account: XYAccount, latest_cookie: Optional[str]) -> None:
        """把检测/请求过程中刷新出的最新 Cookie 同步到账号对象，供后续请求复用。

        Args:
            account: 账号对象（ORM 实例）。
            latest_cookie: 最新 Cookie 字符串；为空或未变化时不处理。
        """
        latest = (latest_cookie or "").strip()
        if not latest or latest == (account.cookie or ""):
            return
        # 只把本次变化的字段在行锁保护下合并写回数据库；内存账号对象同步为合并结果且不标记为脏，
        # 本会话后续提交不会把内存快照整体覆盖回数据库
        await save_account_cookies_delta(account, latest)
        logger.info(f"账号[{account.account_id}]检测期间令牌已刷新，后续商品抓取改用新Cookie")

    def _resolve_account_fetch_user_id(self, account: XYAccount) -> str:
        from common.utils.xianyu.xianyu_utils import extract_account_user_id_from_cookie

        cookie_user_id = extract_account_user_id_from_cookie(account.cookie)
        stored_user_id = str(account.unb or "").strip()
        fallback_user_id = str(account.account_id or "").strip()
        resolved_user_id = cookie_user_id or stored_user_id or fallback_user_id

        if cookie_user_id and cookie_user_id != stored_user_id:
            logger.warning(
                f"账号[{account.account_id}]库内unb[{stored_user_id or '-'}]与当前Cookie账号[{cookie_user_id}]不一致，本次同步将按Cookie账号抓取商品"
            )

        return resolved_user_id

    def _collect_valid_item_entries(self, items: list[dict]) -> tuple[list[tuple[str, dict]], int]:
        valid_items = []
        skipped_count = 0
        for item in items:
            item_id = str(item.get("id") or "").strip()
            if not item_id or item_id.startswith("auto_"):
                skipped_count += 1
                continue
            valid_items.append((item_id, item))
        return valid_items, skipped_count

    async def _get_existing_item_map(
        self,
        account: XYAccount,
        item_ids: list[str],
    ) -> dict[str, XYCatalogItem]:
        if not item_ids:
            return {}

        stmt = select(XYCatalogItem).where(
            XYCatalogItem.owner_id == account.owner_id,
            XYCatalogItem.account_pk == account.id,
            XYCatalogItem.item_id.in_(item_ids),
        )
        existing_rows = (await self.session.execute(stmt)).scalars().all()
        return {row.item_id: row for row in existing_rows}

    async def get_existing_item_ids_for_account(
        self,
        account: XYAccount,
        item_ids: list[str],
    ) -> set[str]:
        """返回指定账号本地商品库中实际存在的商品 ID 集合。

        Args:
            account: 已完成用户权限校验的账号对象。
            item_ids: 待校验的商品 ID 列表。
        Returns:
            同时属于该账号且存在于本地商品库的商品 ID 集合。
        """
        return set((await self._get_existing_item_map(account, item_ids)).keys())

    async def list_items(self, owner_id: int | None, account_id: str | None = None) -> list[dict]:
        """获取商品列表
        
        Args:
            owner_id: 用户ID，None表示查询所有用户（管理员）
            account_id: 账号ID（可选）
        """
        stmt = (
            select(XYCatalogItem, XYAccount.account_id)
            .outerjoin(XYAccount, XYCatalogItem.account_pk == XYAccount.id)
            .order_by(XYCatalogItem.created_at.desc())
        )
        if owner_id is not None:
            stmt = stmt.where(XYCatalogItem.owner_id == owner_id)
        if account_id:
            stmt = stmt.where(XYAccount.account_id == account_id)
        rows = await self.session.execute(stmt)
        items_data = rows.all()
        
        # 批量查询所有商品的默认回复状态和卡券状态
        default_reply_map = await self._get_default_reply_status_batch(items_data)
        card_set = await self._get_card_status_batch(items_data)
        auto_relist_map = await self._get_auto_relist_status_batch(items_data)
        
        return [self._serialize_item(item, acct_id, default_reply_map.get((acct_id, item.item_id)), item.item_id in card_set, auto_relist_map.get((acct_id, item.item_id))) for item, acct_id in items_data]

    async def list_items_paginated(
        self,
        owner_id: int | None,
        account_id: str | None = None,
        page: int = 1,
        page_size: int = 20,
        keyword: str | None = None,
        is_polished: bool | None = None,
        is_multi_spec: bool | None = None,
        multi_quantity_delivery: bool | None = None,
        item_status: str | None = None,
        has_default_reply: bool | None = None,
        is_rebate_link: bool | None = None,
    ) -> tuple[list[dict], int]:
        """获取商品列表（分页），支持多条件筛选
        
        Args:
            owner_id: 用户ID，None表示查询所有用户（管理员）
            account_id: 账号ID（可选）
            page: 页码
            page_size: 每页数量
            keyword: 关键字（支持商品ID、标题、详情）
            is_polished: 是否擦亮筛选
            is_multi_spec: 多规格筛选
            multi_quantity_delivery: 多数量发货筛选
            item_status: 在售状态筛选（on_sale-在售，off_shelf-已下架，None-全部）
            has_default_reply: 是否已配置商品默认回复
            is_rebate_link: 是否为返利链接商品
            
        Returns:
            (商品列表, 总数)
        """
        from sqlalchemy import String, and_, cast, exists, func, or_
        
        base_stmt = (
            select(XYCatalogItem, XYAccount.account_id)
            .outerjoin(XYAccount, XYCatalogItem.account_pk == XYAccount.id)
        )
        
        conditions = []
        if owner_id is not None:
            conditions.append(XYCatalogItem.owner_id == owner_id)
        if account_id:
            conditions.append(XYAccount.account_id == account_id)
        if keyword and keyword.strip():
            keyword_like = f"%{keyword.strip()}%"
            conditions.append(
                or_(
                    XYCatalogItem.item_id.like(keyword_like),
                    XYCatalogItem.title.like(keyword_like),
                    cast(XYCatalogItem.metadata_json, String).like(keyword_like),
                )
            )
        
        # 是否擦亮筛选（直接字段）
        if is_polished is not None:
            conditions.append(XYCatalogItem.is_polished == is_polished)

        # 在售状态筛选（直接字段）
        if item_status in ("on_sale", "off_shelf"):
            conditions.append(XYCatalogItem.item_status == item_status)

        # 返利链接筛选（直接字段）
        if is_rebate_link is not None:
            conditions.append(XYCatalogItem.is_rebate_link == is_rebate_link)

        # 默认回复筛选（商品级默认回复配置是否存在）
        if has_default_reply is not None:
            default_reply_exists = exists().where(
                DefaultReply.account_id == XYAccount.account_id,
                DefaultReply.item_id == XYCatalogItem.item_id,
            )
            conditions.append(
                default_reply_exists if has_default_reply else ~default_reply_exists
            )
        
        # 多规格筛选（metadata_json字段）
        if is_multi_spec is not None:
            if is_multi_spec:
                conditions.append(
                    XYCatalogItem.metadata_json["is_multi_spec"].as_boolean() == True
                )
            else:
                conditions.append(
                    or_(
                        XYCatalogItem.metadata_json.is_(None),
                        XYCatalogItem.metadata_json["is_multi_spec"].as_boolean() == False,
                        XYCatalogItem.metadata_json["is_multi_spec"].is_(None)
                    )
                )
        
        # 多数量发货筛选（metadata_json字段）
        if multi_quantity_delivery is not None:
            if multi_quantity_delivery:
                conditions.append(
                    XYCatalogItem.metadata_json["multi_quantity_delivery"].as_boolean() == True
                )
            else:
                conditions.append(
                    or_(
                        XYCatalogItem.metadata_json.is_(None),
                        XYCatalogItem.metadata_json["multi_quantity_delivery"].as_boolean() == False,
                        XYCatalogItem.metadata_json["multi_quantity_delivery"].is_(None)
                    )
                )

        if conditions:
            base_stmt = base_stmt.where(and_(*conditions))
        
        # 查询总数：仅在按账号筛选或需要账号关联时 JOIN 账号表，否则直接基于商品表统计
        count_stmt = select(func.count(XYCatalogItem.id)).select_from(XYCatalogItem)
        if account_id or has_default_reply is not None:
            count_stmt = count_stmt.outerjoin(XYAccount, XYCatalogItem.account_pk == XYAccount.id)
        if conditions:
            count_stmt = count_stmt.where(and_(*conditions))
        total_result = await self.session.execute(count_stmt)
        total = total_result.scalar() or 0
        
        # 分页查询
        offset = (page - 1) * page_size
        stmt = base_stmt.order_by(XYCatalogItem.created_at.desc()).offset(offset).limit(page_size)
        rows = await self.session.execute(stmt)
        items_data = rows.all()
        
        # 批量查询所有商品的默认回复状态和卡券状态
        default_reply_map = await self._get_default_reply_status_batch(items_data)
        card_set = await self._get_card_status_batch(items_data)
        auto_relist_map = await self._get_auto_relist_status_batch(items_data)
        
        items = [self._serialize_item(item, acct_id, default_reply_map.get((acct_id, item.item_id)), item.item_id in card_set, auto_relist_map.get((acct_id, item.item_id))) for item, acct_id in items_data]
        return items, total

    async def fetch_items_page_from_account(
        self,
        account: XYAccount,
        page: int = 1,
        page_size: int = 20,
    ) -> dict[str, Any]:
        """从指定账号抓取单页商品并入库"""
        myid = self._resolve_account_fetch_user_id(account)

        manager = await self._resolve_item_fetch_manager(account)
        try:
            result = await manager.get_item_list_info(page, page_size, myid=myid)
        except Exception as exc:
            return {"success": False, "message": f"获取商品失败: {exc}"}
        finally:
            await manager.close()

        if not result or not result.get("success"):
            message = ""
            if isinstance(result, dict):
                message = result.get("message") or result.get("error") or ""
            return {"success": False, "message": message or "获取商品失败"}

        items = result.get("items") or []
        count = result.get("current_count") or len(items)

        try:
            saved_count, _ = await self.save_fetched_items(account, items)
        except Exception as exc:
            await self.session.rollback()
            return {"success": False, "message": f"保存商品失败: {exc}"}

        return {
            "success": True,
            "message": f"获取到第 {page} 页商品，共 {count} 件",
            "items": items,
            "page": page,
            "page_number": page,
            "page_size": page_size,
            "count": count,
            "current_count": count,
            "has_more": len(items) >= page_size,
            "saved_count": saved_count,
        }

    async def fetch_all_items_from_account(
        self,
        account: XYAccount,
        page_size: int = 20,
        max_pages: int | None = None,
        stop_when_page_all_existing: bool = False,
        required_title_keyword: str | None = None,
        fail_on_lock_error: bool = False,
        reconcile_missing_items: bool = False,
    ) -> dict[str, Any]:
        """抓取指定账号全部商品并入库（账号级加锁入口）。

        通过 Redis 账号级互斥锁，保证同一账号同一时刻只有一个商品同步流程在
        拉取 + 落库，避免「定时获取闲鱼商品任务」与「商品管理页手动触发同步」
        并发 upsert 同一商品。``fail_on_lock_error=False`` 时保持普通同步任务的
        无锁兼容降级；自动续售确认链路传入 True，Redis 锁不可用时返回可见失败。
        """
        lock_name = f"item_sync:{account.account_id}"
        execution_started = False
        try:
            async with distributed_lock(
                lock_name, expire=300, blocking=True, timeout=8
            ) as lock:
                if not lock.is_locked:
                    logger.info(
                        f"账号[{account.account_id}]商品同步锁被占用，跳过本次"
                        f"（避免与其他同步任务并发）"
                    )
                    return {
                        "success": True,
                        "skipped": True,
                        "message": "账号商品同步锁被占用，已跳过",
                        "items": [],
                        "total_count": 0,
                        "total_pages": 0,
                        "page_size": page_size,
                        "saved_count": 0,
                    }
                execution_started = True
                return await self._fetch_all_items_from_account_impl(
                    account=account,
                    page_size=page_size,
                    max_pages=max_pages,
                    stop_when_page_all_existing=stop_when_page_all_existing,
                    required_title_keyword=required_title_keyword,
                    reconcile_missing_items=reconcile_missing_items,
                )
        except Exception as exc:
            if execution_started:
                logger.error(f"账号[{account.account_id}]商品同步执行失败: {exc}")
                return {"success": False, "message": f"账号商品同步失败: {exc}"}
            if fail_on_lock_error:
                logger.error(f"账号[{account.account_id}]商品同步锁不可用，自动续售本轮暂停: {exc}")
                return {
                    "success": False,
                    "lock_error": True,
                    "message": "账号商品同步锁不可用，稍后重试",
                    "items": [],
                    "total_count": 0,
                    "total_pages": 0,
                    "page_size": page_size,
                    "saved_count": 0,
                }
            # Redis 不可用等异常时降级为无锁执行，靠唯一约束兜底防止重复入库
            logger.warning(
                f"账号[{account.account_id}]商品同步获取锁异常，降级无锁执行"
                f"（依赖唯一约束兜底）: {exc}"
            )
            return await self._fetch_all_items_from_account_impl(
                account=account,
                page_size=page_size,
                max_pages=max_pages,
                stop_when_page_all_existing=stop_when_page_all_existing,
                required_title_keyword=required_title_keyword,
                reconcile_missing_items=reconcile_missing_items,
            )

    async def _fetch_all_items_from_account_impl(
        self,
        account: XYAccount,
        page_size: int = 20,
        max_pages: int | None = None,
        stop_when_page_all_existing: bool = False,
        required_title_keyword: str | None = None,
        reconcile_missing_items: bool = False,
    ) -> dict[str, Any]:
        """抓取指定账号全部商品并入库（实际实现，调用方需已持有账号锁）"""
        myid = self._resolve_account_fetch_user_id(account)
        normalized_required_title_keyword = str(required_title_keyword or "").strip()

        manager = await self._resolve_item_fetch_manager(account)
        fetched_items: list[dict] = []
        total_saved_count = 0
        fetched_pages = 0
        matched_required_title_keyword = False
        # 本次完整翻页看到的在售商品ID，用于把平台已不存在的本地商品标记为下架
        seen_item_ids: set[str] = set()
        full_scan_completed = False
        try:
            page_number = 1
            while True:
                if max_pages and page_number > max_pages:
                    logger.info(f"账号[{account.account_id}]商品同步达到最大页数限制 {max_pages}，停止获取")
                    break

                logger.info(f"账号[{account.account_id}]商品同步正在获取第 {page_number} 页")
                result = await manager.get_item_list_info(page_number, page_size, myid=myid)

                if not result or not result.get("success"):
                    message = ""
                    if isinstance(result, dict):
                        message = result.get("message") or result.get("error") or ""
                    logger.error(f"账号[{account.account_id}]商品同步获取第 {page_number} 页失败: {result}")
                    return {"success": False, "message": message or f"获取第 {page_number} 页商品失败"}

                items = result.get("items") or []
                if not items:
                    logger.info(f"账号[{account.account_id}]商品同步第 {page_number} 页无数据，结束获取")
                    full_scan_completed = True
                    break

                valid_items, skipped_count = self._collect_valid_item_entries(items)
                unique_item_ids = list(dict.fromkeys(item_id for item_id, _ in valid_items))
                seen_item_ids.update(unique_item_ids)
                existing_map = await self._get_existing_item_map(account, unique_item_ids)
                page_matches_required_title = (
                    bool(normalized_required_title_keyword)
                    and any(
                        normalized_required_title_keyword in str(item.get("title") or "")
                        for _, item in valid_items
                    )
                )
                if page_matches_required_title:
                    matched_required_title_keyword = True
                page_all_existing = (
                    skipped_count == 0
                    and bool(unique_item_ids)
                    and len(existing_map) == len(unique_item_ids)
                )

                try:
                    saved_count, page_changed_count = await self.save_fetched_items(
                        account,
                        items,
                    )
                except Exception as exc:
                    await self.session.rollback()
                    return {"success": False, "message": f"保存商品失败: {exc}"}
                fetched_items.extend(items)
                total_saved_count += saved_count
                fetched_pages = page_number

                logger.info(
                    f"账号[{account.account_id}]商品同步第{page_number}页完成，本页{len(items)}件，"
                    f"累计抓取{len(fetched_items)}件，整页已存在={page_all_existing}，"
                    f"命中目标商品={page_matches_required_title}"
                )

                # 仅当本页全部商品已存在且无实际字段变更（如价格/标题变化）时才停止翻页；
                # 若有商品被更新（如卖家在闲鱼改价），需继续翻页以免遗漏更早商品的变更。
                if (
                    stop_when_page_all_existing
                    and page_all_existing
                    and page_changed_count == 0
                    and (
                        not normalized_required_title_keyword
                        or matched_required_title_keyword
                    )
                ):
                    logger.info(f"账号[{account.account_id}]商品同步命中整页已存在且无字段变更，停止继续获取后续页面")
                    break

                if len(items) < page_size:
                    logger.info(f"账号[{account.account_id}]商品同步第 {page_number} 页数量少于页大小，结束获取")
                    full_scan_completed = True
                    break

                page_number += 1
                await asyncio.sleep(1)

            # 在售列表拿不到已成交/已下架的商品，单独同步「已售出」分组（个人版）
            # 或「下架和售出」合并分组（鱼小铺），把本地状态刷新为已下架。
            sold_saved = await self._sync_sold_items(account, manager, page_size, myid)
            total_saved_count += sold_saved

            # 完整翻页后，本地仍在售但平台在售列表已不存在的商品（如手动下架），
            # 说明已不在售，同步标记为已下架，避免商品管理一直显示在售。
            if reconcile_missing_items and full_scan_completed and seen_item_ids:
                total_saved_count += await self._mark_missing_items_off_shelf(account, seen_item_ids)
        except Exception as exc:
            return {"success": False, "message": f"获取商品失败: {exc}"}
        finally:
            await manager.close()

        return {
            "success": True,
            "message": f"获取到 {len(fetched_items)} 个商品",
            "items": fetched_items,
            "total_count": len(fetched_items),
            "total_pages": fetched_pages,
            "page_size": page_size,
            "saved_count": total_saved_count,
        }

    async def _sync_sold_items(
        self,
        account: XYAccount,
        manager,
        page_size: int,
        myid: str | None,
    ) -> int:
        """同步已售出/已下架商品，刷新这些商品的本地在售状态。

        在售列表不会返回已成交、已下架的商品，需要单独拉取：
        - 个人版：平台只开放「已售出」分组，用 groupName='已售出' 拉取；
        - 鱼小铺：卖家平台把「下架和售出」放在同一个分组，必须用组合状态
          itemStatus="-2,-12,-3,-11,1" 拉取（单独传 1 查不到商品），否则手动
          下架的商品永远同步不到、本地状态也不会翻成已下架。
        该步骤失败只记录日志，不影响本次在售商品同步结果。

        Args:
            account: 账号对象。
            manager: 已创建的商品抓取器（个人版或鱼小铺）。
            page_size: 每页数量。
            myid: 个人版列表使用的用户ID。
        Returns:
            int: 保存成功的商品数
        """
        from common.utils.xianyu.item_info_manager import ItemInfoManager
        from common.services.publish.xianyu_seller_item_client import (
            SELLER_ITEM_STATUS_OFF_SHELF_AND_SOLD,
        )

        is_personal = isinstance(manager, ItemInfoManager)
        saved_count = 0
        max_pages = SOLD_SYNC_MAX_PAGES if is_personal else SELLER_OFF_SHELF_SYNC_MAX_PAGES
        try:
            for page_number in range(1, max_pages + 1):
                if is_personal:
                    result = await manager.get_item_list_info(
                        page_number, page_size, 0, None, myid, group_name="已售出"
                    )
                else:
                    result = await manager.get_item_list_info(
                        page_number,
                        page_size,
                        myid=myid,
                        item_status=SELLER_ITEM_STATUS_OFF_SHELF_AND_SOLD,
                    )
                if not result or not result.get("success"):
                    logger.warning(
                        f"账号[{account.account_id}]已售出/已下架商品同步第 {page_number} 页失败: "
                        f"{(result or {}).get('message') or (result or {}).get('error') or '未知原因'}"
                    )
                    break

                items = result.get("items") or []
                if not items:
                    break
                valid_items, skipped_count = self._collect_valid_item_entries(items)
                unique_item_ids = list(dict.fromkeys(item_id for item_id, _ in valid_items))
                existing_map = await self._get_existing_item_map(account, unique_item_ids)
                page_all_existing = (
                    skipped_count == 0
                    and bool(unique_item_ids)
                    and len(existing_map) == len(unique_item_ids)
                )

                saved, page_changed_count = await self.save_fetched_items(account, items)
                saved_count += saved
                logger.info(
                    f"账号[{account.account_id}]已售出/已下架商品第 {page_number} 页: "
                    f"{len(items)} 件，保存 {saved} 件，变更 {page_changed_count} 件"
                )
                # 鱼小铺合并列表按下架时间倒序：整页商品均已入库且无状态/字段变更，
                # 说明更早的下架记录此前都已同步过，无需继续翻页（个人版保持原逻辑）。
                if not is_personal and page_all_existing and page_changed_count == 0:
                    logger.info(
                        f"账号[{account.account_id}]已售出/已下架列表整页已存在且无变更，停止继续翻页"
                    )
                    break
                if len(items) < page_size:
                    break
                await asyncio.sleep(1)
        except Exception as exc:  # noqa: BLE001
            logger.warning(
                f"账号[{account.account_id}]已售出/已下架商品同步异常（不影响在售同步）: {exc}"
            )
        return saved_count

    async def _mark_missing_items_off_shelf(
        self,
        account: XYAccount,
        active_item_ids: set[str],
    ) -> int:
        """把本地仍在售、但平台在售列表中已不存在的商品标记为已下架。

        仅在完整翻页（未因 max_pages 或增量策略提前结束）后调用，避免因分页
        未拉全导致误判；个人版平台手动下架的商品不会出现在在售或已售出列表中，
        只能通过「本地存在但本次全量列表中缺失」来识别（鱼小铺可由「下架和售出」
        列表直接拿到，这里作为增量同步未拉全时的兜底）。

        Args:
            account: 账号对象。
            active_item_ids: 本次完整同步中平台返回的在售商品ID集合。
        Returns:
            int: 被标记为已下架的商品数量
        """
        rows = (
            await self.session.execute(
                select(XYCatalogItem.item_id).where(
                    XYCatalogItem.owner_id == account.owner_id,
                    XYCatalogItem.account_pk == account.id,
                    XYCatalogItem.item_status == "on_sale",
                )
            )
        ).scalars().all()
        missing_ids = [item_id for item_id in rows if item_id not in active_item_ids]
        if not missing_ids:
            return 0

        for start in range(0, len(missing_ids), 500):
            chunk = missing_ids[start:start + 500]
            await self.session.execute(
                update(XYCatalogItem)
                .where(
                    XYCatalogItem.owner_id == account.owner_id,
                    XYCatalogItem.account_pk == account.id,
                    XYCatalogItem.item_id.in_(chunk),
                )
                .values(item_status="off_shelf")
            )
        await self.session.commit()
        logger.info(
            f"账号[{account.account_id}]检测到 {len(missing_ids)} 个商品已不在平台在售列表，"
            f"已标记为已下架"
        )
        return len(missing_ids)

    async def fetch_all_items_from_accounts(
        self,
        accounts: list[XYAccount],
        page_size: int = 20,
        max_pages: int | None = None,
        reconcile_missing_items: bool = False,
    ) -> dict[str, Any]:
        """按账号列表批量抓取全部商品并汇总结果"""
        if not accounts:
            return {
                "success": False,
                "message": "当前范围内没有可获取商品的账号",
                "account_count": 0,
                "success_account_count": 0,
                "failed_account_count": 0,
                "total_count": 0,
                "saved_count": 0,
                "failed_accounts": [],
                "results": [],
            }

        account_results: list[dict[str, Any]] = []
        failed_accounts: list[str] = []
        total_count = 0
        saved_count = 0
        success_account_count = 0

        for account in accounts:
            try:
                result = await self.fetch_all_items_from_account(
                    account=account,
                    page_size=page_size,
                    max_pages=max_pages,
                    reconcile_missing_items=reconcile_missing_items,
                )
                account_success = bool(result.get("success"))
                account_total_count = int(result.get("total_count") or 0)
                account_saved_count = int(result.get("saved_count") or 0)
                account_message = str(result.get("message") or "")
            except Exception as exc:
                await self.session.rollback()
                account_success = False
                account_total_count = 0
                account_saved_count = 0
                account_message = f"获取商品失败: {exc}"

            if account_success:
                success_account_count += 1
                total_count += account_total_count
                saved_count += account_saved_count
            else:
                failed_accounts.append(f"{account.account_id}: {account_message or '获取商品失败'}")

            account_results.append(
                {
                    "cookie_id": account.account_id,
                    "success": account_success,
                    "message": account_message,
                    "total_count": account_total_count,
                    "saved_count": account_saved_count,
                }
            )

        failed_account_count = len(accounts) - success_account_count
        if success_account_count == 0:
            message = f"获取所有账号商品失败，共 {failed_account_count} 个账号执行失败"
            success = False
        elif failed_account_count == 0:
            message = f"成功获取 {success_account_count} 个账号商品，共 {total_count} 件，保存 {saved_count} 件"
            success = True
        else:
            message = f"已获取 {success_account_count} 个账号商品，共 {total_count} 件，保存 {saved_count} 件；失败 {failed_account_count} 个账号"
            success = True

        return {
            "success": success,
            "message": message,
            "account_count": len(accounts),
            "success_account_count": success_account_count,
            "failed_account_count": failed_account_count,
            "total_count": total_count,
            "saved_count": saved_count,
            "failed_accounts": failed_accounts,
            "results": account_results,
        }

    async def save_fetched_items(
        self,
        account: XYAccount,
        items: list[dict],
    ) -> tuple[int, int]:
        """保存抓取到的商品数据到本地库（逐个商品独立提交）

        返回 (保存成功的商品数, 有实际字段变更的商品数)。
        """
        valid_items, _ = self._collect_valid_item_entries(items)
        if not valid_items:
            return 0, 0

        saved_count = 0
        changed_count = 0
        for item_id, item in valid_items:
            success, has_changes = await self._save_single_item(account, item_id, item)
            if success:
                saved_count += 1
            if has_changes:
                changed_count += 1

        return saved_count, changed_count

    async def _save_single_item(
        self,
        account: XYAccount,
        item_id: str,
        item: dict,
    ) -> tuple[bool, bool]:
        """保存单个商品并独立提交（更新或新增）。

        返回 (是否保存成功, 是否有实际字段变更)；
        单个商品失败只回滚自身，不抛出异常，由调用方继续处理其余商品。
        """
        try:
            has_changes = await self._apply_single_item(account, item_id, item)
            if has_changes:
                await self.session.commit()
            return True, has_changes
        except IntegrityError:
            await self.session.rollback()
            logger.info(
                f"账号[{account.account_id}]商品 {item_id} 保存命中唯一约束，转为更新已存在记录后重试"
            )
            try:
                has_changes = await self._apply_single_item(account, item_id, item)
                if has_changes:
                    await self.session.commit()
                return True, has_changes
            except Exception as exc:
                await self.session.rollback()
                logger.warning(
                    f"账号[{account.account_id}]商品 {item_id} 重试更新仍失败，跳过该商品: {exc}"
                )
                return False, False
        except Exception as exc:
            await self.session.rollback()
            logger.warning(
                f"账号[{account.account_id}]商品 {item_id} 保存失败，跳过该商品: {exc}"
            )
            return False, False

    async def _apply_single_item(
        self,
        account: XYAccount,
        item_id: str,
        item: dict,
    ) -> bool:
        """将单个商品写入会话（更新或新增），不提交。

        每次都在当前事务内实时查询已存在记录，保证拿到的是当前事务可用的对象。
        返回 True 表示有实际变更（新增或字段值变化），False 表示无需更新。
        """
        category = str(item.get("category_id", ""))
        # 想要人数：优先取抓取时解析好的值，缺失时从标签数据兜底解析
        raw_want_count = item.get("want_count")
        if raw_want_count is None:
            raw_want_count = extract_want_count(item.get("item_label_data")) or extract_want_count(item)
        try:
            want_count = max(0, int(raw_want_count or 0))
        except (TypeError, ValueError):
            want_count = 0
        # 多规格只读属性：以卖家平台 idleItemSkuList 为准（多于一项即多规格）
        sku_list = item.get("idle_item_sku_list")
        is_multi_spec = isinstance(sku_list, list) and len(sku_list) > 1

        stmt = select(XYCatalogItem).where(
            XYCatalogItem.owner_id == account.owner_id,
            XYCatalogItem.account_pk == account.id,
            XYCatalogItem.item_id == item_id,
        )
        existing_item = (await self.session.execute(stmt)).scalars().first()

        if existing_item:
            # 防护：账号类型检测偶发漂移（鱼小铺后台 preget 间歇性返回
            # FAIL_BIZ_IDLE_USER_UNAUTHORIZED，回落个人版判定后会把鱼小铺账号误判成
            # 普通账号），此时整批商品来自个人版接口，缺少 quantity/规格明细等卖家
            # 字段，整块覆盖会把已入库鱼小铺商品的库存等清空。这里拒绝「卖家来源
            # 被非卖家来源覆盖」，本轮跳过该商品，待下一轮检测恢复后按卖家接口自愈。
            if str(item.get("source") or "") != "seller":
                existing_metadata = existing_item.metadata_json or {}
                existing_detail_raw = existing_metadata.get("detail")
                existing_source = ""
                if isinstance(existing_detail_raw, str) and existing_detail_raw:
                    try:
                        existing_source = str(json.loads(existing_detail_raw).get("source") or "")
                    except (ValueError, TypeError):
                        existing_source = ""
                # is_multi_spec 开关只可能由卖家接口的 SKU 明细置 True，个人版数据不带
                # idle_item_sku_list，故它也是「本行商品来自卖家接口」的可靠判据，
                # 兜住 detail 里尚未落 source 字段的历史行
                if existing_source == "seller" or existing_metadata.get("is_multi_spec") is True:
                    logger.warning(
                        f"账号[{account.account_id}]商品 {item_id} 本轮数据来自个人版接口，"
                        "跳过对已入库鱼小铺商品的覆盖（账号类型检测疑似漂移）"
                    )
                    return False
            new_title = item.get("title", "")
            new_price = item.get("price_text", "")
            changed = False
            if existing_item.title != new_title:
                existing_item.title = new_title
                changed = True
            if existing_item.price != new_price:
                existing_item.price = new_price
                changed = True
            # 想要人数：平台未提供（解析为 0）时保留本地非零值，避免整批被清成 0；
            # 历史数据未落库时从整块商品数据兜底解析，避免展示为 0
            if want_count == 0 and existing_item.want_count:
                want_count = existing_item.want_count
            if existing_item.want_count != want_count:
                existing_item.want_count = want_count
                changed = True
            metadata_json = existing_item.metadata_json or {}
            if metadata_json.get("category") != category:
                metadata_json["category"] = category
                existing_item.metadata_json = metadata_json
                flag_modified(existing_item, "metadata_json")
                changed = True

            # 刷新整块 detail：让库存、上架时间、状态等随每次同步更新，而非停留在首次抓取值
            new_detail = json.dumps(item, ensure_ascii=False)
            if metadata_json.get("detail") != new_detail:
                metadata_json["detail"] = new_detail
                existing_item.metadata_json = metadata_json
                flag_modified(existing_item, "metadata_json")
                changed = True
            # 多规格是只读属性，以卖家接口 SKU 明细为准（含单规格商品的空列表，
            # 可把历史手动开启的残留值纠正回来）；个人版接口不带 SKU 明细，保持原值
            if str(item.get("source") or "") == "seller" and isinstance(sku_list, list):
                if bool(metadata_json.get("is_multi_spec")) != is_multi_spec:
                    metadata_json["is_multi_spec"] = is_multi_spec
                    existing_item.metadata_json = metadata_json
                    flag_modified(existing_item, "metadata_json")
                    changed = True
            # 按平台返回的 itemStatus 刷新在售状态：在售列表为 0，
            # 已售出列表为 1，统一落到本地 on_sale/off_shelf。
            platform_status = resolve_local_item_status(item)
            if existing_item.item_status != platform_status:
                existing_item.item_status = platform_status
                changed = True
            return changed

        new_metadata = {
            "description": "",
            "category": category,
            "detail": json.dumps(item, ensure_ascii=False),
        }
        # 新增时同步写入只读的多规格标记（多规格商品 idleItemSkuList 多于一项）
        if is_multi_spec:
            new_metadata["is_multi_spec"] = True
        new_item = XYCatalogItem(
            owner_id=account.owner_id,
            account_pk=account.id,
            item_id=item_id,
            title=item.get("title", ""),
            price=item.get("price_text", ""),
            want_count=want_count,
            is_polished=False,
            item_status=resolve_local_item_status(item),
            metadata_json=new_metadata,
            created_at=datetime.now(timezone.utc),
        )
        self.session.add(new_item)
        return True

    @staticmethod
    def _normalize_price_yuan(value: Any) -> Decimal:
        """把「元」金额规整为最多两位小数的 Decimal（四舍五入），非法输入抛 ValueError。"""
        try:
            return Decimal(str(value)).quantize(
                Decimal("0.01"), rounding=ROUND_HALF_UP
            )
        except (InvalidOperation, TypeError, ValueError):
            raise ValueError("价格格式不正确")

    @staticmethod
    def _price_to_num(price_yuan: Decimal):
        """把「元」Decimal 转为 JSON 数字：整数金额用 int，含小数用 float。

        卖家平台改价接口 price 字段单位为元；抓包中整数金额提交为整型（如 111111），
        故整数金额发 int、带小数金额发 float，尽量与平台请求保持一致。
        """
        if price_yuan == price_yuan.to_integral_value():
            return int(price_yuan)
        return float(price_yuan)

    async def update_item_price(
        self,
        account: XYAccount,
        item_id: str,
        single: dict | None = None,
        skus: list[dict] | None = None,
    ) -> dict:
        """商品改价（价格与库存一并提交），鱼小铺与普通账号均支持。

        Args:
            account: 账号对象。
            item_id: 商品ID。
            single: 单规格 {"price": 元, "quantity": int}。
            skus: 多规格 [{"sku_id": str, "price": 元, "quantity": int}, ...]。
        Returns:
            dict: {success, message}
        """
        from common.services.items.item_reshelf_service import update_personal_item_price
        from common.services.publish.xianyu_seller_item_client import update_seller_item_price

        # 鱼小铺走卖家平台改价接口；普通账号走个人版编辑接口
        is_fish_shop = await self._detect_is_fish_shop(account)

        try:
            single_payload = None
            sku_payload = None
            # 卖家平台改价接口 price 字段单位为「元」（平台内部再 ×100 存为分），上限 99999999.99 元
            max_price_yuan = Decimal("99999999.99")
            if single is not None:
                price_yuan = self._normalize_price_yuan(single.get("price"))
                quantity = int(single.get("quantity"))
                if price_yuan <= 0 or quantity < 0:
                    return {"success": False, "message": "价格需大于0、库存不能为负数"}
                if price_yuan > max_price_yuan:
                    return {"success": False, "message": "价格不能超过99999999.99元"}
                single_payload = {"price": self._price_to_num(price_yuan), "quantity": quantity}
            elif skus:
                sku_payload = []
                for sku in skus:
                    sku_id = str(sku.get("sku_id") or "").strip()
                    price_yuan = self._normalize_price_yuan(sku.get("price"))
                    quantity = int(sku.get("quantity"))
                    if not sku_id or price_yuan <= 0 or quantity < 0:
                        return {
                            "success": False,
                            "message": "每个规格需填写规格ID、价格大于0、库存不能为负数",
                        }
                    if price_yuan > max_price_yuan:
                        return {"success": False, "message": "规格价格不能超过99999999.99元"}
                    sku_payload.append(
                        {"sku_id": sku_id, "price": self._price_to_num(price_yuan), "quantity": quantity}
                    )
            else:
                return {"success": False, "message": "缺少改价参数"}
        except (TypeError, ValueError):
            return {"success": False, "message": "价格或库存格式不正确"}

        if is_fish_shop:
            result = await update_seller_item_price(
                account_id=account.account_id,
                cookie=account.cookie,
                item_id=item_id,
                single=single_payload,
                sku_list=sku_payload,
                owner_id=account.owner_id,
            )
        else:
            result = await update_personal_item_price(
                account_id=account.account_id,
                cookies_str=account.cookie,
                item_id=item_id,
                single=single_payload,
                sku_list=sku_payload,
                owner_id=account.owner_id,
            )
        if not result.get("success"):
            return result

        # 远程改价成功后同步更新本地价格/库存，界面立即反映（真实数据，非模拟）
        await self._apply_local_price_change(account, item_id, single_payload, sku_payload)
        return {"success": True, "message": "改价成功"}

    async def _apply_local_price_change(
        self,
        account: XYAccount,
        item_id: str,
        single_payload: dict | None,
        sku_payload: list[dict] | None,
    ) -> None:
        """远程改价成功后，把新价格/库存回写本地商品记录（含 detail 内规格明细）。"""
        stmt = select(XYCatalogItem).where(
            XYCatalogItem.owner_id == account.owner_id,
            XYCatalogItem.account_pk == account.id,
            XYCatalogItem.item_id == item_id,
        )
        item = (await self.session.execute(stmt)).scalars().first()
        if not item:
            return

        metadata = item.metadata_json or {}
        detail: dict = {}
        detail_raw = metadata.get("detail")
        if isinstance(detail_raw, str) and detail_raw:
            try:
                parsed = json.loads(detail_raw)
                detail = parsed if isinstance(parsed, dict) else {}
            except (ValueError, TypeError):
                detail = {}

        if single_payload:
            yuan = f"{float(single_payload['price']):.2f}"
            item.price = yuan
            detail["price"] = yuan
            detail["price_text"] = yuan
            detail["reservePrice"] = yuan
            detail["quantity"] = single_payload["quantity"]
        else:
            sku_map = {s["sku_id"]: s for s in (sku_payload or [])}
            total_qty = 0
            prices: list[float] = []
            for sku in detail.get("idle_item_sku_list") or []:
                sid = str(sku.get("sku_id") or "")
                if sid in sku_map:
                    sku["price"] = f"{float(sku_map[sid]['price']):.2f}"
                    sku["quantity"] = sku_map[sid]["quantity"]
                try:
                    total_qty += int(sku.get("quantity") or 0)
                except (TypeError, ValueError):
                    pass
                try:
                    prices.append(float(sku.get("price") or 0))
                except (TypeError, ValueError):
                    pass
            if prices:
                lo, hi = min(prices), max(prices)
                price_str = f"{lo:.2f}" if lo == hi else f"{lo:.2f}~{hi:.2f}"
                item.price = price_str
                detail["reservePrice"] = price_str
                detail["price"] = price_str
                detail["price_text"] = price_str
            detail["quantity"] = total_qty

        metadata["detail"] = json.dumps(detail, ensure_ascii=False)
        item.metadata_json = metadata
        flag_modified(item, "metadata_json")
        await self.session.commit()

    async def _get_default_reply_status_batch(self, items_data: list) -> Dict[tuple, dict]:
        """批量获取商品默认回复状态
        
        Args:
            items_data: [(item, account_id), ...] 商品数据列表
            
        Returns:
            {(account_id, item_id): {'enabled': bool, 'has_config': bool}, ...}
        """
        if not items_data:
            return {}
        
        # 收集所有需要查询的 (account_id, item_id) 组合
        item_keys = [(acct_id, item.item_id) for item, acct_id in items_data]
        account_ids = list(set(acct_id for acct_id, _ in item_keys))
        item_ids = list(set(item_id for _, item_id in item_keys))
        
        # 查询所有相关的默认回复配置
        stmt = select(DefaultReply).where(
            DefaultReply.account_id.in_(account_ids),
            DefaultReply.item_id.in_(item_ids)
        )
        result = await self.session.execute(stmt)
        replies = result.scalars().all()
        
        # 构建映射
        reply_map = {}
        for reply in replies:
            key = (reply.account_id, reply.item_id)
            reply_map[key] = {
                'enabled': reply.enabled,
                'has_config': True
            }
        
        return reply_map

    async def _get_card_status_batch(self, items_data: list) -> Set[str]:
        """批量获取商品卡券配置状态（通过关联表查询，不区分用户）
        
        Args:
            items_data: [(item, account_id), ...] 商品数据列表
            
        Returns:
            {item_id, ...} 已配置卡券的商品ID集合
        """
        if not items_data:
            return set()
        
        # 收集所有需要查询的 item_id
        item_ids = list(set(item.item_id for item, _ in items_data))
        
        from common.services.cards.card_matcher import CardMatcher
        matcher = CardMatcher(self.session)
        
        # 按 item_id 查询卡券状态（不区分用户，与发货配置弹窗逻辑一致）
        status_map = await matcher.get_items_with_card_status(item_ids)
        configured_items: Set[str] = set()
        for item_id, has_card in status_map.items():
            if has_card:
                configured_items.add(item_id)
        
        return configured_items

    async def _get_auto_relist_status_batch(self, items_data: list) -> Dict[tuple, dict]:
        """批量获取商品自动上架规则状态。

        Args:
            items_data: [(item, account_id), ...] 商品数据列表
        Returns:
            {(account_id, item_id): {enabled, status, status_text, delay_seconds, ...}, ...}
        """
        if not items_data:
            return {}

        from common.services.items.item_auto_relist_status import ITEM_AUTO_RELIST_STATUS_TEXT

        item_keys = [(acct_id, item.item_id) for item, acct_id in items_data]
        account_ids = list({acct_id for acct_id, _ in item_keys if acct_id})
        item_ids = list({item_id for _, item_id in item_keys})
        if not account_ids or not item_ids:
            return {}

        rows = (
            await self.session.execute(
                select(ItemAutoRelistRule).where(
                    ItemAutoRelistRule.account_id.in_(account_ids),
                    ItemAutoRelistRule.item_id.in_(item_ids),
                )
            )
        ).scalars().all()

        result: Dict[tuple, dict] = {}
        for rule in rows:
            status = rule.status or "disabled"
            result[(rule.account_id, rule.item_id)] = {
                "enabled": bool(rule.enabled),
                "status": status,
                "status_text": ITEM_AUTO_RELIST_STATUS_TEXT.get(status, status),
                "delay_seconds": int(rule.delay_seconds or 60),
                "last_order_no": rule.last_order_no,
                "last_relisted_at": rule.last_relisted_at,
                "last_error": rule.last_error,
            }
        return result

    async def get_item(self, owner_id: int | None, account_id: str, item_id: str) -> dict | None:
        stmt = (
            select(XYCatalogItem)
            .join(XYAccount, XYCatalogItem.account_pk == XYAccount.id)
            .where(
                XYAccount.account_id == account_id,
                XYCatalogItem.item_id == item_id,
            )
        )
        # 管理员 owner_id 为 None，不限制所有者
        if owner_id is not None:
            stmt = stmt.where(XYCatalogItem.owner_id == owner_id)
        result = await self.session.execute(stmt)
        item = result.scalars().first()
        if not item:
            return None
        return self._serialize_item(item, account_id)

    async def update_item_ai_settings(
        self,
        account: XYAccount,
        item_id: str,
        *,
        ai_prompt: str,
        ai_reply_enabled: bool,
        voucher_config_id: int | None,
        faq_ids: list[int] | None = None,
    ) -> bool:
        """商品 AI 设置组合写入（ai_prompt / ai_reply_enabled / voucher_config_id / FAQ 关联同一事务提交）。

        - 商品按 owner_id + account_pk + item_id 定位（与 update_item 一致），不存在返回 False
        - voucher_config_id 作用于同一 owner 下同一 item_id 的所有目录行，避免多行残留不一致
        - faq_ids 为 None 时不修改 FAQ 关联；列表（含空列表）按「全量替换」写入
          xy_faq_items（owner_id=商品所属 owner，item_id），多个商品可共享同一 FAQ
        - 任一写入失败整体回滚，不留下「提示词已改但绑定未生效」的半更新状态
        """
        stmt = (
            select(XYCatalogItem)
            .where(
                XYCatalogItem.owner_id == account.owner_id,
                XYCatalogItem.account_pk == account.id,
                XYCatalogItem.item_id == item_id,
            )
        )
        result = await self.session.execute(stmt)
        item = result.scalars().first()
        if not item:
            return False
        try:
            item.ai_prompt = ai_prompt
            item.ai_reply_enabled = ai_reply_enabled
            await self.session.flush()
            await self.session.execute(
                update(XYCatalogItem)
                .where(
                    XYCatalogItem.owner_id == account.owner_id,
                    XYCatalogItem.item_id == item_id,
                )
                .values(voucher_config_id=voucher_config_id)
            )
            if faq_ids is not None:
                await self.session.execute(
                    delete(VoucherFaqItem).where(
                        VoucherFaqItem.owner_id == account.owner_id,
                        VoucherFaqItem.item_id == item_id,
                    )
                )
                seen: set[int] = set()
                for faq_id in faq_ids:
                    normalized = int(faq_id)
                    if normalized in seen:
                        continue
                    seen.add(normalized)
                    self.session.add(
                        VoucherFaqItem(
                            owner_id=account.owner_id,
                            item_id=item_id,
                            faq_id=normalized,
                        )
                    )
            await self.session.commit()
        except Exception:
            await self.session.rollback()
            raise
        return True

    async def bind_voucher_config(
        self, account: XYAccount, item_id: str, voucher_config_id: int | None
    ) -> bool:
        """绑定/解绑商品到团购券配置（兼容保留的内部方法，新代码请使用 update_item_ai_settings）。

        该列不走通用 update_item 白名单，只能经受控入口（ai-prompt 归属校验后）写入。
        绑定/解绑作用于同一 owner 下同一 item_id 的所有目录行，避免多行残留不一致的
        配置导致 AI 引擎解析结果漂移。

        Args:
            account: 已校验归属的账号
            item_id: 闲鱼商品ID
            voucher_config_id: 团购券配置ID；None 表示解除绑定

        Returns:
            True 表示命中并更新了该 owner 下的商品目录行。
        """
        exists_stmt = (
            select(XYCatalogItem.id)
            .where(
                XYCatalogItem.owner_id == account.owner_id,
                XYCatalogItem.item_id == item_id,
            )
            .limit(1)
        )
        if (await self.session.execute(exists_stmt)).scalar_one_or_none() is None:
            return False
        # 不依赖 rowcount 判断成功：同值重复保存时 MySQL 受影响行数可能为 0
        await self.session.execute(
            update(XYCatalogItem)
            .where(
                XYCatalogItem.owner_id == account.owner_id,
                XYCatalogItem.item_id == item_id,
            )
            .values(voucher_config_id=voucher_config_id)
        )
        await self.session.commit()
        return True

    async def update_item(self, account: XYAccount, item_id: str, data: dict) -> bool:
        """更新商品信息"""
        from sqlalchemy.orm.attributes import flag_modified
        from loguru import logger
        
        logger.info(f"ItemService.update_item: item_id={item_id}, data={data}")
        
        stmt = (
            select(XYCatalogItem)
            .where(
                XYCatalogItem.owner_id == account.owner_id,
                XYCatalogItem.account_pk == account.id,
                XYCatalogItem.item_id == item_id,
            )
        )
        result = await self.session.execute(stmt)
        item = result.scalars().first()
        if not item:
            logger.warning(f"商品不存在: item_id={item_id}")
            return False
        
        logger.info(f"找到商品: id={item.id}, title={item.title}, metadata={item.metadata_json}")
        
        # 字段名映射（前端使用item_前缀，数据库metadata中不使用前缀）
        field_mapping = {
            'item_detail': 'detail',
            'item_description': 'description',
            'item_category': 'category',
            'item_title': 'title',
            'item_price': 'price',
        }
        
        # 更新字段
        metadata_modified = False
        for key, value in data.items():
            # 检查是否是直接字段（title, price, ai_prompt等）
            if key in ['title', 'price', 'ai_prompt', 'ai_reply_enabled'] and hasattr(item, key):
                logger.info(f"更新字段 {key}: {getattr(item, key)} -> {value}")
                setattr(item, key, value)
            # 成本价只存本地商品表，不提交到闲鱼平台；非法值按 0 处理，避免旧数据报错
            elif key == 'cost_price':
                try:
                    cost = Decimal(str(value)).quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)
                except (InvalidOperation, TypeError, ValueError):
                    logger.warning(f"成本价格式非法，已按 0 处理: {value!r}")
                    cost = Decimal("0.00")
                if cost < 0:
                    cost = Decimal("0.00")
                logger.info(f"更新成本价: {getattr(item, 'cost_price')} -> {cost}")
                item.cost_price = cost
            # 检查是否需要映射到metadata
            elif key in field_mapping:
                mapped_key = field_mapping[key]
                if item.metadata_json is None:
                    item.metadata_json = {}
                logger.info(f"更新metadata字段 {key} -> {mapped_key}: {item.metadata_json.get(mapped_key)} -> {value}")
                item.metadata_json[mapped_key] = value
                metadata_modified = True
            # is_multi_spec 是平台 SKU 明细派生出的只读属性，只由商品同步写入，
            # 不接受通用更新接口手动修改，避免与平台实际规格数据不一致
            elif key == 'is_multi_spec':
                logger.info(f"忽略只读字段 is_multi_spec 的更新请求: {value}")
            # voucher_config_id 只能在 AI 设置接口完成归属校验后经 bind_voucher_config 写入，
            # 通用更新入口直接忽略，避免绕过校验或落入 metadata 造成困惑
            elif key == 'voucher_config_id':
                logger.info(f"忽略受控字段 voucher_config_id 的通用更新请求: {value}")
            # 其他字段直接存储到metadata（metadata为空时先初始化，避免首次设置被静默丢弃）
            else:
                if item.metadata_json is None:
                    item.metadata_json = {}
                logger.info(f"更新metadata字段 {key}: {item.metadata_json.get(key)} -> {value}")
                item.metadata_json[key] = value
                metadata_modified = True
        
        # 标记metadata_json已修改（SQLAlchemy不会自动检测JSON字段的变化）
        if metadata_modified:
            logger.info("标记metadata_json已修改")
            flag_modified(item, 'metadata_json')
        
        await self.session.commit()
        logger.info(f"商品更新已提交: item_id={item_id}")
        return True

    async def delete_item(self, account: XYAccount, item_id: str) -> bool:
        """删除商品（同时删除关联表记录）。

        当同一 owner_id + item_id 已无剩余商品目录行时，在同一事务内清理该商品绑定的
        FAQ 关联（xy_faq_items）；若还有其他目录行（同 owner 多账号）则保留。
        """
        from loguru import logger
        from common.services.cards.card_matcher import CardMatcher
        
        stmt = (
            select(XYCatalogItem)
            .where(
                XYCatalogItem.owner_id == account.owner_id,
                XYCatalogItem.account_pk == account.id,
                XYCatalogItem.item_id == item_id,
            )
        )
        result = await self.session.execute(stmt)
        item = result.scalars().first()
        if not item:
            return False
        
        # 级联删除关联表记录
        matcher = CardMatcher(self.session)
        rel_count = await matcher.delete_relations_by_item_id(item_id)
        if rel_count > 0:
            logger.info(f"删除商品 {item_id} 的 {rel_count} 条卡券关联记录")
        
        await self.session.delete(item)
        # flush 后再统计同 owner 同 item 的剩余目录行：仅最后一行删除时才清理 FAQ 关联
        await self.session.flush()
        remaining = (
            await self.session.execute(
                select(XYCatalogItem.id)
                .where(
                    XYCatalogItem.owner_id == account.owner_id,
                    XYCatalogItem.item_id == item_id,
                )
                .limit(1)
            )
        ).scalar_one_or_none()
        if remaining is None:
            await self.session.execute(
                delete(VoucherFaqItem).where(
                    VoucherFaqItem.owner_id == account.owner_id,
                    VoucherFaqItem.item_id == item_id,
                )
            )
        await self.session.commit()
        return True

    async def delete_item_smart(
        self, owner_id: int | None, item_id: str, account: XYAccount | None = None
    ) -> str:
        """统一删除商品，兼容账号已被删除的孤儿商品。

        删除规则（与前端约定一致）：
        - 传入 account（调用方已校验账号归属）：按 (owner_id, account.id, item_id) 精确删除；
        - 未传 account：在 owner 范围内按 item_id 定位商品，
            * 若其所属账号仍存在 → 返回 'account_required'，要求调用方指定账号后再删；
            * 若所属账号已不存在（孤儿商品）→ 直接按 item_id 删除并清理卡券关联。

        Args:
            owner_id: 用户ID（管理员场景可为 None，表示不限制归属）
            item_id: 商品ID
            account: 已校验的账号对象（可选）

        Returns:
            'ok'：删除成功；'not_found'：商品不存在；'account_required'：商品所属账号仍存在，需指定账号
        """
        # CardMatcher 采用局部导入，避免与 card_matcher 模块产生循环依赖（与 delete_item 保持一致）
        from common.services.cards.card_matcher import CardMatcher

        # 情况一：调用方已指定并校验账号 → 复用原有按账号删除逻辑
        if account is not None:
            ok = await self.delete_item(account, item_id)
            return "ok" if ok else "not_found"

        # 情况二：未指定账号 → 按 owner + item_id 定位商品记录
        stmt = select(XYCatalogItem).where(XYCatalogItem.item_id == item_id)
        if owner_id is not None:
            stmt = stmt.where(XYCatalogItem.owner_id == owner_id)
        items = (await self.session.execute(stmt)).scalars().all()
        if not items:
            return "not_found"

        # 校验这些商品所属账号是否仍然存在
        account_pks = {it.account_pk for it in items}
        existing_rows = await self.session.execute(
            select(XYAccount.id).where(XYAccount.id.in_(account_pks))
        )
        existing_pks = {row[0] for row in existing_rows.all()}
        if existing_pks:
            # 商品所属账号仍存在 → 不允许脱离账号删除，要求指定账号
            return "account_required"

        # 全部为孤儿商品（账号已删除）→ 按 item_id 删除，并清理卡券关联
        matcher = CardMatcher(self.session)
        rel_count = await matcher.delete_relations_by_item_id(item_id)
        if rel_count > 0:
            logger.info(f"删除孤儿商品 {item_id} 的 {rel_count} 条卡券关联记录")
        affected_owner_items = {(it.owner_id, it.item_id) for it in items}
        for it in items:
            await self.session.delete(it)
        await self.session.flush()
        # 对涉及的每个 (owner_id, item_id)：无剩余目录行时清理 FAQ 关联
        for owner_id, owner_item_id in affected_owner_items:
            remaining = (
                await self.session.execute(
                    select(XYCatalogItem.id)
                    .where(
                        XYCatalogItem.owner_id == owner_id,
                        XYCatalogItem.item_id == owner_item_id,
                    )
                    .limit(1)
                )
            ).scalar_one_or_none()
            if remaining is None:
                await self.session.execute(
                    delete(VoucherFaqItem).where(
                        VoucherFaqItem.owner_id == owner_id,
                        VoucherFaqItem.item_id == owner_item_id,
                    )
                )
        await self.session.commit()
        logger.info(f"已删除孤儿商品 {item_id}（所属账号已不存在），共 {len(items)} 条记录")
        return "ok"

    async def delete_many(self, account: XYAccount, item_ids: list[str]) -> int:
        deleted = 0
        for item_id in item_ids:
            success = await self.delete_item(account, item_id)
            if success:
                deleted += 1
        return deleted

    async def delete_local_items(
        self, account: XYAccount, item_ids: list[str]
    ) -> dict:
        """按账号批量删除本地商品记录（含卡券关联），逐个提交、互不影响。

        用于「删除闲鱼商品」在平台删除成功后同步清理本地库，保持本地与平台一致。
        单个商品删除失败只回滚自身并记录日志，不影响其余商品的删除。

        Args:
            account: 已校验归属的账号对象。
            item_ids: 需要删除的商品ID列表（应为平台删除成功的商品）。
        Returns:
            dict: {"deleted": [...成功删除的item_id], "failed": [...删除失败的item_id]}
        """
        deleted: list[str] = []
        failed: list[str] = []
        for raw_item_id in item_ids or []:
            item_id = str(raw_item_id or "").strip()
            if not item_id:
                continue
            try:
                if await self.delete_item(account, item_id):
                    deleted.append(item_id)
            except Exception as exc:
                await self.session.rollback()
                failed.append(item_id)
                logger.error(
                    f"平台删除成功后清理本地商品 {item_id} 失败: "
                    f"{type(exc).__name__}: {exc}"
                )
        return {"deleted": deleted, "failed": failed}

    def _serialize_item(self, item: XYCatalogItem, account_id: str, default_reply_info: dict | None = None, has_card: bool = False, auto_relist_info: dict | None = None) -> dict:
        metadata = item.metadata_json or {}
        # 从 detail(整块商品JSON) 解析鱼小铺特有字段供界面展示；普通账号无此字段时返回空
        detail_raw = metadata.get("detail")
        detail_obj: dict = {}
        if isinstance(detail_raw, str) and detail_raw:
            try:
                parsed = json.loads(detail_raw)
                if isinstance(parsed, dict):
                    detail_obj = parsed
            except (ValueError, TypeError):
                detail_obj = {}
        # 状态文案：只有平台确认已售出（itemStatus=1）才显示「已售出」，
        # 避免直接透出详情里的旧文案（如「在卖」）与本地状态矛盾。
        platform_item_status = str(detail_obj.get("item_status", "")).strip()
        local_item_status = item.item_status or "on_sale"
        status_desc = "已售出" if local_item_status == "off_shelf" and platform_item_status == "1" else ""
        return {
            "id": item.id,
            "cookie_id": account_id,
            "item_id": item.item_id,
            "title": item.title,
            "item_title": item.title,
            "item_description": metadata.get("description"),
            "item_detail": detail_raw,
            "item_category": metadata.get("category"),
            "item_price": item.price,
            "cost_price": format(item.cost_price or Decimal("0"), ".2f"),
            # 想要人数：历史数据未落库时从整块商品数据兜底解析，避免展示为 0
            "want_count": item.want_count or extract_want_count(detail_obj),
            # 鱼小铺特有：库存、上架时间、商品状态（普通账号为空，前端显示 -）
            "item_quantity": detail_obj.get("quantity", ""),
            "item_shelf_time": detail_obj.get("gmt_shelf", ""),
            "item_status_desc": status_desc,
            # 多规格明细：供前端「规格数」列与规格详情弹窗展示
            "item_sku_list": detail_obj.get("idle_item_sku_list") or [],
            "item_sku_count": len(detail_obj.get("idle_item_sku_list") or []),
            # 是否鱼小铺商品：仅鱼小铺商品可改价
            "is_seller_item": detail_obj.get("source") == "seller",
            "ai_prompt": item.ai_prompt or "",
            "has_ai_prompt": bool(item.ai_prompt),
            "ai_reply_enabled": bool(item.ai_reply_enabled),
            "voucher_config_id": item.voucher_config_id,
            # 商品消息通知开关：关闭后该商品的新消息不再推送外部通知
            "message_notify_enabled": item.message_notify_enabled is not False,
            # 返利链接商品：直拍（已拍下待付款）也触发默认回复
            "is_rebate_link": bool(item.is_rebate_link),
            # 本地在售状态：on_sale-在售，off_shelf-已下架
            "item_status": item.item_status or "on_sale",
            "is_polished": item.is_polished or False,
            "is_multi_spec": metadata.get("is_multi_spec", False),
            "multi_quantity_delivery": metadata.get("multi_quantity_delivery", False),
            # 商品级自动发货模式：""=不自动发货，取值见 ITEM_DELIVERY_MODES
            "auto_delivery_mode": metadata.get("auto_delivery_mode", "") or "",
            "default_reply_enabled": default_reply_info.get("enabled", False) if default_reply_info else False,
            "has_default_reply": default_reply_info.get("has_config", False) if default_reply_info else False,
            "has_card": has_card,
            # 商品自动上架：成交并确认下架后自动恢复在售
            "auto_relist_enabled": bool(auto_relist_info.get("enabled")) if auto_relist_info else False,
            "auto_relist_status": (auto_relist_info or {}).get("status", "disabled"),
            "auto_relist_status_text": (auto_relist_info or {}).get("status_text", "未开启"),
            "auto_relist_delay_seconds": (auto_relist_info or {}).get("delay_seconds", 60),
            "auto_relist_last_relisted_at": self._format_dt((auto_relist_info or {}).get("last_relisted_at")),
            "auto_relist_last_error": (auto_relist_info or {}).get("last_error"),
            "created_at": self._format_dt(item.created_at, assume_utc=True),
            "updated_at": self._format_dt(item.updated_at),
        }

    @staticmethod
    def _format_dt(value: datetime | str | None, assume_utc: bool = False) -> str | None:
        """格式化时间字段。

        SQLite/MySQL 的 DateTime 不保存时区，创建时间写入的是 UTC，
        读出来是 naive datetime；这里补上 UTC 时区，前端 new Date() 才会
        按浏览器本地时区正确换算，而不是把 UTC 钟点直接当成本地时间展示。
        """
        if isinstance(value, datetime):
            if assume_utc and value.tzinfo is None:
                value = value.replace(tzinfo=timezone.utc)
            return value.isoformat()
        if isinstance(value, str):
            return value
        return None
