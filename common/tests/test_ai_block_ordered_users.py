"""「已下单用户禁止AI回复」开关判定逻辑单元测试。

运行方式（在仓库根目录执行，backend-web 的 venv 已安装 aiosqlite）：
    backend-web/.venv/Scripts/python.exe -m unittest common.tests.test_ai_block_ordered_users -v

覆盖口径：
1. 仅当买家在当前账号存在「进行中/未完结的有效订单」时才拦截 AI 回复
2. 无效状态（待付款/关闭/取消/已退款）与完结状态（completed/交易成功/已完成）不拦截
3. pending_ship / shipped / refunding / unknown / 中文旧状态 等其余状态按保守策略拦截
4. 仅统计当前账号、售出方向（order_role='sold'）且 owner_id 匹配的订单，
   不跨账号、不统计买入单
5. buyer_id 为空/None/空白 不拦截
6. get_ai_reply 调用点：拦截时返回 None 并写入兼容的 trace 字段；
   订单已完结时不再拦截，继续走 AI 判定流程
7. 开关值实时读取：管理端修改开关后在线实例无需重启即生效
8. 查询异常兜底：不抛异常且返回不拦截
"""
from __future__ import annotations

import asyncio
import os
import sys
import unittest
import unittest.mock

# 让测试可以直接以脚本方式运行，也能被 unittest discover 发现
REPO_ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
if REPO_ROOT not in sys.path:
    sys.path.insert(0, REPO_ROOT)
# auto_reply_service 按 `from app.services...` 导入 websocket 应用包
WEBSOCKET_DIR = os.path.join(REPO_ROOT, "websocket")
if WEBSOCKET_DIR not in sys.path:
    sys.path.insert(0, WEBSOCKET_DIR)

from sqlalchemy import delete, update  # noqa: E402
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine  # noqa: E402

from common.db.base_class import Base  # noqa: E402
from common.models.xy_account import XYAccount  # noqa: E402
from common.models.xy_order import XYOrder  # noqa: E402

ACCOUNT_A = "acc_aaa"
ACCOUNT_B = "acc_bbb"
OWNER_ID = 1
BUYER_ID = "buyer_111"
ITEM_ID = "item_111"


def _run(coro):
    """在独立事件循环中执行协程（等价 asyncio.run，兼容 unittest 生命周期）"""
    return asyncio.run(coro)


def _make_test_session_maker():
    """构造内存 SQLite 会话工厂（aiosqlite），建本测试涉及的订单/账号表。

    XYOrder/XYAccount 主键为 BigInteger，SQLite 下不自增，测试数据需显式给定主键。
    """
    engine = create_async_engine("sqlite+aiosqlite:///:memory:")

    async def _create_tables() -> None:
        async with engine.begin() as conn:
            await conn.run_sync(
                lambda sync_conn: Base.metadata.create_all(
                    sync_conn,
                    tables=[XYOrder.__table__, XYAccount.__table__],
                )
            )

    _run(_create_tables())
    return async_sessionmaker(engine, expire_on_commit=False), engine


class _OrderTestBase(unittest.TestCase):
    """内存 SQLite + AutoReplyService 实例 + 订单种子辅助"""

    def setUp(self):
        from app.services.xianyu.auto_reply_service import AutoReplyService

        self.service = AutoReplyService(ACCOUNT_A, xianyu_instance=None)
        self._session_maker, self._engine = _make_test_session_maker()
        self.addCleanup(lambda: _run(self._engine.dispose()))
        self._next_order_id = 1

    def _insert_orders(self, *orders):
        """清空订单表后写入测试订单。

        orders 元素为 dict，支持 key: status(必填)、account_id、buyer_id、
        order_role、owner_id。
        """

        async def _do():
            async with self._session_maker() as session:
                await session.execute(delete(XYOrder))
                for spec in orders:
                    order_id = self._next_order_id
                    self._next_order_id += 1
                    session.add(XYOrder(
                        id=order_id,
                        owner_id=spec.get("owner_id", OWNER_ID),
                        order_no=f"NO-{order_id}",
                        status=spec["status"],
                        account_id=spec.get("account_id", ACCOUNT_A),
                        buyer_id=spec.get("buyer_id", BUYER_ID),
                        item_id=ITEM_ID,
                        order_role=spec.get("order_role", "sold"),
                    ))
                await session.commit()

        _run(_do())

    def _has_blocking_order(self, buyer_user_id=BUYER_ID, owner_id=OWNER_ID):
        async def _do():
            async with self._session_maker() as session:
                return await self.service._has_blocking_order_for_ai_block(
                    session, buyer_user_id, owner_id=owner_id
                )

        return _run(_do())


class AiBlockOrderedUsersJudgementTests(_OrderTestBase):
    """直接测试 AutoReplyService._has_blocking_order_for_ai_block 的 SQL 判定"""

    # ---- a. 无订单 ----

    def test_no_orders_does_not_block(self):
        self._insert_orders()
        self.assertFalse(self._has_blocking_order())

    # ---- b. 待付款不计入有效订单 ----

    def test_pending_payment_statuses_do_not_block(self):
        for status in ("pending_payment", "待付款"):
            with self.subTest(status=status):
                self._insert_orders({"status": status})
                self.assertFalse(self._has_blocking_order())

    # ---- c. 关闭/取消/退款不拦截 ----

    def test_closed_cancelled_refunded_statuses_do_not_block(self):
        statuses = (
            "cancelled", "已关闭", "closed", "交易关闭",
            "refunded", "退款成功", "已退款", "退款关闭",
        )
        for status in statuses:
            with self.subTest(status=status):
                self._insert_orders({"status": status})
                self.assertFalse(self._has_blocking_order())

    # ---- d. 进行中状态拦截（含退款中） ----

    def test_in_progress_statuses_block(self):
        for status in ("pending_ship", "shipped", "refunding"):
            with self.subTest(status=status):
                self._insert_orders({"status": status})
                self.assertTrue(self._has_blocking_order())

    # ---- e. 首单完结后放开（含历史中文完结状态） ----

    def test_completed_statuses_do_not_block(self):
        for status in ("completed", "交易成功", "已完成"):
            with self.subTest(status=status):
                self._insert_orders({"status": status})
                self.assertFalse(self._has_blocking_order())

    def test_legacy_chinese_active_status_blocks(self):
        # "待发货"（旧中文活跃状态）仍为进行中 → 拦截；"已发货" 同样拦截
        for status in ("待发货", "已发货"):
            with self.subTest(status=status):
                self._insert_orders({"status": status})
                self.assertTrue(self._has_blocking_order())

    # ---- f. 有完结单同时存在进行中单 → 仍拦截 ----

    def test_completed_plus_in_progress_still_blocks(self):
        self._insert_orders(
            {"status": "completed"},
            {"status": "pending_ship"},
        )
        self.assertTrue(self._has_blocking_order())

    # ---- g. 仅统计当前账号订单，不跨账号 ----

    def test_other_account_order_does_not_block(self):
        self._insert_orders({"status": "pending_ship", "account_id": ACCOUNT_B})
        self.assertFalse(self._has_blocking_order())

    def test_other_account_in_progress_not_counted_for_current_account(self):
        # 当前账号只有完结单，其他账号有进行中单：当前账号不拦截
        self._insert_orders(
            {"status": "completed", "account_id": ACCOUNT_A},
            {"status": "pending_ship", "account_id": ACCOUNT_B},
        )
        self.assertFalse(self._has_blocking_order())

    def test_null_account_id_order_does_not_block(self):
        self._insert_orders({"status": "pending_ship", "account_id": None})
        self.assertFalse(self._has_blocking_order())

    def test_other_owner_order_does_not_block(self):
        # owner_id 不匹配（复合索引前缀条件）：不命中、不拦截
        self._insert_orders({"status": "pending_ship", "owner_id": OWNER_ID + 1})
        self.assertFalse(self._has_blocking_order(owner_id=OWNER_ID))
        # 匹配 owner_id 时才拦截
        self.assertTrue(self._has_blocking_order(owner_id=OWNER_ID + 1))

    # ---- h. 仅统计售出订单 ----

    def test_bought_order_does_not_block(self):
        self._insert_orders({"status": "pending_ship", "order_role": "bought"})
        self.assertFalse(self._has_blocking_order())

    # ---- i. 买家 ID 为空/None/空白 不拦截 ----

    def test_empty_buyer_id_does_not_block(self):
        self._insert_orders({"status": "pending_ship", "buyer_id": BUYER_ID})
        for buyer_id in (None, "", "   "):
            with self.subTest(buyer_id=buyer_id):
                self.assertFalse(self._has_blocking_order(buyer_id))

    def test_buyer_id_is_normalized_before_query(self):
        # 入参首尾空白/非字符串归一化后仍能命中订单
        self._insert_orders({"status": "pending_ship", "buyer_id": BUYER_ID})
        self.assertTrue(self._has_blocking_order(f"  {BUYER_ID}  "))

    # ---- j. 未识别状态按保守策略拦截 ----

    def test_unknown_and_unmapped_statuses_block(self):
        for status in ("unknown", "pending", "paid", "processing", "自定义旧状态"):
            with self.subTest(status=status):
                self._insert_orders({"status": status})
                self.assertTrue(self._has_blocking_order())

    # ---- k. 查询异常兜底：不抛异常且返回 False ----

    def test_query_exception_returns_false_without_raising(self):
        class _BoomSession:
            async def execute(self, *args, **kwargs):
                raise RuntimeError("db down")

        result = _run(self.service._has_blocking_order_for_ai_block(
            _BoomSession(), BUYER_ID, owner_id=OWNER_ID
        ))
        self.assertFalse(result)


class AiBlockOrderedUsersGetAiReplyTests(_OrderTestBase):
    """get_ai_reply 调用点集成：拦截语义、trace 兼容与开关实时生效"""

    def setUp(self):
        super().setUp()
        self.engine_module = __import__(
            "app.services.xianyu.ai_reply_engine", fromlist=["get_ai_reply_engine"]
        )

    def _seed_account(self, flag: bool):
        async def _do():
            async with self._session_maker() as session:
                session.add(XYAccount(
                    id=1,
                    owner_id=OWNER_ID,
                    account_id=ACCOUNT_A,
                    cookie="cookie-a",
                    login_method="qr",
                    ai_reply_block_ordered_users=flag,
                ))
                await session.commit()

        _run(_do())

    def _update_account_flag(self, flag: bool):
        async def _do():
            async with self._session_maker() as session:
                await session.execute(
                    update(XYAccount)
                    .where(XYAccount.account_id == ACCOUNT_A)
                    .values(ai_reply_block_ordered_users=flag)
                )
                await session.commit()

        _run(_do())

    def _make_account(self, flag=True):
        return XYAccount(
            id=1,
            owner_id=OWNER_ID,
            account_id=ACCOUNT_A,
            cookie="cookie-a",
            login_method="qr",
            ai_reply_block_ordered_users=flag,
        )

    def _call_get_ai_reply(self, trace=None, item_id=ITEM_ID):
        async def _do():
            async with self._session_maker() as session:
                return await self.service.get_ai_reply(
                    session=session,
                    send_user_name="买家",
                    send_user_id=BUYER_ID,
                    send_message="在吗",
                    item_id=item_id,
                    chat_id="chat_1",
                )

        self.service._reply_trace_var.set(trace)
        try:
            return _run(_do())
        finally:
            self.service._reply_trace_var.set(None)

    def test_blocking_order_skips_ai_and_keeps_trace_compat(self):
        # 无账号行（如测试桩/异常场景）→ 实时查询为 None，回退缓存开关值
        self._insert_orders({"status": "pending_ship"})
        self.service._account = self._make_account(flag=True)
        trace = {}
        fake_engine = unittest.mock.Mock()
        fake_engine.is_ai_enabled = unittest.mock.AsyncMock(return_value=True)

        with unittest.mock.patch.object(
            self.engine_module, "get_ai_reply_engine", return_value=fake_engine
        ):
            result = self._call_get_ai_reply(trace=trace)

        self.assertIsNone(result)
        snapshot = trace["context_snapshot"]
        self.assertEqual(snapshot["ai_blocked_reason"], "ordered_user")
        self.assertTrue(snapshot["buyer_has_orders"])
        fake_engine.is_ai_enabled.assert_not_awaited()

    def test_completed_order_proceeds_past_block_check(self):
        self._insert_orders({"status": "completed"})
        self.service._account = self._make_account(flag=True)
        trace = {}
        fake_engine = unittest.mock.Mock()
        fake_engine.is_ai_enabled = unittest.mock.AsyncMock(return_value=False)

        with unittest.mock.patch.object(
            self.engine_module, "get_ai_reply_engine", return_value=fake_engine
        ):
            result = self._call_get_ai_reply(trace=trace)

        self.assertIsNone(result)
        # 不再被“已下单用户禁止AI回复”拦截，继续进入 AI 启用判定
        fake_engine.is_ai_enabled.assert_awaited_once()
        self.assertNotIn("ai_blocked_reason", trace.get("context_snapshot") or {})

    def test_switch_change_takes_effect_without_restart(self):
        """M-1 修复验证：管理端改开关后在线连接实时生效（不依赖 _account 缓存）"""
        self._seed_account(flag=False)
        fake_engine = unittest.mock.Mock()
        fake_engine.is_ai_enabled = unittest.mock.AsyncMock(return_value=False)

        with unittest.mock.patch.object(
            self.engine_module, "get_ai_reply_engine", return_value=fake_engine
        ):
            # 第 1 次调用：首次加载并缓存 account（开关 False），进入 AI 判定
            trace1 = {}
            self.assertIsNone(self._call_get_ai_reply(trace=trace1))
            self.assertEqual(fake_engine.is_ai_enabled.await_count, 1)
            self.assertIsNotNone(self.service._account)
            self.assertFalse(self.service._account.ai_reply_block_ordered_users)
            self.assertNotIn("ai_blocked_reason", trace1.get("context_snapshot") or {})

            # 管理端开启开关并插入进行中订单
            self._update_account_flag(True)
            self._insert_orders({"status": "pending_ship"})

            # 第 2 次调用：缓存对象仍为 False，但实时查询读到 True → 拦截
            trace2 = {}
            self.assertIsNone(self._call_get_ai_reply(trace=trace2))
            self.assertFalse(self.service._account.ai_reply_block_ordered_users)
            self.assertEqual(fake_engine.is_ai_enabled.await_count, 1)
            snapshot2 = trace2["context_snapshot"]
            self.assertEqual(snapshot2["ai_blocked_reason"], "ordered_user")
            self.assertTrue(snapshot2["buyer_has_orders"])

            # 管理端关闭开关：即使仍有进行中订单也不再拦截，继续进入 AI 判定
            self._update_account_flag(False)
            trace3 = {}
            self.assertIsNone(self._call_get_ai_reply(trace=trace3))
            self.assertEqual(fake_engine.is_ai_enabled.await_count, 2)
            self.assertNotIn("ai_blocked_reason", trace3.get("context_snapshot") or {})

    def test_completed_order_full_ai_flow_without_block_reason(self):
        """订单已完结 + AI 启用：完整走通 AI 流程，trace 无 ai_blocked_reason"""
        self._seed_account(flag=True)
        self._insert_orders({"status": "completed"})
        trace = {}
        fake_engine = unittest.mock.Mock()
        fake_engine.is_ai_enabled = unittest.mock.AsyncMock(return_value=True)
        fake_engine.get_ai_settings = unittest.mock.AsyncMock(return_value={})
        fake_engine._get_api_provider_name = unittest.mock.Mock(
            return_value="openai_compatible"
        )
        fake_engine.generate_reply = unittest.mock.AsyncMock(return_value="AI 正常回复")

        with unittest.mock.patch.object(
            self.engine_module, "get_ai_reply_engine", return_value=fake_engine
        ):
            # item_id=None 避免查询本测试未创建的 xy_catalog_items 表
            result = self._call_get_ai_reply(trace=trace, item_id=None)

        self.assertEqual(result, "AI 正常回复")
        self.assertEqual(trace["reply_strategy"], "ai")
        self.assertNotIn("ai_blocked_reason", trace.get("context_snapshot") or {})


if __name__ == "__main__":
    unittest.main()
