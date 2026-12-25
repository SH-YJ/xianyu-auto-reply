"""
定时提醒收货任务

功能：
1. 每天 21:00 执行（由调度循环每分钟轮询判断是否到达执行时间）
2. 只处理开启了「提醒收货」开关的账号（xy_accounts.remind_confirm）
3. 只提醒当天产生（placed_at 在今天）且已发货（status=shipped）的订单
4. 单笔订单逐条调用提醒接口，笔间随机间隔，避免请求过密触发风控
"""
from __future__ import annotations

import asyncio
import json
import random
from datetime import datetime, time, timedelta

from loguru import logger
from sqlalchemy import select

from common.db.session import async_session_maker
from common.models.xy_account import XYAccount
from common.models.xy_order import XYOrder
from common.services.integrations.xianyu_mtop import mtop_call

# 每天执行时刻（本地时间，部署按北京时间）
RUN_HOUR = 21
RUN_MINUTE = 0
# 提醒笔间随机间隔范围（秒）
REMIND_INTERVAL_RANGE = (6, 12)
# 账号间间隔（秒）
ACCOUNT_INTERVAL = 3


class RemindConfirmTaskService:
    """定时提醒收货任务服务"""

    def __init__(self, task_name: str = "定时提醒收货"):
        self.task_name = task_name
        # 进程内去重：同一天只跑一轮（调度重启后重置，极端情况下可能重复提醒一次）
        self._last_run_date: str | None = None

    async def execute(self) -> None:
        """执行提醒收货任务；未到执行时间或当天已执行过时静默返回"""
        now = datetime.now()
        today_key = now.strftime("%Y-%m-%d")
        if self._last_run_date == today_key:
            return
        run_at = now.replace(hour=RUN_HOUR, minute=RUN_MINUTE, second=0, microsecond=0)
        if now < run_at:
            return

        logger.info(f"【{self.task_name}】开始执行")
        self._last_run_date = today_key
        start_time = datetime.now()

        accounts = await self._get_enabled_accounts()
        if not accounts:
            logger.info(f"【{self.task_name}】没有开启提醒收货的账号，任务结束")
            return
        logger.info(f"【{self.task_name}】查询到 {len(accounts)} 个开启提醒收货的账号")

        total_reminded = 0
        total_failed = 0
        for idx, account in enumerate(accounts):
            # 账号处于Session过期冷却期内则跳过，避免反复触发风控
            from common.utils.account.cookie_refresh import is_account_session_cooled
            if is_account_session_cooled(account.account_id):
                logger.info(f"【{self.task_name}】账号 {account.account_id} 处于Session过期冷却期内，跳过")
                continue

            try:
                order_nos = await self._get_today_shipped_order_nos(account.account_id)
                if not order_nos:
                    logger.info(f"【{self.task_name}】账号 {account.account_id} 今日没有待确认收货的已发货订单")
                    continue
                logger.info(
                    f"【{self.task_name}】账号 {account.account_id} 今日已发货订单 {len(order_nos)} 笔，开始提醒"
                )
                reminded, failed = await self._remind_orders(account, order_nos)
                total_reminded += reminded
                total_failed += failed
            except Exception as e:
                total_failed += 1
                logger.error(f"【{self.task_name}】账号 {account.account_id} 提醒收货失败: {e}")

            # 账号间间隔，避免多账号连续请求
            if idx != len(accounts) - 1:
                await asyncio.sleep(ACCOUNT_INTERVAL)

        elapsed = (datetime.now() - start_time).total_seconds()
        logger.info(
            f"【{self.task_name}】执行完成，提醒 {total_reminded} 笔 / 失败 {total_failed} 笔，耗时 {elapsed:.2f} 秒"
        )

    async def _get_enabled_accounts(self) -> list[XYAccount]:
        """获取开启提醒收货开关的启用状态账号"""
        async with async_session_maker() as session:
            inactive_statuses = {"inactive", "disabled", "suspended", "deleted"}
            stmt = select(XYAccount).where(
                XYAccount.status.notin_(inactive_statuses),
                XYAccount.remind_confirm.is_(True),
            )
            result = await session.execute(stmt)
            return list(result.scalars().all())

    async def _get_today_shipped_order_nos(self, account_id: str) -> list[str]:
        """查当日产生、已发货且今天未提醒过的订单号（sold 方向；标记是当天的才跳过，昨天的次日可再提醒）"""
        now = datetime.now()
        today_start = datetime.combine(now.date(), time.min)
        tomorrow_start = today_start + timedelta(days=1)
        async with async_session_maker() as session:
            stmt = select(XYOrder.order_no, XYOrder.metadata_json).where(
                XYOrder.account_id == account_id,
                XYOrder.status == "shipped",
                XYOrder.order_role == "sold",
                XYOrder.placed_at >= today_start,
                XYOrder.placed_at < tomorrow_start,
            )
            result = await session.execute(stmt)
            return [
                order_no for order_no, metadata in result.fetchall()
                if not self._is_reminded_today(metadata, now)
            ]

    @staticmethod
    def _is_reminded_today(metadata, now: datetime) -> bool:
        """订单 metadata 里的提醒标记是否落在今天；脏数据/无标记视为未提醒"""
        value = metadata.get("remind_confirm_at") if isinstance(metadata, dict) else None
        if not isinstance(value, str) or not value.strip():
            return False
        try:
            return datetime.fromisoformat(value.strip()).date() == now.date()
        except ValueError:
            return False

    async def _remind_orders(self, account: XYAccount, order_nos: list[str]) -> tuple[int, int]:
        """逐笔提醒收货，笔间随机间隔防风控；成功或平台判定已提醒过都写回标记；返回 (成功数, 失败数)"""
        reminded = 0
        failed = 0
        for idx, order_no in enumerate(order_nos):
            if idx > 0:
                await asyncio.sleep(random.uniform(*REMIND_INTERVAL_RANGE))
            result = await mtop_call(
                account_id=account.account_id,
                cookies_str=account.cookie or "",
                api="mtop.taobao.idle.trade.merchant.batch.remind.confirm",
                version="1.0",
                data={"orderIdList": [order_no], "remindAllOrder": False},
                owner_id=account.owner_id,
                origin="https://seller.goofish.com",
                referer="https://seller.goofish.com/",
                extra_params={"spm_cnt": "a21107h.42060437.0.0", "spm_pre": "a21107h.42829827.0.0"},
            )
            if not result.get("success"):
                failed += 1
                logger.warning(
                    f"【{self.task_name}】账号 {account.account_id} 订单 {order_no} 提醒失败: {result.get('error')}"
                )
                continue
            # ret 只是"调用成功"，逐单结果在 data.module（successNum/failOrderInfos）
            data = (result.get("res") or {}).get("data") or {}
            module = data.get("module") if isinstance(data, dict) else None
            module = module if isinstance(module, dict) else {}
            fail_infos = module.get("failOrderInfos") if isinstance(module.get("failOrderInfos"), list) else []
            if (module.get("successNum") or 0) > 0:
                reminded += 1
                logger.info(f"【{self.task_name}】账号 {account.account_id} 订单 {order_no} 提醒成功")
                await self._mark_reminded(order_no)
            elif fail_infos:
                fail = fail_infos[0] if isinstance(fail_infos[0], dict) else {}
                error_code = str(fail.get("errorCode") or "")
                error_msg = str(fail.get("errorMsg") or "").strip() or "提醒失败"
                if error_code == "ALREADY_REMIND_TODAY":
                    # 平台已提醒过（可能是在系统外/此前手动点的），落标记并算成功，不再重复提醒
                    logger.info(f"【{self.task_name}】账号 {account.account_id} 订单 {order_no} 平台已提醒过，跳过")
                    await self._mark_reminded(order_no)
                    reminded += 1
                else:
                    failed += 1
                    logger.warning(
                        f"【{self.task_name}】账号 {account.account_id} 订单 {order_no} 提醒失败({error_code}): {error_msg}"
                    )
            else:
                failed += 1
                logger.warning(
                    f"【{self.task_name}】账号 {account.account_id} 订单 {order_no} 提醒失败: 响应无逐单结果 {data}"
                )
        return reminded, failed

    async def _mark_reminded(self, order_no: str) -> None:
        """给订单写已提醒标记（JSON_MERGE_PATCH 显式更新，避免 ORM 脏状态陷阱）"""
        from sqlalchemy import text
        from common.utils.temporal.time_utils import safe_isoformat
        try:
            async with async_session_maker() as session:
                await session.execute(
                    text(
                        "UPDATE xy_orders SET metadata = JSON_MERGE_PATCH(COALESCE(metadata, '{}'), :m) "
                        "WHERE order_no = :o"
                    ),
                    {
                        "m": json.dumps({"remind_confirm_at": safe_isoformat(datetime.now())}, ensure_ascii=False),
                        "o": order_no,
                    },
                )
                await session.commit()
        except Exception as e:
            logger.warning(f"【{self.task_name}】订单 {order_no} 写入已提醒标记失败: {e}")


# 全局实例
remind_confirm_task_service = RemindConfirmTaskService()
