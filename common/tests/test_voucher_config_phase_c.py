"""Phase C 修复回归测试。

覆盖：
1. H-1：通用 update_item 不能写 voucher_config_id；bind_voucher_config 按 owner+item 写入/解绑，
   不影响其他 owner 的同 item_id 目录行
2. P2-1：使用规则内容变化重置 confirmed_at，无变化保持原值
3. P3-3/L-1：配置解析 helper 内连接校验配置存在，管理员可跨归属绑定
4. 配置/配置门店/套餐/使用规则/ai-prompt 路由函数级权限校验与配置删除级联解绑

说明：迁移逻辑依赖 MySQL 专用语法（information_schema/临时表/INSERT...SELECT），
本文件不覆盖，需联调环境对真实 MySQL 8 执行一次 ensure_voucher_schema 验证。
"""
from __future__ import annotations

import asyncio
import os
import sys
import unittest
import unittest.mock
from datetime import datetime

REPO_ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
if REPO_ROOT not in sys.path:
    sys.path.insert(0, REPO_ROOT)
BACKEND_WEB_DIR = os.path.join(REPO_ROOT, "backend-web")

from pydantic import ValidationError  # noqa: E402
from sqlalchemy import func, select  # noqa: E402
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine  # noqa: E402

from common.db.base_class import Base  # noqa: E402
from common.models.user import User  # noqa: E402
from common.models.xy_account import XYAccount  # noqa: E402
from common.models.xy_catalog_item import XYCatalogItem  # noqa: E402
from common.models.xy_voucher_config import VoucherConfig  # noqa: E402
from common.models.xy_voucher_package import VoucherPackage  # noqa: E402
from common.models.xy_voucher_product_store import VoucherProductStore  # noqa: E402
from common.models.xy_voucher_store import VoucherStore  # noqa: E402
from common.models.xy_voucher_usage_rule import VoucherUsageRule  # noqa: E402
from common.services.items.item_service import ItemService  # noqa: E402
from websocket.app.services.xianyu import agent_tools  # noqa: E402

# 后端路由模块延迟加载：避免后端 app 包与 websocket 的 app 包（test_ai_agent_reply 使用）
# 在 sys.modules 同名冲突；运行时临时切换并恢复。
config_stores = None
configs = None
packages = None
usage_rules = None
ai_prompt = None
detail = None
_BACKEND_ROUTERS = None


def _load_backend_routers():
    """隔离导入 backend-web 的 voucher/items 路由模块（不污染 websocket 的 app 包）。"""
    global _BACKEND_ROUTERS
    if _BACKEND_ROUTERS is not None:
        return _BACKEND_ROUTERS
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
        import app.api  # noqa: F401  # 先完成路由包初始化，避免子模块循环导入
        from app.modules.items.routers.items import ai_prompt as _ai_prompt
        from app.modules.items.routers.items import detail as _detail
        from app.modules.items.routers.voucher import (
            config_stores as _config_stores,
            configs as _configs,
            packages as _packages,
            usage_rules as _usage_rules,
        )
        _BACKEND_ROUTERS = (
            _configs, _config_stores, _packages, _usage_rules, _ai_prompt, _detail
        )
    finally:
        for name in list(sys.modules):
            if name == "app" or name.startswith("app."):
                del sys.modules[name]
        sys.modules.update(saved_app_modules)
        sys.path[:] = path_before
    return _BACKEND_ROUTERS


def _run(coro):
    """在独立事件循环中执行协程（与现有 common/tests 风格一致）"""
    return asyncio.run(coro)


def _make_session_maker():
    """构造内存 SQLite 会话工厂（仅建 Phase C 相关表）"""
    engine = create_async_engine("sqlite+aiosqlite:///:memory:")
    tables = [
        XYCatalogItem.__table__,
        VoucherConfig.__table__,
        VoucherStore.__table__,
        VoucherProductStore.__table__,
        VoucherPackage.__table__,
        VoucherUsageRule.__table__,
    ]

    async def _create_tables() -> None:
        async with engine.begin() as conn:
            await conn.run_sync(
                lambda sync_conn, ts=tables: Base.metadata.create_all(sync_conn, tables=ts)
            )

    _run(_create_tables())
    return async_sessionmaker(engine, expire_on_commit=False), engine


def _make_user(user_id: int, *, is_admin: bool = False) -> User:
    user = User(id=user_id, username=f"user{user_id}", email=f"user{user_id}@example.com", password_hash="x")
    user.is_admin = is_admin
    return user


class _FakeAccountService:
    """路由函数级测试用的最小账号服务替身"""

    def __init__(self, account: XYAccount):
        self.account = account

    async def get_account_for_user(self, owner_id: int | None, cookie_id: str):
        if self.account.account_id != cookie_id:
            return None
        if owner_id is not None and owner_id != self.account.owner_id:
            return None
        return self.account


class VoucherTestBase(unittest.TestCase):
    def setUp(self):
        self._session_maker, self._engine = _make_session_maker()
        self.addCleanup(self._dispose_engine)

    def _dispose_engine(self):
        _run(self._engine.dispose())


class ItemVoucherBindingTests(VoucherTestBase):
    """H-1：通用更新入口与专用绑定方法"""

    def setUp(self):
        super().setUp()
        async def _seed():
            async with self._session_maker() as session:
                session.add_all([
                    XYCatalogItem(
                        id=1, owner_id=1, account_pk=11, item_id="ITEM-X",
                        created_at=datetime(2026, 1, 1), voucher_config_id=7,
                    ),
                    XYCatalogItem(
                        id=2, owner_id=1, account_pk=12, item_id="ITEM-X",
                        created_at=datetime(2026, 1, 2), voucher_config_id=None,
                    ),
                    XYCatalogItem(
                        id=3, owner_id=2, account_pk=21, item_id="ITEM-X",
                        created_at=datetime(2026, 1, 1), voucher_config_id=None,
                    ),
                ])
                await session.commit()
        _run(_seed())
        self.account = XYAccount(id=11, owner_id=1, account_id="acc11", cookie="c", login_method="qr")

    def test_update_item_cannot_write_voucher_config_id(self):
        async def _do():
            async with self._session_maker() as session:
                service = ItemService(session)
                ok = await service.update_item(self.account, "ITEM-X", {"voucher_config_id": 123})
                first = await session.get(XYCatalogItem, 1)
                return ok, first.voucher_config_id, first.metadata_json or {}

        ok, value, metadata = _run(_do())
        self.assertTrue(ok)
        self.assertEqual(value, 7)
        self.assertNotIn("voucher_config_id", metadata)

    def test_bind_voucher_config_updates_all_owner_item_rows_and_unbinds(self):
        async def _do():
            async with self._session_maker() as session:
                service = ItemService(session)
                bound = await service.bind_voucher_config(self.account, "ITEM-X", 77)
                rebound = await service.bind_voucher_config(self.account, "ITEM-X", 77)
                rows_bound = {
                    row.id: row.voucher_config_id
                    for row in (await session.execute(select(XYCatalogItem))).scalars().all()
                }
                unbound = await service.bind_voucher_config(self.account, "ITEM-X", None)
                rows_unbound = {
                    row.id: row.voucher_config_id
                    for row in (await session.execute(select(XYCatalogItem))).scalars().all()
                }
                missing = await service.bind_voucher_config(self.account, "ITEM-NOT-EXIST", 88)
                return bound, rebound, rows_bound, unbound, rows_unbound, missing

        bound, rebound, rows_bound, unbound, rows_unbound, missing = _run(_do())
        self.assertTrue(bound)
        self.assertTrue(rebound)
        # 同一 owner 下同一 item_id 的所有目录行都绑定，其他 owner 不受影响
        self.assertEqual(rows_bound, {1: 77, 2: 77, 3: None})
        self.assertTrue(unbound)
        self.assertEqual(rows_unbound, {1: None, 2: None, 3: None})
        self.assertFalse(missing)

    def test_update_item_ai_settings_single_transaction_and_rollback(self):
        async def _do():
            async with self._session_maker() as session:
                service = ItemService(session)
                updated = await service.update_item_ai_settings(
                    self.account,
                    "ITEM-X",
                    ai_prompt="新提示词",
                    ai_reply_enabled=True,
                    voucher_config_id=88,
                )
                rows = {
                    row.id: (row.ai_prompt, row.ai_reply_enabled, row.voucher_config_id)
                    for row in (await session.execute(select(XYCatalogItem))).scalars().all()
                }
                missing = await service.update_item_ai_settings(
                    self.account,
                    "ITEM-NOT-EXIST",
                    ai_prompt="x",
                    ai_reply_enabled=False,
                    voucher_config_id=None,
                )
                return updated, rows, missing

        updated, rows, missing = _run(_do())
        self.assertTrue(updated)
        # 目标账号商品行更新 ai 字段；同一 owner 下同 item 的所有目录行同步绑定配置；其他 owner 不变
        self.assertEqual(rows[1], ("新提示词", True, 88))
        self.assertEqual(rows[2], (None, False, 88))
        self.assertEqual(rows[3], (None, False, None))
        self.assertFalse(missing)

        async def _do_rollback():
            async with self._session_maker() as session:
                service = ItemService(session)
                with unittest.mock.patch.object(
                    session, "commit", side_effect=RuntimeError("commit failed")
                ):
                    with self.assertRaises(RuntimeError):
                        await service.update_item_ai_settings(
                            self.account,
                            "ITEM-X",
                            ai_prompt="回滚提示词",
                            ai_reply_enabled=True,
                            voucher_config_id=999,
                        )
                rows_after = {
                    row.id: (row.ai_prompt, row.ai_reply_enabled, row.voucher_config_id)
                    for row in (await session.execute(select(XYCatalogItem))).scalars().all()
                }
                return rows_after

        rows_after_rollback = _run(_do_rollback())
        # 同一事务失败整体回滚：不留下 ai 字段已改但绑定未生效的半更新
        self.assertEqual(rows_after_rollback[1], ("新提示词", True, 88))
        self.assertEqual(rows_after_rollback[2], (None, False, 88))
        self.assertEqual(rows_after_rollback[3], (None, False, None))

    def test_resolve_voucher_config_id_resolves_cross_owner_binding(self):
        async def _do():
            async with self._session_maker() as session:
                session.add_all([
                    VoucherConfig(id=1, owner_id=1, name="配置1", description=None),
                    VoucherConfig(id=2, owner_id=2, name="配置2", description=None),
                    XYCatalogItem(
                        id=10, owner_id=1, account_pk=11, item_id="ITEM-MATCH",
                        created_at=datetime(2026, 1, 1), voucher_config_id=1,
                    ),
                    XYCatalogItem(
                        id=11, owner_id=1, account_pk=11, item_id="ITEM-MISMATCH",
                        created_at=datetime(2026, 1, 1), voucher_config_id=2,
                    ),
                    # 同 item_id 多账号/多归属：最新行属于 owner2 / account_pk=21
                    XYCatalogItem(
                        id=19, owner_id=1, account_pk=12, item_id="ITEM-MULTI",
                        created_at=datetime(2026, 1, 1), voucher_config_id=2,
                    ),
                    XYCatalogItem(
                        id=20, owner_id=1, account_pk=11, item_id="ITEM-MULTI",
                        created_at=datetime(2026, 1, 2), voucher_config_id=1,
                    ),
                    XYCatalogItem(
                        id=21, owner_id=2, account_pk=21, item_id="ITEM-MULTI",
                        created_at=datetime(2026, 1, 3), voucher_config_id=2,
                    ),
                    # 指向不存在配置的记录：内连接校验后应返回 None
                    XYCatalogItem(
                        id=30, owner_id=1, account_pk=11, item_id="ITEM-BAD-CONFIG",
                        created_at=datetime(2026, 1, 1), voucher_config_id=999,
                    ),
                ])
                await session.commit()
                matched = await agent_tools._resolve_voucher_config_id(session, "ITEM-MATCH")
                mismatched = await agent_tools._resolve_voucher_config_id(session, "ITEM-MISMATCH")
                multi_acct11 = await agent_tools._resolve_voucher_config_id(
                    session, "ITEM-MULTI", account_pk=11
                )
                multi_acct12 = await agent_tools._resolve_voucher_config_id(
                    session, "ITEM-MULTI", account_pk=12
                )
                multi_acct21 = await agent_tools._resolve_voucher_config_id(
                    session, "ITEM-MULTI", account_pk=21
                )
                multi_latest = await agent_tools._resolve_voucher_config_id(session, "ITEM-MULTI")
                multi_missing_account = await agent_tools._resolve_voucher_config_id(
                    session, "ITEM-MULTI", account_pk=999
                )
                bad_config = await agent_tools._resolve_voucher_config_id(
                    session, "ITEM-BAD-CONFIG"
                )
                bad_config_scoped = await agent_tools._resolve_voucher_config_id(
                    session, "ITEM-BAD-CONFIG", account_pk=11
                )
                return (
                    matched, mismatched, multi_acct11, multi_acct12, multi_acct21,
                    multi_latest, multi_missing_account, bad_config, bad_config_scoped,
                )

        (
            matched, mismatched, multi_acct11, multi_acct12, multi_acct21,
            multi_latest, multi_missing_account, bad_config, bad_config_scoped,
        ) = _run(_do())
        # 管理员可跨归属绑定配置，解析 helper 仅内连接校验配置存在
        self.assertEqual(matched, 1)
        self.assertEqual(mismatched, 2)
        # account_pk 限定解析到本账号目录行的配置；不传时保持全局最新行口径
        self.assertEqual(multi_acct11, 1)
        self.assertEqual(multi_acct12, 2)
        self.assertEqual(multi_acct21, 2)
        self.assertEqual(multi_latest, 2)
        self.assertIsNone(multi_missing_account)
        # 内连接校验：配置不存在时返回 None（含带 account_pk 的场景）
        self.assertIsNone(bad_config)
        self.assertIsNone(bad_config_scoped)


class DetailVoucherFieldTests(unittest.TestCase):
    """H-1：通用商品更新入口必须剔除 voucher_config_id"""

    def test_update_item_detail_strips_voucher_config_id(self):
        global detail
        *_, detail = _load_backend_routers()
        captured: dict = {}

        class _FakeItemService:
            async def update_item(self, account, item_id, data):
                captured["item_id"] = item_id
                captured["data"] = data
                return True

        async def _do():
            return await detail.update_item(
                "acc11",
                "ITEM-X",
                {"price": "99", "voucher_config_id": 123},
                current_user=_make_user(1),
                account_service=_FakeAccountService(
                    XYAccount(id=11, owner_id=1, account_id="acc11", cookie="c", login_method="qr")
                ),
                item_service=_FakeItemService(),
            )

        response = _run(_do())
        self.assertTrue(response.success)
        self.assertEqual(captured["item_id"], "ITEM-X")
        self.assertEqual(captured["data"], {"price": "99"})
        self.assertNotIn("voucher_config_id", captured["data"])


class VoucherRouterPermissionTests(VoucherTestBase):
    """配置/门店关联/套餐/使用规则/ai-prompt 路由函数级测试"""

    def setUp(self):
        global config_stores, configs, packages, usage_rules, ai_prompt, detail
        super().setUp()
        configs, config_stores, packages, usage_rules, ai_prompt, detail = _load_backend_routers()
        self.user1 = _make_user(1)
        self.user2 = _make_user(2)
        self.admin = _make_user(99, is_admin=True)

    def test_config_update_delete_cross_user_rejected(self):
        async def _do():
            async with self._session_maker() as session:
                created = await configs.create_config(
                    configs.ConfigUpsertRequest(name="配置1", description=None),
                    current_user=self.user1,
                    session=session,
                )
                config_id = created.data["id"]
                updated = await configs.update_config(
                    config_id,
                    configs.ConfigUpsertRequest(name="被篡改", description=None),
                    current_user=self.user2,
                    session=session,
                )
                deleted = await configs.delete_config(
                    config_id, current_user=self.user2, session=session
                )
                listed = await configs.list_configs(
                    page=1, page_size=20, keyword="", current_user=self.user1, session=session
                )
                return updated, deleted, listed

        updated, deleted, listed = _run(_do())
        self.assertFalse(updated.success)
        self.assertFalse(deleted.success)
        self.assertEqual(listed.data["total"], 1)
        self.assertEqual(listed.data["list"][0]["name"], "配置1")

    def test_config_stores_batch_rejects_other_users_store(self):
        async def _do():
            async with self._session_maker() as session:
                config_id = (await configs.create_config(
                    configs.ConfigUpsertRequest(name="配置1", description=None),
                    current_user=self.user1,
                    session=session,
                )).data["id"]
                config2_id = (await configs.create_config(
                    configs.ConfigUpsertRequest(name="配置2", description=None),
                    current_user=self.user2,
                    session=session,
                )).data["id"]
                session.add_all([
                    VoucherStore(
                        id=1, owner_id=1, brand="品牌", city="杭州",
                        store_name="我的门店", status="active",
                    ),
                    VoucherStore(
                        id=2, owner_id=2, brand="品牌", city="杭州",
                        store_name="他人门店", status="active",
                    ),
                ])
                await session.commit()
                rejected = await config_stores.batch_set_config_stores(
                    config_stores.ConfigStoreBatchRequest(
                        config_id=config_id, stores=[{"store_id": 2}]
                    ),
                    current_user=self.user1,
                    session=session,
                )
                own = await config_stores.batch_set_config_stores(
                    config_stores.ConfigStoreBatchRequest(
                        config_id=config_id, stores=[{"store_id": 1}]
                    ),
                    current_user=self.user1,
                    session=session,
                )
                # 超管可跨归属把 user1 的配置关联到 user2 的门店（同时保留同归属门店1）
                admin_cross_owner = await config_stores.batch_set_config_stores(
                    config_stores.ConfigStoreBatchRequest(
                        config_id=config_id, stores=[{"store_id": 1}, {"store_id": 2}]
                    ),
                    current_user=self.admin,
                    session=session,
                )
                # 超管建立跨归属关联后：普通用户列表只看到同归属门店，其他用户访问被拒
                user1_list = await config_stores.list_config_stores(
                    config_id=config_id,
                    current_user=self.user1,
                    session=session,
                )
                user2_list = await config_stores.list_config_stores(
                    config_id=config_id,
                    current_user=self.user2,
                    session=session,
                )
                admin_missing = await config_stores.batch_set_config_stores(
                    config_stores.ConfigStoreBatchRequest(
                        config_id=config_id, stores=[{"store_id": 999}]
                    ),
                    current_user=self.admin,
                    session=session,
                )
                # 超管对 user2 自己的配置 + user2 自己的门店（同 owner）仍可成功
                admin_same_owner = await config_stores.batch_set_config_stores(
                    config_stores.ConfigStoreBatchRequest(
                        config_id=config2_id, stores=[{"store_id": 2}]
                    ),
                    current_user=self.admin,
                    session=session,
                )
                # 超管列表接口可回显跨归属关联门店
                admin_list = await config_stores.list_config_stores(
                    config_id=config_id,
                    current_user=self.admin,
                    session=session,
                )
                # 单条 update：非超管对跨归属关联仍被拒，超管可修改
                cross_relation = (await session.execute(
                    select(VoucherProductStore).where(
                        VoucherProductStore.config_id == config_id,
                        VoucherProductStore.store_id == 2,
                    )
                )).scalar_one()
                update_cross_user = await config_stores.update_config_store(
                    cross_relation.id,
                    config_stores.ConfigStoreUpdateRequest(usable=False),
                    current_user=self.user1,
                    session=session,
                )
                update_cross_admin = await config_stores.update_config_store(
                    cross_relation.id,
                    config_stores.ConfigStoreUpdateRequest(usable=False),
                    current_user=self.admin,
                    session=session,
                )
                relation_count = (
                    await session.execute(select(func.count(VoucherProductStore.id)))
                ).scalar_one()
                return (
                    rejected, own, admin_cross_owner, user1_list, user2_list,
                    admin_missing, admin_same_owner, admin_list, update_cross_user,
                    update_cross_admin, relation_count,
                )

        (
            rejected, own, admin_cross_owner, user1_list, user2_list,
            admin_missing, admin_same_owner, admin_list, update_cross_user,
            update_cross_admin, relation_count,
        ) = _run(_do())
        self.assertFalse(rejected.success)
        self.assertIn("无权引用", rejected.message)
        self.assertTrue(own.success)
        self.assertIn(1, [row["store_id"] for row in own.data])
        self.assertTrue(admin_cross_owner.success)
        self.assertIn(2, [row["store_id"] for row in admin_cross_owner.data])
        # 普通用户列表只返回同归属门店（看不到超管建立的跨归属门店2）
        self.assertTrue(user1_list.success)
        self.assertEqual([row["store_id"] for row in user1_list.data], [1])
        self.assertFalse(user2_list.success)
        self.assertFalse(admin_missing.success)
        self.assertIn("门店不存在", admin_missing.message)
        self.assertTrue(admin_same_owner.success)
        self.assertTrue(admin_list.success)
        self.assertIn(2, [row["store_id"] for row in admin_list.data])
        self.assertFalse(update_cross_user.success)
        self.assertIn("不属于该配置所属用户", update_cross_user.message)
        self.assertTrue(update_cross_admin.success)
        self.assertFalse(update_cross_admin.data["usable"])
        self.assertEqual(relation_count, 3)

    def test_non_admin_batch_save_preserves_admin_cross_owner_relations(self):
        async def _store_ids(config_id, session):
            rows = await session.execute(
                select(VoucherProductStore.store_id).where(
                    VoucherProductStore.config_id == config_id
                )
            )
            return set(rows.scalars().all())

        async def _do():
            async with self._session_maker() as session:
                config_id = (await configs.create_config(
                    configs.ConfigUpsertRequest(name="配置1", description=None),
                    current_user=self.user1,
                    session=session,
                )).data["id"]
                session.add_all([
                    VoucherStore(
                        id=1, owner_id=1, brand="品牌", city="杭州",
                        store_name="我的门店", status="active",
                    ),
                    VoucherStore(
                        id=2, owner_id=2, brand="品牌", city="杭州",
                        store_name="他人门店", status="active",
                    ),
                ])
                await session.commit()
                admin_cross_owner = await config_stores.batch_set_config_stores(
                    config_stores.ConfigStoreBatchRequest(
                        config_id=config_id, stores=[{"store_id": 2}]
                    ),
                    current_user=self.admin,
                    session=session,
                )
                user1_save_own = await config_stores.batch_set_config_stores(
                    config_stores.ConfigStoreBatchRequest(
                        config_id=config_id, stores=[{"store_id": 1}]
                    ),
                    current_user=self.user1,
                    session=session,
                )
                ids_after_save_own = await _store_ids(config_id, session)
                user1_save_empty = await config_stores.batch_set_config_stores(
                    config_stores.ConfigStoreBatchRequest(config_id=config_id, stores=[]),
                    current_user=self.user1,
                    session=session,
                )
                ids_after_save_empty = await _store_ids(config_id, session)
                return (
                    admin_cross_owner, user1_save_own, ids_after_save_own,
                    user1_save_empty, ids_after_save_empty,
                )

        (
            admin_cross_owner, user1_save_own, ids_after_save_own,
            user1_save_empty, ids_after_save_empty,
        ) = _run(_do())
        self.assertTrue(admin_cross_owner.success)
        # 普通用户全量保存自己的门店：成功且响应只含同归属门店，跨归属关联保留
        self.assertTrue(user1_save_own.success)
        self.assertEqual([row["store_id"] for row in user1_save_own.data], [1])
        self.assertEqual(ids_after_save_own, {1, 2})
        # 普通用户全量保存空列表：只清同归属关联，跨归属关联仍保留
        self.assertTrue(user1_save_empty.success)
        self.assertEqual(user1_save_empty.data, [])
        self.assertEqual(ids_after_save_empty, {2})

    def test_packages_cross_user_and_cross_config_rejected(self):
        async def _do():
            async with self._session_maker() as session:
                config1 = (await configs.create_config(
                    configs.ConfigUpsertRequest(name="配置1", description=None),
                    current_user=self.user1, session=session,
                )).data["id"]
                config2 = (await configs.create_config(
                    configs.ConfigUpsertRequest(name="配置2", description=None),
                    current_user=self.user1, session=session,
                )).data["id"]
                pkg = await packages.create_package(
                    packages.PackageUpsertRequest(config_id=config1, package_name="双人餐"),
                    current_user=self.user1,
                    session=session,
                )
                package_id = pkg.data["id"]
                listed_other = await packages.list_packages(
                    config_id=config1, current_user=self.user2, session=session
                )
                created_other = await packages.create_package(
                    packages.PackageUpsertRequest(config_id=config1, package_name="越权套餐"),
                    current_user=self.user2,
                    session=session,
                )
                updated_other = await packages.update_package(
                    package_id,
                    packages.PackageUpsertRequest(config_id=config1, package_name="越权修改"),
                    current_user=self.user2,
                    session=session,
                )
                deleted_other = await packages.delete_package(
                    package_id, current_user=self.user2, session=session
                )
                cross_config = await packages.update_package(
                    package_id,
                    packages.PackageUpsertRequest(config_id=config2, package_name="跨配置"),
                    current_user=self.user1,
                    session=session,
                )
                missing = await packages.update_package(
                    999999,
                    packages.PackageUpsertRequest(config_id=config1, package_name="不存在"),
                    current_user=self.user1,
                    session=session,
                )
                return listed_other, created_other, updated_other, deleted_other, cross_config, missing

        results = _run(_do())
        for result in results:
            self.assertFalse(result.success)
        self.assertIn("不能跨配置移动套餐", results[4].message)
        self.assertEqual(results[5].message, "套餐不存在或无权操作")

    def test_usage_rule_cross_user_rejected_and_confirm_reset_on_change(self):
        async def _do():
            async with self._session_maker() as session:
                config_id = (await configs.create_config(
                    configs.ConfigUpsertRequest(name="配置1", description=None),
                    current_user=self.user1, session=session,
                )).data["id"]
                first_payload = usage_rules.UsageRuleUpsertRequest(
                    config_id=config_id, available_days=["周一"], refund_policy="随时退"
                )
                saved = await usage_rules.upsert_usage_rule(
                    first_payload, current_user=self.user1, session=session
                )
                confirmed = await usage_rules.confirm_usage_rule(
                    config_id, current_user=self.user1, session=session
                )
                # 同内容重复保存：confirmed_at 保持
                resaved = await usage_rules.upsert_usage_rule(
                    usage_rules.UsageRuleUpsertRequest(
                        config_id=config_id, available_days=["周一"], refund_policy="随时退"
                    ),
                    current_user=self.user1, session=session,
                )
                # 内容变化：confirmed_at 重置
                changed = await usage_rules.upsert_usage_rule(
                    usage_rules.UsageRuleUpsertRequest(
                        config_id=config_id, available_days=["周一"], refund_policy="过期退"
                    ),
                    current_user=self.user1, session=session,
                )
                other_get = await usage_rules.get_usage_rule(
                    config_id=config_id, current_user=self.user2, session=session
                )
                other_upsert = await usage_rules.upsert_usage_rule(
                    usage_rules.UsageRuleUpsertRequest(config_id=config_id),
                    current_user=self.user2, session=session,
                )
                other_confirm = await usage_rules.confirm_usage_rule(
                    config_id, current_user=self.user2, session=session
                )
                return saved, confirmed, resaved, changed, other_get, other_upsert, other_confirm

        saved, confirmed, resaved, changed, other_get, other_upsert, other_confirm = _run(_do())
        self.assertTrue(saved.success)
        self.assertTrue(confirmed.success)
        self.assertIsNotNone(confirmed.data["confirmed_at"])
        self.assertTrue(resaved.success)
        self.assertIsNotNone(resaved.data["confirmed_at"])
        self.assertTrue(changed.success)
        self.assertIsNone(changed.data["confirmed_at"])
        self.assertFalse(other_get.success)
        self.assertFalse(other_upsert.success)
        self.assertFalse(other_confirm.success)

    def test_delete_config_cascades_children_and_unbinds_items(self):
        async def _do():
            async with self._session_maker() as session:
                config_id = (await configs.create_config(
                    configs.ConfigUpsertRequest(name="待删除配置", description="说明"),
                    current_user=self.user1, session=session,
                )).data["id"]
                session.add_all([
                    VoucherStore(
                        id=1, owner_id=1, brand="品牌", city="杭州",
                        store_name="门店1", status="active",
                    ),
                    XYCatalogItem(
                        id=1, owner_id=1, account_pk=1, item_id="ITEM-CASCADE",
                        created_at=datetime(2026, 1, 1), voucher_config_id=config_id,
                    ),
                ])
                await session.commit()
                await config_stores.batch_set_config_stores(
                    config_stores.ConfigStoreBatchRequest(
                        config_id=config_id, stores=[{"store_id": 1}]
                    ),
                    current_user=self.user1, session=session,
                )
                await packages.create_package(
                    packages.PackageUpsertRequest(config_id=config_id, package_name="套餐"),
                    current_user=self.user1, session=session,
                )
                await usage_rules.upsert_usage_rule(
                    usage_rules.UsageRuleUpsertRequest(config_id=config_id),
                    current_user=self.user1, session=session,
                )
                deleted = await configs.delete_config(
                    config_id, current_user=self.user1, session=session
                )
                counts = {}
                for model in (VoucherConfig, VoucherProductStore, VoucherPackage, VoucherUsageRule):
                    counts[model.__name__] = (
                        await session.execute(select(func.count()).select_from(model))
                    ).scalar_one()
                item = await session.get(XYCatalogItem, 1)
                return deleted, counts, item.voucher_config_id

        deleted, counts, item_config_id = _run(_do())
        self.assertTrue(deleted.success)
        self.assertEqual(
            counts,
            {
                "VoucherConfig": 0,
                "VoucherProductStore": 0,
                "VoucherPackage": 0,
                "VoucherUsageRule": 0,
            },
        )
        self.assertIsNone(item_config_id)

    def test_ai_prompt_rejects_other_users_config_and_binds_own_config(self):
        async def _do():
            async with self._session_maker() as session:
                session.add_all([
                    VoucherConfig(id=1, owner_id=1, name="我的配置", description=None),
                    VoucherConfig(id=2, owner_id=2, name="他人配置", description=None),
                    VoucherConfig(id=3, owner_id=2, name="他人配置2", description=None),
                    XYCatalogItem(
                        id=1, owner_id=1, account_pk=11, item_id="ITEM-AI",
                        created_at=datetime(2026, 1, 1),
                    ),
                    XYCatalogItem(
                        id=2, owner_id=1, account_pk=12, item_id="ITEM-AI",
                        created_at=datetime(2026, 1, 2),
                    ),
                    XYCatalogItem(
                        id=3, owner_id=2, account_pk=21, item_id="ITEM-AI",
                        created_at=datetime(2026, 1, 1),
                    ),
                ])
                await session.commit()
                account = XYAccount(
                    id=11, owner_id=1, account_id="acc11", cookie="c", login_method="qr"
                )
                account_service = _FakeAccountService(account)
                item_service = ItemService(session)

                rejected = await ai_prompt.save_item_ai_prompt(
                    "acc11",
                    "ITEM-AI",
                    ai_prompt.ItemAiPromptRequest(
                        ai_prompt="提示词", ai_reply_enabled=True, voucher_config_id=2
                    ),
                    current_user=self.user1,
                    account_service=account_service,
                    item_service=item_service,
                    session=session,
                )
                rows_after_reject = {
                    row.id: (row.voucher_config_id, row.ai_prompt)
                    for row in (await session.execute(select(XYCatalogItem))).scalars().all()
                }
                # 超管可跨归属把 user2 的配置绑定到 user1 账号的商品
                admin_bound = await ai_prompt.save_item_ai_prompt(
                    "acc11",
                    "ITEM-AI",
                    ai_prompt.ItemAiPromptRequest(
                        ai_prompt="管理员设置的提示词", ai_reply_enabled=True, voucher_config_id=2
                    ),
                    current_user=self.admin,
                    account_service=account_service,
                    item_service=item_service,
                    session=session,
                )
                rows_after_admin = {
                    row.id: (row.voucher_config_id, row.ai_prompt)
                    for row in (await session.execute(select(XYCatalogItem))).scalars().all()
                }
                # 超管绑定不存在的配置：被拒且文案与普通用户区分
                admin_missing = await ai_prompt.save_item_ai_prompt(
                    "acc11",
                    "ITEM-AI",
                    ai_prompt.ItemAiPromptRequest(
                        ai_prompt="管理员不存在配置", ai_reply_enabled=True, voucher_config_id=999
                    ),
                    current_user=self.admin,
                    account_service=account_service,
                    item_service=item_service,
                    session=session,
                )
                rows_after_admin_missing = {
                    row.id: (row.voucher_config_id, row.ai_prompt)
                    for row in (await session.execute(select(XYCatalogItem))).scalars().all()
                }
                # 超管跨归属绑定后，普通用户原样回传 voucher_config_id 并修改提示词应成功
                user1_keep_admin_binding = await ai_prompt.save_item_ai_prompt(
                    "acc11",
                    "ITEM-AI",
                    ai_prompt.ItemAiPromptRequest(
                        ai_prompt="普通用户修改的提示词",
                        ai_reply_enabled=True,
                        voucher_config_id=2,
                    ),
                    current_user=self.user1,
                    account_service=account_service,
                    item_service=item_service,
                    session=session,
                )
                rows_after_keep_admin_binding = {
                    row.id: (row.voucher_config_id, row.ai_prompt)
                    for row in (await session.execute(select(XYCatalogItem))).scalars().all()
                }
                # 普通用户想把绑定改为其他用户的另一配置：仍被拒绝
                user1_switch_other_config = await ai_prompt.save_item_ai_prompt(
                    "acc11",
                    "ITEM-AI",
                    ai_prompt.ItemAiPromptRequest(
                        ai_prompt="切换他人配置", ai_reply_enabled=True, voucher_config_id=3
                    ),
                    current_user=self.user1,
                    account_service=account_service,
                    item_service=item_service,
                    session=session,
                )
                rows_after_switch_reject = {
                    row.id: (row.voucher_config_id, row.ai_prompt)
                    for row in (await session.execute(select(XYCatalogItem))).scalars().all()
                }
                bound = await ai_prompt.save_item_ai_prompt(
                    "acc11",
                    "ITEM-AI",
                    ai_prompt.ItemAiPromptRequest(
                        ai_prompt="提示词", ai_reply_enabled=True, voucher_config_id=1
                    ),
                    current_user=self.user1,
                    account_service=account_service,
                    item_service=item_service,
                    session=session,
                )
                rows_after_bind = {
                    row.id: row.voucher_config_id
                    for row in (await session.execute(select(XYCatalogItem))).scalars().all()
                }
                unbound = await ai_prompt.save_item_ai_prompt(
                    "acc11",
                    "ITEM-AI",
                    ai_prompt.ItemAiPromptRequest(
                        ai_prompt="提示词2", ai_reply_enabled=False, voucher_config_id=None
                    ),
                    current_user=self.user1,
                    account_service=account_service,
                    item_service=item_service,
                    session=session,
                )
                rows_after_unbind = {
                    row.id: row.voucher_config_id
                    for row in (await session.execute(select(XYCatalogItem))).scalars().all()
                }
                return (
                    rejected, admin_bound, rows_after_reject,
                    rows_after_admin, admin_missing, rows_after_admin_missing,
                    user1_keep_admin_binding, rows_after_keep_admin_binding,
                    user1_switch_other_config, rows_after_switch_reject,
                    bound, rows_after_bind, unbound, rows_after_unbind,
                )

        (
            rejected,
            admin_bound,
            rows_after_reject,
            rows_after_admin,
            admin_missing,
            rows_after_admin_missing,
            user1_keep_admin_binding,
            rows_after_keep_admin_binding,
            user1_switch_other_config,
            rows_after_switch_reject,
            bound,
            rows_after_bind,
            unbound,
            rows_after_unbind,
        ) = _run(_do())
        self.assertFalse(rejected.success)
        self.assertEqual(rejected.message, "团购券配置不存在或不属于该商品所属用户")
        self.assertEqual(rows_after_reject[1], (None, None))
        self.assertEqual(rows_after_reject[2], (None, None))
        self.assertTrue(admin_bound.success)
        # ai_prompt 仅写入目标账号对应目录行，voucher_config_id 同步到同 owner 同 item_id 的所有行
        self.assertEqual(rows_after_admin[1], (2, "管理员设置的提示词"))
        self.assertEqual(rows_after_admin[2], (2, None))
        self.assertEqual(rows_after_admin[3], (None, None))
        # 超管绑定不存在的配置：文案为「团购券配置不存在」，且未改动数据
        self.assertFalse(admin_missing.success)
        self.assertEqual(admin_missing.message, "团购券配置不存在")
        self.assertEqual(rows_after_admin_missing, rows_after_admin)
        # 普通用户原样回传已绑定的跨归属配置：保存成功，提示词更新，绑定保持 2
        self.assertTrue(user1_keep_admin_binding.success)
        self.assertEqual(rows_after_keep_admin_binding[1], (2, "普通用户修改的提示词"))
        self.assertEqual(rows_after_keep_admin_binding[2], (2, None))
        self.assertEqual(rows_after_keep_admin_binding[3], (None, None))
        # 普通用户改为其他用户的另一配置：仍被拒且文案保持不变
        self.assertFalse(user1_switch_other_config.success)
        self.assertEqual(
            user1_switch_other_config.message,
            "团购券配置不存在或不属于该商品所属用户",
        )
        self.assertEqual(rows_after_switch_reject, rows_after_keep_admin_binding)
        self.assertTrue(bound.success)
        # 同 owner 同 item_id 的所有目录行一起绑定，其他 owner 不受影响
        self.assertEqual(rows_after_bind, {1: 1, 2: 1, 3: None})
        self.assertTrue(unbound.success)
        self.assertEqual(rows_after_unbind, {1: None, 2: None, 3: None})

    def test_ai_prompt_same_value_still_checks_config_exists_and_field_lower_bound(self):
        async def _do():
            async with self._session_maker() as session:
                session.add(XYCatalogItem(
                    id=1, owner_id=1, account_pk=11, item_id="ITEM-DANGLING",
                    created_at=datetime(2026, 1, 1), voucher_config_id=999,
                ))
                await session.commit()
                account = XYAccount(
                    id=11, owner_id=1, account_id="acc11", cookie="c", login_method="qr"
                )
                rejected = await ai_prompt.save_item_ai_prompt(
                    "acc11",
                    "ITEM-DANGLING",
                    ai_prompt.ItemAiPromptRequest(
                        ai_prompt="提示词", ai_reply_enabled=True, voucher_config_id=999
                    ),
                    current_user=self.user1,
                    account_service=_FakeAccountService(account),
                    item_service=ItemService(session),
                    session=session,
                )
                rows_after_reject = {
                    row.id: (row.voucher_config_id, row.ai_prompt)
                    for row in (await session.execute(select(XYCatalogItem))).scalars().all()
                }
                return rejected, rows_after_reject

        rejected, rows_after_reject = _run(_do())
        # 同值跳过归属校验，但仍必须命中配置存在性校验
        self.assertFalse(rejected.success)
        self.assertEqual(rejected.message, "团购券配置不存在或不属于该商品所属用户")
        self.assertEqual(rows_after_reject[1], (999, None))

        with self.assertRaises(ValidationError):
            ai_prompt.ItemAiPromptRequest(voucher_config_id=0)


if __name__ == "__main__":
    unittest.main()
