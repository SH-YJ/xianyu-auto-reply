"""团购券门店库路由测试：关键词模糊匹配品牌/城市与按品牌聚合接口。

覆盖：
1. GET /voucher/stores keyword 可命中 brand / city（按 owner 作用域隔离，通配符已转义）
2. GET /voucher/stores/brands 按当前用户作用域聚合 distinct brand 与门店数，支持 keyword 过滤
"""
from __future__ import annotations

import asyncio
import os
import sys
import unittest

REPO_ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
if REPO_ROOT not in sys.path:
    sys.path.insert(0, REPO_ROOT)
BACKEND_WEB_DIR = os.path.join(REPO_ROOT, "backend-web")

from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine  # noqa: E402

from common.db.base_class import Base  # noqa: E402
from common.models.user import User  # noqa: E402
from common.models.xy_voucher_store import VoucherStore  # noqa: E402

# 后端路由模块延迟加载：避免后端 app 包与 websocket 的 app 包（test_ai_agent_reply 使用）
# 在 sys.modules 同名冲突；运行时临时切换并恢复。
stores = None


def _load_stores_router():
    """隔离导入 backend-web 的 voucher.stores 路由模块（不污染 websocket 的 app 包）。"""
    global stores
    if stores is not None:
        return stores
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
        from app.modules.items.routers.voucher import stores as _stores

        stores = _stores
    finally:
        for name in list(sys.modules):
            if name == "app" or name.startswith("app."):
                del sys.modules[name]
        sys.modules.update(saved_app_modules)
        sys.path[:] = path_before
    return stores


def _run(coro):
    """在独立事件循环中执行协程（与现有 common/tests 风格一致）"""
    return asyncio.run(coro)


def _make_user(user_id: int, *, is_admin: bool = False) -> User:
    user = User(
        id=user_id,
        username=f"user{user_id}",
        email=f"user{user_id}@example.com",
        password_hash="x",
    )
    user.is_admin = is_admin
    return user


class StoreListAndBrandsTests(unittest.TestCase):
    def setUp(self):
        global stores
        stores = _load_stores_router()
        self.engine = create_async_engine("sqlite+aiosqlite:///:memory:")
        self.addCleanup(lambda: _run(self.engine.dispose()))

        async def _init():
            async with self.engine.begin() as conn:
                await conn.run_sync(
                    lambda sync_conn: Base.metadata.create_all(
                        sync_conn, tables=[VoucherStore.__table__]
                    )
                )
            self.session_maker = async_sessionmaker(self.engine, expire_on_commit=False)
            async with self.session_maker() as session:
                session.add_all(
                    [
                        VoucherStore(
                            id=1,
                            owner_id=1,
                            brand="星巴克",
                            city="杭州",
                            store_name="西湖店",
                            aliases=["西湖银泰店"],
                            address="西湖路1号",
                            status="active",
                        ),
                        VoucherStore(
                            id=2,
                            owner_id=1,
                            brand="星巴克",
                            city="上海",
                            store_name="南京路店",
                            aliases=[],
                            address="南京路2号",
                            status="active",
                        ),
                        VoucherStore(
                            id=3,
                            owner_id=1,
                            brand="瑞幸咖啡",
                            city="杭州",
                            store_name="武林店",
                            aliases=[],
                            address="武林路3号",
                            status="active",
                        ),
                        VoucherStore(
                            id=4,
                            owner_id=2,
                            brand="星巴克",
                            city="杭州",
                            store_name="他人店",
                            aliases=[],
                            address="文一路4号",
                            status="active",
                        ),
                    ]
                )
                await session.commit()

        _run(_init())
        self.user1 = _make_user(1)
        self.user2 = _make_user(2)
        self.admin = _make_user(99, is_admin=True)

    def test_list_stores_keyword_matches_brand_and_city(self):
        async def _do():
            async with self.session_maker() as session:
                by_brand = await stores.list_stores(
                    page=1,
                    page_size=20,
                    city="",
                    brand="",
                    keyword="星巴克",
                    status="",
                    current_user=self.user1,
                    session=session,
                )
                by_city = await stores.list_stores(
                    page=1,
                    page_size=20,
                    city="",
                    brand="",
                    keyword="杭州",
                    status="",
                    current_user=self.user1,
                    session=session,
                )
                admin_by_brand = await stores.list_stores(
                    page=1,
                    page_size=20,
                    city="",
                    brand="",
                    keyword="星巴克",
                    status="",
                    current_user=self.admin,
                    session=session,
                )
                wildcard = await stores.list_stores(
                    page=1,
                    page_size=20,
                    city="",
                    brand="",
                    keyword="%",
                    status="",
                    current_user=self.admin,
                    session=session,
                )
                return by_brand, by_city, admin_by_brand, wildcard

        by_brand, by_city, admin_by_brand, wildcard = _run(_do())
        self.assertTrue(by_brand.success)
        self.assertEqual(by_brand.data["total"], 2)
        self.assertEqual({item["id"] for item in by_brand.data["list"]}, {1, 2})
        # 城市命中 user1 名下的 1、3 号门店，不包含 user2 的 4 号门店
        self.assertEqual(by_city.data["total"], 2)
        self.assertEqual({item["id"] for item in by_city.data["list"]}, {1, 3})
        # 超管不限 owner：星巴克 3 家（含 user2）
        self.assertEqual(admin_by_brand.data["total"], 3)
        self.assertEqual({item["id"] for item in admin_by_brand.data["list"]}, {1, 2, 4})
        # 通配符 % 按字面量转义，不应命中全部门店
        self.assertEqual(wildcard.data["total"], 0)

    def test_list_store_brands_scoped_and_keyword_filtered(self):
        async def _do():
            async with self.session_maker() as session:
                user1_all = await stores.list_store_brands(
                    keyword="", city="", status="", current_user=self.user1, session=session
                )
                user1_kw = await stores.list_store_brands(
                    keyword="星", city="", status="", current_user=self.user1, session=session
                )
                user2_all = await stores.list_store_brands(
                    keyword="", city="", status="", current_user=self.user2, session=session
                )
                admin_all = await stores.list_store_brands(
                    keyword="", city="", status="", current_user=self.admin, session=session
                )
                admin_wildcard = await stores.list_store_brands(
                    keyword="%", city="", status="", current_user=self.admin, session=session
                )
                user1_city_hz = await stores.list_store_brands(
                    keyword="", city="杭州", status="", current_user=self.user1, session=session
                )
                user1_city_sh = await stores.list_store_brands(
                    keyword="", city="上海", status="", current_user=self.user1, session=session
                )
                admin_city_hz = await stores.list_store_brands(
                    keyword="", city="杭州", status="", current_user=self.admin, session=session
                )
                return (
                    user1_all, user1_kw, user2_all, admin_all, admin_wildcard,
                    user1_city_hz, user1_city_sh, admin_city_hz,
                )

        (
            user1_all, user1_kw, user2_all, admin_all, admin_wildcard,
            user1_city_hz, user1_city_sh, admin_city_hz,
        ) = _run(_do())
        self.assertTrue(user1_all.success)
        self.assertEqual(
            user1_all.data,
            [
                {"brand": "星巴克", "store_count": 2},
                {"brand": "瑞幸咖啡", "store_count": 1},
            ],
        )
        self.assertEqual(user1_kw.data, [{"brand": "星巴克", "store_count": 2}])
        self.assertEqual(user2_all.data, [{"brand": "星巴克", "store_count": 1}])
        self.assertEqual(
            admin_all.data,
            [
                {"brand": "星巴克", "store_count": 3},
                {"brand": "瑞幸咖啡", "store_count": 1},
            ],
        )
        self.assertEqual(admin_wildcard.data, [])
        # 城市过滤与 list_stores 口径一致（精确匹配）
        self.assertEqual(
            user1_city_hz.data,
            [
                {"brand": "星巴克", "store_count": 1},
                {"brand": "瑞幸咖啡", "store_count": 1},
            ],
        )
        self.assertEqual(user1_city_sh.data, [{"brand": "星巴克", "store_count": 1}])
        # 超管城市过滤跨 owner：杭州有 user1 的 1 号与 user2 的 4 号星巴克
        self.assertEqual(
            admin_city_hz.data,
            [
                {"brand": "星巴克", "store_count": 2},
                {"brand": "瑞幸咖啡", "store_count": 1},
            ],
        )

    def test_list_store_brands_status_and_city_combined(self):
        async def _do():
            async with self.session_maker() as session:
                # 追加两条停用门店：user1 星巴克（杭州）、瑞幸咖啡（上海）
                session.add_all(
                    [
                        VoucherStore(
                            id=5,
                            owner_id=1,
                            brand="星巴克",
                            city="杭州",
                            store_name="停用西湖店",
                            aliases=[],
                            address="西湖路5号",
                            status="inactive",
                        ),
                        VoucherStore(
                            id=6,
                            owner_id=1,
                            brand="瑞幸咖啡",
                            city="上海",
                            store_name="停用南京路店",
                            aliases=[],
                            address="南京路6号",
                            status="inactive",
                        ),
                    ]
                )
                await session.commit()
                active = await stores.list_store_brands(
                    keyword="", city="", status="active", current_user=self.user1, session=session
                )
                inactive = await stores.list_store_brands(
                    keyword="", city="", status="inactive", current_user=self.user1, session=session
                )
                inactive_hz = await stores.list_store_brands(
                    keyword="", city="杭州", status="inactive", current_user=self.user1, session=session
                )
                hz_all = await stores.list_store_brands(
                    keyword="", city="杭州", status="", current_user=self.user1, session=session
                )
                admin_inactive = await stores.list_store_brands(
                    keyword="", city="", status="inactive", current_user=self.admin, session=session
                )
                return active, inactive, inactive_hz, hz_all, admin_inactive

        active, inactive, inactive_hz, hz_all, admin_inactive = _run(_do())
        self.assertEqual(
            active.data,
            [
                {"brand": "星巴克", "store_count": 2},
                {"brand": "瑞幸咖啡", "store_count": 1},
            ],
        )
        self.assertEqual(
            inactive.data,
            [
                {"brand": "星巴克", "store_count": 1},
                {"brand": "瑞幸咖啡", "store_count": 1},
            ],
        )
        self.assertEqual(inactive_hz.data, [{"brand": "星巴克", "store_count": 1}])
        # 杭州不限状态：user1 名下星巴克 2（1、5 号）、瑞幸咖啡 1（3 号，6 号为上海）
        self.assertEqual(
            hz_all.data,
            [
                {"brand": "星巴克", "store_count": 2},
                {"brand": "瑞幸咖啡", "store_count": 1},
            ],
        )
        self.assertEqual(
            admin_inactive.data,
            [
                {"brand": "星巴克", "store_count": 1},
                {"brand": "瑞幸咖啡", "store_count": 1},
            ],
        )


if __name__ == "__main__":
    unittest.main()
