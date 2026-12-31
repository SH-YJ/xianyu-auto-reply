"""在线聊天(新)发送商品卡片测试。

运行方式（在仓库根目录执行）：
    backend-web/.venv/Scripts/python.exe -m unittest common.tests.test_chat_item_card -v

覆盖范围：
1. GoofishImClient.send_item_card_message 的 LWP 报文结构、价格/主图规范化与校验、
   字段校验、官方机器人拦截与 ImSendRejected 拒绝透传（不发起真实网络请求）
2. 商品卡片路由解析：本地商品库优先（含重复记录选择最完整记录）、字段格式校验、
   详情缓存与限流、详情兜底补齐、异常处理与日志脱敏
3. 测试全程 mock Redis 与外部详情/IM 调用，无需 Redis 与网络环境
"""
from __future__ import annotations

import asyncio
import base64
import contextlib
import io
import json
import os
import sys
import unittest
from datetime import datetime
from types import SimpleNamespace
from unittest import mock
from urllib.parse import quote

REPO_ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
if REPO_ROOT not in sys.path:
    sys.path.insert(0, REPO_ROOT)
BACKEND_WEB_DIR = os.path.join(REPO_ROOT, "backend-web")

from loguru import logger as loguru_logger  # noqa: E402
from pydantic import ValidationError  # noqa: E402
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine  # noqa: E402

from common.db.base_class import Base  # noqa: E402
from common.models.user import User  # noqa: E402
from common.models.xy_account import XYAccount  # noqa: E402
from common.models.xy_catalog_item import XYCatalogItem  # noqa: E402

# 后端模块延迟隔离加载，避免 backend-web 的 app 包与 websocket 的 app 包冲突
_BACKEND_MODULES = None


def _load_backend():
    """隔离导入 backend-web 的 im_client 与 item_card 路由模块。"""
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
        from app.modules.chat.routers.chat_new import item_card as _item_card
        from app.modules.chat.services.chat_new import im_client as _im_client
    finally:
        for name in list(sys.modules):
            if name == "app" or name.startswith("app."):
                del sys.modules[name]
        sys.modules.update(saved_app_modules)
        sys.path[:] = path_before

    _BACKEND_MODULES = (_im_client, _item_card)
    return _BACKEND_MODULES


def _run(coro):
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


class _FakeTransport:
    """替换 _send_and_wait_with_retry，捕获发送报文且不访问网络。"""

    def __init__(self, response=None):
        self.calls = []
        self.response = response or {"code": 200, "body": {"messageId": "mid-1"}}

    async def send(self, build_msg, **kwargs):
        mid, msg = build_msg()
        self.calls.append(
            {
                "mid": mid,
                "msg": msg,
                "retry_after_reconnect": kwargs.get("retry_after_reconnect"),
            }
        )
        return self.response


class ImClientItemCardTests(unittest.TestCase):
    """send_item_card_message 协议与参数处理"""

    def _make_client(self, response=None):
        im_client, _ = _load_backend()
        client = im_client.GoofishImClient("acc1", "unb=1001; _m_h5_tk=token")
        fake = _FakeTransport(response=response)
        client._send_and_wait_with_retry = fake.send
        return im_client, client, fake

    def test_send_item_card_envelope_and_normalization(self):
        _, client, fake = self._make_client()

        async def _do():
            return await client.send_item_card_message(
                cid="cid-1",
                to_user_id="2002",
                item_id=" 123456 ",
                title=" 测试商品 ",
                image_url="http://img.alicdn.com/item.jpg",
                price="19.90",
            )

        result = _run(_do())
        self.assertEqual(len(fake.calls), 1)
        call = fake.calls[0]
        self.assertIs(call["retry_after_reconnect"], False)
        msg = call["msg"]

        self.assertEqual(msg["lwp"], "/r/MessageSend/sendByReceiverScope")
        self.assertEqual(msg["headers"]["mid"], call["mid"])
        self.assertEqual(len(msg["body"]), 2)

        body0 = msg["body"][0]
        self.assertEqual(body0["cid"], "cid-1@goofish")
        self.assertEqual(body0["conversationType"], 1)
        self.assertEqual(body0["extension"], {"extJson": "{}"})
        self.assertEqual(body0["ctx"], {"appVersion": "1.0", "platform": "web"})

        content = body0["content"]
        self.assertEqual(content["contentType"], 101)
        self.assertEqual(content["custom"]["type"], 1)
        inner = json.loads(base64.b64decode(content["custom"]["data"]).decode("utf-8"))
        self.assertEqual(inner["contentType"], 7)
        self.assertEqual(inner["itemCard"]["itemTip"], "我想要")
        self.assertEqual(
            inner["itemCard"]["item"],
            {
                "itemId": "123456",
                "mainPic": "https://img.alicdn.com/item.jpg",
                "price": "¥19.90",
                "title": "测试商品",
            },
        )

        self.assertEqual(
            msg["body"][1]["actualReceivers"], ["2002@goofish", "1001@goofish"]
        )
        self.assertEqual(result["messageId"], "mid-1")
        self.assertEqual(result["uuid"], body0["uuid"])
        self.assertEqual(result["response"], fake.response)

    def test_message_id_fallback_nested_body(self):
        _, client, _ = self._make_client(
            response={"code": 200, "body": {"1": {"messageId": "nested-mid"}}}
        )

        async def _do():
            return await client.send_item_card_message(
                "cid-1", "2002", "123456", "测试商品",
                "https://img.alicdn.com/item.jpg", "19.90",
            )

        result = _run(_do())
        self.assertEqual(result["messageId"], "nested-mid")

    def test_price_and_image_normalization(self):
        im_client, _ = _load_backend()

        self.assertEqual(im_client.normalize_item_card_price("19.90"), "¥19.90")
        self.assertEqual(im_client.normalize_item_card_price("￥9.9"), "¥9.9")
        self.assertEqual(im_client.normalize_item_card_price(" ¥19.9 "), "¥19.9")
        self.assertEqual(im_client.normalize_item_card_price("¥19.90"), "¥19.90")
        self.assertEqual(im_client.normalize_item_card_price(19.9), "¥19.9")
        self.assertEqual(im_client.normalize_item_card_price(19), "¥19")

        self.assertEqual(
            im_client.normalize_item_card_image_url("//img.alicdn.com/a.jpg"),
            "https://img.alicdn.com/a.jpg",
        )
        self.assertEqual(
            im_client.normalize_item_card_image_url("http://img.alicdn.com/a.jpg"),
            "https://img.alicdn.com/a.jpg",
        )
        self.assertEqual(
            im_client.normalize_item_card_image_url("HTTP://img.alicdn.com/a.jpg"),
            "https://img.alicdn.com/a.jpg",
        )
        self.assertEqual(
            im_client.normalize_item_card_image_url("HTTPS://img.alicdn.com/a.jpg"),
            "HTTPS://img.alicdn.com/a.jpg",
        )
        self.assertEqual(
            im_client.normalize_item_card_image_url("http://example.com/a.jpg"),
            "http://example.com/a.jpg",
        )

        payload = im_client.build_item_card_payload(
            "123456", "标题", "//img.alicdn.com/a.jpg", "￥9.9"
        )
        self.assertEqual(payload["itemCard"]["item"]["price"], "¥9.9")
        self.assertEqual(
            payload["itemCard"]["item"]["mainPic"], "https://img.alicdn.com/a.jpg"
        )

    def test_invalid_price_and_image_inputs_rejected(self):
        im_client, _ = _load_backend()
        bad_prices = [
            "", " ", "¥", "19\n.9", "1" * 33, {"price": "1"}, ["1"], True, None,
        ]
        for bad_price in bad_prices:
            with self.subTest(price=bad_price):
                with self.assertRaises(ValueError):
                    im_client.normalize_item_card_price(bad_price)

        bad_images = [
            "",
            " ",
            "ftp://img.alicdn.com/a.jpg",
            "http:///a.jpg",
            "https://",
            "https://user:pass@example.com/a.jpg",
            "https://user@example.com/a.jpg",
            "https://example.com/a\n.jpg",
            "https://example.com/" + "a" * 520,
            {"url": "https://example.com/a.jpg"},
            None,
        ]
        for bad_image in bad_images:
            with self.subTest(image=bad_image):
                with self.assertRaises(ValueError):
                    im_client.normalize_item_card_image_url(bad_image)

    def test_missing_or_invalid_fields_raise_value_error_without_sending(self):
        _, client, fake = self._make_client()
        cases = [
            ("", "标题", "https://img.alicdn.com/a.jpg", "19.9", "商品ID"),
            ("1" * 65, "标题", "https://img.alicdn.com/a.jpg", "19.9", "64"),
            ("1", " ", "https://img.alicdn.com/a.jpg", "19.9", "标题"),
            ("1", "标题", "", "19.9", "主图"),
            ("1", "标题", "ftp://img.alicdn.com/a.jpg", "19.9", "主图"),
            ("1", "标题", "https://img.alicdn.com/a.jpg", " ", "价格"),
            ("1", "标题", "https://img.alicdn.com/a.jpg", "¥", "价格"),
        ]

        async def _do():
            errors = []
            for item_id, title, image_url, price, _ in cases:
                with self.assertRaises(ValueError) as ctx:
                    await client.send_item_card_message(
                        "cid-1", "2002", item_id, title, image_url, price
                    )
                errors.append(str(ctx.exception))
            return errors

        errors = _run(_do())
        self.assertEqual(fake.calls, [])
        for (_, _, _, _, keyword), error in zip(cases, errors):
            self.assertIn(keyword, error)

    def test_official_robot_recipient_rejected_without_sending(self):
        _, client, fake = self._make_client()

        async def _do():
            await client.send_item_card_message(
                "cid-1", "2223046249624", "123456", "标题",
                "https://img.alicdn.com/a.jpg", "19.9",
            )

        with self.assertRaises(ValueError) as ctx:
            _run(_do())
        self.assertIn("禁止向闲鱼官方机器人发送消息", str(ctx.exception))
        self.assertEqual(fake.calls, [])

    def test_send_rejected_response_raises_im_send_rejected(self):
        im_client, client, _ = self._make_client(
            response={
                "code": 200,
                "body": {"reason": "内容存在不当信息", "moreInfo": "CSI_FORBID||安全拦截"},
            }
        )

        async def _do():
            await client.send_item_card_message(
                "cid-1", "2002", "123456", "标题",
                "https://img.alicdn.com/a.jpg", "19.9",
            )

        with self.assertRaises(im_client.ImSendRejected) as ctx:
            _run(_do())
        self.assertIn("内容存在不当信息", str(ctx.exception))
        self.assertIn("CSI_FORBID", str(ctx.exception))


class _FakeImClient:
    def __init__(self, *, is_connected: bool = True, send_error: Exception | None = None):
        self.is_connected = is_connected
        self.calls = []
        self.send_error = send_error

    async def send_item_card_message(self, **kwargs):
        self.calls.append(kwargs)
        if self.send_error is not None:
            raise self.send_error
        return {"response": {"code": 200}, "messageId": "sent-mid", "uuid": "u-1"}


class _FakeImManager:
    def __init__(self, clients):
        self.clients = clients


class _FakeRedis:
    """内存 Redis 替身，支持注入读写异常。"""

    def __init__(self, store=None, *, get_error=None, set_error=None):
        self.store = store if store is not None else {}
        self.get_error = get_error
        self.set_error = set_error
        self.get_calls = []
        self.set_calls = []

    async def get(self, key):
        self.get_calls.append(key)
        if self.get_error is not None:
            raise self.get_error
        return self.store.get(key)

    async def set(self, key, value, ex=None):
        self.set_calls.append((key, value, ex))
        if self.set_error is not None:
            raise self.set_error
        self.store[key] = value
        return True


class ItemCardRouteTests(unittest.TestCase):
    """POST /chat-new/send-item-card/{account_id} 路由测试"""

    @classmethod
    def setUpClass(cls):
        cls.im_client, cls.item_card = _load_backend()

    def setUp(self):
        self._engine = create_async_engine("sqlite+aiosqlite:///:memory:")
        self._session_maker = async_sessionmaker(self._engine, expire_on_commit=False)
        self.addCleanup(self._dispose_engine)
        tables = [XYAccount.__table__, XYCatalogItem.__table__]

        async def _create_tables():
            async with self._engine.begin() as conn:
                await conn.run_sync(
                    lambda sync_conn, ts=tables: Base.metadata.create_all(sync_conn, tables=ts)
                )

        _run(_create_tables())
        self.user = _make_user(1)
        self.admin = _make_user(99, is_admin=True)
        self.last_rate_limit_calls = []
        self.last_redis = None

    def _dispose_engine(self):
        _run(self._engine.dispose())

    def _seed_account(
        self,
        *,
        account_pk: int = 11,
        account_id: str = "acc1",
        owner_id: int = 1,
        cookie: str = "unb=1001",
    ) -> None:
        async def _do():
            async with self._session_maker() as session:
                session.add(
                    XYAccount(
                        id=account_pk,
                        owner_id=owner_id,
                        account_id=account_id,
                        cookie=cookie,
                        login_method="qr",
                    )
                )
                await session.commit()

        _run(_do())

    def _seed_item(
        self,
        *,
        item_pk: int = 1,
        account_pk: int = 11,
        owner_id: int = 1,
        item_id: str = "ITEM-1",
        title: str | None = "测试商品",
        price: str | None = "19.90",
        metadata_json: dict | None = None,
    ) -> None:
        async def _do():
            async with self._session_maker() as session:
                session.add(
                    XYCatalogItem(
                        id=item_pk,
                        owner_id=owner_id,
                        account_pk=account_pk,
                        item_id=item_id,
                        title=title,
                        price=price,
                        metadata_json=metadata_json,
                        created_at=datetime(2026, 1, 1),
                    )
                )
                await session.commit()

        _run(_do())

    @staticmethod
    def _detail_client_cls(result, calls=None, init_calls=None):
        calls = calls if calls is not None else []
        init_calls = init_calls if init_calls is not None else []

        class _FakeDetailClient:
            def __init__(self, account_id, cookies_str, owner_id=None, proxy=None):
                init_calls.append(
                    {
                        "account_id": account_id,
                        "cookies_str": cookies_str,
                        "owner_id": owner_id,
                    }
                )

            async def get_detail(self, item_id):
                calls.append(item_id)
                return result

        return _FakeDetailClient, calls, init_calls

    def _call_route(
        self,
        req,
        *,
        user=None,
        account_id: str = "acc1",
        client=None,
        detail_client_cls=None,
        manager_override=None,
        rate_limit_result=None,
        rate_limit_error=None,
        redis_client=None,
        redis_error=None,
        session_wrapper=None,
    ):
        fake_client = client or _FakeImClient()
        manager = manager_override or _FakeImManager({account_id: fake_client})
        rate_limit_calls = []
        self.last_rate_limit_calls = rate_limit_calls

        async def _fake_rate_limit(namespace, identifier, *, window_seconds, max_requests):
            rate_limit_calls.append(
                {
                    "namespace": namespace,
                    "identifier": identifier,
                    "window_seconds": window_seconds,
                    "max_requests": max_requests,
                }
            )
            if rate_limit_error is not None:
                raise rate_limit_error
            if rate_limit_result is not None:
                return rate_limit_result
            return SimpleNamespace(allowed=True, remaining=9, retry_after=0)

        self.last_redis = redis_client if redis_client is not None else _FakeRedis()

        async def _fake_get_redis():
            if redis_error is not None:
                raise redis_error
            return self.last_redis

        patches = [
            mock.patch.object(
                self.item_card, "get_im_session_manager", return_value=manager
            ),
            mock.patch.object(
                self.item_card, "check_sliding_window_limit", new=_fake_rate_limit
            ),
            mock.patch.object(
                self.item_card, "get_redis_client", new=_fake_get_redis
            ),
        ]
        if detail_client_cls is not None:
            patches.append(
                mock.patch.object(self.item_card, "XianyuItemDetailClient", detail_client_cls)
            )

        async def _do():
            async with self._session_maker() as session:
                db = session_wrapper(session) if session_wrapper else session
                return await self.item_card.send_item_card(
                    account_id,
                    req,
                    current_user=user or self.user,
                    db=db,
                )

        with contextlib.ExitStack() as stack:
            for patch in patches:
                stack.enter_context(patch)
            resp = _run(_do())
        return resp, fake_client

    # ==================== 路由与基础行为 ====================

    def test_route_registered_under_chat_new(self):
        paths = [getattr(route, "path", "") for route in self.item_card.router.routes]
        self.assertIn("/chat-new/send-item-card/{account_id}", paths)

    def test_local_catalog_item_used_without_detail_call(self):
        self._seed_account()
        self._seed_item(
            item_id="ITEM-1",
            title="本地测试商品",
            price="19.90",
            metadata_json={
                "detail": json.dumps(
                    {"pic_info": {"picUrl": "http://img.alicdn.com/abc.jpg"}},
                    ensure_ascii=False,
                )
            },
        )
        detail_cls, detail_calls, init_calls = self._detail_client_cls(
            {"success": True, "detail": {}}
        )
        req = self.item_card.SendItemCardRequest(
            cid=" cid-1 ", toUserId=" 2002 ", itemId=" ITEM-1 "
        )
        resp, fake_client = self._call_route(req, detail_client_cls=detail_cls)

        self.assertTrue(resp.success)
        self.assertEqual(resp.message, "发送成功")
        self.assertEqual(resp.data["messageId"], "sent-mid")
        self.assertEqual(
            resp.data["item"],
            {
                "itemId": "ITEM-1",
                "title": "本地测试商品",
                "imageUrl": "https://img.alicdn.com/abc.jpg",
                "price": "¥19.90",
            },
        )
        self.assertEqual(
            fake_client.calls,
            [
                {
                    "cid": "cid-1",
                    "to_user_id": "2002",
                    "item_id": "ITEM-1",
                    "title": "本地测试商品",
                    "image_url": "https://img.alicdn.com/abc.jpg",
                    "price": "¥19.90",
                }
            ],
        )
        self.assertEqual(detail_calls, [])
        self.assertEqual(init_calls, [])
        # 本地齐全时不应触发详情缓存与限流
        self.assertEqual(self.last_rate_limit_calls, [])
        self.assertEqual(self.last_redis.get_calls, [])
        self.assertEqual(self.last_redis.set_calls, [])

    def test_duplicate_local_items_pick_most_complete_without_detail(self):
        self._seed_account()
        self._seed_item(
            item_pk=10,
            item_id="ITEM-DUP",
            title="旧完整商品",
            price="19.90",
            metadata_json={
                "detail": json.dumps(
                    {"pic_info": {"picUrl": "https://img.alicdn.com/old.jpg"}},
                    ensure_ascii=False,
                )
            },
        )
        self._seed_item(
            item_pk=20,
            item_id="ITEM-DUP",
            title="新缺字段商品",
            price=None,
            metadata_json=None,
        )
        detail_cls, detail_calls, init_calls = self._detail_client_cls(
            {"success": True, "detail": {}}
        )
        req = self.item_card.SendItemCardRequest(
            cid="cid-1", toUserId="2002", itemId="ITEM-DUP"
        )

        log_stream = io.StringIO()
        sink_id = loguru_logger.add(log_stream, level="WARNING")
        try:
            resp, fake_client = self._call_route(req, detail_client_cls=detail_cls)
        finally:
            loguru_logger.remove(sink_id)

        self.assertTrue(resp.success)
        self.assertEqual(
            resp.data["item"],
            {
                "itemId": "ITEM-DUP",
                "title": "旧完整商品",
                "imageUrl": "https://img.alicdn.com/old.jpg",
                "price": "¥19.90",
            },
        )
        self.assertEqual(fake_client.calls[0]["title"], "旧完整商品")
        self.assertEqual(detail_calls, [])
        self.assertEqual(init_calls, [])
        self.assertNotIn("查询本地商品信息失败", log_stream.getvalue())

    def test_duplicate_local_items_tie_picks_latest_id(self):
        self._seed_account()
        self._seed_item(
            item_pk=10,
            item_id="ITEM-TIE",
            title="旧完整商品",
            price="10.00",
            metadata_json={
                "detail": json.dumps(
                    {"pic_info": {"picUrl": "https://img.alicdn.com/old.jpg"}},
                    ensure_ascii=False,
                )
            },
        )
        self._seed_item(
            item_pk=20,
            item_id="ITEM-TIE",
            title="新完整商品",
            price="20.00",
            metadata_json={
                "detail": json.dumps(
                    {"pic_info": {"picUrl": "https://img.alicdn.com/new.jpg"}},
                    ensure_ascii=False,
                )
            },
        )
        detail_cls, detail_calls, _ = self._detail_client_cls(
            {"success": True, "detail": {}}
        )
        req = self.item_card.SendItemCardRequest(
            cid="cid-1", toUserId="2002", itemId="ITEM-TIE"
        )
        resp, _ = self._call_route(req, detail_client_cls=detail_cls)
        self.assertTrue(resp.success)
        self.assertEqual(resp.data["item"]["title"], "新完整商品")
        self.assertEqual(resp.data["item"]["price"], "¥20.00")
        self.assertEqual(detail_calls, [])

    def test_admin_can_operate_any_account(self):
        self._seed_account(owner_id=1)
        self._seed_item(
            item_id="ITEM-1",
            title="本地测试商品",
            price="19.90",
            metadata_json={
                "detail": json.dumps(
                    {"pic_info": {"picUrl": "https://img.alicdn.com/abc.jpg"}},
                    ensure_ascii=False,
                )
            },
        )
        req = self.item_card.SendItemCardRequest(
            cid="cid-1", toUserId="2002", itemId="ITEM-1"
        )
        resp, _ = self._call_route(req, user=self.admin)
        self.assertTrue(resp.success)

    # ==================== 参数与归属校验 ====================

    def test_request_model_field_constraints(self):
        with self.assertRaises(ValidationError):
            self.item_card.SendItemCardRequest(
                cid="a" * 129, toUserId="2002", itemId="ITEM-1"
            )
        with self.assertRaises(ValidationError):
            self.item_card.SendItemCardRequest(
                cid="cid-1", toUserId="u" * 81, itemId="ITEM-1"
            )
        with self.assertRaises(ValidationError):
            self.item_card.SendItemCardRequest(
                cid="cid-1", toUserId="2002", itemId="i" * 65
            )
        with self.assertRaises(ValidationError):
            self.item_card.SendItemCardRequest(
                cid="", toUserId="2002", itemId="ITEM-1"
            )

    def test_empty_params_rejected_before_detail_lookup(self):
        self._seed_account()
        detail_cls, detail_calls, init_calls = self._detail_client_cls(
            {"success": True, "detail": {}}
        )
        cases = [
            (
                self.item_card.SendItemCardRequest(
                    cid=" ", toUserId="2002", itemId="ITEM-1"
                ),
                "会话ID不能为空",
            ),
            (
                self.item_card.SendItemCardRequest(
                    cid="cid-1", toUserId=" ", itemId="ITEM-1"
                ),
                "接收方用户ID不能为空",
            ),
            (
                self.item_card.SendItemCardRequest(
                    cid="cid-1", toUserId="2002", itemId=" "
                ),
                "商品ID不能为空",
            ),
        ]
        for req, expected in cases:
            with self.subTest(expected=expected):
                resp, fake_client = self._call_route(
                    req, detail_client_cls=detail_cls
                )
                self.assertFalse(resp.success)
                self.assertEqual(resp.message, expected)
        self.assertEqual(detail_calls, [])
        self.assertEqual(init_calls, [])
        self.assertEqual(self.last_rate_limit_calls, [])
        self.assertEqual(self.last_redis.get_calls, [])

    def test_invalid_formats_rejected_before_detail_lookup(self):
        self._seed_account()
        detail_cls, detail_calls, init_calls = self._detail_client_cls(
            {"success": True, "detail": {}}
        )

        invalid_item_ids = ["bad id", "bad/id", "bad\x00id"]
        for bad_item_id in invalid_item_ids:
            with self.subTest(item_id=bad_item_id):
                req = self.item_card.SendItemCardRequest.model_construct(
                    cid="cid-1", toUserId="2002", itemId=bad_item_id
                )
                resp, fake_client = self._call_route(
                    req, detail_client_cls=detail_cls
                )
                self.assertFalse(resp.success)
                self.assertEqual(resp.message, "商品ID格式无效")
                self.assertEqual(fake_client.calls, [])

        long_item_req = self.item_card.SendItemCardRequest.model_construct(
            cid="cid-1", toUserId="2002", itemId="a" * 65
        )
        resp, _ = self._call_route(long_item_req, detail_client_cls=detail_cls)
        self.assertFalse(resp.success)
        self.assertEqual(resp.message, "商品ID格式无效")

        invalid_cids = ["bad cid", "bad/cid"]
        for bad_cid in invalid_cids:
            with self.subTest(cid=bad_cid):
                req = self.item_card.SendItemCardRequest.model_construct(
                    cid=bad_cid, toUserId="2002", itemId="ITEM-1"
                )
                resp, _ = self._call_route(req, detail_client_cls=detail_cls)
                self.assertFalse(resp.success)
                self.assertEqual(resp.message, "会话ID格式无效")

        long_cid_req = self.item_card.SendItemCardRequest.model_construct(
            cid="c" * 129, toUserId="2002", itemId="ITEM-1"
        )
        resp, _ = self._call_route(long_cid_req, detail_client_cls=detail_cls)
        self.assertFalse(resp.success)
        self.assertEqual(resp.message, "会话ID格式无效")

        invalid_to_users = ["bad user", "bad/user", "bad\x00user"]
        for bad_to_user in invalid_to_users:
            with self.subTest(to_user=bad_to_user):
                req = self.item_card.SendItemCardRequest.model_construct(
                    cid="cid-1", toUserId=bad_to_user, itemId="ITEM-1"
                )
                resp, _ = self._call_route(req, detail_client_cls=detail_cls)
                self.assertFalse(resp.success)
                self.assertEqual(resp.message, "接收方用户ID格式无效")

        long_to_user_req = self.item_card.SendItemCardRequest.model_construct(
            cid="cid-1", toUserId="u" * 81, itemId="ITEM-1"
        )
        resp, _ = self._call_route(long_to_user_req, detail_client_cls=detail_cls)
        self.assertFalse(resp.success)
        self.assertEqual(resp.message, "接收方用户ID格式无效")

        self.assertEqual(detail_calls, [])
        self.assertEqual(init_calls, [])
        self.assertEqual(self.last_rate_limit_calls, [])
        self.assertEqual(self.last_redis.get_calls, [])

    def test_ownership_rejection(self):
        self._seed_account(owner_id=1)
        detail_cls, detail_calls, init_calls = self._detail_client_cls(
            {"success": True, "detail": {}}
        )
        other_user = _make_user(2)
        req = self.item_card.SendItemCardRequest(
            cid="cid-1", toUserId="2002", itemId="ITEM-1"
        )
        resp, fake_client = self._call_route(
            req, user=other_user, detail_client_cls=detail_cls
        )
        self.assertFalse(resp.success)
        self.assertEqual(resp.message, "账号不存在或无权操作")
        self.assertEqual(detail_calls, [])
        self.assertEqual(init_calls, [])
        self.assertEqual(fake_client.calls, [])

    def test_not_connected_returns_connected_error_code(self):
        self._seed_account()
        disconnected = _FakeImClient(is_connected=False)
        req = self.item_card.SendItemCardRequest(
            cid="cid-1", toUserId="2002", itemId="ITEM-1"
        )
        resp, _ = self._call_route(req, client=disconnected)
        self.assertFalse(resp.success)
        self.assertEqual(resp.code, 40091)

    def test_official_robot_rejected_before_lookup(self):
        self._seed_account()
        detail_cls, _, init_calls = self._detail_client_cls(
            {"success": True, "detail": {}}
        )
        req = self.item_card.SendItemCardRequest(
            cid="cid-1", toUserId="2223046249624", itemId="ITEM-1"
        )
        resp, fake_client = self._call_route(req, detail_client_cls=detail_cls)
        self.assertFalse(resp.success)
        self.assertEqual(resp.code, 40001)
        self.assertEqual(resp.message, "禁止向闲鱼官方机器人发送消息")
        self.assertEqual(init_calls, [])
        self.assertEqual(fake_client.calls, [])
        self.assertEqual(self.last_rate_limit_calls, [])

    # ==================== 详情兜底 / 缓存 / 限流 ====================

    def test_detail_fallback_when_local_missing(self):
        self._seed_account(cookie="unb=1001")
        detail_cls, detail_calls, init_calls = self._detail_client_cls(
            {
                "success": True,
                "detail": {
                    "itemDO": {
                        "title": "详情商品",
                        "soldPrice": "29.9",
                        "imageInfos": [{"picUrl": "//img.alicdn.com/detail.jpg"}],
                    }
                },
            }
        )
        req = self.item_card.SendItemCardRequest(
            cid="cid-1", toUserId="2002", itemId="ITEM-DETAIL"
        )
        resp, fake_client = self._call_route(req, detail_client_cls=detail_cls)

        self.assertTrue(resp.success)
        self.assertEqual(resp.message, "发送成功")
        self.assertEqual(
            resp.data["item"],
            {
                "itemId": "ITEM-DETAIL",
                "title": "详情商品",
                "imageUrl": "https://img.alicdn.com/detail.jpg",
                "price": "¥29.9",
            },
        )
        self.assertEqual(detail_calls, ["ITEM-DETAIL"])
        self.assertEqual(
            init_calls,
            [{"account_id": "acc1", "cookies_str": "unb=1001", "owner_id": 1}],
        )
        self.assertEqual(fake_client.calls[0]["title"], "详情商品")
        self.assertEqual(fake_client.calls[0]["price"], "¥29.9")
        self.assertEqual(
            self.last_rate_limit_calls,
            [
                {
                    "namespace": "chat-new:send-item-card:detail",
                    "identifier": "1:acc1",
                    "window_seconds": 60,
                    "max_requests": 10,
                }
            ],
        )

    def test_partial_local_fields_preserved_and_filled_from_detail(self):
        self._seed_account()
        self._seed_item(
            item_id="ITEM-PARTIAL",
            title="本地标题",
            price=None,
            metadata_json=None,
        )
        detail_cls, _, _ = self._detail_client_cls(
            {
                "success": True,
                "detail": {
                    "itemDO": {
                        "title": "详情标题",
                        "reservePrice": "15",
                        "picList": ["https://img.alicdn.com/pic.jpg"],
                    }
                },
            }
        )
        req = self.item_card.SendItemCardRequest(
            cid="cid-1", toUserId="2002", itemId="ITEM-PARTIAL"
        )
        resp, _ = self._call_route(req, detail_client_cls=detail_cls)
        self.assertTrue(resp.success)
        self.assertEqual(
            resp.data["item"],
            {
                "itemId": "ITEM-PARTIAL",
                "title": "本地标题",
                "imageUrl": "https://img.alicdn.com/pic.jpg",
                "price": "¥15",
            },
        )

    def test_detail_title_and_single_image_fallback(self):
        self._seed_account()
        detail_cls, _, _ = self._detail_client_cls(
            {
                "success": True,
                "detail": {
                    "title": "顶层标题",
                    "price": 19.9,
                    "picUrl": "http://img.alicdn.com/single.jpg",
                },
            }
        )
        req = self.item_card.SendItemCardRequest(
            cid="cid-1", toUserId="2002", itemId="ITEM-TOP"
        )
        resp, _ = self._call_route(req, detail_client_cls=detail_cls)
        self.assertTrue(resp.success)
        self.assertEqual(
            resp.data["item"],
            {
                "itemId": "ITEM-TOP",
                "title": "顶层标题",
                "imageUrl": "https://img.alicdn.com/single.jpg",
                "price": "¥19.9",
            },
        )

    def test_detail_image_list_skips_invalid_candidates(self):
        self._seed_account()
        detail_cls, _, _ = self._detail_client_cls(
            {
                "success": True,
                "detail": {
                    "itemDO": {
                        "title": "图片商品",
                        "soldPrice": "12",
                        "imageInfos": [
                            "javascript:alert(1)",
                            {"url": "ftp://bad/x.jpg"},
                        ],
                        "images": [{"imageUrl": "//img.alicdn.com/valid.jpg"}],
                    }
                },
            }
        )
        req = self.item_card.SendItemCardRequest(
            cid="cid-1", toUserId="2002", itemId="ITEM-IMG"
        )
        resp, _ = self._call_route(req, detail_client_cls=detail_cls)
        self.assertTrue(resp.success)
        self.assertEqual(resp.data["item"]["imageUrl"], "https://img.alicdn.com/valid.jpg")
        self.assertEqual(resp.data["item"]["price"], "¥12")

    def test_detail_failures_return_clear_messages(self):
        self._seed_account()
        cases = [
            (
                {"success": False, "account_invalid": True, "item_invalid": False},
                "账号状态异常，请重新登录后再试",
            ),
            (
                {"success": False, "account_invalid": False, "item_invalid": True},
                "商品不存在或已下架",
            ),
            (
                {"success": False, "account_invalid": False, "item_invalid": False},
                "查询商品信息失败，请稍后重试",
            ),
        ]
        for index, (result, expected) in enumerate(cases):
            with self.subTest(expected=expected):
                detail_cls, _, _ = self._detail_client_cls(result)
                req = self.item_card.SendItemCardRequest(
                    cid="cid-1", toUserId="2002", itemId=f"ITEM-FAIL-{index}"
                )
                resp, fake_client = self._call_route(req, detail_client_cls=detail_cls)
                self.assertFalse(resp.success)
                self.assertEqual(resp.message, expected)
                self.assertEqual(fake_client.calls, [])
                self.assertEqual(self.last_redis.set_calls, [])

    def test_missing_fields_after_detail_returns_clear_message(self):
        self._seed_account()
        detail_cls, _, _ = self._detail_client_cls(
            {"success": True, "detail": {"itemDO": {"title": "只有标题"}}}
        )
        req = self.item_card.SendItemCardRequest(
            cid="cid-1", toUserId="2002", itemId="ITEM-NOFIELDS"
        )
        resp, fake_client = self._call_route(req, detail_client_cls=detail_cls)
        self.assertFalse(resp.success)
        self.assertEqual(resp.message, "缺少商品标题/主图/价格，无法发送商品卡片")
        self.assertEqual(fake_client.calls, [])

    def test_empty_cookie_without_local_item_returns_clear_error(self):
        self._seed_account(cookie="")
        detail_cls, _, init_calls = self._detail_client_cls(
            {"success": True, "detail": {}}
        )
        req = self.item_card.SendItemCardRequest(
            cid="cid-1", toUserId="2002", itemId="ITEM-NOCOOKIE"
        )
        resp, fake_client = self._call_route(req, detail_client_cls=detail_cls)
        self.assertFalse(resp.success)
        self.assertIn("Cookie", resp.message)
        self.assertEqual(init_calls, [])
        self.assertEqual(fake_client.calls, [])
        self.assertEqual(self.last_rate_limit_calls, [])
        self.assertEqual(self.last_redis.get_calls, [])

    def test_db_query_failure_with_empty_cookie_returns_db_error(self):
        self._seed_account(cookie="")

        class _FailCatalogSession:
            def __init__(self, inner):
                self._inner = inner
                self._calls = 0

            async def execute(self, *args, **kwargs):
                self._calls += 1
                # 第 1 次为账号归属查询，第 2 次为本地商品查询，令其失败
                if self._calls >= 2:
                    raise RuntimeError("db unavailable")
                return await self._inner.execute(*args, **kwargs)

            def __getattr__(self, name):
                return getattr(self._inner, name)

        detail_cls, _, init_calls = self._detail_client_cls(
            {"success": True, "detail": {}}
        )
        req = self.item_card.SendItemCardRequest(
            cid="cid-1", toUserId="2002", itemId="ITEM-DBFAIL"
        )
        resp, fake_client = self._call_route(
            req,
            detail_client_cls=detail_cls,
            session_wrapper=_FailCatalogSession,
        )
        self.assertFalse(resp.success)
        self.assertEqual(resp.message, "查询本地商品信息失败，请稍后重试")
        self.assertEqual(init_calls, [])
        self.assertEqual(fake_client.calls, [])

    def test_detail_rate_limit_denied_skips_detail_and_cache_write(self):
        self._seed_account()
        detail_cls, detail_calls, init_calls = self._detail_client_cls(
            {"success": True, "detail": {}}
        )
        req = self.item_card.SendItemCardRequest(
            cid="cid-1", toUserId="2002", itemId="ITEM-LIMIT"
        )
        resp, fake_client = self._call_route(
            req,
            detail_client_cls=detail_cls,
            rate_limit_result=SimpleNamespace(allowed=False, remaining=0, retry_after=30),
        )
        self.assertFalse(resp.success)
        self.assertEqual(resp.message, "请求过于频繁，请稍后再试")
        self.assertEqual(detail_calls, [])
        self.assertEqual(init_calls, [])
        self.assertEqual(fake_client.calls, [])
        self.assertEqual(self.last_redis.set_calls, [])
        self.assertEqual(len(self.last_rate_limit_calls), 1)

    def test_detail_rate_limit_redis_error_fail_closed(self):
        self._seed_account()
        detail_cls, detail_calls, init_calls = self._detail_client_cls(
            {"success": True, "detail": {}}
        )
        req = self.item_card.SendItemCardRequest(
            cid="cid-1", toUserId="2002", itemId="ITEM-REDISERR"
        )
        resp, fake_client = self._call_route(
            req,
            detail_client_cls=detail_cls,
            rate_limit_error=RuntimeError("redis down"),
        )
        self.assertFalse(resp.success)
        self.assertEqual(resp.message, "服务暂时不可用，请稍后再试")
        self.assertEqual(detail_calls, [])
        self.assertEqual(init_calls, [])
        self.assertEqual(fake_client.calls, [])

    def test_detail_cache_hit_skips_detail_and_rate_limit(self):
        self._seed_account()
        key = f"{self.item_card._DETAIL_CACHE_KEY_PREFIX}ITEM-CACHE"
        redis = _FakeRedis(
            {
                key: json.dumps(
                    {
                        "title": "缓存商品",
                        "price": "8.8",
                        "image_url": "https://img.alicdn.com/cache.jpg",
                    },
                    ensure_ascii=False,
                )
            }
        )
        detail_cls, detail_calls, init_calls = self._detail_client_cls(
            {"success": True, "detail": {}}
        )
        req = self.item_card.SendItemCardRequest(
            cid="cid-1", toUserId="2002", itemId="ITEM-CACHE"
        )
        resp, fake_client = self._call_route(
            req,
            detail_client_cls=detail_cls,
            redis_client=redis,
        )
        self.assertTrue(resp.success)
        self.assertEqual(
            resp.data["item"],
            {
                "itemId": "ITEM-CACHE",
                "title": "缓存商品",
                "imageUrl": "https://img.alicdn.com/cache.jpg",
                "price": "¥8.8",
            },
        )
        self.assertEqual(detail_calls, [])
        self.assertEqual(init_calls, [])
        self.assertEqual(self.last_rate_limit_calls, [])
        self.assertEqual(redis.get_calls, [key])
        self.assertEqual(redis.set_calls, [])
        self.assertEqual(fake_client.calls[0]["price"], "¥8.8")

    def test_detail_cache_merges_with_local_priority(self):
        self._seed_account()
        self._seed_item(
            item_id="ITEM-MERGE",
            title="本地标题",
            price=None,
            metadata_json=None,
        )
        key = f"{self.item_card._DETAIL_CACHE_KEY_PREFIX}ITEM-MERGE"
        redis = _FakeRedis(
            {
                key: json.dumps(
                    {
                        "title": "缓存标题",
                        "price": "8.8",
                        "image_url": "https://img.alicdn.com/cache.jpg",
                    },
                    ensure_ascii=False,
                )
            }
        )
        detail_cls, detail_calls, init_calls = self._detail_client_cls(
            {"success": True, "detail": {}}
        )
        req = self.item_card.SendItemCardRequest(
            cid="cid-1", toUserId="2002", itemId="ITEM-MERGE"
        )
        resp, _ = self._call_route(
            req, detail_client_cls=detail_cls, redis_client=redis
        )
        self.assertTrue(resp.success)
        self.assertEqual(
            resp.data["item"],
            {
                "itemId": "ITEM-MERGE",
                "title": "本地标题",
                "imageUrl": "https://img.alicdn.com/cache.jpg",
                "price": "¥8.8",
            },
        )
        self.assertEqual(detail_calls, [])
        self.assertEqual(init_calls, [])
        self.assertEqual(self.last_rate_limit_calls, [])

    def test_detail_cache_miss_calls_detail_and_writes_cache(self):
        self._seed_account()
        redis = _FakeRedis()
        detail_cls, detail_calls, _ = self._detail_client_cls(
            {
                "success": True,
                "detail": {
                    "itemDO": {
                        "title": "详情商品",
                        "soldPrice": "29.9",
                        "imageInfos": [{"url": "https://img.alicdn.com/d.jpg"}],
                    }
                },
            }
        )
        req = self.item_card.SendItemCardRequest(
            cid="cid-1", toUserId="2002", itemId="ITEM-CACHEMISS"
        )
        resp, _ = self._call_route(
            req, detail_client_cls=detail_cls, redis_client=redis
        )
        self.assertTrue(resp.success)
        self.assertEqual(detail_calls, ["ITEM-CACHEMISS"])
        key = f"{self.item_card._DETAIL_CACHE_KEY_PREFIX}ITEM-CACHEMISS"
        self.assertEqual(redis.get_calls, [key])
        self.assertEqual(len(redis.set_calls), 1)
        set_key, set_value, set_ex = redis.set_calls[0]
        self.assertEqual(set_key, key)
        self.assertEqual(set_ex, 300)
        self.assertEqual(
            json.loads(set_value),
            {
                "title": "详情商品",
                "price": "¥29.9",
                "image_url": "https://img.alicdn.com/d.jpg",
            },
        )
        self.assertEqual(redis.store[key], set_value)

    def test_detail_cache_redis_failure_does_not_block_send(self):
        self._seed_account()
        detail_cls, detail_calls, _ = self._detail_client_cls(
            {
                "success": True,
                "detail": {
                    "itemDO": {
                        "title": "详情商品",
                        "soldPrice": "29.9",
                        "imageInfos": [{"url": "https://img.alicdn.com/d.jpg"}],
                    }
                },
            }
        )
        req = self.item_card.SendItemCardRequest(
            cid="cid-1", toUserId="2002", itemId="ITEM-REDISDOWN"
        )
        resp, fake_client = self._call_route(
            req,
            detail_client_cls=detail_cls,
            redis_error=RuntimeError("redis unavailable"),
        )
        self.assertTrue(resp.success)
        self.assertEqual(detail_calls, ["ITEM-REDISDOWN"])
        self.assertEqual(fake_client.calls[0]["title"], "详情商品")

    # ==================== 发送异常与错误透传 ====================

    def test_send_rejection_message_passed_through(self):
        self._seed_account()
        self._seed_item(
            item_id="ITEM-1",
            title="测试商品",
            price="19.90",
            metadata_json={
                "detail": json.dumps(
                    {"pic_info": {"picUrl": "https://img.alicdn.com/item.jpg"}},
                    ensure_ascii=False,
                )
            },
        )
        client = _FakeImClient(
            send_error=self.im_client.ImSendRejected("内容存在不当信息（CSI_FORBID||安全拦截）")
        )
        req = self.item_card.SendItemCardRequest(
            cid="cid-1", toUserId="2002", itemId="ITEM-1"
        )
        resp, _ = self._call_route(req, client=client)
        self.assertFalse(resp.success)
        self.assertEqual(resp.message, "发送失败：内容存在不当信息（CSI_FORBID||安全拦截）")

    def test_send_generic_exception_returns_generic_message_and_sanitized_log(self):
        self._seed_account()
        self._seed_item(
            item_id="ITEM-1",
            title="测试商品",
            price="19.90",
            metadata_json={
                "detail": json.dumps(
                    {"pic_info": {"picUrl": "https://img.alicdn.com/item.jpg"}},
                    ensure_ascii=False,
                )
            },
        )
        client = _FakeImClient(
            send_error=RuntimeError(
                "timeout posting /r/MessageSend/sendByReceiverScope cookie=unb=1001"
            )
        )
        req = self.item_card.SendItemCardRequest(
            cid="cid-1", toUserId="2002", itemId="ITEM-1"
        )
        log_stream = io.StringIO()
        sink_id = loguru_logger.add(log_stream, level="WARNING")
        try:
            resp, _ = self._call_route(req, client=client)
        finally:
            loguru_logger.remove(sink_id)
        self.assertFalse(resp.success)
        self.assertEqual(resp.message, "发送失败，请稍后重试")
        self.assertNotIn("/r/MessageSend/sendByReceiverScope", resp.message)
        log_text = log_stream.getvalue()
        self.assertNotIn("/r/MessageSend/sendByReceiverScope", log_text)
        self.assertNotIn("unb=1001", log_text)
        self.assertIn("/r/***", log_text)

    def test_safe_log_text_redacts_and_truncates(self):
        _, item_card = _load_backend()
        cookie = "unb=1001; _m_h5_tk=secret_token_value; token=abc+def/=="
        encoded_token = quote("abc+def/==", safe="")
        text = (
            f"cookie=[{cookie}] single=[unb=1001] value=[secret_token_value] "
            f"encoded=[{encoded_token}] proxy=[http://user:pass@host:8080/x]\r\n"
            + "a" * 800
        )
        safe = item_card._safe_log_text(text, cookie)
        self.assertNotIn(cookie, safe)
        self.assertNotIn("unb=1001", safe)
        self.assertNotIn("secret_token_value", safe)
        self.assertNotIn(encoded_token, safe)
        self.assertNotIn("user:pass@", safe)
        self.assertNotIn("\r", safe)
        self.assertNotIn("\n", safe)
        self.assertLessEqual(len(safe), 500)
        self.assertIn("***", safe)

        safe_single = item_card._safe_log_text(
            "failed _m_h5_tk=secret_token_value and unb=1001", cookie
        )
        self.assertNotIn("secret_token_value", safe_single)
        self.assertNotIn("unb=1001", safe_single)

        safe_value = item_card._safe_log_value("bad\r\nvalue\x00" + "x" * 200)
        self.assertNotIn("\r", safe_value)
        self.assertNotIn("\n", safe_value)
        self.assertNotIn("\x00", safe_value)
        self.assertLessEqual(len(safe_value), 100)


if __name__ == "__main__":
    unittest.main()
