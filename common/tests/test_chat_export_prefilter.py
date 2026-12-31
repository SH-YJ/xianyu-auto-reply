"""聊天记录导出 min-cutoff 会话预过滤测试。

运行方式（在仓库根目录执行）：
    backend-web/.venv/Scripts/python.exe -m unittest common.tests.test_chat_export_prefilter -v

背景：
    导出时间窗很窄（如 17 分钟）时，会话发现曾把该商品全部历史订单会话与
    IM 会话无条件纳入拉取队列，每个会话之间还有 2~3.5 秒风控 sleep，导致
    大量窗口内无记录的会话排队空转。修复后：会话的购买前截断时间取
    cutoff_map 中 "chat:{cid}" 与 "buyer:{otherUserId}" 两 key 的最小值，
    该值 <= start_ms 的会话在发现阶段直接排除（窗口内只可能有购买后消息）；
    拉取阶段的截断取值与发现阶段对齐为同一 min 规则。

覆盖范围：
1. _conversation_cutoff：两 key 取 min / 仅单 key / 无订单返回 None / 空 buyer_id
2. _discover_conversations：订单来源与 IM 来源两条路径的预过滤、
   订单会话的 IM 补全分支同样先过滤（不绕过）、正常会话照常纳入与昵称补全
3. _fetch_conversation_messages：cutoff 取值与发现阶段一致（两 key 取 min），
   同一买家多单时截断点取最早一单（chat key 较晚、buyer key 更早的场景）

测试全程 mock IM 客户端，不发起网络请求、不依赖 Redis。
"""
from __future__ import annotations

import asyncio
import os
import sys
import unittest
from unittest import mock

REPO_ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
if REPO_ROOT not in sys.path:
    sys.path.insert(0, REPO_ROOT)
BACKEND_WEB_DIR = os.path.join(REPO_ROOT, "backend-web")

# 后端模块延迟隔离加载，避免 backend-web 的 app 包与 websocket 的 app 包冲突。
# chat_export_service 的方法体内对 _parse_conversation/_parse_message 是延迟导入，
# 因此这里额外捕获加载期间的 backend app 包链，供测试运行时重新注入 sys.modules。
_BACKEND_MODULES = None


def _load_backend():
    """隔离导入 backend-web 的 chat_export_service。

    返回 (svc_module, service, app包链)：服务用全新实例避免单例共享状态；
    app 包链供测试运行期间注入 sys.modules（服务方法体内有延迟导入）。
    """
    global _BACKEND_MODULES
    if _BACKEND_MODULES is not None:
        return _BACKEND_MODULES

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
        from app.modules.chat.services.chat_new import chat_export_service as _svc_module
        service = _svc_module.ChatExportService()
        backend_app_chain = {
            name: module
            for name, module in list(sys.modules.items())
            if name == "app" or name.startswith("app.")
        }
    finally:
        for name in list(sys.modules):
            if name == "app" or name.startswith("app."):
                del sys.modules[name]
        sys.modules.update(saved_app_modules)
        sys.path[:] = path_before

    _BACKEND_MODULES = (_svc_module, service, backend_app_chain)
    return _BACKEND_MODULES


class _AppChainTestMixin(unittest.TestCase):
    """测试期间注入 backend-web 的 app 包链。

    chat_export_service 的方法体内延迟导入路由解析函数，依赖 sys.modules
    中存在正确的 backend app 包；setUp 注入、tearDown 还原，互不影响
    其他测试模块的加载隔离。
    """

    def setUp(self):
        self._saved_app_modules = {
            name: module
            for name, module in list(sys.modules.items())
            if name == "app" or name.startswith("app.")
        }
        for name in list(self._saved_app_modules):
            del sys.modules[name]
        sys.modules.update(_load_backend()[2])

    def tearDown(self):
        for name in [n for n in list(sys.modules) if n == "app" or n.startswith("app.")]:
            del sys.modules[name]
        sys.modules.update(self._saved_app_modules)


def _run(coro):
    return asyncio.run(coro)


def _load_service():
    """返回隔离加载的服务实例"""
    return _load_backend()[1]


# 时间基准（毫秒）：导出窗口 = [START, END]
START = 1_700_000_500_000
END = 1_700_000_600_000
EARLY_CUT = 1_700_000_100_000   # 早于窗口起点：窗口内全是购买后消息 → 排除
LATE_CUT = 1_700_000_590_000    # 窗口末段下单：窗口内存在购买前消息
BUYER_CUT = 1_700_000_520_000   # 窗口内、早于 LATE_CUT 的另一单（同一买家）
MSG_BEFORE = 1_700_000_510_000  # 早于 BUYER_CUT → 保留
MSG_AFTER = 1_700_000_550_000   # >= BUYER_CUT 且 < LATE_CUT → min 规则下剔除

# LATE_CUT 对应的北京时间 naive datetime（_load_order_context 行元组用）
from datetime import datetime, timedelta, timezone as _timezone  # noqa: E402
_BEIJING_TZ = _timezone(timedelta(hours=8))
LATE_CUT_DT = datetime.fromtimestamp(LATE_CUT / 1000, _BEIJING_TZ).replace(tzinfo=None)

CID = "cid-1"
BUYER = "buyer-1"


def _make_context(*, chat_cut=None, buyer_cut=None, buyer_id_in_order=BUYER,
                  chat_order_no="ORDER-A"):
    """构造带指定截断 key 的导出上下文（对齐 _load_order_context 的产物结构）"""
    svc_module = _load_backend()[0]
    context = svc_module._ExportContext()
    if chat_cut is not None:
        context.cutoff_map[f"chat:{CID}"] = chat_cut
        context.order_map[f"chat:{CID}"] = svc_module._OrderInfo(
            placed_ms=chat_cut, order_no=chat_order_no,
            buyer_id=buyer_id_in_order, chat_id=CID,
        )
        context.order_chat_ids.add(CID)
    if buyer_cut is not None:
        context.cutoff_map[f"buyer:{BUYER}"] = buyer_cut
        context.order_map.setdefault(
            f"buyer:{BUYER}",
            svc_module._OrderInfo(placed_ms=buyer_cut, order_no="ORDER-B",
                                  buyer_id=BUYER, chat_id=CID),
        )
    return context


def _im_conv(cid=CID, other_user_id=BUYER, item_id="ITEM-1", last_message_time=END):
    """IM 会话列表分页响应中的单会话结构（对齐 _parse_conversation 的输入）"""
    return {
        "singleChatUserConversation": {
            "singleChatConversation": {
                "cid": f"{cid}@goofish",
                "pairFirst": f"{other_user_id}@goofish",
                "pairSecond": "self@goofish",
                "extension": f'{{"itemId": "{item_id}"}}',
            },
            "lastMessage": {
                "message": {
                    "content": {"custom": {"summary": "在吗"}},
                    "extension": '{"senderUserId": "%s@goofish", "reminderTitle": "买家昵称"}'
                                 % other_user_id,
                    "createAt": last_message_time,
                },
            },
            "modifyTime": last_message_time,
            "redPoint": 0,
        },
    }


def _make_im_client(convs):
    """mock GoofishImClient：get_conversations 返回一页指定会话"""
    client = mock.MagicMock()
    client.myid = "self"
    client.is_connected = True

    async def _get_conversations(start_timestamp=None, limit=20):
        return {"userConvs": list(convs), "hasMore": False, "nextCursor": None}

    client.get_conversations = _get_conversations
    return client


def _buyer_message(msg_time_ms):
    """构造买家文本消息（对齐 _parse_message 的输入）"""
    content = '{"contentType": 1, "text": {"text": "能便宜点吗"}}'
    return {
        "message": {
            "messageId": "mid-1",
            "createAt": msg_time_ms,
            "content": {"custom": {"data": content}},
            "extension": '{"senderUserId": "%s@goofish", "reminderTitle": "买家昵称"}' % BUYER,
        },
    }


def _make_get_messages(pages):
    """mock client.get_messages：单页返回指定消息，无更多页"""
    async def _get_messages(cid=None, start_timestamp=None, limit=20):
        return {"userMessageModels": list(pages), "hasMore": False, "nextCursor": None}
    return _get_messages


def _make_paged_get_messages(page_models, cursor_log=None):
    """mock client.get_messages：按页返回（IM 倒序：新→旧），可记录每次调用的游标

    Args:
        page_models: [[第1页消息...], [第2页消息...], ...]
        cursor_log: 传 list 时记录每次调用的 start_timestamp，用于断言翻页行为
    """
    async def _get_messages(cid=None, start_timestamp=None, limit=20):
        if cursor_log is not None:
            cursor_log.append(start_timestamp)
        page_index = len(cursor_log) - 1 if cursor_log is not None else 0
        if page_index >= len(page_models):
            return {"userMessageModels": [], "hasMore": False, "nextCursor": None}
        has_more = page_index + 1 < len(page_models)
        return {
            "userMessageModels": list(page_models[page_index]),
            "hasMore": has_more,
            "nextCursor": start_timestamp - 100_000 if has_more else None,
        }
    return _get_messages


class ConversationCutoffTests(_AppChainTestMixin):
    """_conversation_cutoff：chat/buyer 两 key 取 min 的截断时间计算"""

    def test_both_keys_take_min(self):
        svc = _load_service()
        context = _make_context(chat_cut=LATE_CUT, buyer_cut=EARLY_CUT)
        self.assertEqual(svc._conversation_cutoff(context, CID, BUYER), EARLY_CUT)

    def test_both_keys_take_min_reversed(self):
        svc = _load_service()
        context = _make_context(chat_cut=EARLY_CUT, buyer_cut=LATE_CUT)
        self.assertEqual(svc._conversation_cutoff(context, CID, BUYER), EARLY_CUT)

    def test_only_chat_key(self):
        svc = _load_service()
        context = _make_context(chat_cut=LATE_CUT)
        self.assertEqual(svc._conversation_cutoff(context, CID, BUYER), LATE_CUT)

    def test_only_buyer_key(self):
        svc = _load_service()
        context = _make_context(buyer_cut=LATE_CUT)
        self.assertEqual(svc._conversation_cutoff(context, CID, BUYER), LATE_CUT)

    def test_no_order_returns_none(self):
        svc = _load_service()
        context = _make_context()
        self.assertIsNone(svc._conversation_cutoff(context, CID, BUYER))

    def test_empty_buyer_id_ignores_buyer_key(self):
        svc = _load_service()
        context = _make_context(buyer_cut=EARLY_CUT)
        # buyer_id 为空时不得误查 "buyer:" key
        self.assertIsNone(svc._conversation_cutoff(context, CID, ""))
        context.cutoff_map[f"chat:{CID}"] = LATE_CUT
        self.assertEqual(svc._conversation_cutoff(context, CID, ""), LATE_CUT)


class DiscoverPrefilterTests(_AppChainTestMixin):
    """_discover_conversations：min-cutoff 预过滤（订单来源 + IM 来源）"""

    def test_order_conversation_before_window_excluded(self):
        """订单会话最早下单时间 <= start_ms：发现阶段直接排除"""
        svc = _load_service()
        context = _make_context(chat_cut=EARLY_CUT)
        client = _make_im_client([])
        conversations, coverage_note = _run(svc._discover_conversations(
            client, "ITEM-1", START, context))
        self.assertEqual(conversations, [])
        self.assertEqual(coverage_note, "")

    def test_order_conversation_after_window_kept(self):
        """订单会话最早下单时间 > start_ms：照常纳入"""
        svc = _load_service()
        context = _make_context(chat_cut=LATE_CUT)
        client = _make_im_client([])
        conversations, _ = _run(svc._discover_conversations(
            client, "ITEM-1", START, context))
        self.assertEqual([c["cid"] for c in conversations], [CID])
        self.assertTrue(conversations[0]["hasOrder"])
        self.assertEqual(conversations[0]["otherUserId"], BUYER)

    def test_order_conversation_min_key_filters(self):
        """chat key 晚于窗口、buyer key 更早 <= start_ms：按 min 判定排除"""
        svc = _load_service()
        context = _make_context(chat_cut=LATE_CUT, buyer_cut=EARLY_CUT)
        client = _make_im_client([])
        conversations, _ = _run(svc._discover_conversations(
            client, "ITEM-1", START, context))
        self.assertEqual(conversations, [])

    def test_order_conversation_cutoff_equal_start_excluded(self):
        """边界：最早下单时间恰好等于 start_ms（<= 判定），剔除"""
        svc = _load_service()
        context = _make_context(chat_cut=START)
        client = _make_im_client([])
        conversations, _ = _run(svc._discover_conversations(
            client, "ITEM-1", START, context))
        self.assertEqual(conversations, [])

    def test_order_conversation_cutoff_after_end_kept(self):
        """边界：最早下单时间晚于窗口终点（窗口内全是购买前消息），保留"""
        svc = _load_service()
        context = _make_context(chat_cut=END + 60_000)
        client = _make_im_client([])
        conversations, _ = _run(svc._discover_conversations(
            client, "ITEM-1", START, context))
        self.assertEqual([c["cid"] for c in conversations], [CID])

    def test_im_conversation_with_order_excluded_via_min(self):
        """IM 会话匹配到已有订单会话：IM 分支的过滤与订单路径同一 min 判定"""
        svc = _load_service()
        context = _make_context(chat_cut=LATE_CUT, buyer_cut=EARLY_CUT)
        client = _make_im_client([_im_conv()])
        conversations, _ = _run(svc._discover_conversations(
            client, "ITEM-1", START, context))
        self.assertEqual(conversations, [])

    def test_im_conversation_without_order_excluded(self):
        """IM 来源（咨询未下单）但买家 buyer key 早于窗口：排除"""
        svc = _load_service()
        context = _make_context(buyer_cut=EARLY_CUT)
        client = _make_im_client([_im_conv()])
        conversations, _ = _run(svc._discover_conversations(
            client, "ITEM-1", START, context))
        self.assertEqual(conversations, [])

    def test_im_conversation_without_cutoff_kept(self):
        """IM 来源、无订单记录（不截断）：照常纳入并补全昵称"""
        svc = _load_service()
        context = _make_context()
        client = _make_im_client([_im_conv()])
        conversations, _ = _run(svc._discover_conversations(
            client, "ITEM-1", START, context))
        self.assertEqual(len(conversations), 1)
        self.assertFalse(conversations[0]["hasOrder"])
        self.assertEqual(conversations[0]["otherUserName"], "买家昵称")

    def test_order_conversation_completed_by_im(self):
        """订单会话通过过滤后，IM 数据补全买家昵称（补全分支正常路径）"""
        svc = _load_service()
        context = _make_context(chat_cut=LATE_CUT)
        client = _make_im_client([_im_conv()])
        conversations, _ = _run(svc._discover_conversations(
            client, "ITEM-1", START, context))
        self.assertEqual(len(conversations), 1)
        self.assertTrue(conversations[0]["hasOrder"])
        self.assertEqual(conversations[0]["otherUserName"], "买家昵称")

    def test_completion_branch_does_not_bypass_filter(self):
        """订单信息缺买家ID时订单路径保留会话；IM 补全分支重判命中则对称剔除

        订单路径只看 chat key（> start_ms）保留；IM 解析出的买家有更早的
        buyer key（<= start_ms），以 IM 会话对方身份重判命中后，必须把该
        会话从 found 中剔除——否则 fetch 阶段按 chat key 截断会把该买家
        购买后的消息当购买前导出。
        """
        svc = _load_service()
        context = _make_context(chat_cut=LATE_CUT, buyer_cut=EARLY_CUT,
                                buyer_id_in_order="")
        client = _make_im_client([_im_conv()])
        conversations, _ = _run(svc._discover_conversations(
            client, "ITEM-1", START, context))
        self.assertEqual(conversations, [])

    def test_irrelevant_im_conversation_ignored(self):
        """其他商品的 IM 会话不纳入；目标商品的正常会话纳入"""
        svc = _load_service()
        context = _make_context()
        client = _make_im_client([
            _im_conv(cid="cid-other", other_user_id="buyer-x", item_id="ITEM-9"),
            _im_conv(cid="cid-2", other_user_id="buyer-2", item_id="ITEM-1"),
        ])
        conversations, _ = _run(svc._discover_conversations(
            client, "ITEM-1", START, context))
        self.assertEqual(sorted(c["cid"] for c in conversations), ["cid-2"])


class FetchCutoffAlignmentTests(_AppChainTestMixin):
    """_fetch_conversation_messages：cutoff 与发现阶段取同一 min 值"""

    def test_cutoff_prefers_earlier_buyer_key(self):
        """chat key 晚、buyer key 早（都在窗口内）：按 min 截断剔除消息

        修复前拉取阶段「chat 优先」，截断点会取到较晚的 chat key，
        MSG_AFTER 会被错误保留；修复后按更早的 buyer key 剔除。
        """
        svc = _load_service()
        context = _make_context(chat_cut=LATE_CUT, buyer_cut=BUYER_CUT)
        client = _make_im_client([])
        client.get_messages = _make_get_messages([
            _buyer_message(MSG_BEFORE),
            _buyer_message(MSG_AFTER),
        ])
        result = _run(svc._fetch_conversation_messages(
            client, {"cid": CID, "otherUserId": BUYER, "otherUserName": "买家昵称"},
            START, END, context))
        self.assertEqual(len(result["rows"]), 1)
        self.assertEqual(result["rows"][0]["buyerId"], BUYER)
        self.assertEqual(result["summary"]["messageCount"], 1)
        # P3：展示订单与截断同一 min 规则，取下单更早的 ORDER-B
        self.assertEqual(result["summary"]["orderNo"], "ORDER-B")

    def test_cutoff_with_single_chat_key_keeps_window_messages(self):
        """只有 chat key（晚于窗口起点）：窗口内、截断点前的消息正常保留"""
        svc = _load_service()
        context = _make_context(chat_cut=LATE_CUT)
        client = _make_im_client([])
        client.get_messages = _make_get_messages([
            _buyer_message(MSG_BEFORE),
            _buyer_message(MSG_AFTER),
        ])
        result = _run(svc._fetch_conversation_messages(
            client, {"cid": CID, "otherUserId": BUYER, "otherUserName": ""},
            START, END, context))
        # 无 buyer key 时不截断：两条窗口内消息都保留
        self.assertEqual(len(result["rows"]), 2)
        self.assertEqual(result["summary"]["messageCount"], 2)

    def test_cutoff_at_window_start_skips_fetch(self):
        """min cutoff <= start_ms：零请求返回（与发现阶段判定一致）"""
        svc = _load_service()
        context = _make_context(chat_cut=START, buyer_cut=LATE_CUT)
        client = _make_im_client([])
        client.get_messages = mock.MagicMock(
            side_effect=AssertionError("截断会话不应发起 IM 拉取"))
        result = _run(svc._fetch_conversation_messages(
            client, {"cid": CID, "otherUserId": BUYER, "otherUserName": ""},
            START, END, context))
        self.assertEqual(result["rows"], [])
        self.assertEqual(result["pages"], 0)
        self.assertEqual(result["summary"]["orderNo"], "ORDER-A")
        client.get_messages.assert_not_called()

    def test_multi_page_paging_continues_past_cutoff_page(self):
        """多页拉取：首页最旧消息晚于窗口起点时必须继续翻页

        场景：cutoff 在窗口之后（下单发生在导出窗口后，最常见），首页跨越
        cutoff 边界、次页含窗口内购买前消息。翻页唯一早停条件是最旧消息
        已早于窗口起点；到达购买边界不得提前停止（[start, cutoff) 恰是
        全部目标数据）。
        """
        svc = _load_service()
        # cutoff 晚于 end_ms：窗口内全是购买前消息，不得被购买边界截断
        context = _make_context(chat_cut=END + 60_000)
        client = _make_im_client([])
        cursor_log: list = []
        client.get_messages = _make_paged_get_messages([
            # 第 1 页（从 end_ms 往回）：最旧消息 550_000，仍晚于窗口起点
            [_buyer_message(1_700_000_570_000), _buyer_message(1_700_000_550_000)],
            # 第 2 页：窗口内购买前消息
            [_buyer_message(1_700_000_530_000), _buyer_message(1_700_000_515_000)],
            # 第 3 页：最旧消息早于窗口起点，拉完本页停止
            [_buyer_message(1_700_000_505_000), _buyer_message(START - 10_000)],
        ], cursor_log)
        result = _run(svc._fetch_conversation_messages(
            client, {"cid": CID, "otherUserId": BUYER, "otherUserName": ""},
            START, END, context))
        # 次页必须被拉取（修复前第一个边界早停只拉 1 页）
        self.assertGreaterEqual(len(cursor_log), 2,
                                "首页最旧消息晚于窗口起点时不得提前停止翻页")
        self.assertEqual(result["pages"], 3)
        # 窗口内全部 5 条购买前消息保留（跨 3 页）
        self.assertEqual(result["summary"]["messageCount"], 5)
        self.assertEqual(
            [r["time"] for r in result["rows"]],
            [1_700_000_570_000, 1_700_000_550_000, 1_700_000_530_000,
             1_700_000_515_000, 1_700_000_505_000])
        # 正常拉到窗口起点：无截断标注
        self.assertEqual(result["summary"]["note"], "")

    def test_multi_page_cutoff_inside_window_keeps_earlier_messages(self):
        """多页拉取：cutoff 在窗口内时，[start, cutoff) 的购买前消息不得丢失

        首页最旧消息早于 cutoff 但晚于窗口起点：不得在购买边界提前停止，
        必须继续翻页拉取更早的购买前消息。
        """
        svc = _load_service()
        # cutoff=BUYER_CUT 在窗口内；MSG_AFTER >= BUYER_CUT 被行级剔除
        context = _make_context(chat_cut=BUYER_CUT)
        client = _make_im_client([])
        cursor_log: list = []
        client.get_messages = _make_paged_get_messages([
            # 第 1 页：跨越购买边界（MSG_AFTER >= cutoff 剔除，MSG_BEFORE 保留）
            [_buyer_message(MSG_AFTER), _buyer_message(MSG_BEFORE)],
            # 第 2 页：更早的购买前消息（修复前会在此丢失）
            [_buyer_message(MSG_BEFORE - 5_000), _buyer_message(START + 1_000)],
        ], cursor_log)
        result = _run(svc._fetch_conversation_messages(
            client, {"cid": CID, "otherUserId": BUYER, "otherUserName": ""},
            START, END, context))
        self.assertGreaterEqual(len(cursor_log), 2,
                                "购买边界不得作为翻页早停条件")
        self.assertEqual(result["pages"], 2)
        self.assertEqual(
            [r["time"] for r in result["rows"]],
            [MSG_BEFORE, MSG_BEFORE - 5_000, START + 1_000])
        self.assertEqual(result["summary"]["note"], "")


class OrderInfoForTests(_AppChainTestMixin):
    """_order_info_for：展示用订单按 min placed_ms 取（与截断规则一致）"""

    def test_both_keys_take_earlier_order(self):
        """chat/buyer 两 key 都有订单：返回下单更早的那一单"""
        svc = _load_service()
        context = _make_context(chat_cut=LATE_CUT, buyer_cut=BUYER_CUT)
        info = svc._order_info_for(context, CID, BUYER)
        self.assertEqual(info.order_no, "ORDER-B")
        self.assertEqual(info.placed_ms, BUYER_CUT)

    def test_only_chat_key(self):
        svc = _load_service()
        context = _make_context(chat_cut=LATE_CUT)
        info = svc._order_info_for(context, CID, BUYER)
        self.assertEqual(info.order_no, "ORDER-A")

    def test_empty_buyer_id_ignores_buyer_key(self):
        """buyer_id 为空时不得误查 "buyer:" key"""
        svc = _load_service()
        context = _make_context(buyer_cut=BUYER_CUT)
        self.assertIsNone(svc._order_info_for(context, CID, ""))
        context.order_map[f"chat:{CID}"] = _load_backend()[0]._OrderInfo(
            placed_ms=LATE_CUT, order_no="ORDER-A", buyer_id=BUYER, chat_id=CID)
        self.assertEqual(svc._order_info_for(context, CID, "").order_no, "ORDER-A")

    def test_no_order_returns_none(self):
        svc = _load_service()
        context = _make_context()
        self.assertIsNone(svc._order_info_for(context, CID, BUYER))


class LoadOrderContextTests(unittest.TestCase):
    """_load_order_context：订单行 → cutoff_map/order_map/order_chat_ids 构建

    用内存 SQLite（仅建 XYOrder 表）走真实查询路径。
    """

    def setUp(self):
        self._saved_app_modules = {
            name: module
            for name, module in list(sys.modules.items())
            if name == "app" or name.startswith("app.")
        }
        for name in list(self._saved_app_modules):
            del sys.modules[name]
        self._svc_module, self._service = _load_backend()[:2]
        sys.modules.update(_load_backend()[2])
        self.addCleanup(self._teardown)

    def _teardown(self):
        for name in [n for n in list(sys.modules) if n == "app" or n.startswith("app.")]:
            del sys.modules[name]
        sys.modules.update(self._saved_app_modules)

    def _make_session_maker(self, orders):
        """内存 SQLite（仅建 XYOrder 表），写入指定订单行

        SQLite 的 BigInteger 主键不自动自增，行需显式携带 id。
        """
        from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine
        from common.db.base_class import Base
        from common.models.xy_order import XYOrder

        engine = create_async_engine("sqlite+aiosqlite:///:memory:")

        async def _create_and_seed():
            async with engine.begin() as conn:
                await conn.run_sync(
                    lambda sync_conn: Base.metadata.create_all(
                        sync_conn, tables=[XYOrder.__table__])
                )
                for index, order in enumerate(orders, start=1):
                    await conn.execute(
                        XYOrder.__table__.insert().values(id=index, **order))

        _run(_create_and_seed())
        self.addCleanup(lambda: _run(engine.dispose()))
        return async_sessionmaker(engine, expire_on_commit=False)

    async def _load(self, session_maker):
        async with session_maker() as session:
            return await self._service._load_order_context(
                session, account_id="acc1", owner_id=1, item_id="ITEM-1")

    @staticmethod
    def _order(order_no, chat_id, buyer_id, placed_ms, created_ms=None,
               item_id="ITEM-1"):
        """构造 XYOrder 插入行（北京时间 naive，对齐项目 naive_beijing 惯例）"""
        from datetime import datetime, timedelta, timezone
        tz = timezone(timedelta(hours=8))
        placed = datetime.fromtimestamp(placed_ms / 1000, tz).replace(tzinfo=None)
        created = datetime.fromtimestamp(
            (created_ms or placed_ms) / 1000, tz).replace(tzinfo=None)
        return {
            "owner_id": 1, "account_id": "acc1", "item_id": item_id,
            "order_role": "sold", "order_no": order_no,
            "chat_id": chat_id, "buyer_id": buyer_id,
            "placed_at": placed, "created_at": created, "status": "SUCCESS",
        }

    def test_multiple_orders_take_earliest(self):
        """同一买家/会话多单：cutoff_map 与 order_map 都取最早一单"""
        session_maker = self._make_session_maker([
            self._order("ORDER-LATE", CID, BUYER, LATE_CUT),
            self._order("ORDER-EARLY", CID, BUYER, BUYER_CUT),
        ])
        context = _run(self._load(session_maker))
        self.assertEqual(context.cutoff_map[f"chat:{CID}"], BUYER_CUT)
        self.assertEqual(context.cutoff_map[f"buyer:{BUYER}"], BUYER_CUT)
        self.assertEqual(context.order_map[f"chat:{CID}"].order_no, "ORDER-EARLY")
        self.assertEqual(context.order_map[f"buyer:{BUYER}"].order_no, "ORDER-EARLY")

    def test_placed_at_none_falls_back_to_created_at(self):
        """placed_at 为 None：回退 created_at 作为下单时间"""
        from datetime import datetime, timedelta, timezone
        from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine
        from common.db.base_class import Base
        from common.models.xy_order import XYOrder
        tz = timezone(timedelta(hours=8))
        created = datetime.fromtimestamp(BUYER_CUT / 1000, tz).replace(tzinfo=None)
        engine = create_async_engine("sqlite+aiosqlite:///:memory:")

        async def _seed():
            async with engine.begin() as conn:
                await conn.run_sync(
                    lambda sync_conn: Base.metadata.create_all(
                        sync_conn, tables=[XYOrder.__table__])
                )
                await conn.execute(XYOrder.__table__.insert().values(
                    id=1, owner_id=1, account_id="acc1", item_id="ITEM-1",
                    order_role="sold", order_no="ORDER-1", chat_id=CID,
                    buyer_id=BUYER, placed_at=None, created_at=created,
                    status="SUCCESS"))

        _run(_seed())
        self.addCleanup(lambda: _run(engine.dispose()))
        context = _run(self._load(async_sessionmaker(engine, expire_on_commit=False)))
        self.assertEqual(context.cutoff_map[f"chat:{CID}"], BUYER_CUT)
        self.assertEqual(context.cutoff_map[f"buyer:{BUYER}"], BUYER_CUT)
        self.assertEqual(context.order_map[f"chat:{CID}"].order_no, "ORDER-1")

    def test_zero_ms_rows_skipped(self):
        """placed_at 与 created_at 均为 None 的行：ms==0 防御守卫跳过

        该行状态无法经 ORM 约束插入（created_at NOT NULL），守卫针对
        异常导入/历史脏数据行。直接以假 db 会话返回行元组测试映射逻辑。
        """
        from datetime import datetime

        class _FakeResult:
            def __init__(self, rows):
                self._rows = rows

            def all(self):
                return self._rows

        class _FakeDB:
            def __init__(self, rows):
                self._rows = rows

            async def execute(self, *_args, **_kwargs):
                return _FakeResult(self._rows)

        # 双 None → _dt_to_ms 返回 0 → 整行跳过；另一行用不同买家/会话对照
        db = _FakeDB([
            (CID, BUYER, "ORDER-0", None, None),
            ("cid-2", "buyer-2", "ORDER-1", LATE_CUT_DT, LATE_CUT_DT),
        ])
        context = _run(self._service._load_order_context(
            db, account_id="acc1", owner_id=1, item_id="ITEM-1"))
        # 无效行：不进 cutoff_map，chat_id 也不进 order_chat_ids
        self.assertNotIn(f"chat:{CID}", context.cutoff_map)
        self.assertNotIn(f"buyer:{BUYER}", context.cutoff_map)
        self.assertNotIn(CID, context.order_chat_ids)
        # 对照行正常构建（守卫只跳过无效行，不影响后续行）
        self.assertEqual(context.cutoff_map["chat:cid-2"], LATE_CUT)
        self.assertEqual(context.cutoff_map["buyer:buyer-2"], LATE_CUT)
        self.assertIn("cid-2", context.order_chat_ids)

    def test_empty_chat_id_and_buyer_id_key_construction(self):
        """chat_id 为空 → 只建 buyer key；buyer_id 为空 → 只建 chat key

        空 chat_id 同时不进 order_chat_ids。
        """
        session_maker = self._make_session_maker([
            self._order("ORDER-C", "", BUYER, LATE_CUT),
            self._order("ORDER-D", "cid-2", "", LATE_CUT),
        ])
        context = _run(self._load(session_maker))
        # 空 chat_id/buyer_id 不构造对应 key
        self.assertNotIn("chat:", context.cutoff_map)
        self.assertNotIn("buyer:", context.cutoff_map)
        self.assertIn(f"buyer:{BUYER}", context.cutoff_map)
        self.assertIn("chat:cid-2", context.cutoff_map)
        # 空 chat_id 不进 order_chat_ids；非空进
        self.assertNotIn("", context.order_chat_ids)
        self.assertIn("cid-2", context.order_chat_ids)


if __name__ == "__main__":
    unittest.main()
