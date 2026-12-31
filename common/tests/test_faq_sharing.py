"""FAQ 多商品共享改造回归测试。

覆盖：
1. ItemService.update_item_ai_settings 的 FAQ 关联写入/替换/清空/共享/事务回滚
2. 商品 AI 设置接口（ai_prompt）：普通用户绑定通用/自己 FAQ、拒绝他人 FAQ、
   管理员跨归属绑定、普通用户原样保留与移除后不可加回、faq_ids 不传保留/空数组清空/GET 返回
3. FAQ 路由：可见范围（通用 + 自己 / 管理员全量 / owner_id=0 仅管理员）、
   item_id 过滤（general 与具体商品）、is_general 权限、管理操作权限、删除清理关联、options 端点

说明：迁移逻辑依赖 MySQL 专用语法（information_schema/ALTER TABLE），
本文件不覆盖迁移，需联调环境对真实 MySQL 8 执行 ensure_voucher_schema 验证。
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
from sqlalchemy import select  # noqa: E402
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine  # noqa: E402

from common.db.base_class import Base  # noqa: E402
from common.models.card_item_relation import CardItemRelation  # noqa: E402
from common.models.user import User  # noqa: E402
from common.models.xy_account import XYAccount  # noqa: E402
from common.models.xy_catalog_item import XYCatalogItem  # noqa: E402
from common.models.xy_faq import VoucherFaq  # noqa: E402
from common.models.xy_faq_item import VoucherFaqItem  # noqa: E402
from common.models.xy_voucher_config import VoucherConfig  # noqa: E402
from common.services.items.item_service import ItemService  # noqa: E402

# 后端路由模块延迟加载：避免后端 app 包与 websocket 的 app 包在 sys.modules 同名冲突
faqs = None
ai_prompt = None
_BACKEND_ROUTERS = None


def _load_backend_routers():
    """隔离导入 backend-web 的 voucher/items 路由模块（不污染其他 app 包）。"""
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
        from app.modules.items.routers.voucher import faqs as _faqs
        _BACKEND_ROUTERS = (_faqs, _ai_prompt)
    finally:
        for name in list(sys.modules):
            if name == "app" or name.startswith("app."):
                del sys.modules[name]
        sys.modules.update(saved_app_modules)
        sys.path[:] = path_before
    return _BACKEND_ROUTERS


def _run(coro):
    return asyncio.run(coro)


def _make_session_maker():
    """构造内存 SQLite 会话工厂（仅建 FAQ 共享测试涉及表）"""
    engine = create_async_engine("sqlite+aiosqlite:///:memory:")
    tables = [
        XYAccount.__table__,
        XYCatalogItem.__table__,
        CardItemRelation.__table__,
        VoucherConfig.__table__,
        VoucherFaq.__table__,
        VoucherFaqItem.__table__,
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

    def __init__(self, accounts: list[XYAccount]):
        self.accounts = accounts

    async def get_account_for_user(self, owner_id: int | None, cookie_id: str):
        for account in self.accounts:
            if account.account_id != cookie_id:
                continue
            if owner_id is not None and owner_id != account.owner_id:
                continue
            return account
        return None


class FaqSharingTestBase(unittest.TestCase):
    def setUp(self):
        self._session_maker, self._engine = _make_session_maker()
        self.addCleanup(self._dispose_engine)

    def _dispose_engine(self):
        _run(self._engine.dispose())


class ItemServiceFaqMappingTests(FaqSharingTestBase):
    """ItemService.update_item_ai_settings 的 FAQ 关联事务语义"""

    def setUp(self):
        super().setUp()
        async def _seed():
            async with self._session_maker() as session:
                session.add_all([
                    XYCatalogItem(
                        id=1, owner_id=1, account_pk=11, item_id="ITEM-A",
                        created_at=datetime(2026, 1, 1),
                    ),
                    XYCatalogItem(
                        id=2, owner_id=1, account_pk=12, item_id="ITEM-A",
                        created_at=datetime(2026, 1, 2),
                    ),
                    XYCatalogItem(
                        id=3, owner_id=1, account_pk=11, item_id="ITEM-B",
                        created_at=datetime(2026, 1, 1),
                    ),
                    XYCatalogItem(
                        id=4, owner_id=2, account_pk=21, item_id="ITEM-A",
                        created_at=datetime(2026, 1, 1),
                    ),
                ])
                await session.commit()
        _run(_seed())
        self.account = XYAccount(id=11, owner_id=1, account_id="acc11", cookie="c", login_method="qr")

    async def _faq_rows(self, session, item_id=None, owner_id=None):
        stmt = select(VoucherFaqItem)
        if item_id is not None:
            stmt = stmt.where(VoucherFaqItem.item_id == item_id)
        if owner_id is not None:
            stmt = stmt.where(VoucherFaqItem.owner_id == owner_id)
        rows = (await session.execute(stmt.order_by(VoucherFaqItem.faq_id.asc()))).scalars().all()
        return [(row.owner_id, row.item_id, row.faq_id) for row in rows]

    def test_faq_mapping_write_replace_clear_and_none(self):
        async def _do():
            async with self._session_maker() as session:
                service = ItemService(session)
                ok1 = await service.update_item_ai_settings(
                    self.account, "ITEM-A",
                    ai_prompt="p1", ai_reply_enabled=True,
                    voucher_config_id=None, faq_ids=[5, 2, 5],
                )
                rows1 = await self._faq_rows(session, item_id="ITEM-A")
                ok2 = await service.update_item_ai_settings(
                    self.account, "ITEM-A",
                    ai_prompt="p2", ai_reply_enabled=True,
                    voucher_config_id=None, faq_ids=[2, 3],
                )
                rows2 = await self._faq_rows(session, item_id="ITEM-A")
                ok3 = await service.update_item_ai_settings(
                    self.account, "ITEM-A",
                    ai_prompt="p3", ai_reply_enabled=True,
                    voucher_config_id=None, faq_ids=None,
                )
                rows3 = await self._faq_rows(session, item_id="ITEM-A")
                ok4 = await service.update_item_ai_settings(
                    self.account, "ITEM-A",
                    ai_prompt="p4", ai_reply_enabled=True,
                    voucher_config_id=None, faq_ids=[],
                )
                rows4 = await self._faq_rows(session, item_id="ITEM-A")
                return ok1, rows1, ok2, rows2, ok3, rows3, ok4, rows4

        ok1, rows1, ok2, rows2, ok3, rows3, ok4, rows4 = _run(_do())
        self.assertTrue(all([ok1, ok2, ok3, ok4]))
        # 写入去重；同 owner 同 item 的所有目录行共享一份关联（mapping 不按 account_pk 区分）
        self.assertEqual(rows1, [(1, "ITEM-A", 2), (1, "ITEM-A", 5)])
        self.assertEqual(rows2, [(1, "ITEM-A", 2), (1, "ITEM-A", 3)])
        # faq_ids=None 不修改关联
        self.assertEqual(rows3, rows2)
        # faq_ids=[] 清空
        self.assertEqual(rows4, [])

    def test_faq_shared_by_multiple_items_and_other_owner_untouched(self):
        async def _do():
            async with self._session_maker() as session:
                service = ItemService(session)
                await service.update_item_ai_settings(
                    self.account, "ITEM-A",
                    ai_prompt="", ai_reply_enabled=False,
                    voucher_config_id=None, faq_ids=[7],
                )
                await service.update_item_ai_settings(
                    self.account, "ITEM-B",
                    ai_prompt="", ai_reply_enabled=False,
                    voucher_config_id=None, faq_ids=[7],
                )
                return await self._faq_rows(session)

        rows = _run(_do())
        # 同一 FAQ 7 可同时关联 ITEM-A 与 ITEM-B（多商品共享），其他 owner 无记录
        self.assertEqual(
            rows,
            [(1, "ITEM-A", 7), (1, "ITEM-B", 7)],
        )

    def test_faq_mapping_rollback_with_ai_settings(self):
        async def _do_rollback():
            async with self._session_maker() as session:
                service = ItemService(session)
                await service.update_item_ai_settings(
                    self.account, "ITEM-A",
                    ai_prompt="old", ai_reply_enabled=False,
                    voucher_config_id=None, faq_ids=[1],
                )
                with unittest.mock.patch.object(
                    session, "commit", side_effect=RuntimeError("commit failed")
                ):
                    with self.assertRaises(RuntimeError):
                        await service.update_item_ai_settings(
                            self.account, "ITEM-A",
                            ai_prompt="new", ai_reply_enabled=True,
                            voucher_config_id=None, faq_ids=[2, 3],
                        )
                rows = await self._faq_rows(session, item_id="ITEM-A")
                item = await session.get(XYCatalogItem, 1)
                return rows, (item.ai_prompt, item.ai_reply_enabled)

        rows, item_state = _run(_do_rollback())
        # 整体回滚：FAQ 关联与 AI 设置均保持修改前状态
        self.assertEqual(rows, [(1, "ITEM-A", 1)])
        self.assertEqual(item_state, ("old", False))

    def test_delete_item_clears_faq_mapping_only_after_last_catalog_row(self):
        async def _do():
            async with self._session_maker() as session:
                service = ItemService(session)
                account11 = XYAccount(
                    id=11, owner_id=1, account_id="acc11", cookie="c", login_method="qr"
                )
                account12 = XYAccount(
                    id=12, owner_id=1, account_id="acc12", cookie="c", login_method="qr"
                )
                await service.update_item_ai_settings(
                    account11, "ITEM-A",
                    ai_prompt="", ai_reply_enabled=False,
                    voucher_config_id=None, faq_ids=[5],
                )
                await service.update_item_ai_settings(
                    account11, "ITEM-B",
                    ai_prompt="", ai_reply_enabled=False,
                    voucher_config_id=None, faq_ids=[6],
                )
                # 删除账号11的 ITEM-A：同 owner 还存在账号12的目录行 -> mapping 保留
                deleted_a1 = await service.delete_item(account11, "ITEM-A")
                rows_after_a1 = await self._faq_rows(session, item_id="ITEM-A")
                # 删除账号12的 ITEM-A（最后一行）-> mapping 清理
                deleted_a2 = await service.delete_item(account12, "ITEM-A")
                rows_after_a2 = await self._faq_rows(session, item_id="ITEM-A")
                # 单行商品 ITEM-B 删除 -> mapping 清理
                deleted_b = await service.delete_item(account11, "ITEM-B")
                rows_after_b = await self._faq_rows(session, item_id="ITEM-B")
                return (
                    deleted_a1, rows_after_a1, deleted_a2, rows_after_a2,
                    deleted_b, rows_after_b,
                )

        (
            deleted_a1, rows_after_a1, deleted_a2, rows_after_a2,
            deleted_b, rows_after_b,
        ) = _run(_do())
        self.assertTrue(deleted_a1)
        self.assertEqual(rows_after_a1, [(1, "ITEM-A", 5)])
        self.assertTrue(deleted_a2)
        self.assertEqual(rows_after_a2, [])
        self.assertTrue(deleted_b)
        self.assertEqual(rows_after_b, [])

    def test_delete_item_smart_orphan_branch_clears_faq_mapping(self):
        async def _do():
            async with self._session_maker() as session:
                session.add(XYCatalogItem(
                    id=50, owner_id=1, account_pk=99, item_id="ITEM-ORPHAN",
                    created_at=datetime(2026, 1, 1),
                ))
                session.add(VoucherFaqItem(owner_id=1, item_id="ITEM-ORPHAN", faq_id=7))
                await session.commit()
                result = await ItemService(session).delete_item_smart(1, "ITEM-ORPHAN")
                rows = await self._faq_rows(session, item_id="ITEM-ORPHAN")
                catalog_row = await session.get(XYCatalogItem, 50)
                return result, rows, catalog_row

        result, rows, catalog_row = _run(_do())
        self.assertEqual(result, "ok")
        self.assertEqual(rows, [])
        self.assertIsNone(catalog_row)


class AiPromptFaqBindingTests(FaqSharingTestBase):
    """ai_prompt GET/PUT 的 FAQ 绑定校验与权限语义"""

    def setUp(self):
        global faqs, ai_prompt
        super().setUp()
        faqs, ai_prompt = _load_backend_routers()
        self.user1 = _make_user(1)
        self.user2 = _make_user(2)
        self.admin = _make_user(99, is_admin=True)
        self.account1 = XYAccount(id=11, owner_id=1, account_id="acc11", cookie="c", login_method="qr")
        self.account2 = XYAccount(id=21, owner_id=2, account_id="acc21", cookie="c", login_method="qr")
        self.account_service = _FakeAccountService([self.account1, self.account2])

        async def _seed():
            async with self._session_maker() as session:
                session.add_all([
                    self.account1,
                    self.account2,
                    VoucherConfig(id=1, owner_id=1, name="配置1", description=None),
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
                    VoucherFaq(
                        id=1, owner_id=None, intent_code="STORE_QUERY",
                        canonical_question="通用问题", answer_template="通用回答",
                        review_status="approved", enabled=True,
                    ),
                    VoucherFaq(
                        id=2, owner_id=1, intent_code="STORE_QUERY",
                        canonical_question="用户1问题", answer_template="用户1回答",
                        review_status="approved", enabled=True,
                    ),
                    VoucherFaq(
                        id=3, owner_id=2, intent_code="STORE_QUERY",
                        canonical_question="用户2问题", answer_template="用户2回答",
                        review_status="approved", enabled=True,
                    ),
                    VoucherFaq(
                        id=4, owner_id=0, intent_code="STORE_QUERY",
                        canonical_question="孤儿问题", answer_template="孤儿回答",
                        review_status="approved", enabled=True,
                    ),
                ])
                await session.commit()
        _run(_seed())

    @staticmethod
    async def _mapping_rows(session, owner_id=None, item_id=None):
        stmt = select(VoucherFaqItem)
        if owner_id is not None:
            stmt = stmt.where(VoucherFaqItem.owner_id == owner_id)
        if item_id is not None:
            stmt = stmt.where(VoucherFaqItem.item_id == item_id)
        rows = (
            await session.execute(
                stmt.order_by(VoucherFaqItem.owner_id.asc(), VoucherFaqItem.faq_id.asc())
            )
        ).scalars().all()
        return [(row.owner_id, row.item_id, row.faq_id) for row in rows]

    def test_user_bind_own_and_general_and_reject_other(self):
        async def _do():
            async with self._session_maker() as session:
                item_service = ItemService(session)
                bound = await ai_prompt.save_item_ai_prompt(
                    "acc11", "ITEM-AI",
                    ai_prompt.ItemAiPromptRequest(
                        ai_prompt="p", ai_reply_enabled=True, faq_ids=[1, 2]
                    ),
                    current_user=self.user1,
                    account_service=self.account_service,
                    item_service=item_service,
                    session=session,
                )
                rows_bound = await self._mapping_rows(session)
                got = await ai_prompt.get_item_ai_prompt(
                    "acc11", "ITEM-AI",
                    current_user=self.user1,
                    account_service=self.account_service,
                    item_service=item_service,
                    session=session,
                )
                reject_other = await ai_prompt.save_item_ai_prompt(
                    "acc11", "ITEM-AI",
                    ai_prompt.ItemAiPromptRequest(
                        ai_prompt="p", ai_reply_enabled=True, faq_ids=[2, 3]
                    ),
                    current_user=self.user1,
                    account_service=self.account_service,
                    item_service=item_service,
                    session=session,
                )
                rows_after_reject = await self._mapping_rows(session)
                reject_missing = await ai_prompt.save_item_ai_prompt(
                    "acc11", "ITEM-AI",
                    ai_prompt.ItemAiPromptRequest(
                        ai_prompt="p", ai_reply_enabled=True, faq_ids=[999]
                    ),
                    current_user=self.user1,
                    account_service=self.account_service,
                    item_service=item_service,
                    session=session,
                )
                keep = await ai_prompt.save_item_ai_prompt(
                    "acc11", "ITEM-AI",
                    ai_prompt.ItemAiPromptRequest(
                        ai_prompt="p2", ai_reply_enabled=True, faq_ids=None
                    ),
                    current_user=self.user1,
                    account_service=self.account_service,
                    item_service=item_service,
                    session=session,
                )
                rows_after_keep = await self._mapping_rows(session)
                cleared = await ai_prompt.save_item_ai_prompt(
                    "acc11", "ITEM-AI",
                    ai_prompt.ItemAiPromptRequest(
                        ai_prompt="p3", ai_reply_enabled=False, faq_ids=[]
                    ),
                    current_user=self.user1,
                    account_service=self.account_service,
                    item_service=item_service,
                    session=session,
                )
                rows_after_clear = await self._mapping_rows(session)
                return (
                    bound, rows_bound, got, reject_other, rows_after_reject,
                    reject_missing, keep, rows_after_keep, cleared, rows_after_clear,
                )

        (
            bound, rows_bound, got, reject_other, rows_after_reject,
            reject_missing, keep, rows_after_keep, cleared, rows_after_clear,
        ) = _run(_do())
        self.assertTrue(bound.success)
        self.assertEqual(rows_bound, [(1, "ITEM-AI", 1), (1, "ITEM-AI", 2)])
        self.assertTrue(got.success)
        self.assertEqual(got.data["faq_ids"], [1, 2])
        # 他人 FAQ 被拒，关联不变
        self.assertFalse(reject_other.success)
        self.assertEqual(reject_other.message, "FAQ 不存在或不属于该商品所属用户")
        self.assertEqual(rows_after_reject, rows_bound)
        self.assertFalse(reject_missing.success)
        self.assertEqual(reject_missing.message, "FAQ 不存在或不属于该商品所属用户")
        # faq_ids 不传保留旧映射
        self.assertTrue(keep.success)
        self.assertEqual(rows_after_keep, rows_bound)
        # faq_ids=[] 清空
        self.assertTrue(cleared.success)
        self.assertEqual(rows_after_clear, [])

    def test_admin_cross_owner_binding_and_user_keep_or_remove(self):
        async def _do():
            async with self._session_maker() as session:
                item_service = ItemService(session)
                admin_bound = await ai_prompt.save_item_ai_prompt(
                    "acc11", "ITEM-AI",
                    ai_prompt.ItemAiPromptRequest(
                        ai_prompt="admin", ai_reply_enabled=True, faq_ids=[3]
                    ),
                    current_user=self.admin,
                    account_service=self.account_service,
                    item_service=item_service,
                    session=session,
                )
                rows_admin = await self._mapping_rows(session)
                admin_missing = await ai_prompt.save_item_ai_prompt(
                    "acc11", "ITEM-AI",
                    ai_prompt.ItemAiPromptRequest(
                        ai_prompt="admin", ai_reply_enabled=True, faq_ids=[999]
                    ),
                    current_user=self.admin,
                    account_service=self.account_service,
                    item_service=item_service,
                    session=session,
                )
                self.assertEqual(admin_missing.message, "FAQ 不存在")
                # 普通用户原样保留管理员绑定的他人 FAQ，并新增通用 FAQ
                user_keep = await ai_prompt.save_item_ai_prompt(
                    "acc11", "ITEM-AI",
                    ai_prompt.ItemAiPromptRequest(
                        ai_prompt="user", ai_reply_enabled=True, faq_ids=[1, 3]
                    ),
                    current_user=self.user1,
                    account_service=self.account_service,
                    item_service=item_service,
                    session=session,
                )
                rows_user_keep = await self._mapping_rows(session)
                # 普通用户移除他人 FAQ
                user_removed = await ai_prompt.save_item_ai_prompt(
                    "acc11", "ITEM-AI",
                    ai_prompt.ItemAiPromptRequest(
                        ai_prompt="user", ai_reply_enabled=True, faq_ids=[1]
                    ),
                    current_user=self.user1,
                    account_service=self.account_service,
                    item_service=item_service,
                    session=session,
                )
                rows_user_removed = await self._mapping_rows(session)
                # 移除后不能重新加回他人 FAQ
                user_readd = await ai_prompt.save_item_ai_prompt(
                    "acc11", "ITEM-AI",
                    ai_prompt.ItemAiPromptRequest(
                        ai_prompt="user", ai_reply_enabled=True, faq_ids=[1, 3]
                    ),
                    current_user=self.user1,
                    account_service=self.account_service,
                    item_service=item_service,
                    session=session,
                )
                rows_after_readd = await self._mapping_rows(session)
                return (
                    admin_bound, rows_admin, user_keep, rows_user_keep,
                    user_removed, rows_user_removed, user_readd, rows_after_readd,
                )

        (
            admin_bound, rows_admin, user_keep, rows_user_keep,
            user_removed, rows_user_removed, user_readd, rows_after_readd,
        ) = _run(_do())
        self.assertTrue(admin_bound.success)
        self.assertEqual(rows_admin, [(1, "ITEM-AI", 3)])
        self.assertTrue(user_keep.success)
        self.assertEqual(rows_user_keep, [(1, "ITEM-AI", 1), (1, "ITEM-AI", 3)])
        self.assertTrue(user_removed.success)
        self.assertEqual(rows_user_removed, [(1, "ITEM-AI", 1)])
        self.assertFalse(user_readd.success)
        self.assertEqual(user_readd.message, "FAQ 不存在或不属于该商品所属用户")
        self.assertEqual(rows_after_readd, rows_user_removed)

    def test_faq_ids_validation_and_get_skips_dangling_mapping(self):
        # 去重保序
        self.assertEqual(
            ai_prompt.ItemAiPromptRequest(faq_ids=[2, 2, 1]).faq_ids,
            [2, 1],
        )
        with self.assertRaises(ValidationError):
            ai_prompt.ItemAiPromptRequest(faq_ids=[0])
        with self.assertRaises(ValidationError):
            ai_prompt.ItemAiPromptRequest(faq_ids=[-1])
        # L-7：ID 上界校验（MySQL BIGINT 有符号上界）
        with self.assertRaises(ValidationError):
            ai_prompt.ItemAiPromptRequest(faq_ids=[2**63])
        self.assertEqual(
            ai_prompt.ItemAiPromptRequest(faq_ids=[2**63 - 1]).faq_ids,
            [2**63 - 1],
        )

        async def _do():
            async with self._session_maker() as session:
                session.add_all([
                    VoucherFaqItem(owner_id=1, item_id="ITEM-AI", faq_id=1),
                    # 指向不存在 FAQ 的悬挂关联：GET 通过 join xy_faq 忽略
                    VoucherFaqItem(owner_id=1, item_id="ITEM-AI", faq_id=999),
                ])
                await session.commit()
                return await ai_prompt.get_item_ai_prompt(
                    "acc11", "ITEM-AI",
                    current_user=self.user1,
                    account_service=self.account_service,
                    item_service=ItemService(session),
                    session=session,
                )

        got = _run(_do())
        self.assertTrue(got.success)
        self.assertEqual(got.data["faq_ids"], [1])


class FaqRouterTests(FaqSharingTestBase):
    """FAQ 路由可见范围/权限/item_id 过滤/options/删除清理"""

    def setUp(self):
        global faqs, ai_prompt
        super().setUp()
        faqs, ai_prompt = _load_backend_routers()
        self.user1 = _make_user(1)
        self.user2 = _make_user(2)
        self.admin = _make_user(99, is_admin=True)

        async def _seed():
            async with self._session_maker() as session:
                session.add_all([
                    XYCatalogItem(
                        id=1, owner_id=1, account_pk=11, item_id="ITEM-U1",
                        created_at=datetime(2026, 1, 1),
                    ),
                    XYCatalogItem(
                        id=2, owner_id=2, account_pk=21, item_id="ITEM-U2",
                        created_at=datetime(2026, 1, 1),
                    ),
                    VoucherFaq(
                        id=1, owner_id=None, intent_code="STORE_QUERY",
                        canonical_question="通用问题", answer_template="通用回答",
                        review_status="approved", enabled=True,
                    ),
                    VoucherFaq(
                        id=2, owner_id=1, intent_code="STORE_QUERY",
                        canonical_question="用户1问题", answer_template="用户1回答",
                        review_status="pending", enabled=True,
                    ),
                    VoucherFaq(
                        id=3, owner_id=2, intent_code="STORE_QUERY",
                        canonical_question="用户2问题", answer_template="用户2回答",
                        review_status="pending", enabled=True,
                    ),
                    VoucherFaq(
                        id=4, owner_id=0, intent_code="STORE_QUERY",
                        canonical_question="孤儿问题", answer_template="孤儿回答",
                        review_status="approved", enabled=True,
                    ),
                ])
                session.add_all([
                    # 通用 FAQ 同时绑定到两个不同 owner 的商品
                    VoucherFaqItem(owner_id=1, item_id="ITEM-U1", faq_id=1),
                    VoucherFaqItem(owner_id=2, item_id="ITEM-U2", faq_id=1),
                    VoucherFaqItem(owner_id=1, item_id="ITEM-U1", faq_id=2),
                    VoucherFaqItem(owner_id=2, item_id="ITEM-U2", faq_id=3),
                ])
                await session.commit()
        _run(_seed())

    def _list(self, session, user, **overrides):
        kwargs = dict(
            page=1, page_size=20, intent_code="", review_status="",
            item_id="", keyword="", enabled=None,
            current_user=user, session=session,
        )
        kwargs.update(overrides)
        return faqs.list_faqs(**kwargs)

    def test_list_visibility_and_item_summary(self):
        async def _do():
            async with self._session_maker() as session:
                user1_list = await self._list(session, self.user1)
                admin_list = await self._list(session, self.admin)
                user2_list = await self._list(session, self.user2)
                return user1_list, admin_list, user2_list

        user1_list, admin_list, user2_list = _run(_do())
        # 普通用户仅见通用 + 自己创建的 FAQ（owner_id=0 的孤儿 FAQ 仅管理员可见）
        self.assertEqual({row["id"] for row in user1_list.data["list"]}, {1, 2})
        self.assertEqual({row["id"] for row in user2_list.data["list"]}, {1, 3})
        self.assertEqual({row["id"] for row in admin_list.data["list"]}, {1, 2, 3, 4})

        user1_faq1 = next(row for row in user1_list.data["list"] if row["id"] == 1)
        admin_faq1 = next(row for row in admin_list.data["list"] if row["id"] == 1)
        # 普通用户只统计自己 owner 下的关联；管理员统计全部关联
        self.assertEqual(user1_faq1["item_ids"], ["ITEM-U1"])
        self.assertEqual(user1_faq1["item_count"], 1)
        self.assertTrue(user1_faq1["is_general"])
        self.assertIsNone(user1_faq1["owner_id"])
        self.assertEqual(admin_faq1["item_ids"], ["ITEM-U1", "ITEM-U2"])
        self.assertEqual(admin_faq1["item_count"], 2)
        # 不返回旧 item_id 字段
        self.assertNotIn("item_id", user1_faq1)

        user1_own = next(row for row in user1_list.data["list"] if row["id"] == 2)
        self.assertEqual(user1_own["owner_id"], 1)
        self.assertFalse(user1_own["is_general"])
        self.assertEqual(user1_own["item_count"], 1)

    def test_item_id_filter_general_and_specific_item(self):
        async def _do():
            async with self._session_maker() as session:
                user1_general = await self._list(session, self.user1, item_id="general")
                user1_item = await self._list(session, self.user1, item_id="ITEM-U1")
                user1_other_item = await self._list(session, self.user1, item_id="ITEM-U2")
                admin_item = await self._list(session, self.admin, item_id="ITEM-U2")
                return user1_general, user1_item, user1_other_item, admin_item

        user1_general, user1_item, user1_other_item, admin_item = _run(_do())
        self.assertEqual([row["id"] for row in user1_general.data["list"]], [1])
        self.assertEqual(
            {row["id"] for row in user1_item.data["list"]}, {1, 2}
        )
        self.assertFalse(user1_other_item.success)
        self.assertEqual(user1_other_item.message, "商品不存在或无权访问")
        self.assertEqual(
            {row["id"] for row in admin_item.data["list"]}, {1, 3}
        )

    def test_options_visibility_and_order(self):
        async def _do():
            async with self._session_maker() as session:
                user1_opts = await faqs.list_faq_options(
                    current_user=self.user1, session=session
                )
                admin_opts = await faqs.list_faq_options(
                    current_user=self.admin, session=session
                )
                return user1_opts, admin_opts

        user1_opts, admin_opts = _run(_do())
        self.assertEqual(
            [row["id"] for row in user1_opts.data["list"]], [1, 2]
        )
        self.assertEqual(
            [row["id"] for row in admin_opts.data["list"]], [1, 2, 3, 4]
        )
        sample = user1_opts.data["list"][0]
        self.assertEqual(
            set(sample.keys()),
            {"id", "canonical_question", "intent_code", "review_status", "enabled", "owner_id"},
        )

    def test_non_admin_cannot_manage_general_or_other_faq(self):
        async def _do():
            async with self._session_maker() as session:
                req = faqs.FaqUpsertRequest(
                    intent_code="STORE_QUERY", canonical_question="篡改", answer_template="篡改"
                )
                update_general = await faqs.update_faq(
                    1, req, current_user=self.user1, session=session
                )
                delete_general = await faqs.delete_faq(
                    1, current_user=self.user1, session=session
                )
                enable_general = await faqs.set_faq_enabled(
                    1, faqs.FaqEnableRequest(enabled=False),
                    current_user=self.user1, session=session,
                )
                update_other = await faqs.update_faq(
                    3, req, current_user=self.user1, session=session
                )
                delete_other = await faqs.delete_faq(
                    3, current_user=self.user1, session=session
                )
                # 批量审核：仅自己的 FAQ（id=2）可通过，通用/他人跳过
                review = await faqs.review_faqs(
                    faqs.FaqReviewRequest(ids=[1, 2, 3], action="approve"),
                    current_user=self.user1, session=session,
                )
                review_general_only = await faqs.review_faqs(
                    faqs.FaqReviewRequest(ids=[1], action="approve"),
                    current_user=self.user1, session=session,
                )
                own_update = await faqs.update_faq(
                    2, faqs.FaqUpsertRequest(
                        intent_code="STORE_QUERY", canonical_question="用户1新问题",
                        answer_template="用户1新回答",
                    ),
                    current_user=self.user1, session=session,
                )
                own_enable = await faqs.set_faq_enabled(
                    2, faqs.FaqEnableRequest(enabled=False),
                    current_user=self.user1, session=session,
                )
                general_row = await session.get(VoucherFaq, 1)
                own_row = await session.get(VoucherFaq, 2)
                other_row = await session.get(VoucherFaq, 3)
                return (
                    update_general, delete_general, enable_general,
                    update_other, delete_other, review, review_general_only,
                    own_update, own_enable,
                    (general_row.canonical_question, general_row.enabled, general_row.review_status),
                    (own_row.canonical_question, own_row.enabled, own_row.review_status),
                    other_row.review_status,
                )

        (
            update_general, delete_general, enable_general,
            update_other, delete_other, review, review_general_only,
            own_update, own_enable,
            general_state, own_state, other_status,
        ) = _run(_do())
        self.assertFalse(update_general.success)
        self.assertFalse(delete_general.success)
        self.assertFalse(enable_general.success)
        self.assertFalse(update_other.success)
        self.assertFalse(delete_other.success)
        self.assertTrue(review.success)
        self.assertEqual(review.data, {"updated": 1, "skipped": 2})
        self.assertFalse(review_general_only.success)
        self.assertTrue(own_update.success)
        self.assertEqual(own_update.data["review_status"], "pending")
        self.assertEqual(own_update.data["item_count"], 1)
        self.assertTrue(own_enable.success)
        self.assertEqual(general_state, ("通用问题", True, "approved"))
        self.assertEqual(own_state, ("用户1新问题", False, "pending"))
        self.assertEqual(other_status, "pending")

    def test_create_update_is_general_permissions(self):
        async def _do():
            async with self._session_maker() as session:
                base_req = dict(
                    intent_code="STORE_QUERY",
                    canonical_question="新问题",
                    answer_template="新回答",
                )
                user_general = await faqs.create_faq(
                    faqs.FaqUpsertRequest(**base_req, is_general=True),
                    current_user=self.user1, session=session,
                )
                user_own = await faqs.create_faq(
                    faqs.FaqUpsertRequest(**base_req),
                    current_user=self.user1, session=session,
                )
                admin_general = await faqs.create_faq(
                    faqs.FaqUpsertRequest(**base_req, is_general=True),
                    current_user=self.admin, session=session,
                )
                admin_own = await faqs.create_faq(
                    faqs.FaqUpsertRequest(**base_req),
                    current_user=self.admin, session=session,
                )
                user_set_general = await faqs.update_faq(
                    user_own.data["id"],
                    faqs.FaqUpsertRequest(**base_req, is_general=True),
                    current_user=self.user1, session=session,
                )
                admin_to_general = await faqs.update_faq(
                    admin_own.data["id"],
                    faqs.FaqUpsertRequest(**base_req, is_general=True),
                    current_user=self.admin, session=session,
                )
                admin_unset_general = await faqs.update_faq(
                    admin_own.data["id"],
                    faqs.FaqUpsertRequest(**base_req, is_general=False),
                    current_user=self.admin, session=session,
                )
                return (
                    user_general, user_own, admin_general, admin_own,
                    user_set_general, admin_to_general, admin_unset_general,
                )

        (
            user_general, user_own, admin_general, admin_own,
            user_set_general, admin_to_general, admin_unset_general,
        ) = _run(_do())
        self.assertFalse(user_general.success)
        self.assertEqual(user_general.message, "通用 FAQ 仅管理员可创建")
        self.assertTrue(user_own.success)
        self.assertEqual(user_own.data["owner_id"], 1)
        self.assertFalse(user_own.data["is_general"])
        self.assertTrue(admin_general.success)
        self.assertIsNone(admin_general.data["owner_id"])
        self.assertTrue(admin_general.data["is_general"])
        self.assertTrue(admin_own.success)
        self.assertEqual(admin_own.data["owner_id"], 99)
        self.assertFalse(user_set_general.success)
        self.assertEqual(user_set_general.message, "通用 FAQ 仅管理员可设置")
        self.assertTrue(admin_to_general.success)
        self.assertIsNone(admin_to_general.data["owner_id"])
        self.assertTrue(admin_to_general.data["is_general"])
        self.assertTrue(admin_unset_general.success)
        self.assertEqual(admin_unset_general.data["owner_id"], 99)
        self.assertFalse(admin_unset_general.data["is_general"])

    def test_delete_faq_cleans_mappings_in_same_transaction(self):
        async def _do():
            async with self._session_maker() as session:
                deleted = await faqs.delete_faq(
                    2, current_user=self.user1, session=session
                )
                remaining = (
                    await session.execute(select(VoucherFaqItem.faq_id))
                ).scalars().all()
                faq_row = await session.get(VoucherFaq, 2)
                return deleted, sorted(remaining), faq_row

        deleted, remaining_faq_ids, faq_row = _run(_do())
        self.assertTrue(deleted.success)
        self.assertNotIn(2, remaining_faq_ids)
        self.assertEqual(remaining_faq_ids, [1, 1, 3])
        self.assertIsNone(faq_row)

    def test_cross_owner_bound_faq_cannot_be_modified_by_owner(self):
        """A 的 FAQ 被管理员绑定到 B 商品后，A 不可编辑/审核/启停/删除，管理员不受限"""
        async def _seed_extra():
            async with self._session_maker() as session:
                session.add_all([
                    # 用户1自有 FAQ，被管理员绑定到用户2的 ITEM-U2（跨归属引用）
                    VoucherFaq(
                        id=20, owner_id=1, intent_code="STORE_QUERY",
                        canonical_question="跨归属FAQ问题", answer_template="跨归属FAQ回答",
                        review_status="approved", enabled=True,
                    ),
                    # 用户1自有 FAQ，未跨归属绑定（仅绑定自己商品），仍可自审/管理
                    VoucherFaq(
                        id=21, owner_id=1, intent_code="STORE_QUERY",
                        canonical_question="自有FAQ问题", answer_template="自有FAQ回答",
                        review_status="approved", enabled=True,
                    ),
                ])
                session.add_all([
                    VoucherFaqItem(owner_id=2, item_id="ITEM-U2", faq_id=20),
                    VoucherFaqItem(owner_id=1, item_id="ITEM-U1", faq_id=21),
                ])
                await session.commit()

        _run(_seed_extra())

        async def _do():
            async with self._session_maker() as session:
                req = faqs.FaqUpsertRequest(
                    intent_code="STORE_QUERY",
                    canonical_question="篡改跨归属FAQ",
                    answer_template="篡改跨归属答案",
                )
                update_blocked = await faqs.update_faq(
                    20, req, current_user=self.user1, session=session
                )
                review_approve_blocked = await faqs.review_faqs(
                    faqs.FaqReviewRequest(ids=[20], action="approve"),
                    current_user=self.user1, session=session,
                )
                review_reject_blocked = await faqs.review_faqs(
                    faqs.FaqReviewRequest(ids=[20], action="reject"),
                    current_user=self.user1, session=session,
                )
                enable_blocked = await faqs.set_faq_enabled(
                    20, faqs.FaqEnableRequest(enabled=False),
                    current_user=self.user1, session=session,
                )
                delete_blocked = await faqs.delete_faq(
                    20, current_user=self.user1, session=session
                )
                faq20 = await session.get(VoucherFaq, 20)
                mapping20 = (
                    await session.execute(
                        select(VoucherFaqItem).where(VoucherFaqItem.faq_id == 20)
                    )
                ).scalars().all()
                state_after_blocked = (
                    faq20.canonical_question,
                    faq20.answer_template,
                    faq20.review_status,
                    faq20.enabled,
                    [(m.owner_id, m.item_id) for m in mapping20],
                )

                # 混合批量审核：跨归属 FAQ 跳过，自己的正常 FAQ 通过
                mixed_review = await faqs.review_faqs(
                    faqs.FaqReviewRequest(ids=[20, 21], action="approve"),
                    current_user=self.user1, session=session,
                )
                faq20_mixed = await session.get(VoucherFaq, 20)
                faq21_mixed = await session.get(VoucherFaq, 21)

                # 自己的未跨归属 FAQ：自审/编辑/启停/删除仍正常
                own_update = await faqs.update_faq(
                    21,
                    faqs.FaqUpsertRequest(
                        intent_code="STORE_QUERY",
                        canonical_question="自有FAQ更新",
                        answer_template="自有FAQ更新答案",
                    ),
                    current_user=self.user1, session=session,
                )
                own_enable = await faqs.set_faq_enabled(
                    21, faqs.FaqEnableRequest(enabled=False),
                    current_user=self.user1, session=session,
                )
                own_review = await faqs.review_faqs(
                    faqs.FaqReviewRequest(ids=[21], action="approve"),
                    current_user=self.user1, session=session,
                )
                own_delete = await faqs.delete_faq(
                    21, current_user=self.user1, session=session
                )

                # 管理员对跨归属引用 FAQ 仍可编辑/审核/启停/删除
                admin_update = await faqs.update_faq(
                    20,
                    faqs.FaqUpsertRequest(
                        intent_code="STORE_QUERY",
                        canonical_question="管理员更新跨归属FAQ",
                        answer_template="管理员更新跨归属答案",
                    ),
                    current_user=self.admin, session=session,
                )
                admin_review = await faqs.review_faqs(
                    faqs.FaqReviewRequest(ids=[20], action="approve"),
                    current_user=self.admin, session=session,
                )
                admin_enable = await faqs.set_faq_enabled(
                    20, faqs.FaqEnableRequest(enabled=False),
                    current_user=self.admin, session=session,
                )
                admin_delete = await faqs.delete_faq(
                    20, current_user=self.admin, session=session,
                )
                mapping20_after_admin_delete = (
                    await session.execute(
                        select(VoucherFaqItem.id).where(VoucherFaqItem.faq_id == 20)
                    )
                ).scalars().all()
                return (
                    update_blocked, review_approve_blocked, review_reject_blocked,
                    enable_blocked, delete_blocked, state_after_blocked,
                    mixed_review, faq20_mixed.review_status, faq21_mixed.review_status,
                    own_update, own_enable, own_review, own_delete,
                    admin_update, admin_review, admin_enable, admin_delete,
                    list(mapping20_after_admin_delete),
                )

        (
            update_blocked, review_approve_blocked, review_reject_blocked,
            enable_blocked, delete_blocked, state_after_blocked,
            mixed_review, faq20_after_mixed, faq21_after_mixed,
            own_update, own_enable, own_review, own_delete,
            admin_update, admin_review, admin_enable, admin_delete,
            mapping20_after_admin_delete,
        ) = _run(_do())
        expected_msg = "该 FAQ 正被其他用户商品使用，请联系管理员处理"
        self.assertFalse(update_blocked.success)
        self.assertEqual(update_blocked.message, expected_msg)
        self.assertFalse(review_approve_blocked.success)
        self.assertIn("没有可审核", review_approve_blocked.message)
        self.assertFalse(review_reject_blocked.success)
        self.assertFalse(enable_blocked.success)
        self.assertEqual(enable_blocked.message, expected_msg)
        self.assertFalse(delete_blocked.success)
        self.assertEqual(delete_blocked.message, expected_msg)
        # 内容/状态/映射均未被普通所有者改动
        self.assertEqual(
            state_after_blocked,
            ("跨归属FAQ问题", "跨归属FAQ回答", "approved", True, [(2, "ITEM-U2")]),
        )
        # 混合批量审核：跨归属 FAQ 跳过并计入 skipped
        self.assertTrue(mixed_review.success)
        self.assertEqual(mixed_review.data, {"updated": 1, "skipped": 1})
        self.assertEqual(faq20_after_mixed, "approved")
        self.assertEqual(faq21_after_mixed, "approved")
        # 未跨归属自有 FAQ 仍可管理
        self.assertTrue(own_update.success)
        self.assertEqual(own_update.data["review_status"], "pending")
        self.assertTrue(own_enable.success)
        self.assertFalse(own_enable.data["enabled"])
        self.assertTrue(own_review.success)
        self.assertTrue(own_delete.success)
        # 管理员不受限
        self.assertTrue(admin_update.success)
        self.assertEqual(admin_update.data["canonical_question"], "管理员更新跨归属FAQ")
        self.assertTrue(admin_review.success)
        self.assertTrue(admin_enable.success)
        self.assertFalse(admin_enable.data["enabled"])
        self.assertTrue(admin_delete.success)
        self.assertEqual(mapping20_after_admin_delete, [])

    def test_review_dedupes_duplicate_ids(self):
        async def _do():
            async with self._session_maker() as session:
                result = await faqs.review_faqs(
                    faqs.FaqReviewRequest(ids=[2, 2, 2], action="approve"),
                    current_user=self.user1, session=session,
                )
                faq = await session.get(VoucherFaq, 2)
                return result, faq.review_status

        result, status = _run(_do())
        self.assertTrue(result.success)
        self.assertEqual(result.data, {"updated": 1, "skipped": 0})
        self.assertEqual(status, "approved")

    def test_review_ids_bounds_validation(self):
        with self.assertRaises(ValidationError):
            faqs.FaqReviewRequest(ids=[0], action="approve")
        with self.assertRaises(ValidationError):
            faqs.FaqReviewRequest(ids=[2**63], action="approve")
        self.assertEqual(
            faqs.FaqReviewRequest(ids=[2**63 - 1], action="approve").ids,
            [2**63 - 1],
        )

    def test_options_returns_all_visible_faqs_over_500(self):
        async def _seed():
            async with self._session_maker() as session:
                session.add_all([
                    VoucherFaq(
                        id=1000 + i, owner_id=None, intent_code="OTHER_QUERY",
                        canonical_question=f"批量通用问题{i}", answer_template="答案",
                        review_status="approved", enabled=True,
                    )
                    for i in range(505)
                ])
                await session.commit()

        _run(_seed())

        async def _do():
            async with self._session_maker() as session:
                return await faqs.list_faq_options(
                    current_user=self.user1, session=session
                )

        options = _run(_do())
        ids = [row["id"] for row in options.data["list"]]
        # 基础数据中 user1 可见 1、2 两条 + 新增 505 条通用 FAQ
        self.assertEqual(len(ids), 507)
        self.assertEqual(ids, sorted(ids))
        self.assertEqual(ids[0], 1)
        self.assertEqual(ids[-1], 1504)


if __name__ == "__main__":
    unittest.main()
