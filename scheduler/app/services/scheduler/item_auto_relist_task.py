"""商品自动上架任务。

流程：
1. 扫描开启自动上架且处于监听中的商品，查找游标之后产生的成交订单
   （已付款/待发货/已发货/已完成等视为已拍出）；
2. 到达等待时间后，先同步账号在售商品，确认该商品确实已下架；
3. 确认下架后调用闲鱼 PC 编辑接口把同一个商品重新上架（不产生新商品）。

说明：
- 重新上架使用同一商品ID，重复调用是幂等的，异常后可直接重试；
- 商品仍在售时只等待，不会重复上架。
"""
from __future__ import annotations

import asyncio
import random
from datetime import datetime, timedelta

from loguru import logger
from sqlalchemy import and_, func, or_, select

from common.db.redis_client import distributed_lock
from common.db.session import async_session_maker
from common.models.item_auto_relist_rule import ItemAutoRelistRule
from common.models.xy_account import XYAccount
from common.models.xy_catalog_item import XYCatalogItem
from common.models.xy_order import XYOrder
from common.services.items.auto_relist_utils import naive_beijing, render_risk_notify_template
from common.services.items.item_reshelf_service import reshelf_item_from_xianyu
from common.services.items.item_service import update_item_shelf_status
from common.services.publish.xianyu_detail_client import XianyuItemDetailClient
from common.services.integrations.xianyu_mtop import VALIDATE_MARKERS, get_system_proxy
from common.utils.account.account_status import is_account_active
from common.utils.account.cookie_refresh import save_account_cookies_delta
from common.utils.temporal.time_utils import get_beijing_now_naive

# 视为「已拍出」的订单状态；退款/取消/未付款不会触发自动上架
SOLD_ORDER_STATUSES = ("processing", "processed", "pending_ship", "shipped", "completed")
MAX_RETRIES = 3
# 失败退避基数与上限：按连续失败次数指数递增并叠加抖动，避免固定节奏撞风控
RETRY_BASE_DELAY_SECONDS = 300
RETRY_MAX_DELAY_SECONDS = 3600
# 夜间暂停时段（北京时间）：与真实用户作息明显不符的深夜请求更容易触发风控
NIGHT_PAUSE_START_HOUR = 23
NIGHT_PAUSE_END_HOUR = 8
# 商品仍在售时的复查间隔阶梯（秒），逐次退避并叠加随机抖动，
# 避免长期在售商品被固定节奏频繁请求详情。
LIVE_RECHECK_STEPS = (60, 120, 300, 600)
LIVE_RECHECK_JITTER = 0.2
RUNNER_LOCK_SECONDS = 900


def next_retry_delay_seconds(retry_count: int) -> int:
    """按连续失败次数计算指数退避时间，并在 ±20% 范围内随机抖动。

    Args:
        retry_count: 已失败次数（从 1 开始）。
    """
    base = min(
        RETRY_BASE_DELAY_SECONDS * (2 ** max(retry_count - 1, 0)),
        RETRY_MAX_DELAY_SECONDS,
    )
    return max(60, int(base * random.uniform(0.8, 1.2)))


def is_night_pause_window(now: datetime) -> bool:
    """判断当前是否处于夜间暂停时段（23:00 至次日 08:00）。"""
    return now.hour >= NIGHT_PAUSE_START_HOUR or now.hour < NIGHT_PAUSE_END_HOUR


def is_risk_control_failure(result: dict) -> bool:
    """判断重新上架结果是否为风控/验证类失败。

    风控期内继续重试只会加重账号风险，必须暂停规则等待人工验证。
    """
    if result.get("account_invalid_reason") == "validate":
        return True
    message = str(result.get("message") or result.get("error") or "")
    return any(marker in message for marker in VALIDATE_MARKERS)


def next_live_recheck_seconds(check_count: int) -> int:
    """按复查次数计算下一次确认间隔，并在 ±20% 范围内随机抖动。"""
    index = min(max(check_count, 0), len(LIVE_RECHECK_STEPS) - 1)
    base = LIVE_RECHECK_STEPS[index]
    jitter = base * random.uniform(-LIVE_RECHECK_JITTER, LIVE_RECHECK_JITTER)
    return max(30, int(base + jitter))


class ItemAutoRelistTask:
    """扫描成交订单并在商品下架后自动重新上架的调度执行器。"""

    def __init__(self) -> None:
        self._local_lock = asyncio.Lock()

    async def execute(self) -> None:
        """执行一轮扫描；单个规则异常不影响其它规则。"""
        if self._local_lock.locked():
            logger.info("[商品自动上架] 上一轮仍在执行，本次跳过")
            return
        if is_night_pause_window(get_beijing_now_naive()):
            logger.info("[商品自动上架] 处于夜间暂停时段（23:00-08:00），本轮跳过")
            return
        async with self._local_lock:
            try:
                async with distributed_lock(
                    "item_auto_relist:runner", expire=RUNNER_LOCK_SECONDS, blocking=False
                ) as runner_lock:
                    if not runner_lock.is_locked:
                        logger.info("[商品自动上架] 调度锁被其他 worker 持有，本次跳过")
                        return
                    await self._discover_orders()
                    await self._process_due_rules()
            except Exception as exc:  # noqa: BLE001
                logger.warning(f"[商品自动上架] 调度锁不可用，本次跳过: {exc}")

    async def seconds_until_next_due(self) -> float | None:
        """返回距离最早一条待处理规则的秒数；没有待处理规则时返回 None。"""
        async with async_session_maker() as session:
            next_due = (
                await session.execute(
                    select(func.min(ItemAutoRelistRule.next_retry_at)).where(
                        ItemAutoRelistRule.enabled.is_(True),
                        ItemAutoRelistRule.status.in_(["waiting", "retrying"]),
                    )
                )
            ).scalar()
        due_at = naive_beijing(next_due)
        if due_at is None:
            return None
        return max(0.0, (due_at - get_beijing_now_naive()).total_seconds())

    async def _discover_orders(self) -> None:
        """为监听中的规则查找新的成交订单并进入等待。"""
        now = get_beijing_now_naive()
        async with async_session_maker() as session:
            rules = (
                await session.execute(
                    select(ItemAutoRelistRule).where(
                        ItemAutoRelistRule.enabled.is_(True),
                        ItemAutoRelistRule.status == "active",
                    )
                )
            ).scalars().all()
            if rules:
                logger.info(f"[商品自动上架] 本轮监听规则 {len(rules)} 条")
            for rule in rules:
                try:
                    order = await self._find_eligible_order(session, rule)
                except Exception as exc:  # noqa: BLE001
                    logger.error(f"[商品自动上架] 查询成交订单失败 rule_id={rule.id}: {exc}")
                    continue
                if order is None:
                    continue
                order_at = naive_beijing(order.placed_at or order.created_at) or now
                rule.status = "waiting"
                rule.next_retry_at = max(
                    now, order_at + timedelta(seconds=int(rule.delay_seconds or 60))
                )
                rule.last_order_no = order.order_no
                rule.last_order_id = order.id
                rule.last_order_updated_at = order_at
                rule.retry_count = 0
                rule.live_check_count = 0
                rule.last_error = None
                logger.info(
                    f"[商品自动上架] 检测到成交订单 rule_id={rule.id} item_id={rule.item_id} "
                    f"order_no={order.order_no} order_at={order_at} next_check={rule.next_retry_at}"
                )
            await session.commit()

    async def _find_eligible_order(self, session, rule: ItemAutoRelistRule) -> XYOrder | None:
        """按成交时间游标查找规则对应商品的最新成交订单。

        使用 placed_at（下单时间，缺失时回退 created_at）作为游标：
        订单状态流转会刷新 updated_at，若用 updated_at 会让同一笔交易被
        反复识别，而下单时间稳定，更适合作为「已处理到哪一单」的边界。
        """
        order_time = func.coalesce(XYOrder.placed_at, XYOrder.created_at)
        conditions = [
            XYOrder.owner_id == rule.owner_id,
            XYOrder.account_id == rule.account_id,
            XYOrder.item_id == rule.item_id,
            XYOrder.status.in_(SOLD_ORDER_STATUSES),
        ]
        cursor_time = naive_beijing(rule.last_order_updated_at)
        if cursor_time is not None:
            conditions.append(
                or_(
                    order_time > cursor_time,
                    and_(
                        order_time == cursor_time,
                        XYOrder.id > int(rule.last_order_id or 0),
                    ),
                )
            )
        return (
            await session.execute(
                select(XYOrder)
                .where(*conditions)
                .order_by(order_time.desc(), XYOrder.id.desc())
                .limit(1)
            )
        ).scalars().first()

    async def _process_due_rules(self) -> None:
        """处理到达等待时间的规则。"""
        now = get_beijing_now_naive()
        async with async_session_maker() as session:
            rules = (
                await session.execute(
                    select(ItemAutoRelistRule).where(
                        ItemAutoRelistRule.enabled.is_(True),
                        ItemAutoRelistRule.status.in_(["waiting", "retrying"]),
                    )
                )
            ).scalars().all()
            due_ids = [
                rule.id
                for rule in rules
                if rule.next_retry_at is None or naive_beijing(rule.next_retry_at) <= now
            ]
        for rule_id in due_ids:
            try:
                await self._process_rule(rule_id)
            except asyncio.CancelledError:
                raise
            except Exception as exc:  # noqa: BLE001
                logger.error(f"[商品自动上架] 规则执行异常 rule_id={rule_id}: {exc}")

    async def _process_rule(self, rule_id: int) -> None:
        """确认商品已下架后执行重新上架，失败按次数退避重试。"""
        try:
            async with distributed_lock(
                f"item_auto_relist:{rule_id}", expire=RUNNER_LOCK_SECONDS, blocking=False
            ) as rule_lock:
                if not rule_lock.is_locked:
                    return
                await self._process_rule_locked(rule_id)
        except Exception as exc:  # noqa: BLE001
            logger.warning(f"[商品自动上架] 规则锁不可用 rule_id={rule_id}: {exc}")

    async def _process_rule_locked(self, rule_id: int) -> None:
        async with async_session_maker() as session:
            rule = await session.get(ItemAutoRelistRule, rule_id)
            if not rule or not rule.enabled or rule.status not in ("waiting", "retrying"):
                return
            now = get_beijing_now_naive()

            # 订单在执行前可能已退款或取消，此时不应再把商品放回在售
            if rule.last_order_no:
                order = (
                    await session.execute(
                        select(XYOrder)
                        .where(
                            XYOrder.owner_id == rule.owner_id,
                            XYOrder.account_id == rule.account_id,
                            XYOrder.item_id == rule.item_id,
                            XYOrder.order_no == rule.last_order_no,
                        )
                        .limit(1)
                    )
                ).scalars().first()
                if order is not None and order.status not in SOLD_ORDER_STATUSES:
                    rule.status = "active"
                    rule.next_retry_at = None
                    rule.live_check_count = 0
                    rule.last_error = "订单已退款或取消，本次不自动上架"
                    await session.commit()
                    logger.info(
                        f"[商品自动上架] 订单状态已失效，跳过 rule_id={rule.id} "
                        f"order_no={rule.last_order_no} status={order.status}"
                    )
                    return

            account = (
                await session.execute(
                    select(XYAccount).where(
                        XYAccount.owner_id == rule.owner_id,
                        XYAccount.account_id == rule.account_id,
                    )
                )
            ).scalars().first()
            if not account or not is_account_active(account.status) or not account.cookie:
                rule.status = "error"
                rule.next_retry_at = None
                rule.last_error = "闲鱼账号已停用或缺少 Cookie，自动上架已暂停"
                await session.commit()
                logger.warning(
                    f"[商品自动上架] 账号不可用，规则暂停 rule_id={rule.id} account={rule.account_id}"
                )
                return

            # 用单商品详情接口判断是否已下架：一次请求即可，避免全量同步
            # 账号在售商品带来的十几秒耗时与波动。
            # 系统代理启用时，本次规则处理（详情确认 + 重新上架）共用同一个出口代理
            proxy = await get_system_proxy(account_id=rule.account_id)
            if proxy:
                logger.info(
                    f"[商品自动上架] 使用系统代理处理 rule_id={rule.id} account={rule.account_id}"
                )

            detail_client = XianyuItemDetailClient(
                account.account_id, account.cookie, owner_id=rule.owner_id, proxy=proxy
            )
            detail_result = await detail_client.get_detail(rule.item_id)
            if detail_client.cookies_str:
                # 令牌可能已刷新：只把变化的 Cookie 字段合并写回数据库，内存账号对象同步且不标记为脏
                await save_account_cookies_delta(
                    account, detail_client.cookies_str, owner_id=rule.owner_id
                )

            if detail_result.get("account_invalid"):
                reason = detail_result.get("account_invalid_reason") or ""
                error_text = detail_result.get("error") or "未知错误"
                if reason == "session_expired":
                    rule.status = "error"
                    rule.next_retry_at = None
                    rule.last_error = f"闲鱼账号登录态失效（{error_text}），自动上架已暂停"
                    await session.commit()
                    logger.warning(
                        f"[商品自动上架] 账号登录态失效，规则暂停 rule_id={rule.id} "
                        f"account={rule.account_id} error={error_text}"
                    )
                    return

                # 风控/验证类失败：暂停规则并通过通知渠道提醒用户手动处理，
                # 避免持续请求反复触发风控
                punish_url = str(detail_result.get("punish_url") or "")
                rule.status = "error"
                rule.next_retry_at = None
                rule.last_error = (
                    f"闲鱼接口触发风控/验证（{error_text}），已暂停自动上架，"
                    "请完成验证后手动上架"
                ) + (f"；验证链接：{punish_url}" if punish_url else "")
                await session.commit()
                logger.warning(
                    f"[商品自动上架] 详情接口触发风控，规则暂停并通知用户 "
                    f"rule_id={rule.id} account={rule.account_id} error={error_text}"
                )
                await self._notify_manual_relist(rule, account, rule.last_error or error_text)
                return

            if detail_result.get("success"):
                # 商品仍在售（多数量商品成交后可能仍在线）
                order_at = naive_beijing(rule.last_order_updated_at) or now
                if now >= order_at + timedelta(hours=6):
                    rule.status = "active"
                    rule.next_retry_at = None
                    rule.live_check_count = 0
                    rule.last_error = "商品成交后仍长时间在售，本次不自动上架"
                    await session.commit()
                    logger.info(
                        f"[商品自动上架] 商品长时间仍在售，结束本次等待 rule_id={rule.id} item_id={rule.item_id}"
                    )
                    return
                # 仍在售时逐次退避（60→120→300→600 秒）并叠加随机抖动
                wait_seconds = next_live_recheck_seconds(int(rule.live_check_count or 0))
                rule.live_check_count = int(rule.live_check_count or 0) + 1
                rule.status = "waiting"
                rule.next_retry_at = now + timedelta(seconds=wait_seconds)
                rule.last_error = "商品仍在售，等待下一次确认"
                await session.commit()
                logger.info(
                    f"[商品自动上架] 商品仍在售，继续等待 rule_id={rule.id} item_id={rule.item_id} "
                    f"checks={rule.live_check_count} next_check={rule.next_retry_at}"
                )
                return

            if not detail_result.get("item_invalid"):
                # 网络异常等临时失败，退避后重试，避免误判下架
                await self._schedule_retry(
                    session,
                    rule,
                    now,
                    f"确认商品状态失败：{detail_result.get('error') or '详情接口临时异常'}",
                )
                return

            result = await reshelf_item_from_xianyu(
                account_id=account.account_id,
                cookies_str=account.cookie,
                item_id=rule.item_id,
                owner_id=rule.owner_id,
                proxy=proxy,
            )
            # mtop 令牌刷新可能返回新 Cookie，保持会话内账号对象一致
            refreshed_cookies = result.get("cookies_str")
            if refreshed_cookies:
                # mtop 令牌可能已刷新：只把变化的 Cookie 字段合并写回数据库，内存账号对象同步且不标记为脏
                await save_account_cookies_delta(account, refreshed_cookies, owner_id=rule.owner_id)

            if result.get("success"):
                rule.status = "active"
                rule.next_retry_at = None
                rule.retry_count = 0
                rule.live_check_count = 0
                rule.last_error = None
                rule.last_relisted_at = now
                # 同步本地商品状态，商品管理里的上架/下架按钮据此切换
                await update_item_shelf_status(
                    session, account.account_id, [rule.item_id], "on_sale"
                )
                await session.commit()
                logger.info(
                    f"[商品自动上架] 重新上架成功 rule_id={rule.id} item_id={rule.item_id} "
                    f"order_no={rule.last_order_no}"
                )
                return

            # 重新上架被风控拦截时立即暂停并通知，风控期内重试只会加重账号风险
            if is_risk_control_failure(result):
                punish_url = str(result.get("punish_url") or "")
                rule.status = "error"
                rule.next_retry_at = None
                rule.last_error = (
                    "重新上架触发闲鱼风控/验证"
                    f"（{result.get('message') or '未返回具体原因'}），已暂停自动上架，"
                    "请完成验证后手动上架"
                ) + (f"；验证链接：{punish_url}" if punish_url else "")
                await session.commit()
                logger.warning(
                    f"[商品自动上架] 重新上架触发风控，规则暂停并通知用户 "
                    f"rule_id={rule.id} account={rule.account_id} "
                    f"error={result.get('message') or ''}"
                )
                await self._notify_manual_relist(rule, account, rule.last_error)
                return

            await self._schedule_retry(
                session, rule, now, result.get("message") or "重新上架失败"
            )

    async def _schedule_retry(self, session, rule: ItemAutoRelistRule, now, message: str) -> None:
        """失败后按次数退避，连续失败达到上限则暂停规则。"""
        rule.retry_count = int(rule.retry_count or 0) + 1
        rule.last_error = str(message)[:2000]
        if rule.retry_count >= MAX_RETRIES:
            rule.status = "error"
            rule.next_retry_at = None
            logger.warning(
                f"[商品自动上架] 连续失败达到上限，规则暂停 rule_id={rule.id} error={rule.last_error}"
            )
        else:
            delay_seconds = next_retry_delay_seconds(rule.retry_count)
            rule.status = "retrying"
            rule.next_retry_at = now + timedelta(seconds=delay_seconds)
            logger.warning(
                f"[商品自动上架] 执行失败，指数退避后重试 rule_id={rule.id} "
                f"attempt={rule.retry_count} delay={delay_seconds}s error={rule.last_error}"
            )
        await session.commit()

    async def _notify_manual_relist(self, rule: ItemAutoRelistRule, account: XYAccount, error_text: str) -> None:
        """风控导致自动上架暂停时，通过用户配置的通知渠道提醒手动上架。"""
        account_label = (
            getattr(account, "display_name", None)
            or getattr(account, "remark", None)
            or rule.account_id
        )

        item_title = ""
        try:
            async with async_session_maker() as session:
                # XYCatalogItem 的账号列属性名是 account_pk（数据库列名为 account_id），
                # 需通过 XYAccount 关联匹配闲鱼账号，直接用 account_id 属性会取不到数据。
                item_title = (
                    await session.execute(
                        select(XYCatalogItem.title)
                        .join(XYAccount, XYCatalogItem.account_pk == XYAccount.id)
                        .where(
                            XYCatalogItem.owner_id == rule.owner_id,
                            XYAccount.account_id == rule.account_id,
                            XYCatalogItem.item_id == rule.item_id,
                        )
                        .limit(1)
                    )
                ).scalar_one_or_none() or ""
        except Exception as exc:  # noqa: BLE001
            logger.warning(f"[商品自动上架] 查询商品名称失败 rule_id={rule.id}: {exc}")

        template_context = {
            "account": account_label,
            "account_name": account_label,
            "account_id": rule.account_id,
            "account_remark": getattr(account, "remark", None) or "",
            "item_title": item_title,
            "item_id": rule.item_id,
            "order_no": rule.last_order_no or "",
            "error": error_text,
            "time": get_beijing_now_naive().strftime("%Y-%m-%d %H:%M:%S"),
        }
        message = render_risk_notify_template(None, template_context)
        try:
            from app.services.scheduler.notifier import send_notification_to_owner

            sent = await send_notification_to_owner(
                rule.owner_id,
                message,
                template_type="auto_relist",
                template_context=template_context,
                account_id=rule.account_id,
            )
            logger.info(
                f"[商品自动上架] 风控通知已发送 rule_id={rule.id} owner_id={rule.owner_id} "
                f"渠道数={sent}"
            )
        except Exception as exc:  # noqa: BLE001
            logger.error(f"[商品自动上架] 风控通知发送失败 rule_id={rule.id}: {exc}")


item_auto_relist_task_service = ItemAutoRelistTask()
