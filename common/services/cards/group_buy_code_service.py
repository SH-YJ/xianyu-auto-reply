"""团购券码服务（backend-web 与 websocket 共用）

只负责数据库读写；二维码图片渲染见 :mod:`common.utils.xianyu.group_buy_ticket`，
发送二维码依赖各服务自己的 IM 客户端，由调用方编排。
"""
from __future__ import annotations

import re
from datetime import datetime, timedelta
from typing import Any, Dict, List, Optional

from loguru import logger
from sqlalchemy import func, or_, select, update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from common.models.group_buy_code import GroupBuyCode
from common.utils.temporal.time_utils import safe_isoformat

STATUS_AVAILABLE = "available"
STATUS_SENDING = "sending"
STATUS_DELIVERED = "delivered"
# 退款待审核：券码已核销绑定订单后，订单发生退款（买家申请退款/退款中）时打此标记
STATUS_REFUND_PENDING = "refund_pending"
# 已作废：退款待审核券码人工审核不通过（同意退款/券已泄露使用）后的终态，保留发放记录可追溯
STATUS_VOIDED = "voided"
# 已导出：券码票夹图被人工下载/复制后的标记，不再参与自动发货与手动发码
STATUS_EXPORTED = "exported"

# 导入单次上限，避免一次提交过大
MAX_IMPORT_CODES = 1000
# 券码平台名称最大长度（与模型 VARCHAR(32) 一致）
MAX_PLATFORM_LENGTH = 32
# 支持的券码平台简写（导入时必填且必须是其中之一）
SUPPORTED_PLATFORMS = ("mt", "dp", "dy")
# 二维码内容最大长度（与模型 VARCHAR(1024) 一致）
MAX_QR_CONTENT_LENGTH = 1024
# 发放中状态超过该时长视为异常（进程中断），后续请求自动回滚为可用
STALE_SENDING_MINUTES = 10


def normalize_platform_name(value: Optional[str]) -> Optional[str]:
    """规范化平台简写（mt/dp/dy）：去首尾空白，空串转 None，超长抛 ValueError"""
    text = (value or "").strip()
    if not text:
        return None
    if len(text) > MAX_PLATFORM_LENGTH:
        raise ValueError(f"券码平台名称不能超过 {MAX_PLATFORM_LENGTH} 个字符")
    return text


def _parse_import_lines(lines: List[str]) -> List[Dict[str, str]]:
    """解析导入文本为 [{code, qr_content}] 列表

    分隔优先级（保证 URL 内自带逗号时不被误切）：
    1. 含 Tab：第 1 列为券码，第 2 列为二维码内容（Excel 两列直接复制）；
    2. 以「券码 + 空白 + http(s)://…」开头：第一词为券码、紧跟的 URL 整体为二维码内容（URL 内逗号/分号不拆）；
    3. 含中英文逗号/分号：2 段视为「券码,二维码内容」；3 段及以上且不含 http(s) 时视为一行多个独立券码；
       含 http(s) 但未被第 2 条命中的，第 1 段为券码、其余按英文逗号拼回；
    4. 其余按空白拆分：第 1 个词为券码，第 2 个词（若有）为二维码内容；单个词则二维码内容留空。
    """
    result: List[Dict[str, str]] = []
    for raw in lines:
        line = (raw or "").strip()
        if not line:
            continue
        if "\t" in line:
            cols = [c.strip() for c in line.split("\t") if c.strip()]
            result.append({
                "code": cols[0] if cols else "",
                "qr_content": cols[1] if len(cols) > 1 else "",
            })
            continue

        space_url_match = re.match(r"^(\S+)\s+(https?://\S+)$", line, re.I)
        if space_url_match:
            result.append({"code": space_url_match.group(1), "qr_content": space_url_match.group(2)})
            continue

        if re.search(r"[,，;；]", line):
            parts = [p.strip() for p in re.split(r"[,，;；]+", line) if p.strip()]
            has_url = bool(re.search(r"https?://", line, re.I))
            if len(parts) == 2 or (has_url and len(parts) >= 2):
                qr_content = ",".join(parts[1:]) if has_url else parts[1]
                result.append({"code": parts[0], "qr_content": qr_content})
            else:
                for part in parts:
                    result.append({"code": part, "qr_content": ""})
            continue

        words = line.split()
        result.append({"code": words[0], "qr_content": words[1] if len(words) > 1 else ""})
    return result


class GroupBuyCodeService:
    """团购券码服务类"""

    def __init__(self, session: AsyncSession):
        self.session = session

    @staticmethod
    def _to_dict(code: GroupBuyCode) -> Dict[str, Any]:
        return {
            "id": code.id,
            "owner_id": code.owner_id,
            "account_id": code.account_id,
            "item_id": code.item_id,
            "item_title": code.item_title or "",
            "spec_name": code.spec_name or "",
            "spec_value": code.spec_value or "",
            "code": code.code,
            "platform": code.platform or "",
            "qr_content": code.qr_content or "",
            "status": code.status,
            "remark": code.remark or "",
            "order_no": code.order_no or "",
            "buyer_id": code.buyer_id or "",
            "image_url": code.image_url or "",
            "delivered_at": safe_isoformat(code.delivered_at),
            "created_at": safe_isoformat(code.created_at),
            "updated_at": safe_isoformat(code.updated_at),
        }

    async def get_paginated(
        self,
        owner_id: Optional[int],
        page: int = 1,
        page_size: int = 20,
        account_id: str = "",
        item_id: str = "",
        status: str = "",
        search: str = "",
        spec_name: str = "",
        spec_value: str = "",
        unspec_only: bool = False,
        platform: str = "",
    ) -> Dict[str, Any]:
        """分页查询券码列表，owner_id 为 None 表示管理员查看全部

        规格过滤：unspec_only=True 只取无规格券码；否则按 spec_name/spec_value 成对过滤
        platform：非空时按平台精确过滤
        """
        conditions = []
        if owner_id is not None:
            conditions.append(GroupBuyCode.owner_id == owner_id)
        if account_id:
            conditions.append(GroupBuyCode.account_id == account_id)
        if item_id:
            conditions.append(GroupBuyCode.item_id == item_id)
        if status:
            conditions.append(GroupBuyCode.status == status)
        if platform:
            platform_clean = normalize_platform_name(platform)
            if platform_clean:
                conditions.append(GroupBuyCode.platform == platform_clean)
        if unspec_only:
            conditions.append(GroupBuyCode.spec_name.is_(None))
            conditions.append(GroupBuyCode.spec_value.is_(None))
        elif spec_name or spec_value:
            if spec_name:
                conditions.append(GroupBuyCode.spec_name == spec_name)
            if spec_value:
                conditions.append(GroupBuyCode.spec_value == spec_value)
        if search:
            conditions.append(
                or_(
                    GroupBuyCode.code.ilike(f"%{search}%"),
                    GroupBuyCode.platform.ilike(f"%{search}%"),
                    GroupBuyCode.remark.ilike(f"%{search}%"),
                    GroupBuyCode.item_title.ilike(f"%{search}%"),
                    GroupBuyCode.item_id.ilike(f"%{search}%"),
                )
            )

        count_stmt = select(func.count(GroupBuyCode.id))
        if conditions:
            count_stmt = count_stmt.where(*conditions)
        total = (await self.session.execute(count_stmt)).scalar() or 0

        data_stmt = select(GroupBuyCode).order_by(GroupBuyCode.id.desc())
        if conditions:
            data_stmt = data_stmt.where(*conditions)
        data_stmt = data_stmt.offset((page - 1) * page_size).limit(page_size)
        rows = (await self.session.execute(data_stmt)).scalars().all()

        total_pages = (total + page_size - 1) // page_size if total > 0 else 0
        return {
            "list": [self._to_dict(row) for row in rows],
            "total": total,
            "page": page,
            "page_size": page_size,
            "total_pages": total_pages,
        }

    async def get_by_id(self, owner_id: Optional[int], code_id: int) -> Optional[Dict[str, Any]]:
        """按 ID 查询单条券码，owner_id 为 None 表示管理员查看任意；不存在或无权返回 None"""
        stmt = select(GroupBuyCode).where(GroupBuyCode.id == code_id)
        if owner_id is not None:
            stmt = stmt.where(GroupBuyCode.owner_id == owner_id)
        row = (await self.session.execute(stmt)).scalars().first()
        return self._to_dict(row) if row else None

    async def get_available(
        self,
        owner_id: Optional[int],
        account_id: str,
        item_id: str,
        limit: int = 500,
        spec_name: Optional[str] = None,
        spec_value: Optional[str] = None,
        unspec_only: bool = False,
    ) -> List[Dict[str, Any]]:
        """查询指定商品可用的券码（发货选择用）

        规格过滤规则（自动发货领码用）：
        - spec_name + spec_value 传入时：只返回该规格组合的券码（多规格卡券精确领码）
        - unspec_only=True 时：只返回无规格（NULL）的券码（无规格卡券/兜底不误发规格码）
        - 两者都不传：返回全部可用券码（手动发券列表用）
        """
        conditions = [
            GroupBuyCode.account_id == account_id,
            GroupBuyCode.item_id == item_id,
            GroupBuyCode.status == STATUS_AVAILABLE,
        ]
        if spec_name is not None or spec_value is not None:
            conditions.extend(
                [
                    GroupBuyCode.spec_name == (spec_name or ""),
                    GroupBuyCode.spec_value == (spec_value or ""),
                ]
            )
        elif unspec_only:
            conditions.append(GroupBuyCode.spec_name.is_(None))
        stmt = (
            select(GroupBuyCode)
            .where(*conditions)
            .order_by(GroupBuyCode.id.asc())
            .limit(limit)
        )
        if owner_id is not None:
            stmt = stmt.where(GroupBuyCode.owner_id == owner_id)
        rows = (await self.session.execute(stmt)).scalars().all()
        return [self._to_dict(row) for row in rows]

    async def stats_by_items(
        self,
        owner_id: Optional[int],
        item_ids: List[str],
    ) -> Dict[str, Dict[str, int]]:
        """按商品统计各状态券码数量（卡券管理-团购券码详情展示用）

        Args:
            owner_id: 所属用户ID，None 表示管理员查看全部
            item_ids: 商品ID列表

        Returns:
            {item_id: {"available": n, "sending": n, "delivered": n}}
        """
        if not item_ids:
            return {}
        stmt = (
            select(
                GroupBuyCode.item_id,
                GroupBuyCode.status,
                func.count(GroupBuyCode.id),
            )
            .where(GroupBuyCode.item_id.in_(item_ids))
            .group_by(GroupBuyCode.item_id, GroupBuyCode.status)
        )
        if owner_id is not None:
            stmt = stmt.where(GroupBuyCode.owner_id == owner_id)
        rows = (await self.session.execute(stmt)).all()
        stats: Dict[str, Dict[str, int]] = {}
        for item_id, status, count in rows:
            stats.setdefault(item_id, {})[status] = count
        return stats

    async def summary_by_product(
        self,
        owner_id: Optional[int],
        account_id: str = "",
    ) -> List[Dict[str, Any]]:
        """按 账号+商品+规格+平台+状态 聚合统计券码数量（券码页「按商品汇总」视图用）"""
        conditions = []
        if owner_id is not None:
            conditions.append(GroupBuyCode.owner_id == owner_id)
        if account_id:
            conditions.append(GroupBuyCode.account_id == account_id)
        stmt = select(
            GroupBuyCode.account_id,
            GroupBuyCode.item_id,
            func.max(GroupBuyCode.item_title),
            GroupBuyCode.spec_name,
            GroupBuyCode.spec_value,
            GroupBuyCode.platform,
            GroupBuyCode.status,
            func.count(GroupBuyCode.id),
        ).group_by(
            GroupBuyCode.account_id,
            GroupBuyCode.item_id,
            GroupBuyCode.spec_name,
            GroupBuyCode.spec_value,
            GroupBuyCode.platform,
            GroupBuyCode.status,
        )
        if conditions:
            stmt = stmt.where(*conditions)
        stmt = stmt.order_by(GroupBuyCode.account_id.asc(), GroupBuyCode.item_id.asc())
        rows = (await self.session.execute(stmt)).all()
        return [
            {
                "account_id": row[0],
                "item_id": row[1],
                "item_title": row[2] or "",
                "spec_name": row[3] or "",
                "spec_value": row[4] or "",
                "platform": row[5] or "",
                "status": row[6],
                "count": row[7],
            }
            for row in rows
        ]

    async def batch_import(
        self,
        owner_id: int,
        account_id: str,
        item_id: str,
        item_title: Optional[str],
        remark: Optional[str],
        codes: List[str],
        spec_name: Optional[str] = None,
        spec_value: Optional[str] = None,
        platform: Optional[str] = None,
    ) -> Dict[str, int]:
        """批量导入券码，返回新增/重复/无效数量

        券码按「用户 + 券码」全局唯一：同一券码即使绑定到其他商品或账号，
        也会被判定为重复，避免同一张券被重复发放。

        spec_name/spec_value 为该批券码的规格组合（多规格商品按规格分池导入，
        自动发货时由对应规格的卡券领取；不传表示不区分规格）。
        platform 为该批券码的平台简写（mt/dp/dy），导入必填。
        支持抖音等「券码与二维码内容不一致」的券码：每行按「券码 + 分隔符(Tab/逗号/空格) + 二维码内容」粘贴，
        二维码内容单独存入 qr_content；只填券码时二维码内容即券码本身。
        """
        platform_clean = normalize_platform_name(platform)
        if not platform_clean or platform_clean not in SUPPORTED_PLATFORMS:
            raise ValueError("请选择券码平台（美团 mt / 大众点评 dp / 抖音 dy）")
        pairs: List[Dict[str, str]] = []
        seen = set()
        invalid_details: List[Dict[str, str]] = []
        for item in _parse_import_lines(codes):
            code_val = item["code"]
            qr_val = item["qr_content"]
            if not code_val:
                continue
            if len(code_val) > 255:
                invalid_details.append({"code": code_val[:50] + "…", "reason": "券码超过255字符"})
                continue
            if len(qr_val) > MAX_QR_CONTENT_LENGTH:
                invalid_details.append({"code": code_val[:50], "reason": f"二维码内容超过{MAX_QR_CONTENT_LENGTH}字符"})
                continue
            if code_val in seen:
                continue
            seen.add(code_val)
            pairs.append({"code": code_val, "qr_content": qr_val or None})

        if not pairs and not invalid_details:
            return {"added": 0, "duplicated": 0, "invalid": 0, "invalid_details": []}

        normalized_codes = [p["code"] for p in pairs]
        existing_stmt = select(GroupBuyCode.code).where(
            GroupBuyCode.owner_id == owner_id,
            GroupBuyCode.code.in_(normalized_codes),
        )
        existing = {row[0] for row in (await self.session.execute(existing_stmt)).all()}

        to_add = [p for p in pairs if p["code"] not in existing]
        for pair in to_add:
            self.session.add(
                GroupBuyCode(
                    owner_id=owner_id,
                    account_id=account_id,
                    item_id=item_id,
                    item_title=item_title,
                    spec_name=(spec_name or "").strip() or None,
                    spec_value=(spec_value or "").strip() or None,
                    code=pair["code"],
                    qr_content=pair["qr_content"],
                    platform=platform_clean,
                    status=STATUS_AVAILABLE,
                    remark=remark,
                )
            )

        try:
            await self.session.commit()
        except IntegrityError as e:
            # 并发导入导致唯一键冲突：整体回滚，提示重新提交
            await self.session.rollback()
            logger.warning(f"团购券码批量导入唯一键冲突: account_id={account_id}, item_id={item_id}, error={e}")
            raise ValueError("导入时出现重复券码，请重试")

        return {
            "added": len(to_add),
            "duplicated": len(pairs) - len(to_add),
            "invalid": len(invalid_details),
            "invalid_details": invalid_details[:20],
        }

    async def update_platform(
        self,
        owner_id: Optional[int],
        code_ids: List[int],
        platform: Optional[str],
    ) -> Dict[str, int]:
        """批量设置（或清空）券码平台，用于给存量券码补设平台

        Args:
            owner_id: 所属用户ID，None 表示管理员操作任意
            code_ids: 券码ID列表（单次最多 1000 个）
            platform: 平台名称；空串或 None 表示清空平台

        Returns:
            {"updated": 实际更新条数}
        """
        if not code_ids:
            return {"updated": 0}
        if len(code_ids) > MAX_IMPORT_CODES:
            raise ValueError(f"单次最多设置 {MAX_IMPORT_CODES} 个券码")
        platform_clean = normalize_platform_name(platform)
        conditions = [GroupBuyCode.id.in_(code_ids)]
        if owner_id is not None:
            conditions.append(GroupBuyCode.owner_id == owner_id)
        result = await self.session.execute(
            update(GroupBuyCode).where(*conditions).values(platform=platform_clean)
        )
        await self.session.commit()
        return {"updated": result.rowcount or 0}

    async def mark_refund_pending_by_order(self, order_no: str) -> int:
        """订单发生退款时，把已核销并绑定该订单的券码标记为退款待审核

        手动发码与自动发货共用：只影响 status=delivered 且 order_no 命中的券码，
        幂等可重复调用（已是退款待审核的记录不再匹配）。

        Args:
            order_no: 发生退款的订单号

        Returns:
            本次标记的券码数量
        """
        if not order_no:
            return 0
        result = await self.session.execute(
            update(GroupBuyCode)
            .where(
                GroupBuyCode.order_no == order_no,
                GroupBuyCode.status == STATUS_DELIVERED,
            )
            .values(status=STATUS_REFUND_PENDING)
        )
        await self.session.commit()
        return result.rowcount or 0

    async def review_refund_code(
        self, owner_id: Optional[int], code_id: int, approve: bool
    ) -> Optional[Dict[str, Any]]:
        """人工审核退款待审核的券码

        - approve=True（审核通过，拒绝退款诉求）：清空上一轮发放绑定，退回可用池重新销售
        - approve=False（审核不通过，同意退款/券已泄露）：作废，保留发放记录可追溯

        只允许操作 status=refund_pending 的券码；不存在或状态不符返回 None。

        Args:
            owner_id: 所属用户ID，None 表示管理员操作任意
            code_id: 券码ID
            approve: True-审核通过退回可用，False-作废

        Returns:
            更新后的券码字典；不存在或状态不符返回 None。
            （在 commit 前生成字典快照——commit 会使 ORM 属性过期，
            之后再访问属性会触发隐式 IO 导致 greenlet_spawn 报错）
        """
        stmt = select(GroupBuyCode).where(GroupBuyCode.id == code_id)
        if owner_id is not None:
            stmt = stmt.where(GroupBuyCode.owner_id == owner_id)
        code = (await self.session.execute(stmt)).scalars().first()
        if not code or code.status != STATUS_REFUND_PENDING:
            return None
        if approve:
            code.status = STATUS_AVAILABLE
            code.order_no = None
            code.buyer_id = None
            code.image_url = None
            code.delivered_at = None
        else:
            code.status = STATUS_VOIDED
        snapshot = self._to_dict(code)
        await self.session.commit()
        return snapshot

    async def void_refund_pending_by_order(self, order_no: str) -> int:
        """同意退款成功后，把该订单退款待审核的券码作废（保留发放记录可追溯）

        Args:
            order_no: 退款成功的订单号

        Returns:
            本次作废的券码数量
        """
        if not order_no:
            return 0
        result = await self.session.execute(
            update(GroupBuyCode)
            .where(
                GroupBuyCode.order_no == order_no,
                GroupBuyCode.status == STATUS_REFUND_PENDING,
            )
            .values(status=STATUS_VOIDED)
        )
        await self.session.commit()
        return result.rowcount or 0

    async def mark_refund_closed_by_order(self, order_no: str) -> int:
        """退款关闭/取消后，把该订单退款待审核的券码回退为已核销

        与 mark_refund_pending_by_order 成对使用：只影响 status=refund_pending
        且 order_no 命中的券码，幂等可重复调用。

        Args:
            order_no: 退款已关闭的订单号

        Returns:
            本次回退的券码数量
        """
        if not order_no:
            return 0
        result = await self.session.execute(
            update(GroupBuyCode)
            .where(
                GroupBuyCode.order_no == order_no,
                GroupBuyCode.status == STATUS_REFUND_PENDING,
            )
            .values(status=STATUS_DELIVERED)
        )
        await self.session.commit()
        return result.rowcount or 0

    async def mark_exported(self, owner_id: Optional[int], code_id: int) -> Optional[Dict[str, Any]]:
        """券码票夹图被下载/复制后标记为已导出（不再参与自动发货与手动发码）

        只允许 待使用 → 已导出；已是已导出时幂等返回（changed=False）。
        同一用户下绑定在其他商品/账号的同码记录若仍待使用，一并标记，
        避免同一张券被再次发出。

        Args:
            owner_id: 所属用户ID，None 表示管理员操作任意
            code_id: 券码ID

        Returns:
            券码字典加 changed（是否发生了状态变更）；不存在或无权返回 None。
            （在 commit 前生成字典快照——commit 会使 ORM 属性过期，
            之后再访问属性会触发隐式 IO 导致 greenlet_spawn 报错）

        Raises:
            ValueError: 券码不是待使用/已导出状态
        """
        stmt = select(GroupBuyCode).where(GroupBuyCode.id == code_id)
        if owner_id is not None:
            stmt = stmt.where(GroupBuyCode.owner_id == owner_id)
        code = (await self.session.execute(stmt)).scalars().first()
        if not code:
            return None
        if code.status not in (STATUS_AVAILABLE, STATUS_EXPORTED):
            raise ValueError("仅待使用的券码可标记为已导出")

        changed = code.status == STATUS_AVAILABLE
        if changed:
            code.status = STATUS_EXPORTED
            snapshot = self._to_dict(code)
            await self.session.execute(
                update(GroupBuyCode)
                .where(
                    GroupBuyCode.owner_id == code.owner_id,
                    GroupBuyCode.code == code.code,
                    GroupBuyCode.status == STATUS_AVAILABLE,
                    GroupBuyCode.id != code.id,
                )
                .values(status=STATUS_EXPORTED)
            )
        else:
            snapshot = self._to_dict(code)
        await self.session.commit()
        snapshot["changed"] = changed
        return snapshot

    async def delete_code(self, owner_id: Optional[int], code_id: int) -> bool:
        """删除券码；已作废的可删除，已核销/退款待审核的不允许删除以保留发放记录"""
        stmt = select(GroupBuyCode).where(GroupBuyCode.id == code_id)
        if owner_id is not None:
            stmt = stmt.where(GroupBuyCode.owner_id == owner_id)
        code = (await self.session.execute(stmt)).scalars().first()
        if not code:
            return False
        if code.status in (STATUS_DELIVERED, STATUS_REFUND_PENDING):
            raise ValueError("已核销或退款待审核的券码不能删除")
        await self.session.delete(code)
        await self.session.commit()
        return True

    async def batch_delete(
        self, owner_id: Optional[int], code_ids: List[int]
    ) -> Dict[str, int]:
        """批量删除券码（已作废的可删除），已核销/退款待审核的自动跳过，返回删除数与跳过数"""
        if not code_ids:
            return {"deleted": 0, "skipped": 0}
        stmt = select(GroupBuyCode).where(GroupBuyCode.id.in_(code_ids))
        if owner_id is not None:
            stmt = stmt.where(GroupBuyCode.owner_id == owner_id)
        rows = (await self.session.execute(stmt)).scalars().all()

        deleted = 0
        skipped = 0
        for row in rows:
            if row.status in (STATUS_DELIVERED, STATUS_REFUND_PENDING):
                skipped += 1
                continue
            await self.session.delete(row)
            deleted += 1
        await self.session.commit()
        return {"deleted": deleted, "skipped": skipped}

    async def reset_stale_sending(self) -> int:
        """把长时间停留在「发放中」的券码回滚为可用，避免进程中断后卡死

        同一券码可能绑定到多个商品/账号，这里不按账号过滤，统一按超时兜底。
        """
        threshold = datetime.now() - timedelta(minutes=STALE_SENDING_MINUTES)
        result = await self.session.execute(
            update(GroupBuyCode)
            .where(
                GroupBuyCode.status == STATUS_SENDING,
                GroupBuyCode.updated_at < threshold,
            )
            .values(status=STATUS_AVAILABLE)
        )
        await self.session.commit()
        return result.rowcount or 0

    def _pool_spec_conditions(
        self,
        spec_name: Optional[str] = None,
        spec_value: Optional[str] = None,
        exact_spec: bool = False,
    ) -> List[Any]:
        """券码池规格条件（强一致口径）

        - exact_spec=True（多规格强一致匹配）：必须精确命中 spec_name + spec_value，
          绝不回落无规格（NULL）通用码；
        - 未传目标规格（spec_name 与 spec_value 均为空）：只取无规格（spec_name IS NULL）的码；
        - 兼容旧参数组合：传了任一规格值但非 exact_spec 时也按精确匹配处理。
        """
        sn = (spec_name or "").strip()
        sv = (spec_value or "").strip()
        if sn or sv:
            return [
                GroupBuyCode.spec_name == (sn or None),
                GroupBuyCode.spec_value == (sv or None),
            ]
        # 目标无规格（通用卡/无规格商品/兜底）：只取池里无规格（spec_name IS NULL）的码，不拿带规格的码
        return [GroupBuyCode.spec_name.is_(None)]

    async def count_pool_available(
        self,
        owner_id: Optional[int],
        account_id: str,
        item_id: str,
        spec_name: Optional[str] = None,
        spec_value: Optional[str] = None,
        exact_spec: bool = True,
        limit: int = 10000,
    ) -> int:
        """统计指定券码池（账号+商品）中满足规格条件的可用券码数量"""
        conditions = [
            GroupBuyCode.account_id == account_id,
            GroupBuyCode.item_id == item_id,
            GroupBuyCode.status == STATUS_AVAILABLE,
            *self._pool_spec_conditions(spec_name, spec_value, exact_spec=exact_spec),
        ]
        if owner_id is not None:
            conditions.append(GroupBuyCode.owner_id == owner_id)
        stmt = (
            select(func.count())
            .select_from(GroupBuyCode)
            .where(*conditions)
        )
        if limit and limit > 0:
            stmt = select(func.count()).select_from(
                select(GroupBuyCode.id).where(*conditions).limit(limit).subquery()
            )
        cnt = await self.session.scalar(stmt)
        return int(cnt or 0)

    async def claim_pool_codes(
        self,
        owner_id: Optional[int],
        account_id: str,
        item_id: str,
        quantity: int = 1,
        spec_name: Optional[str] = None,
        spec_value: Optional[str] = None,
        exact_spec: bool = True,
    ) -> List[GroupBuyCode]:
        """从指定券码池原子锁定 N 张可用券码（置为发放中），锁不齐 N 张整批放弃

        - 使用 SELECT ... FOR UPDATE SKIP LOCKED 直接跳过其他并发事务已锁定的行，
          不会反复抢同一条记录导致假性缺货；
        - 锁到的行数 < quantity 时立即 rollback 释放行锁并返回空列表，
          绝不占着部分券码不放，契合多数量整单发货语义；
        - 锁定的同时把同一用户下相同券码文本（code）的其他 available 记录一并标记
          sending，防止同一券码字符串通过不同池/账号被重复发出。
        """
        qty = max(1, int(quantity or 1))
        base_conditions = [
            GroupBuyCode.account_id == account_id,
            GroupBuyCode.item_id == item_id,
            GroupBuyCode.status == STATUS_AVAILABLE,
            *self._pool_spec_conditions(spec_name, spec_value, exact_spec=exact_spec),
        ]
        if owner_id is not None:
            base_conditions.append(GroupBuyCode.owner_id == owner_id)

        locked_rows: List[GroupBuyCode] = []
        use_skip_locked = True
        for attempt in range(2):
            try:
                lock_stmt = (
                    select(GroupBuyCode)
                    .where(*base_conditions)
                    .order_by(GroupBuyCode.id.asc())
                    .limit(qty)
                    .with_for_update(skip_locked=use_skip_locked)
                )
                locked_rows = list((await self.session.execute(lock_stmt)).scalars().all())
                break
            except Exception as e:
                await self.session.rollback()
                if attempt == 0 and use_skip_locked:
                    # 兼容不支持 SKIP LOCKED 的旧版 MySQL：退回普通行锁重试一次
                    logger.warning(f"券码池 FOR UPDATE SKIP LOCKED 不可用，回退普通行锁: {e}")
                    use_skip_locked = False
                    continue
                raise

        if len(locked_rows) < qty:
            # 数量不足：释放已锁行，一张也不占用
            await self.session.rollback()
            return []

        locked_ids = [row.id for row in locked_rows]
        locked_code_values = list({row.code for row in locked_rows if row.code})
        scope_owner_ids = {row.owner_id for row in locked_rows}
        for row in locked_rows:
            row.status = STATUS_SENDING

        # 同 owner 下相同券码文本的其它可用行同步占用，避免跨池/跨账号重复发放
        if locked_code_values and scope_owner_ids:
            await self.session.execute(
                update(GroupBuyCode)
                .where(
                    GroupBuyCode.owner_id.in_(scope_owner_ids),
                    GroupBuyCode.code.in_(locked_code_values),
                    GroupBuyCode.status == STATUS_AVAILABLE,
                    GroupBuyCode.id.notin_(locked_ids),
                )
                .values(status=STATUS_SENDING)
            )
        await self.session.commit()
        return locked_rows

    async def claim_codes(
        self,
        owner_id: Optional[int],
        account_id: str,
        code_ids: List[int],
        item_id: str = "",
    ) -> List[GroupBuyCode]:
        """锁定并标记为发放中

        券码按「用户 + 券码」全局唯一对待：同一券码即使绑定到多个商品/账号，
        也只会发送一次；发送成功后其余重复记录同步核销。
        """
        if not code_ids:
            return []

        request_conditions = [
            GroupBuyCode.id.in_(code_ids),
            GroupBuyCode.account_id == account_id,
        ]
        if item_id:
            request_conditions.append(GroupBuyCode.item_id == item_id)
        if owner_id is not None:
            request_conditions.append(GroupBuyCode.owner_id == owner_id)

        requested = list(
            (
                await self.session.execute(
                    select(GroupBuyCode)
                    .where(*request_conditions)
                    .order_by(GroupBuyCode.id.asc())
                )
            ).scalars().all()
        )
        if not requested:
            return []

        # 以请求记录的实际归属用户为准，避免管理员模式下跨用户误判
        scope_owner_ids = {row.owner_id for row in requested}
        requested_codes = {row.code for row in requested}

        # 同一券码已在其他商品/账号核销或发放中时，不能再次发送（退款待审核/已作废/已导出同样占用）
        conflict_rows = await self.session.execute(
            select(GroupBuyCode.code).where(
                GroupBuyCode.owner_id.in_(scope_owner_ids),
                GroupBuyCode.code.in_(requested_codes),
                GroupBuyCode.status.in_((
                    STATUS_SENDING, STATUS_DELIVERED, STATUS_REFUND_PENDING, STATUS_VOIDED, STATUS_EXPORTED,
                )),
            )
        )
        conflicts = {row[0] for row in conflict_rows.all()}

        candidates: List[GroupBuyCode] = []
        seen_codes = set()
        for row in requested:
            if row.code in conflicts or row.code in seen_codes:
                continue
            seen_codes.add(row.code)
            candidates.append(row)
        if not candidates:
            return []

        # 锁定同一用户下这些券码的所有可用记录（包含其他商品/账号的重复绑定）
        lock_stmt = (
            select(GroupBuyCode)
            .where(
                GroupBuyCode.owner_id.in_(scope_owner_ids),
                GroupBuyCode.code.in_(seen_codes),
                GroupBuyCode.status == STATUS_AVAILABLE,
            )
            .order_by(GroupBuyCode.id.asc())
            .with_for_update()
        )
        siblings = list((await self.session.execute(lock_stmt)).scalars().all())
        for sibling in siblings:
            sibling.status = STATUS_SENDING
        await self.session.commit()

        locked_by_id = {row.id: row for row in siblings}
        return [locked_by_id[row.id] for row in candidates if row.id in locked_by_id]

    async def mark_delivered(
        self,
        code_id: int,
        image_url: Optional[str] = None,
        order_no: Optional[str] = None,
        buyer_id: Optional[str] = None,
    ) -> None:
        """发送成功后标记为已核销，同一用户下的重复券码同步核销"""
        row = (
            await self.session.execute(
                select(GroupBuyCode.owner_id, GroupBuyCode.code).where(
                    GroupBuyCode.id == code_id
                )
            )
        ).first()
        if not row:
            return
        owner_id, code_value = row
        await self.session.execute(
            update(GroupBuyCode)
            .where(
                GroupBuyCode.owner_id == owner_id,
                GroupBuyCode.code == code_value,
            )
            .values(
                status=STATUS_DELIVERED,
                image_url=image_url,
                order_no=order_no,
                buyer_id=buyer_id,
                delivered_at=datetime.now(),
            )
        )
        await self.session.commit()

    async def release_codes(self, code_ids: List[int]) -> None:
        """发送失败后把券码退回可用（包含同一券码的重复记录）"""
        if not code_ids:
            return
        rows = (
            await self.session.execute(
                select(GroupBuyCode.owner_id, GroupBuyCode.code).where(
                    GroupBuyCode.id.in_(code_ids)
                )
            )
        ).all()
        if not rows:
            return
        owner_ids = {row[0] for row in rows}
        code_values = {row[1] for row in rows}
        await self.session.execute(
            update(GroupBuyCode)
            .where(
                GroupBuyCode.owner_id.in_(owner_ids),
                GroupBuyCode.code.in_(code_values),
                GroupBuyCode.status == STATUS_SENDING,
            )
            .values(status=STATUS_AVAILABLE)
        )
        await self.session.commit()
