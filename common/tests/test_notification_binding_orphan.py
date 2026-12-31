"""闲鱼账号删除重建后通知绑定孤儿记录回归测试。

运行方式（在仓库根目录执行）：
    backend-web/.venv/Scripts/python.exe -m unittest common.tests.test_notification_binding_orphan -v

覆盖范围：
1. common.db.compat.get_account_notifications / get_notification_config /
   get_all_message_notifications 忽略 account_pk 不存在或 owner/账号不匹配的孤儿绑定，
   有效绑定正常返回。
2. backend-web AccountService.delete_account 在同一事务内清理该账号的通知绑定
   （包含 account_pk 已失效但 account_identifier 匹配的历史孤儿绑定），且不影响其他绑定。
3. backend-web MessageNotificationService.delete_for_account 可按 owner_id +
   account_pk/account_identifier 清理历史孤儿绑定。
4. scheduler send_notification_to_owner 在指定 account_id 时忽略孤儿绑定。

测试使用 SQLite 内存库与真实 ORM 模型（BigInteger 主键显式赋值），
并 mock db_manager._run_async，避免连接真实 MySQL 或修改生产库数据。
"""
from __future__ import annotations

import asyncio
import os
import sys
import unittest
from importlib.util import module_from_spec, spec_from_file_location
from unittest import mock

# 让测试可以直接以脚本方式运行，也能被 unittest discover 发现
REPO_ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
if REPO_ROOT not in sys.path:
    sys.path.insert(0, REPO_ROOT)
BACKEND_WEB_DIR = os.path.join(REPO_ROOT, "backend-web")

from sqlalchemy import select  # noqa: E402
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine  # noqa: E402

from common.db.base_class import Base  # noqa: E402
from common.db.compat import db_manager  # noqa: E402
from common.models.message_notification import MessageNotification  # noqa: E402
from common.models.notification_channel import NotificationChannel  # noqa: E402
from common.models.xy_account import XYAccount  # noqa: E402

ACCOUNT_ID = "2223292603235"
OWNER_ID = 1
CURRENT_ACCOUNT_PK = 5
DELETED_ACCOUNT_PK = 4

_BACKEND_SERVICES = None


def _load_backend_services():
    """隔离导入 backend-web 的账号/通知服务，避免与其他测试的 websocket app 包冲突。"""
    global _BACKEND_SERVICES
    if _BACKEND_SERVICES is not None:
        return _BACKEND_SERVICES

    saved_app_modules = {
        name: module
        for name, module in list(sys.modules.items())
        if name == "app" or name.startswith("app.")
    }
    for name in list(saved_app_modules):
        del sys.modules[name]
    path_before = list(sys.path)
    if BACKEND_WEB_DIR in sys.path:
        sys.path.remove(BACKEND_WEB_DIR)
    sys.path.insert(0, BACKEND_WEB_DIR)
    try:
        from app.modules.accounts.services.account import AccountService
        from app.modules.notifications.services.notification import MessageNotificationService
    finally:
        for name in list(sys.modules):
            if name == "app" or name.startswith("app."):
                del sys.modules[name]
        sys.modules.update(saved_app_modules)
        sys.path[:] = path_before

    _BACKEND_SERVICES = (AccountService, MessageNotificationService)
    return _BACKEND_SERVICES


def _load_scheduler_notifier():
    """按文件路径加载调度器通知模块（该模块仅依赖 common.*，不会与 app 包冲突）。"""
    module_path = os.path.join(
        REPO_ROOT, "scheduler", "app", "services", "scheduler", "notifier.py"
    )
    spec = spec_from_file_location("_test_scheduler_notifier", module_path)
    module = module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class NotificationBindingOrphanTests(unittest.TestCase):
    def setUp(self):
        self.loop = asyncio.new_event_loop()
        self.engine = create_async_engine("sqlite+aiosqlite:///:memory:")
        self.session_maker = async_sessionmaker(self.engine, expire_on_commit=False)
        self.addCleanup(self._dispose_engine_and_loop)
        self.run_async(self._create_tables())

        self._db_patch = mock.patch.object(
            db_manager,
            "_run_async",
            new=lambda async_func: self.loop.run_until_complete(async_func(self.session_maker)),
        )
        self._db_patch.start()
        self.addCleanup(self._db_patch.stop)

        self.AccountService, self.MessageNotificationService = _load_backend_services()

    def _dispose_engine_and_loop(self):
        self.loop.run_until_complete(self.engine.dispose())
        self.loop.close()

    def run_async(self, coro):
        return self.loop.run_until_complete(coro)

    async def _create_tables(self):
        async with self.engine.begin() as conn:
            await conn.run_sync(
                lambda sync_conn: Base.metadata.create_all(
                    sync_conn,
                    tables=[
                        XYAccount.__table__,
                        NotificationChannel.__table__,
                        MessageNotification.__table__,
                    ],
                )
            )

    def test_get_account_notifications_ignores_orphan_and_returns_valid_binding(self):
        async def _seed_orphan_and_mismatch():
            async with self.session_maker() as session:
                session.add_all(
                    [
                        XYAccount(
                            id=CURRENT_ACCOUNT_PK,
                            owner_id=OWNER_ID,
                            account_id=ACCOUNT_ID,
                            cookie="",
                            login_method="manual",
                            status="active",
                        ),
                        NotificationChannel(
                            id=1,
                            owner_id=OWNER_ID,
                            name="飞书-孤儿渠道",
                            channel_type="feishu",
                            config_payload={},
                            enabled=True,
                            is_deleted=False,
                        ),
                        NotificationChannel(
                            id=2,
                            owner_id=OWNER_ID,
                            name="飞书-有效渠道",
                            channel_type="feishu",
                            config_payload={},
                            enabled=True,
                            is_deleted=False,
                        ),
                        # 孤儿绑定：account_pk=4 对应旧账号已删除
                        MessageNotification(
                            id=5,
                            owner_id=OWNER_ID,
                            account_pk=DELETED_ACCOUNT_PK,
                            account_identifier=ACCOUNT_ID,
                            channel_id=1,
                            enabled=True,
                            notify_types="chat,delivery,account,monitor",
                            is_deleted=False,
                        ),
                        # 错配绑定：账号主键存在但 owner 与账号不一致
                        MessageNotification(
                            id=8,
                            owner_id=2,
                            account_pk=CURRENT_ACCOUNT_PK,
                            account_identifier=ACCOUNT_ID,
                            channel_id=1,
                            enabled=True,
                            notify_types="chat,delivery,account,monitor",
                            is_deleted=False,
                        ),
                    ]
                )
                await session.commit()

        self.run_async(_seed_orphan_and_mismatch())

        self.assertEqual(db_manager.get_account_notifications(ACCOUNT_ID, notify_type="chat"), [])
        self.assertEqual(db_manager.get_account_notifications(ACCOUNT_ID), [])
        self.assertIsNone(db_manager.get_notification_config(ACCOUNT_ID))
        self.assertEqual(db_manager.get_all_message_notifications(), {})

        async def _seed_valid():
            async with self.session_maker() as session:
                session.add(
                    MessageNotification(
                        id=6,
                        owner_id=OWNER_ID,
                        account_pk=CURRENT_ACCOUNT_PK,
                        account_identifier=ACCOUNT_ID,
                        channel_id=2,
                        enabled=True,
                        notify_types="chat,delivery,account,monitor",
                        is_deleted=False,
                    )
                )
                await session.commit()

        self.run_async(_seed_valid())

        notifications = db_manager.get_account_notifications(ACCOUNT_ID, notify_type="chat")
        self.assertEqual([item["id"] for item in notifications], [6])
        self.assertEqual(notifications[0]["channel_id"], 2)

        config = db_manager.get_notification_config(ACCOUNT_ID)
        self.assertIsNotNone(config)
        self.assertEqual(config["id"], 6)
        self.assertEqual(config["channel_id"], 2)

        all_notifications = db_manager.get_all_message_notifications()
        self.assertEqual(set(all_notifications.keys()), {ACCOUNT_ID})
        self.assertEqual([item["id"] for item in all_notifications[ACCOUNT_ID]], [6])

    def test_delete_account_cleans_bindings_including_orphan_identifier(self):
        async def _seed():
            async with self.session_maker() as session:
                session.add_all(
                    [
                        XYAccount(
                            id=CURRENT_ACCOUNT_PK,
                            owner_id=OWNER_ID,
                            account_id=ACCOUNT_ID,
                            cookie="",
                            login_method="manual",
                            status="active",
                        ),
                        XYAccount(
                            id=6,
                            owner_id=OWNER_ID,
                            account_id="other-account",
                            cookie="",
                            login_method="manual",
                            status="active",
                        ),
                        NotificationChannel(
                            id=1,
                            owner_id=OWNER_ID,
                            name="飞书",
                            channel_type="feishu",
                            config_payload={},
                            enabled=True,
                            is_deleted=False,
                        ),
                        NotificationChannel(
                            id=3,
                            owner_id=2,
                            name="其他用户渠道",
                            channel_type="feishu",
                            config_payload={},
                            enabled=True,
                            is_deleted=False,
                        ),
                        # 历史孤儿绑定（account_pk=旧账号4，但 account_identifier 匹配当前账号）
                        MessageNotification(
                            id=5,
                            owner_id=OWNER_ID,
                            account_pk=DELETED_ACCOUNT_PK,
                            account_identifier=ACCOUNT_ID,
                            channel_id=1,
                            enabled=True,
                            notify_types="chat,delivery,account,monitor",
                            is_deleted=False,
                        ),
                        # 当前账号的正常绑定
                        MessageNotification(
                            id=6,
                            owner_id=OWNER_ID,
                            account_pk=CURRENT_ACCOUNT_PK,
                            account_identifier=ACCOUNT_ID,
                            channel_id=1,
                            enabled=True,
                            notify_types="chat,delivery,account,monitor",
                            is_deleted=False,
                        ),
                        # 同 owner 其他账号的绑定：不应被误删
                        MessageNotification(
                            id=7,
                            owner_id=OWNER_ID,
                            account_pk=6,
                            account_identifier="other-account",
                            channel_id=1,
                            enabled=True,
                            notify_types="chat,delivery,account,monitor",
                            is_deleted=False,
                        ),
                        # 其他 owner 的相同 account_identifier：不应被误删
                        MessageNotification(
                            id=8,
                            owner_id=2,
                            account_pk=99,
                            account_identifier=ACCOUNT_ID,
                            channel_id=3,
                            enabled=True,
                            notify_types="chat,delivery,account,monitor",
                            is_deleted=False,
                        ),
                    ]
                )
                await session.commit()

        self.run_async(_seed())

        async def _delete_account():
            async with self.session_maker() as session:
                account = (
                    await session.execute(
                        select(XYAccount).where(XYAccount.id == CURRENT_ACCOUNT_PK)
                    )
                ).scalars().one()
                await self.AccountService(session).delete_account(account)

        self.run_async(_delete_account())

        async def _fetch_state():
            async with self.session_maker() as session:
                notification_ids = set(
                    (await session.execute(select(MessageNotification.id))).scalars().all()
                )
                account_ids = set(
                    (await session.execute(select(XYAccount.id))).scalars().all()
                )
            return notification_ids, account_ids

        notification_ids, account_ids = self.run_async(_fetch_state())
        self.assertEqual(notification_ids, {7, 8})
        self.assertEqual(account_ids, {6})

    def test_delete_for_account_removes_orphan_binding(self):
        async def _seed():
            async with self.session_maker() as session:
                session.add_all(
                    [
                        XYAccount(
                            id=CURRENT_ACCOUNT_PK,
                            owner_id=OWNER_ID,
                            account_id=ACCOUNT_ID,
                            cookie="",
                            login_method="manual",
                            status="active",
                        ),
                        NotificationChannel(
                            id=1,
                            owner_id=OWNER_ID,
                            name="飞书",
                            channel_type="feishu",
                            config_payload={},
                            enabled=True,
                            is_deleted=False,
                        ),
                        # 历史孤儿绑定
                        MessageNotification(
                            id=5,
                            owner_id=OWNER_ID,
                            account_pk=DELETED_ACCOUNT_PK,
                            account_identifier=ACCOUNT_ID,
                            channel_id=1,
                            enabled=True,
                            notify_types="chat,delivery,account,monitor",
                            is_deleted=False,
                        ),
                        # 当前账号正常绑定
                        MessageNotification(
                            id=6,
                            owner_id=OWNER_ID,
                            account_pk=CURRENT_ACCOUNT_PK,
                            account_identifier=ACCOUNT_ID,
                            channel_id=1,
                            enabled=True,
                            notify_types="chat,delivery,account,monitor",
                            is_deleted=False,
                        ),
                        # 其他账号的绑定：不应被误删
                        MessageNotification(
                            id=7,
                            owner_id=OWNER_ID,
                            account_pk=6,
                            account_identifier="other-account",
                            channel_id=1,
                            enabled=True,
                            notify_types="chat,delivery,account,monitor",
                            is_deleted=False,
                        ),
                    ]
                )
                await session.commit()

        self.run_async(_seed())

        async def _delete():
            async with self.session_maker() as session:
                return await self.MessageNotificationService(session).delete_for_account(
                    OWNER_ID, ACCOUNT_ID
                )

        self.assertTrue(self.run_async(_delete()))

        async def _remaining_ids():
            async with self.session_maker() as session:
                return set(
                    (await session.execute(select(MessageNotification.id))).scalars().all()
                )

        self.assertEqual(self.run_async(_remaining_ids()), {7})
        # 清理后再次调用应无记录可删
        self.assertFalse(self.run_async(_delete()))

    def test_scheduler_notifier_ignores_orphan_binding(self):
        notifier = _load_scheduler_notifier()

        async def _seed_orphan():
            async with self.session_maker() as session:
                session.add_all(
                    [
                        XYAccount(
                            id=CURRENT_ACCOUNT_PK,
                            owner_id=OWNER_ID,
                            account_id=ACCOUNT_ID,
                            cookie="",
                            login_method="manual",
                            status="active",
                        ),
                        NotificationChannel(
                            id=1,
                            owner_id=OWNER_ID,
                            name="飞书",
                            channel_type="feishu",
                            config_payload={},
                            enabled=True,
                            is_deleted=False,
                        ),
                        MessageNotification(
                            id=5,
                            owner_id=OWNER_ID,
                            account_pk=DELETED_ACCOUNT_PK,
                            account_identifier=ACCOUNT_ID,
                            channel_id=1,
                            enabled=True,
                            notify_types="chat,delivery,account,monitor",
                            is_deleted=False,
                        ),
                    ]
                )
                await session.commit()

        self.run_async(_seed_orphan())

        async def _send():
            return await notifier.send_notification_to_owner(
                OWNER_ID, "测试消息", account_id=ACCOUNT_ID
            )

        with (
            mock.patch.object(notifier, "async_session_maker", self.session_maker),
            mock.patch.object(
                notifier, "send_feishu_notification", new=mock.AsyncMock(return_value=True)
            ) as send_mock,
        ):
            self.assertEqual(self.run_async(_send()), 0)
            self.assertEqual(send_mock.await_count, 0)

            async def _seed_valid():
                async with self.session_maker() as session:
                    session.add(
                        MessageNotification(
                            id=6,
                            owner_id=OWNER_ID,
                            account_pk=CURRENT_ACCOUNT_PK,
                            account_identifier=ACCOUNT_ID,
                            channel_id=1,
                            enabled=True,
                            notify_types="chat,delivery,account,monitor",
                            is_deleted=False,
                        )
                    )
                    await session.commit()

            self.run_async(_seed_valid())
            self.assertEqual(self.run_async(_send()), 1)
            self.assertEqual(send_mock.await_count, 1)


if __name__ == "__main__":
    unittest.main()
