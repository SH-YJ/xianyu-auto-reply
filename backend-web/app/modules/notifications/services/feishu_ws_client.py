"""
飞书长连接（WebSocket）客户端

功能：
1. 继承 lark-oapi 的 ws.Client 并覆写 _handle_data_frame：
   官方 Python SDK（1.9.0）只把 EVENT 帧分发给 event_handler，
   CARD 帧（卡片按钮/下拉的交互回调）直接丢弃；这里把 EVENT/CARD
   两类帧统一接到 feishu_bot_service.dispatch_feishu_payload，
   因此长连接模式下菜单按钮点击同样可用。
2. FeishuWsSupervisor：守护线程运行长连接，按系统设置自动启停、
   凭证变更时自动重连；业务处理（DB 查询/发消息）通过
   run_coroutine_threadsafe 交给 backend-web 主事件循环执行。

依赖版本：lark-oapi>=1.9.0；_handle_data_frame 骨架复制自该版本源码，
升级 SDK 时需对照 lark_oapi/ws/client.py 复核。

性能说明：
lark_oapi 顶层导入约 17 秒（SDK 会拉起数百个 api 处理器与
aiohttp/websockets 全家桶），因此这里按需惰性导入：仅当飞书长连接
真正启动时才加载 SDK，避免拖慢未启用飞书服务的启动速度。
"""
from __future__ import annotations

import asyncio
import base64
import json
import threading
import time
from typing import Any, Callable, Coroutine, Dict

import http
from loguru import logger

from app.modules.notifications.services.feishu_bot import (
    BOT_MODE_LONG_CONNECTION,
    FeishuBotConfig,
    SystemSettingService,
    dispatch_feishu_payload,
    load_feishu_bot_config,
)
from common.db.session import async_session_maker

# 主循环处理业务的最长等待秒数；超时按失败 ack，由飞书侧重试（有去重保护）
_MAIN_LOOP_TIMEOUT_SECONDS = 30.0

# lark_oapi 惰性导入缓存（_load_lark 首次调用后填充）
_LARK_CACHE: dict[str, Any] | None = None
_LARK_LOCK = threading.Lock()


def _load_lark() -> dict[str, Any]:
    """按需导入 lark_oapi 所需符号并缓存（线程安全）。

    一次导入覆盖 Client 子类化与帧处理所需的全部 SDK 符号；
    导入失败时抛出异常，由调用方记录并等待下轮重试。
    """
    global _LARK_CACHE
    if _LARK_CACHE is not None:
        return _LARK_CACHE
    with _LARK_LOCK:
        if _LARK_CACHE is not None:
            return _LARK_CACHE

        from lark_oapi.core.const import UTF_8
        from lark_oapi.core.enum import LogLevel
        from lark_oapi.core.json import JSON
        from lark_oapi.ws import client as lark_ws_client_module
        from lark_oapi.ws.client import (
            Client,
            _get_by_key,
        )
        from lark_oapi.ws.const import (
            HEADER_BIZ_RT,
            HEADER_MESSAGE_ID,
            HEADER_SEQ,
            HEADER_SUM,
            HEADER_TYPE,
        )
        from lark_oapi.ws.enum import MessageType
        from lark_oapi.ws.model import Response

        _LARK_CACHE = {
            "UTF_8": UTF_8,
            "LogLevel": LogLevel,
            "JSON": JSON,
            "ws_module": lark_ws_client_module,
            "Client": Client,
            "_get_by_key": _get_by_key,
            "HEADER_BIZ_RT": HEADER_BIZ_RT,
            "HEADER_MESSAGE_ID": HEADER_MESSAGE_ID,
            "HEADER_SEQ": HEADER_SEQ,
            "HEADER_SUM": HEADER_SUM,
            "HEADER_TYPE": HEADER_TYPE,
            "MessageType": MessageType,
            "Response": Response,
        }
        logger.info("📱 lark_oapi SDK 惰性导入完成")
        return _LARK_CACHE


def _build_feishu_ws_client(
    *,
    app_id: str,
    app_secret: str,
    main_loop: asyncio.AbstractEventLoop,
    process_payload: Callable[[Dict[str, Any]], Coroutine[Any, Any, Dict[str, Any] | None]] | None,
):
    """构造长连接客户端：真正的 Client 子类在此定义，SDK 于首次调用时加载。"""
    lark = _load_lark()
    log_level = lark["LogLevel"].WARNING
    message_type_enum = lark["MessageType"]
    response_cls = lark["Response"]
    json_codec = lark["JSON"]
    utf_8 = lark["UTF_8"]
    get_by_key = lark["_get_by_key"]
    header_biz_rt = lark["HEADER_BIZ_RT"]
    header_message_id = lark["HEADER_MESSAGE_ID"]
    header_seq = lark["HEADER_SEQ"]
    header_sum = lark["HEADER_SUM"]
    header_type = lark["HEADER_TYPE"]

    class FeishuWsClient(lark["Client"]):
        """长连接客户端：EVENT/CARD 帧统一接业务分发，处理完再 ack。"""

        def __init__(
            self,
            *,
            app_id: str,
            app_secret: str,
            main_loop: asyncio.AbstractEventLoop,
            process_payload: Callable[[Dict[str, Any]], Coroutine[Any, Any, Dict[str, Any] | None]] | None = None,
        ) -> None:
            super().__init__(app_id=app_id, app_secret=app_secret, log_level=log_level)
            self._main_loop = main_loop
            # process_payload: async (payload: dict) -> dict | None，在主循环上执行
            self._process_payload = process_payload

        async def _bridge_to_main_loop(self, payload: Dict[str, Any]) -> Dict[str, Any] | None:
            future = asyncio.run_coroutine_threadsafe(self._process_payload(payload), self._main_loop)
            try:
                return await asyncio.wait_for(asyncio.wrap_future(future), timeout=_MAIN_LOOP_TIMEOUT_SECONDS)
            except (asyncio.TimeoutError, Exception):  # noqa: BLE001 - 业务异常按失败 ack，交给飞书侧重试
                logger.exception("📱 飞书长连接推送处理失败")
                future.cancel()
                raise

        async def _handle_data_frame(self, frame):
            """复制官方 SDK 1.9.0 _handle_data_frame 骨架；差异仅CARD 帧不再丢弃，改为接业务分发。"""
            hs = frame.headers
            msg_id = get_by_key(hs, header_message_id)
            sum_ = get_by_key(hs, header_sum)
            seq = get_by_key(hs, header_seq)
            type_ = get_by_key(hs, header_type)

            pl = frame.payload
            if int(sum_) > 1:
                # 合包
                pl = self._combine(msg_id, int(sum_), int(seq), pl)
                if pl is None:
                    return

            message_type = message_type_enum(type_)
            logger.debug("receive message, message_type: {}, message_id: {}", message_type.value, msg_id)

            resp = response_cls(code=http.HTTPStatus.OK)
            try:
                start = int(round(time.time() * 1000))
                if message_type in (message_type_enum.EVENT, message_type_enum.CARD):
                    payload = json.loads(pl.decode(utf_8))
                    if not isinstance(payload, dict):
                        payload = {}
                    result = await self._bridge_to_main_loop(payload)
                    if result:
                        # 与 SDK EVENT 路径一致：data 为 base64(JSON)
                        resp.data = base64.b64encode(json.dumps(result, ensure_ascii=False).encode(utf_8))
                else:
                    return
                end = int(round(time.time() * 1000))
                header = hs.add()
                header.key = header_biz_rt
                header.value = str(end - start)
                frame.payload = json_codec.marshal(resp).encode(utf_8)
            except Exception:  # noqa: BLE001 - 与 SDK 行为一致：异常按 500 ack，由飞书侧重试
                logger.exception("📱 飞书长连接帧处理失败: message_type={} message_id={}", message_type.value, msg_id)
                resp = response_cls(code=http.HTTPStatus.INTERNAL_SERVER_ERROR)
                frame.payload = json_codec.marshal(resp).encode(utf_8)

            await self._write_message(frame.SerializeToString())

    return FeishuWsClient(
        app_id=app_id,
        app_secret=app_secret,
        main_loop=main_loop,
        process_payload=process_payload,
    )


async def process_ws_payload_on_main_loop(payload: Dict[str, Any]) -> Dict[str, Any] | None:
    """在 backend-web 主事件循环上处理长连接推送（DB 连接池都挂在那里）。"""
    async with async_session_maker() as session:
        config = await load_feishu_bot_config(SystemSettingService(session))
        outcome = await dispatch_feishu_payload(payload=payload, config=config, session=session)
        return outcome.payload


class FeishuWsSupervisor:
    """长连接生命周期管理：配置变更自动换凭证重连，未启用/停用时断开。

    事件循环归属（关键）：
    lark-oapi 的 ws 模块使用**模块级全局 loop**（`lark_oapi.ws.client.loop`），
    Client.start() 内部全部是 loop.run_until_complete(...)。若在主线程导入 SDK，
    该全局 loop 会绑定到 uvicorn 主循环，子线程再调用 start() 就会抛
    "This event loop is already running"。因此每个连接线程必须：
    1. 新建并 set 自己的事件循环；
    2. 把 SDK 模块级 loop 改指向本线程循环（start 之后 SDK 所有内部调用都走它）；
    3. 停止时通过 call_soon_threadsafe 回到该循环断开并 stop。
    """

    def __init__(self) -> None:
        self._lock = asyncio.Lock()
        self._thread: threading.Thread | None = None
        self._client: Any = None
        self._client_loop: asyncio.AbstractEventLoop | None = None
        self._fingerprint = ""

    def is_running(self) -> bool:
        return bool(self._thread and self._thread.is_alive())

    async def sync_state(self) -> None:
        """按当前配置对齐运行状态（由后台守护循环每 30 秒调用）。"""
        async with self._lock:
            try:
                async with async_session_maker() as session:
                    config = await load_feishu_bot_config(SystemSettingService(session))
            except Exception:  # noqa: BLE001 - 配置读取失败本轮先不动作，避免风暴
                logger.exception("📱 飞书长连接读取配置失败")
                return

            want = config.enabled and config.mode == BOT_MODE_LONG_CONNECTION and config.has_credentials
            fingerprint = f"{config.app_id}|{config.app_secret[-6:]}"
            if not want:
                if self.is_running():
                    await self._stop_client("机器人未启用长连接模式")
                self._fingerprint = ""
                return

            if self.is_running() and fingerprint == self._fingerprint:
                return
            await self._stop_client("配置变更，重建长连接")
            await self._start_client(config, fingerprint)

    async def _start_client(self, config: FeishuBotConfig, fingerprint: str) -> None:
        main_loop = asyncio.get_running_loop()
        # 连接线程就绪信号：SDK 导入较慢（约 17 秒），由线程回报后再登记状态
        ready = threading.Event()
        holder: dict[str, Any] = {}

        def _thread_main() -> None:
            """连接线程入口：建立独立事件循环并接管 SDK 全局 loop。"""
            thread_loop = asyncio.new_event_loop()
            asyncio.set_event_loop(thread_loop)
            holder["loop"] = thread_loop
            try:
                lark = _load_lark()
                # 关键：SDK 的 start/_connect/_receive_message_loop 都使用模块级 loop，
                # 必须改指向本线程循环，否则会撞上主循环的 "already running"。
                lark["ws_module"].loop = thread_loop
                client = _build_feishu_ws_client(
                    app_id=config.app_id,
                    app_secret=config.app_secret,
                    main_loop=main_loop,
                    process_payload=process_ws_payload_on_main_loop,
                )
                holder["client"] = client
            except Exception:  # noqa: BLE001 - 导入/构建失败不致命，等待下轮守护循环重试
                logger.exception("📱 飞书 SDK 加载或长连接客户端构建失败，稍后自动重试")
                ready.set()
                return

            ready.set()
            try:
                client.start()  # 内部 run_until_complete(_select()) 常驻，直到循环被 stop
            except RuntimeError as exc:
                # 停止连接时 loop.stop() 会让 run_until_complete 抛该异常，属正常退出
                logger.info("📱 飞书长连接线程已退出: app_id={} ({})", config.app_id, exc)
            except Exception:  # noqa: BLE001 - 连接异常由 SDK 自行重连，此处仅记录线程退出
                logger.exception("📱 飞书长连接线程异常退出: app_id={}", config.app_id)

        thread = threading.Thread(target=_thread_main, name="feishu-ws-bot", daemon=True)
        thread.start()
        # 等线程完成 SDK 导入与客户端构建（最多 60 秒，导入约 17 秒）；
        # 用 to_thread 包装，避免阻塞 backend-web 主事件循环。
        await asyncio.to_thread(ready.wait, 60)
        self._thread = thread
        self._client = holder.get("client")
        self._client_loop = holder.get("loop")
        self._fingerprint = fingerprint
        if self._client is None:
            logger.error("📱 飞书长连接启动失败，将在下轮守护循环重试")
            return
        logger.info("📱 飞书长连接已启动: app_id={}", config.app_id)

    async def _stop_client(self, reason: str) -> None:
        client = self._client
        client_loop = self._client_loop
        thread = self._thread
        self._client = None
        self._client_loop = None
        self._thread = None
        if client is None or client_loop is None:
            return
        logger.info("📱 停止飞书长连接: {}", reason)

        def _shutdown() -> None:
            """在连接线程自己的循环里断开连接，完成后再停循环让 start() 的 _select() 退出。"""

            async def _disconnect_then_stop() -> None:
                try:
                    await asyncio.wait_for(client._disconnect(), timeout=5)
                except Exception:  # noqa: BLE001 - 断开失败只记录，不影响新连接建立
                    logger.exception("📱 飞书旧长连接断开失败")
                finally:
                    client_loop.stop()

            try:
                client_loop.create_task(_disconnect_then_stop())
            except Exception:  # noqa: BLE001 - 创建任务失败时直接停循环
                logger.exception("📱 飞书旧长连接断开任务创建失败")
                client_loop.call_soon(client_loop.stop)

        try:
            client_loop.call_soon_threadsafe(_shutdown)
        except Exception:  # noqa: BLE001 - 循环已关闭时直接放弃，线程为 daemon 随进程退出
            logger.warning("📱 飞书旧长连接循环已关闭，跳过优雅断开")
            return
        # 给断开与线程收尾留出时间，避免新旧连接短暂并存触发飞书连接数限制
        if thread is not None:
            await asyncio.to_thread(thread.join, 5)


feishu_ws_supervisor = FeishuWsSupervisor()


async def run_feishu_ws_supervisor_forever() -> None:
    """守护循环：定期按配置对齐长连接状态；连接失败时由下轮自动重试。"""
    logger.info("📱 飞书长连接守护任务已启动")
    while True:
        try:
            await feishu_ws_supervisor.sync_state()
        except Exception:  # noqa: BLE001 - 守护循环自身不能挂
            logger.exception("📱 飞书长连接守护循环异常")
        await asyncio.sleep(30)


__all__ = [
    "FeishuWsSupervisor",
    "feishu_ws_supervisor",
    "process_ws_payload_on_main_loop",
    "run_feishu_ws_supervisor_forever",
]
