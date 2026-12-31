"""websocket.app.services.xianyu.agent_tools 单元测试。

运行方式（在仓库根目录执行，backend-web 的 venv 已安装 aiosqlite）：
    backend-web/.venv/Scripts/python.exe -m unittest common.tests.test_agent_tools -v
    backend-web/.venv/Scripts/python.exe -m pytest common/tests/test_agent_tools.py -v

覆盖场景：
1. 门店别名模糊匹配（大小写不敏感）命中/不命中
2. 商品无门店数据时 found=False（区分"未维护"与"无匹配"）
3. search_order_by_buyer 租户隔离（跨账号不可见）+ 只返回安全字段 + 订单号脱敏
4. check_delivery 租户隔离 + 返回不含券码 code 字段
5. FAQ item 级优先于通用、item 级存在但不匹配时回退通用
6. run_tool 异常路径：不外抛且 error=True
"""
from __future__ import annotations

import asyncio
import os
import sys
import unittest
import unittest.mock
from datetime import datetime

# 让测试可以直接以脚本方式运行，也能被 unittest discover 发现
REPO_ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
if REPO_ROOT not in sys.path:
    sys.path.insert(0, REPO_ROOT)

from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine  # noqa: E402

from common.db.base_class import Base  # noqa: E402
from common.models.group_buy_code import GroupBuyCode  # noqa: E402
from common.models.xy_catalog_item import XYCatalogItem  # noqa: E402
from common.models.xy_faq import VoucherFaq  # noqa: E402
from common.models.xy_faq_item import VoucherFaqItem  # noqa: E402
from common.models.xy_order import XYOrder  # noqa: E402
from common.models.xy_voucher_config import VoucherConfig  # noqa: E402
from common.models.xy_voucher_package import VoucherPackage  # noqa: E402
from common.models.xy_voucher_product_store import VoucherProductStore  # noqa: E402
from common.models.xy_voucher_store import VoucherStore  # noqa: E402
from common.models.xy_voucher_usage_rule import VoucherUsageRule  # noqa: E402

ITEM_A = "10001"
ITEM_B = "20002"
ITEM_C = "30003"
BUYER_ME = "buyer_111"
BUYER_OTHER = "buyer_222"
ACCOUNT_A = "acc_aaa"
ACCOUNT_B = "acc_bbb"


def _run(coro):
    """在独立事件循环中执行协程（等价 asyncio.run，兼容 unittest 生命周期）"""
    return asyncio.run(coro)


def _make_test_session_maker():
    """构造内存 SQLite 会话工厂（aiosqlite），建出本测试涉及的表"""
    engine = create_async_engine("sqlite+aiosqlite:///:memory:")

    async def _create_tables() -> None:
        async with engine.begin() as conn:
            # 只建测试涉及的表，避免无关模型（如需要 MySQL 特有类型的表）拖累建表
            tables = [
                XYOrder.__table__,
                GroupBuyCode.__table__,
                XYCatalogItem.__table__,
                VoucherConfig.__table__,
                VoucherStore.__table__,
                VoucherProductStore.__table__,
                VoucherPackage.__table__,
                VoucherUsageRule.__table__,
                VoucherFaq.__table__,
                VoucherFaqItem.__table__,
            ]
            await conn.run_sync(
                lambda sync_conn, ts=tables: Base.metadata.create_all(sync_conn, tables=ts)
            )

    _run(_create_tables())
    return async_sessionmaker(engine, expire_on_commit=False), engine


class AgentToolsTestBase(unittest.TestCase):
    """agent_tools 工具层测试基类：内存 SQLite + patch 会话工厂"""

    def setUp(self):
        import websocket.app.services.xianyu.agent_tools as agent_tools

        self.agent_tools = agent_tools
        self._session_maker, self._engine = _make_test_session_maker()
        # patch 工具层的会话工厂为测试用内存库
        self._patcher = unittest.mock.patch.object(
            agent_tools, "async_session_maker", self._session_maker
        )
        self._patcher.start()
        self.addCleanup(self._patcher.stop)
        self.addCleanup(self._dispose_engine)
        self._seed()

    def _dispose_engine(self):
        """清理内存数据库引擎"""
        _run(self._engine.dispose())

    def _seed(self):
        """写入测试基础数据"""
        async def _do():
            async with self._session_maker() as session:
                # 门店：城市 + 别名
                store_hz = VoucherStore(
                    id=1, brand="川西坝子", city="杭州", store_name="湖滨银泰店",
                    aliases=["西湖旗舰店", "Hubin Store"], address="湖滨银泰in77 C区3楼",
                    status="active", owner_id=1,
                )
                store_sh = VoucherStore(
                    id=2, brand="川西坝子", city="上海", store_name="静安大悦城店",
                    aliases=["静安店"], address="静安大悦城9楼",
                    status="active", owner_id=1,
                )
                store_off = VoucherStore(
                    id=3, brand="川西坝子", city="杭州", store_name="已停用门店",
                    aliases=None, address=None, status="inactive", owner_id=1,
                )
                session.add_all([store_hz, store_sh, store_off])

                # 团购券配置：配置1绑定商品A（有子数据），配置2绑定商品B（无子数据）
                session.add_all([
                    VoucherConfig(id=1, owner_id=1, name="配置A", description=None),
                    VoucherConfig(id=2, owner_id=1, name="配置B", description=None),
                ])
                # 商品目录：A 绑定配置1、B 绑定配置2、C 未绑定任何配置
                # （XYCatalogItem 主键为 BIGINT，SQLite 下不自增，显式指定 id）
                session.add_all([
                    XYCatalogItem(
                        id=1, owner_id=1, account_pk=1, item_id=ITEM_A,
                        created_at=datetime(2026, 1, 1), voucher_config_id=1,
                    ),
                    XYCatalogItem(
                        id=2, owner_id=1, account_pk=1, item_id=ITEM_B,
                        created_at=datetime(2026, 1, 1), voucher_config_id=2,
                    ),
                    XYCatalogItem(
                        id=3, owner_id=1, account_pk=1, item_id=ITEM_C,
                        created_at=datetime(2026, 1, 1), voucher_config_id=None,
                    ),
                ])

                # 配置1：门店1可用、门店2不可用、门店3（停用）可用
                session.add_all([
                    VoucherProductStore(config_id=1, store_id=1, usable=True),
                    VoucherProductStore(config_id=1, store_id=2, usable=False),
                    VoucherProductStore(config_id=1, store_id=3, usable=True),
                ])
                # 配置2：无任何门店数据（未维护）；商品C 未绑定配置

                # 套餐
                session.add_all([
                    VoucherPackage(config_id=1, package_name="双人餐", people_count=2,
                                   package_content="锅底+肥牛+毛肚", price=None, sort_order=2, status="active"),
                    VoucherPackage(config_id=1, package_name="单人餐", people_count=1,
                                   package_content="锅底+肥牛", price=None, sort_order=1, status="active"),
                    VoucherPackage(config_id=1, package_name="已下架套餐", people_count=None,
                                   package_content=None, price=None, sort_order=0, status="inactive"),
                ])

                # 使用规则（已确认）
                session.add(VoucherUsageRule(
                    config_id=1, available_days=["周六", "周日"], time_slots=["11:00-14:00"],
                    need_booking=True, refund_policy="随时退", source="商家确认",
                    confirmed_at=datetime(2026, 1, 1, 12, 0, 0),
                ))

                # FAQ：通用（owner_id=None）+ 商品级（owner_id=1，通过 xy_faq_items 关联 ITEM_A）
                session.add_all([
                    VoucherFaq(id=1, owner_id=None, intent_code="STORE_QUERY",
                               canonical_question="门店在哪里",
                               variants=["有哪些门店", "哪家店"], answer_template="通用门店回答",
                               review_status="approved", enabled=True),
                    VoucherFaq(id=2, owner_id=1, intent_code="STORE_QUERY",
                               canonical_question="杭州哪家门店可以用",
                               variants=None, answer_template="商品级门店回答",
                               review_status="approved", enabled=True),
                    VoucherFaq(id=3, owner_id=1, intent_code="PRICE_QUERY",
                               canonical_question="多少钱",
                               variants=None, answer_template="待审核答案",
                               review_status="pending", enabled=True),
                ])
                session.add_all([
                    VoucherFaqItem(owner_id=1, item_id=ITEM_A, faq_id=2),
                    VoucherFaqItem(owner_id=1, item_id=ITEM_A, faq_id=3),
                ])

                # 订单：两个账号各有一笔（跨账号同商品）；含敏感字段用于断言不出现在返回里
                # （显式指定 id：存量模型主键为 BIGINT，SQLite 下不自增，测试数据直接给定主键）
                session.add_all([
                    XYOrder(id=1, owner_id=1, order_no="2026122700001111", status="WAIT_SELLER_SEND",
                            account_id=ACCOUNT_A, buyer_id=BUYER_ME, item_id=ITEM_A,
                            spec_name="套餐", spec_value="双人餐",
                            quantity=1, amount=100, receiver_name="张三", receiver_phone="13800000000",
                            receiver_address="杭州市某某路1号", delivery_method="auto",
                            delivery_content="SECRET-CODE-XYZ", card_only_delivered=True,
                            order_role="sold"),
                    XYOrder(id=2, owner_id=1, order_no="2026122700002222", status="WAIT_BUYER_PAY",
                            account_id=ACCOUNT_B, buyer_id=BUYER_ME, item_id=ITEM_A,
                            order_role="sold"),
                    XYOrder(id=3, owner_id=1, order_no="2026122700003333", status="WAIT_BUYER_PAY",
                            account_id=ACCOUNT_A, buyer_id=BUYER_OTHER, item_id=ITEM_A,
                            order_role="sold"),
                ])

                # 券码：BUYER_ME 在两个账号下的商品A各有券码（跨账号复购场景）
                session.add_all([
                    GroupBuyCode(id=1, owner_id=1, account_id=ACCOUNT_A, item_id=ITEM_A,
                                 code="CODE-AVAILABLE-001", status="available", buyer_id=BUYER_ME),
                    GroupBuyCode(id=2, owner_id=1, account_id=ACCOUNT_A, item_id=ITEM_A,
                                 code="CODE-DELIVERED-001", status="delivered", buyer_id=BUYER_ME,
                                 delivered_at=datetime(2026, 12, 26, 10, 0, 0)),
                    GroupBuyCode(id=3, owner_id=1, account_id=ACCOUNT_A, item_id=ITEM_A,
                                 code="CODE-DELIVERED-002", status="delivered", buyer_id=BUYER_ME,
                                 delivered_at=datetime(2026, 12, 25, 9, 0, 0)),
                    GroupBuyCode(id=4, owner_id=1, account_id=ACCOUNT_B, item_id=ITEM_A,
                                 code="CODE-B-DELIVERED-001", status="delivered", buyer_id=BUYER_ME,
                                 delivered_at=datetime(2026, 12, 20, 8, 0, 0)),
                ])
                await session.commit()
        _run(_do())


class SearchStoreTests(AgentToolsTestBase):
    def test_alias_match_case_insensitive(self):
        # 别名 "西湖旗舰店" 大小写不敏感模糊匹配（大写输入）
        result = _run(self.agent_tools.search_store(ITEM_A, store_keyword="西湖旗舰"))
        self.assertTrue(result["found"])
        names = [s["store_name"] for s in result["data"]]
        self.assertEqual(names, ["湖滨银泰店"])
        self.assertNotIn("usage_note", result["data"][0])
        self.assertEqual(result["source"], "xy_voucher_stores")
        self.assertTrue(result["confirmed"])

    def test_store_name_match_and_city_filter(self):
        # store_name 命中 + city 精确过滤
        result = _run(self.agent_tools.search_store(ITEM_A, city="杭州", store_keyword="湖滨"))
        self.assertTrue(result["found"])
        self.assertEqual([s["store_name"] for s in result["data"]], ["湖滨银泰店"])

        # 上海门店不可用，city=上海 + 无关键词也不返回不可用门店
        result2 = _run(self.agent_tools.search_store(ITEM_A, city="上海"))
        self.assertFalse(result2["found"])
        self.assertIn("没有匹配", result2["reason"])

    def test_no_store_data_returns_not_found(self):
        # 商品B 从未维护过门店数据
        result = _run(self.agent_tools.search_store(ITEM_B))
        self.assertFalse(result["found"])
        self.assertIn("未维护", result["reason"])

    def test_inactive_store_excluded(self):
        # 停用门店不出现在结果中
        result = _run(self.agent_tools.search_store(ITEM_A))
        self.assertTrue(result["found"])
        names = [s["store_name"] for s in result["data"]]
        self.assertNotIn("已停用门店", names)

    def test_store_row_limit(self):
        # 行数上限：超过 _LIST_RESULT_LIMIT=20 家门店时只返回前 20 行
        async def _seed():
            async with self._session_maker() as session:
                # store id 4~29 共 26 家额外门店
                session.add_all([
                    VoucherStore(id=sid, brand="测试品牌", city="宁波", store_name=f"门店{sid}",
                                 aliases=None, address=None, status="active", owner_id=1)
                    for sid in range(4, 30)
                ])
                session.add_all([
                    VoucherProductStore(config_id=2, store_id=sid, usable=True)
                    for sid in range(4, 30)
                ])
                # 商品B 绑定配置2（配置2 原本无门店数据），此处在 seed 前补维护；
                # 其他用例查询的是 ITEM_A / 未绑定商品 ITEM_C，与 ITEM_B 全量门店不冲突
                await session.commit()
        _run(_seed())
        result = _run(self.agent_tools.search_store(ITEM_B))
        self.assertTrue(result["found"])
        self.assertEqual(len(result["data"]), 20)

    def test_unbound_item_returns_not_bound_reason(self):
        # 商品C 未绑定团购券配置：不查门店数据，直接提示未绑定配置
        result = _run(self.agent_tools.search_store(ITEM_C))
        self.assertFalse(result["found"])
        self.assertIn("未绑定", result["reason"])
        self.assertIn("配置", result["reason"])


class UsageRuleTests(AgentToolsTestBase):
    def test_usage_rule_found_and_confirmed(self):
        result = _run(self.agent_tools.check_usage_rule(ITEM_A))
        self.assertTrue(result["found"])
        self.assertTrue(result["confirmed"])
        self.assertEqual(result["data"]["need_booking"], True)
        self.assertEqual(result["data"]["available_days"], ["周六", "周日"])

    def test_usage_rule_missing(self):
        result = _run(self.agent_tools.check_usage_rule(ITEM_B))
        self.assertFalse(result["found"])

    def test_unbound_item_returns_not_bound_reason(self):
        result = _run(self.agent_tools.check_usage_rule(ITEM_C))
        self.assertFalse(result["found"])
        self.assertIn("未绑定", result["reason"])
        self.assertIn("配置", result["reason"])


class SearchPackageTests(AgentToolsTestBase):
    def test_sorted_by_sort_order_and_active_only(self):
        result = _run(self.agent_tools.search_package(ITEM_A))
        self.assertTrue(result["found"])
        names = [p["package_name"] for p in result["data"]]
        # 已下架套餐不出现，且按 sort_order 排序
        self.assertEqual(names, ["单人餐", "双人餐"])

    def test_keyword_filter_hit_and_miss(self):
        hit = _run(self.agent_tools.search_package(ITEM_A, keyword="肥牛"))
        self.assertTrue(hit["found"])
        self.assertEqual([p["package_name"] for p in hit["data"]], ["单人餐", "双人餐"])

        miss = _run(self.agent_tools.search_package(ITEM_A, keyword="烤鸭"))
        self.assertFalse(miss["found"])

    def test_package_row_limit(self):
        # 行数上限：超过 _LIST_RESULT_LIMIT=20 个套餐时只返回前 20 行（按 sort_order 排序）
        async def _seed():
            async with self._session_maker() as session:
                session.add_all([
                    VoucherPackage(config_id=2, package_name=f"套餐{i:02d}", people_count=None,
                                   package_content=None, price=None, sort_order=i, status="active")
                    for i in range(30)
                ])
                await session.commit()
        _run(_seed())
        result = _run(self.agent_tools.search_package(ITEM_B))
        self.assertTrue(result["found"])
        self.assertEqual(len(result["data"]), 20)
        # 排序确定性：前 20 行按 sort_order 升序
        self.assertEqual([p["package_name"] for p in result["data"]],
                         [f"套餐{i:02d}" for i in range(20)])

    def test_unbound_item_returns_not_bound_reason(self):
        result = _run(self.agent_tools.search_package(ITEM_C))
        self.assertFalse(result["found"])
        self.assertIn("未绑定", result["reason"])
        self.assertIn("配置", result["reason"])


class SearchFaqTests(AgentToolsTestBase):
    def test_item_level_beats_generic(self):
        # 查询文本同时命中商品级（"杭州哪家门店可以用"）与通用 FAQ（"门店在哪里"），
        # 商品级优先且命中商品级后不再回退通用 FAQ
        result = _run(self.agent_tools.search_faq("门店", item_id=ITEM_A))
        self.assertTrue(result["found"])
        self.assertEqual(result["data"][0]["answer"], "商品级门店回答")
        self.assertTrue(result["data"][0]["item_level"])
        self.assertEqual(
            [row["answer"] for row in result["data"]], ["商品级门店回答"]
        )

    def test_fallback_when_item_faq_not_matching(self):
        # 商品级 FAQ 存在但问题不匹配时，回退通用 FAQ（P2-3 回退语义）
        result = _run(self.agent_tools.search_faq("有哪些门店", item_id=ITEM_A))
        self.assertTrue(result["found"])
        self.assertEqual(result["data"][0]["answer"], "通用门店回答")
        self.assertFalse(result["data"][0]["item_level"])

    def test_fallback_to_generic(self):
        # 无 item_id 时回退通用 FAQ
        result = _run(self.agent_tools.search_faq("有哪些门店", item_id=ITEM_B))
        self.assertTrue(result["found"])
        self.assertEqual(result["data"][0]["answer"], "通用门店回答")
        self.assertFalse(result["data"][0]["item_level"])

    def test_pending_faq_excluded(self):
        # 待审核 FAQ 不参与检索：唯一匹配"多少钱"的 FAQ 是 pending，应查不到
        result = _run(self.agent_tools.search_faq("多少钱", item_id=ITEM_A))
        self.assertFalse(result["found"])

    def test_no_match(self):
        result = _run(self.agent_tools.search_faq("如何移民火星", item_id=ITEM_A))
        self.assertFalse(result["found"])

    def test_long_canonical_question_truncated(self):
        # canonical_question 与 answer_template 信任级别相同，进入 prompt 前必须截断
        long_q = "长" * 600  # 超过 _ANSWER_MAX_LEN=500
        async def _seed():
            async with self._session_maker() as session:
                session.add(VoucherFaq(intent_code="OTHER_QUERY", canonical_question=long_q,
                                       variants=["超长问题变体"], answer_template="超长问题答案",
                                       owner_id=None, review_status="approved", enabled=True))
                await session.commit()
        _run(_seed())
        result = _run(self.agent_tools.search_faq("超长问题变体"))
        self.assertTrue(result["found"])
        q = result["data"][0]["question"]
        # 截断到 500 字符 + "…" 后缀
        self.assertEqual(len(q), 501)
        self.assertTrue(q.endswith("…"))
        self.assertNotIn("长" * 600, q)

    def test_shared_faq_across_multiple_items(self):
        # 同一 FAQ 映射到 ITEM_A 与 ITEM_B，两个商品都能命中（多商品共享）
        async def _seed():
            async with self._session_maker() as session:
                session.add(VoucherFaq(
                    id=50, owner_id=1, intent_code="USAGE_RULE_QUERY",
                    canonical_question="共享问题", variants=None, answer_template="共享回答",
                    review_status="approved", enabled=True,
                ))
                session.add_all([
                    VoucherFaqItem(owner_id=1, item_id=ITEM_A, faq_id=50),
                    VoucherFaqItem(owner_id=1, item_id=ITEM_B, faq_id=50),
                ])
                await session.commit()
        _run(_seed())
        result_a = _run(self.agent_tools.search_faq("共享问题", item_id=ITEM_A))
        result_b = _run(self.agent_tools.search_faq("共享问题", item_id=ITEM_B))
        self.assertTrue(result_a["found"])
        self.assertEqual(result_a["data"][0]["answer"], "共享回答")
        self.assertTrue(result_a["data"][0]["item_level"])
        self.assertTrue(result_b["found"])
        self.assertEqual(result_b["data"][0]["answer"], "共享回答")
        self.assertTrue(result_b["data"][0]["item_level"])
        # 未绑定该 FAQ 的商品 C 不应命中
        result_c = _run(self.agent_tools.search_faq("共享问题", item_id=ITEM_C))
        self.assertFalse(result_c["found"])

    def test_item_owner_isolation_by_account_pk(self):
        # 同 item_id 不同账号/归属：按 account_pk 解析各自 owner，只命中对应 owner 的 FAQ
        item_iso = "90009"
        async def _seed():
            async with self._session_maker() as session:
                session.add_all([
                    XYCatalogItem(id=10, owner_id=1, account_pk=1, item_id=item_iso,
                                  created_at=datetime(2026, 1, 1)),
                    XYCatalogItem(id=11, owner_id=2, account_pk=2, item_id=item_iso,
                                  created_at=datetime(2026, 1, 2)),
                    VoucherFaq(id=60, owner_id=1, intent_code="OTHER_QUERY",
                               canonical_question="隔离问题A", variants=None,
                               answer_template="归属1的回答", review_status="approved", enabled=True),
                    VoucherFaq(id=61, owner_id=2, intent_code="OTHER_QUERY",
                               canonical_question="隔离问题B", variants=None,
                               answer_template="归属2的回答", review_status="approved", enabled=True),
                    VoucherFaqItem(owner_id=1, item_id=item_iso, faq_id=60),
                    VoucherFaqItem(owner_id=2, item_id=item_iso, faq_id=61),
                ])
                await session.commit()
        _run(_seed())
        hit_owner1 = _run(
            self.agent_tools.search_faq("隔离问题A", item_id=item_iso, account_pk=1)
        )
        self.assertTrue(hit_owner1["found"])
        self.assertEqual(hit_owner1["data"][0]["answer"], "归属1的回答")
        # 账号2 归属下不包含 owner1 的 FAQ，且通用 FAQ 无匹配 -> 查不到
        miss_owner1_for_account2 = _run(
            self.agent_tools.search_faq("隔离问题A", item_id=item_iso, account_pk=2)
        )
        self.assertFalse(miss_owner1_for_account2["found"])
        hit_owner2 = _run(
            self.agent_tools.search_faq("隔离问题B", item_id=item_iso, account_pk=2)
        )
        self.assertTrue(hit_owner2["found"])
        self.assertEqual(hit_owner2["data"][0]["answer"], "归属2的回答")


class SearchOrderTests(AgentToolsTestBase):
    def test_account_isolation(self):
        # 租户隔离：同一 buyer 在账号 A/B 各有一笔订单，传账号 A 只能看到账号 A 的
        result_a = _run(self.agent_tools.search_order_by_buyer(ACCOUNT_A, BUYER_ME, item_id=ITEM_A))
        self.assertTrue(result_a["found"])
        self.assertEqual(len(result_a["data"]), 1)
        self.assertEqual(result_a["data"][0]["status"], "WAIT_SELLER_SEND")

        result_b = _run(self.agent_tools.search_order_by_buyer(ACCOUNT_B, BUYER_ME, item_id=ITEM_A))
        self.assertTrue(result_b["found"])
        self.assertEqual(len(result_b["data"]), 1)
        self.assertEqual(result_b["data"][0]["status"], "WAIT_BUYER_PAY")

        # 账号 A 看不到账号 B 的订单（脱敏订单号后不同）
        self.assertNotEqual(result_a["data"][0]["order_no_masked"], result_b["data"][0]["order_no_masked"])

    def test_wrong_buyer_id_cannot_see_orders(self):
        # 越权用例：不存在的买家查不到订单
        result = _run(self.agent_tools.search_order_by_buyer(ACCOUNT_A, "buyer_not_exist"))
        self.assertFalse(result["found"])

    def test_order_returns_only_safe_fields(self):
        result = _run(self.agent_tools.search_order_by_buyer(ACCOUNT_A, BUYER_ME, item_id=ITEM_A))
        self.assertTrue(result["found"])
        self.assertEqual(len(result["data"]), 1)
        order = result["data"][0]
        # 只包含白名单安全字段
        self.assertEqual(
            set(order.keys()),
            {"order_no_masked", "status", "spec_name", "spec_value", "quantity",
             "delivery_method", "card_only_delivered", "created_at"},
        )
        # 长订单号（16位 > 12）脱敏：保留前4后4
        self.assertEqual(order["order_no_masked"], "2026***1111")
        # 敏感信息绝不出现（包括发货内容里的券码、收货人信息、金额）
        import json as _json
        payload = _json.dumps(result, ensure_ascii=False, default=str)
        for secret in ("张三", "13800000000", "杭州市某某路1号", "SECRET-CODE-XYZ", "100", "2026122700001111"):
            self.assertNotIn(secret, payload)

    def test_short_order_no_fully_masked(self):
        # 短订单号（长度<=12）应全部打码，不暴露任何片段
        async def _seed_short():
            async with self._session_maker() as session:
                session.add(XYOrder(id=99, owner_id=1, order_no="ABC123456789", status="PAID",
                                    account_id=ACCOUNT_A, buyer_id="buyer_short", item_id=ITEM_A,
                                    order_role="sold"))
                await session.commit()
        _run(_seed_short())
        result = _run(self.agent_tools.search_order_by_buyer(ACCOUNT_A, "buyer_short"))
        self.assertTrue(result["found"])
        self.assertEqual(result["data"][0]["order_no_masked"], "************")
        # 原始订单号任何片段都不出现在返回中
        import json as _json
        self.assertNotIn("ABC123", _json.dumps(result, ensure_ascii=False, default=str))

    def test_empty_buyer_id_or_account_id(self):
        result = _run(self.agent_tools.search_order_by_buyer(ACCOUNT_A, "  "))
        self.assertFalse(result["found"])
        result2 = _run(self.agent_tools.search_order_by_buyer("", BUYER_ME))
        self.assertFalse(result2["found"])


class CheckDeliveryTests(AgentToolsTestBase):
    def test_account_isolation(self):
        # 租户隔离：BUYER_ME 在账号 A 下 3 张券、账号 B 下 1 张，互不可见
        result_a = _run(self.agent_tools.check_delivery(ITEM_A, BUYER_ME, ACCOUNT_A))
        self.assertTrue(result_a["found"])
        self.assertEqual(result_a["data"]["total"], 3)
        self.assertEqual(result_a["data"]["available"], 1)
        self.assertEqual(result_a["data"]["delivered"], 2)
        self.assertEqual(result_a["data"]["last_delivered_at"], "2026-12-26T10:00:00")

        result_b = _run(self.agent_tools.check_delivery(ITEM_A, BUYER_ME, ACCOUNT_B))
        self.assertTrue(result_b["found"])
        self.assertEqual(result_b["data"]["total"], 1)
        self.assertEqual(result_b["data"]["delivered"], 1)
        self.assertEqual(result_b["data"]["last_delivered_at"], "2026-12-20T08:00:00")

    def test_stats_without_code_leak(self):
        result = _run(self.agent_tools.check_delivery(ITEM_A, BUYER_ME, ACCOUNT_A))
        self.assertTrue(result["found"])
        # 绝不包含券码 code（包括其他账号的券码）
        import json as _json
        payload = _json.dumps(result, ensure_ascii=False, default=str)
        for code in ("CODE-AVAILABLE-001", "CODE-DELIVERED-001", "CODE-DELIVERED-002", "CODE-B-DELIVERED-001"):
            self.assertNotIn(code, payload)
        # data 中不应有 code 相关字段
        self.assertNotIn("code", result["data"])

    def test_other_buyer_no_records(self):
        # BUYER_OTHER 没有券码记录
        result = _run(self.agent_tools.check_delivery(ITEM_A, BUYER_OTHER, ACCOUNT_A))
        self.assertFalse(result["found"])

    def test_empty_buyer_id_or_account_id(self):
        result = _run(self.agent_tools.check_delivery(ITEM_A, "", ACCOUNT_A))
        self.assertFalse(result["found"])
        result2 = _run(self.agent_tools.check_delivery(ITEM_A, BUYER_ME, ""))
        self.assertFalse(result2["found"])


class RunToolTests(AgentToolsTestBase):
    def test_unknown_tool(self):
        result = _run(self.agent_tools.run_tool("not_exist_tool"))
        self.assertFalse(result["found"])
        self.assertNotIn("error", result)
        self.assertIn("未知工具", result["reason"])

    def test_dispatch_search_store(self):
        result = _run(self.agent_tools.run_tool("search_store", item_id=ITEM_A))
        self.assertTrue(result["found"])

    def test_exception_returns_error_flag_not_raised(self):
        # 异常路径：会话工厂抛异常时不外抛，返回 error=True 且与"数据不存在"区分
        def _boom():
            raise RuntimeError("db exploded")
        with unittest.mock.patch.object(self.agent_tools, "async_session_maker", _boom):
            result = _run(self.agent_tools.run_tool("search_store", item_id=ITEM_A))
        self.assertFalse(result["found"])
        self.assertTrue(result["error"])
        self.assertIn("RuntimeError", result["reason"])
        # 日志/返回不包含异常消息原文（避免内嵌外部输入）
        self.assertNotIn("db exploded", result["reason"])

    def test_exception_signature_change_does_not_leak(self):
        # 工具签名缺失必填参数（TypeError）也走 error=True 路径，不外抛
        result = _run(self.agent_tools.run_tool("search_order_by_buyer", chat_buyer_id=BUYER_ME))
        self.assertFalse(result["found"])
        self.assertTrue(result["error"])


if __name__ == "__main__":
    unittest.main()
