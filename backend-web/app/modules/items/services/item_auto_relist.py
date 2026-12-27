"""商品自动上架规则配置服务。"""
from __future__ import annotations

from contextlib import AsyncExitStack
from typing import Any

from loguru import logger
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from common.db.redis_client import distributed_lock
from common.models.item_auto_relist_rule import ItemAutoRelistRule
from common.models.xy_account import XYAccount
from common.models.xy_catalog_item import XYCatalogItem
from common.services.items.item_auto_relist_status import ITEM_AUTO_RELIST_STATUS_TEXT
from common.services.items.item_reshelf_service import reshelf_item_from_xianyu
from common.services.items.item_service import update_item_shelf_status
from common.services.integrations.xianyu_mtop import get_system_proxy
from common.utils.account.account_status import is_account_active
from common.utils.account.cookie_refresh import save_account_cookies_delta
from common.utils.temporal.time_utils import get_beijing_now_naive

STATUS_TEXT = ITEM_AUTO_RELIST_STATUS_TEXT

MIN_DELAY_SECONDS = 5
MAX_DELAY_SECONDS = 86400
# 手动上架的规则锁时长：覆盖一次详情确认 + 编辑提交（含媒体复用的网络耗时）
MANUAL_RELIST_LOCK_SECONDS = 300


def serialize_item_auto_relist_rule(rule: ItemAutoRelistRule | None) -> dict[str, Any]:
    """把规则行序列化为前端展示结构。"""
    if rule is None:
        return {
            "enabled": False,
            "status": "disabled",
            "status_text": STATUS_TEXT["disabled"],
            "delay_seconds": 60,
            "last_order_no": None,
            "last_relisted_at": None,
            "last_error": None,
        }
    return {
        "enabled": bool(rule.enabled),
        "status": rule.status or "disabled",
        "status_text": STATUS_TEXT.get(rule.status or "disabled", rule.status or "disabled"),
        "delay_seconds": int(rule.delay_seconds or 60),
        "last_order_no": rule.last_order_no,
        "last_relisted_at": rule.last_relisted_at.isoformat() if rule.last_relisted_at else None,
        "last_error": rule.last_error,
    }


class ItemAutoRelistService:
    """商品自动上架规则的查询与保存。"""

    def __init__(self, session: AsyncSession):
        self.session = session

    async def get_rule(
        self, *, owner_id: int | None, account_id: str, item_id: str
    ) -> ItemAutoRelistRule | None:
        account = await self._get_account(owner_id=owner_id, account_id=account_id)
        if account is None:
            return None
        return (
            await self.session.execute(
                select(ItemAutoRelistRule).where(
                    ItemAutoRelistRule.owner_id == int(account.owner_id),
                    ItemAutoRelistRule.account_id == account.account_id,
                    ItemAutoRelistRule.item_id == item_id,
                )
            )
        ).scalars().first()

    async def get_config(
        self, *, owner_id: int | None, account_id: str, item_id: str
    ) -> dict[str, Any]:
        rule = await self.get_rule(owner_id=owner_id, account_id=account_id, item_id=item_id)
        return serialize_item_auto_relist_rule(rule)

    async def save(
        self,
        *,
        owner_id: int | None,
        account_id: str,
        item_id: str,
        enabled: bool,
        delay_seconds: int = 60,
    ) -> dict[str, Any]:
        """保存规则；关闭时允许账号/商品已失效，仅做状态切换。"""
        account = await self._get_account(owner_id=owner_id, account_id=account_id)
        if account is None:
            raise ValueError("闲鱼账号不存在或无权操作")
        effective_owner_id = int(account.owner_id)

        rule = (
            await self.session.execute(
                select(ItemAutoRelistRule).where(
                    ItemAutoRelistRule.owner_id == effective_owner_id,
                    ItemAutoRelistRule.account_id == account.account_id,
                    ItemAutoRelistRule.item_id == item_id,
                )
            )
        ).scalars().first()

        delay = max(MIN_DELAY_SECONDS, min(int(delay_seconds or 60), MAX_DELAY_SECONDS))

        if not enabled:
            if rule is None:
                rule = ItemAutoRelistRule(
                    owner_id=effective_owner_id,
                    account_pk=int(account.id),
                    account_id=account.account_id,
                    item_id=item_id,
                    enabled=False,
                    delay_seconds=delay,
                    status="disabled",
                )
                self.session.add(rule)
            else:
                rule.enabled = False
                rule.status = "disabled"
                rule.next_retry_at = None
                rule.last_error = None
                rule.delay_seconds = delay
            await self.session.commit()
            await self.session.refresh(rule)
            return serialize_item_auto_relist_rule(rule)

        # 启用前校验账号与商品归属，避免规则指向已删除或不匹配的数据
        if not is_account_active(account.status) or not account.cookie:
            raise ValueError("闲鱼账号已停用或缺少 Cookie，请先恢复账号")
        item_exists = (
            await self.session.execute(
                select(XYCatalogItem.id).where(
                    XYCatalogItem.owner_id == effective_owner_id,
                    XYCatalogItem.account_pk == account.id,
                    XYCatalogItem.item_id == item_id,
                )
            )
        ).scalar_one_or_none()
        if item_exists is None:
            raise ValueError("该商品不属于所选闲鱼账号，请先同步商品")

        if rule is None:
            rule = ItemAutoRelistRule(
                owner_id=effective_owner_id,
                account_pk=int(account.id),
                account_id=account.account_id,
                item_id=item_id,
                # 游标留空：开启后允许识别开启前已成交、当前已下架的商品，
                # 否则用户先卖出再开启自动上架时永远不会触发。
            )
            self.session.add(rule)
        elif not rule.last_order_no:
            # 从未处理过订单却残留了游标（旧版本保存时写入），清空游标，
            # 让开启前已成交、当前已下架的商品也能被识别。
            rule.last_order_updated_at = None
            rule.last_order_id = None
        # 已处理过订单的规则保留游标，已处理订单不会被重复触发。

        rule.account_pk = int(account.id)
        rule.enabled = True
        rule.delay_seconds = delay
        # 已检测到成交订单、正在等待确认下架或重试时，只更新配置，保留等待/重试进度，
        # 避免用户保存一次配置就把这次待处理的成交订单丢掉（游标已前移，不会再被识别）。
        if rule.status not in ("waiting", "retrying"):
            rule.status = "active"
            rule.retry_count = 0
            rule.live_check_count = 0
            rule.next_retry_at = None
            rule.last_error = None
        await self.session.commit()
        await self.session.refresh(rule)
        await self._trigger_scan()
        return serialize_item_auto_relist_rule(rule)

    async def relist_now(
        self, *, owner_id: int | None, account_id: str, item_id: str
    ) -> dict[str, Any]:
        """手动触发一次重新上架（用于自动上架被风控暂停后人工恢复）。

        与调度任务共用同一套重新上架接口与代理；成功时把规则恢复为监听中，
        失败时记录原因并把规则置为已暂停，避免调度任务继续重试。
        """
        account = await self._get_account(owner_id=owner_id, account_id=account_id)
        if account is None:
            raise ValueError("闲鱼账号不存在或无权操作")
        if not is_account_active(account.status) or not account.cookie:
            raise ValueError("闲鱼账号已停用或缺少 Cookie，请先恢复账号")

        effective_owner_id = int(account.owner_id)
        rule = (
            await self.session.execute(
                select(ItemAutoRelistRule).where(
                    ItemAutoRelistRule.owner_id == effective_owner_id,
                    ItemAutoRelistRule.account_id == account.account_id,
                    ItemAutoRelistRule.item_id == item_id,
                )
            )
        ).scalars().first()

        proxy = await get_system_proxy(account_id=account.account_id)
        # 与调度任务共用同一把规则锁：避免「立即上架」和后台扫描同时提交编辑接口，
        # 同时也挡住用户连续点击造成的重复提交。
        lock_name = (
            f"item_auto_relist:{rule.id}"
            if rule is not None
            else f"item_auto_relist:{account.account_id}:{item_id}"
        )
        async with AsyncExitStack() as lock_stack:
            relist_lock = None
            try:
                relist_lock = await lock_stack.enter_async_context(
                    distributed_lock(
                        lock_name,
                        expire=MANUAL_RELIST_LOCK_SECONDS,
                        blocking=False,
                    )
                )
            except Exception as exc:  # noqa: BLE001
                # Redis 不可用时调度任务同样无法运行，允许无锁执行，避免用户手动恢复被阻塞
                logger.warning(
                    f"商品自动上架：规则锁不可用，直接执行手动上架 {lock_name}: {exc}"
                )

            if relist_lock is not None and not relist_lock.is_locked:
                return {
                    "success": False,
                    "message": "该商品正在自动上架处理中，请稍后再试",
                    "punish_url": "",
                    "config": serialize_item_auto_relist_rule(rule),
                }

            try:
                result = await reshelf_item_from_xianyu(
                    account_id=account.account_id,
                    cookies_str=account.cookie,
                    item_id=item_id,
                    owner_id=effective_owner_id,
                    proxy=proxy,
                )
            except Exception as exc:  # noqa: BLE001
                logger.error(
                    f"商品自动上架：手动上架异常 account={account.account_id}, "
                    f"item_id={item_id}: {exc}"
                )
                result = {
                    "success": False,
                    "message": f"重新上架异常：{exc}",
                    "account_invalid": False,
                    "account_invalid_reason": "",
                    "punish_url": "",
                    "cookies_str": account.cookie,
                }

            refreshed_cookies = result.get("cookies_str")
            if refreshed_cookies:
                # mtop 令牌可能已刷新：只把变化的字段合并写回数据库，内存账号对象同步且不标记为脏
                await save_account_cookies_delta(
                    account, refreshed_cookies, owner_id=effective_owner_id
                )

            message = str(result.get("message") or "")
            punish_url = str(result.get("punish_url") or "")
            # 重新上架成功后同步本地商品状态，列表里的上架/下架按钮据此切换
            if result.get("success"):
                await update_item_shelf_status(
                    self.session, account.account_id, [item_id], "on_sale"
                )
            if rule is not None:
                now = get_beijing_now_naive()
                if result.get("success"):
                    rule.status = "active" if rule.enabled else "disabled"
                    rule.next_retry_at = None
                    rule.retry_count = 0
                    rule.live_check_count = 0
                    rule.last_error = None
                    rule.last_relisted_at = now
                else:
                    rule.status = "error"
                    rule.next_retry_at = None
                    rule.last_error = (
                        f"手动上架失败（{message or '未知错误'}）"
                        + (f"；验证链接：{punish_url}" if punish_url else "")
                    )
            await self.session.commit()
            if rule is not None:
                await self.session.refresh(rule)

            return {
                "success": bool(result.get("success")),
                "message": message or ("商品已重新上架" if result.get("success") else "重新上架失败"),
                "punish_url": punish_url,
                "config": serialize_item_auto_relist_rule(rule),
            }

    async def _trigger_scan(self) -> None:
        """启用后立即让调度器扫描一次，避免等待固定的任务周期。

        调度器不可达时只记录日志，不影响配置保存结果。
        """
        try:
            from app.core.config import get_settings
            from app.core.http_client import get_http_client

            settings = get_settings()
            await get_http_client().post(
                f"{settings.scheduler_service_url}/internal/tasks/item_auto_relist_scan/trigger"
            )
        except Exception as exc:  # noqa: BLE001
            logger.info(f"商品自动上架：立即触发调度扫描失败（不影响配置保存）: {exc}")

    async def _get_account(self, *, owner_id: int | None, account_id: str) -> XYAccount | None:
        conditions = [XYAccount.account_id == account_id]
        if owner_id is not None:
            conditions.append(XYAccount.owner_id == owner_id)
        return (await self.session.execute(select(XYAccount).where(*conditions))).scalars().first()


__all__ = ["ItemAutoRelistService", "serialize_item_auto_relist_rule", "STATUS_TEXT"]
