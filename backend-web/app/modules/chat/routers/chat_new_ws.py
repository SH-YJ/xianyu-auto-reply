"""
在线聊天(新) WebSocket 路由

功能：
1. 前端通过 WebSocket 连接后端，订阅指定账号的 IM 实时消息推送
2. 当 IM 服务器推送新消息时，后端解密后实时转发给前端
3. 支持心跳保活（ping/pong）

与 chat_new.py 的 HTTP 接口配合使用：
- 前端先通过 HTTP 接口首次加载会话列表和消息
- 然后通过此 WebSocket 接收后续的实时更新
"""
from __future__ import annotations

import asyncio
import json
import time

from fastapi import APIRouter, Query, WebSocket, WebSocketDisconnect
from jose import JWTError
from loguru import logger
from sqlalchemy import select

from app.core.security import decode_token
from app.modules.chat.services.chat_new import ImSessionManager, get_im_session_manager
from common.db.session import async_session_maker
from common.models import User, UserRole, UserStatus
from common.models.xy_account import XYAccount
from common.schemas.auth import TokenPayload

router = APIRouter(prefix="/chat-new")

# WebSocket 自定义关闭码
WS_CLOSE_UNAUTHORIZED = 4401  # 未认证（token 缺失/无效/用户失效）
WS_CLOSE_FORBIDDEN = 4403  # 已认证但无权访问该账号
WS_CLOSE_IM_OFFLINE = 4404  # IM 客户端未连接，前端应稍后重试订阅
# 已建立连接的登录状态复核间隔（秒），避免每收到一条消息都查库
WS_AUTH_RECHECK_INTERVAL_SECONDS = 30


def _parse_ws_token(token: str | None) -> tuple[int, int] | None:
    """解析 WebSocket 令牌，返回 (user_id, token_version)；无效返回 None。"""
    if not token:
        return None
    try:
        payload = TokenPayload(**decode_token(token))
        if payload.sub is None:
            return None
        # 刷新令牌不能当作访问令牌使用
        if payload.type == "refresh":
            return None
        return int(payload.sub), int(payload.ver or 0)
    except (JWTError, ValueError, TypeError):
        return None


async def _load_ws_user(user_id: int, token_ver: int) -> User | None:
    """加载用户并执行状态/令牌版本/到期校验（握手与周期性复核共用）。"""
    from common.services.rbac.service import load_user_admin_context
    from common.utils.temporal.time_utils import get_beijing_now_naive

    async with async_session_maker() as session:
        result = await session.execute(select(User).where(User.id == user_id))
        user = result.scalar_one_or_none()
        if not user or user.status != UserStatus.ACTIVE:
            return None
        # 令牌版本校验：登出/改密后旧令牌立即失效
        if int(token_ver) != int(getattr(user, "token_version", 0) or 0):
            return None
        # RBAC：回填超管身份（到期豁免依赖 is_admin）
        await load_user_admin_context(session, user)
        # 账号到期校验：到期后不再允许连接（超管豁免）
        if user.expire_at is not None and not user.is_admin:
            if user.expire_at < get_beijing_now_naive():
                return None
    return user


async def _is_user_still_valid(user_id: int, token_ver: int) -> bool:
    """已建立连接期间复核用户是否仍然有效（状态、令牌版本、到期时间）。"""
    return await _load_ws_user(user_id, token_ver) is not None


async def _authenticate_ws_user(token: str | None) -> tuple[User, int] | None:
    """
    校验 WebSocket 连接携带的 token，返回对应的活跃用户及令牌版本号。

    校验失败（token 缺失/无效、用户不存在或非活跃）时返回 None。
    """
    claims = _parse_ws_token(token)
    if claims is None:
        return None
    user_id, token_ver = claims
    user = await _load_ws_user(user_id, token_ver)
    if user is None:
        return None
    return user, token_ver


async def _user_can_access_account(user: User, account_id: str) -> bool:
    """
    校验用户是否有权订阅指定账号的实时消息。

    管理员可访问全部；普通用户只能访问自己名下的账号（owner_id 匹配）。
    """
    if user.is_admin:
        return True

    async with async_session_maker() as session:
        result = await session.execute(
            select(XYAccount).where(XYAccount.account_id == account_id)
        )
        account = result.scalar_one_or_none()

    return account is not None and account.owner_id == user.id


@router.websocket("/ws/{account_id}")
async def chat_new_websocket(
    websocket: WebSocket,
    account_id: str,
    token: str | None = Query(default=None, description="登录令牌"),
):
    """
    在线聊天(新) WebSocket 连接

    前端连接后，会自动将此 WebSocket 注册到 ImSessionManager，
    当 IM 推送消息到达时，会实时转发给前端。

    鉴权说明：
    - 连接需通过查询参数 `token` 携带登录令牌（浏览器 WebSocket 无法设置请求头）。
    - token 无效返回关闭码 4401；无权访问该账号返回关闭码 4403。

    推送消息格式示例：
    {
        "event": "new_message",
        "cid": "会话ID",
        "message": {
            "senderId": "发送者ID",
            "senderName": "发送者名称",
            "isSelf": false,
            "type": "text",
            "text": "消息内容",
            "images": [],
            "time": 1234567890000
        }
    }

    前端可发送的消息：
    - {"type": "ping"} 心跳检测

    Args:
        websocket: WebSocket 连接
        account_id: 账号ID
        token: 登录令牌（查询参数）
    """
    # 鉴权：先 accept 再校验，确保自定义关闭码（4401/4403）能通过 WebSocket 关闭帧
    # 可靠送达浏览器（若在 accept 前 close，握手会被以 HTTP 拒绝，客户端只会收到 1006）。
    # 校验未通过时立即关闭，全程不注册到消息管理器、不下发任何数据，无信息泄露。
    await websocket.accept()

    auth = await _authenticate_ws_user(token)
    if auth is None:
        logger.warning(f"【{account_id}】在线聊天 WebSocket 鉴权失败：token 无效或缺失，拒绝连接")
        await websocket.close(code=WS_CLOSE_UNAUTHORIZED)
        return
    user, token_ver = auth

    if not await _user_can_access_account(user, account_id):
        logger.warning(
            f"【{account_id}】用户 {user.id} 无权订阅该账号实时消息，拒绝连接"
        )
        await websocket.close(code=WS_CLOSE_FORBIDDEN)
        return

    logger.info(f"【{account_id}】在线聊天 WebSocket 已连接（用户 {user.id}）")

    manager = get_im_session_manager()
    client = manager.clients.get(account_id)
    if not client or not client.is_connected:
        logger.warning(f"【{account_id}】IM 客户端未连接，拒绝注册前端实时消息订阅")
        await websocket.close(code=WS_CLOSE_IM_OFFLINE)
        return

    try:
        # 注册到管理器，开始接收推送
        await manager.register_ws_client(account_id, websocket)

        # 发送连接成功消息
        await websocket.send_text(json.dumps({
            "event": "connected",
            "account_id": account_id,
            "message": "WebSocket 已连接，等待实时消息推送",
        }, ensure_ascii=False))

        # 持续接收前端消息（心跳等）
        await _receive_loop(websocket, account_id, manager, user.id, token_ver)

    except WebSocketDisconnect:
        logger.info(f"【{account_id}】在线聊天 WebSocket 已断开")
    except Exception as e:
        logger.error(f"【{account_id}】在线聊天 WebSocket 异常: {e}")
    finally:
        await manager.unregister_ws_client(account_id, websocket)
        logger.info(f"【{account_id}】在线聊天 WebSocket 已清理")


async def _receive_loop(
    websocket: WebSocket,
    account_id: str,
    manager: ImSessionManager,
    user_id: int,
    token_ver: int,
):
    """
    接收前端 WebSocket 消息的循环

    目前支持：
    - ping: 心跳，回复 pong
    - 其他: 忽略
    - 每 30 秒复核用户登录状态（状态/令牌版本/到期时间），
      失效则用 WS_CLOSE_UNAUTHORIZED 关闭连接

    Args:
        websocket: WebSocket 连接
        account_id: 账号ID（用于日志）
        manager: IM 会话管理器
        user_id: 握手时解析出的用户ID
        token_ver: 握手时令牌携带的版本号
    """
    last_auth_check = time.monotonic()
    receive_task: asyncio.Task | None = None
    try:
        while True:
            if receive_task is None:
                receive_task = asyncio.create_task(websocket.receive_text())
            done, _ = await asyncio.wait(
                {receive_task}, timeout=WS_AUTH_RECHECK_INTERVAL_SECONDS
            )
            if not done:
                # 空闲超时：周期性复核登录状态
                last_auth_check = time.monotonic()
                if not await _is_user_still_valid(user_id, token_ver):
                    logger.warning(
                        f"【{account_id}】用户 {user_id} 登录状态已失效，关闭 WebSocket 连接"
                    )
                    await websocket.close(code=WS_CLOSE_UNAUTHORIZED)
                    return
                continue

            data = receive_task.result()
            receive_task = None

            # 收到任意帧（含非法 JSON/非 dict）都按时间间隔复核，避免绕过
            now = time.monotonic()
            if now - last_auth_check >= WS_AUTH_RECHECK_INTERVAL_SECONDS:
                last_auth_check = now
                if not await _is_user_still_valid(user_id, token_ver):
                    logger.warning(
                        f"【{account_id}】用户 {user_id} 登录状态已失效，关闭 WebSocket 连接"
                    )
                    await websocket.close(code=WS_CLOSE_UNAUTHORIZED)
                    return

            try:
                msg = json.loads(data)
            except json.JSONDecodeError:
                continue
            if not isinstance(msg, dict):
                continue

            msg_type = msg.get("type", "")

            if msg_type == "ping":
                client = manager.clients.get(account_id)
                if not client or not client.is_connected:
                    logger.warning(
                        f"【{account_id}】IM 客户端已断开，关闭前端实时消息订阅"
                    )
                    await websocket.close(code=WS_CLOSE_IM_OFFLINE)
                    return
                await websocket.send_text(
                    json.dumps({"event": "pong"}, ensure_ascii=False)
                )
            else:
                logger.info(
                    f"【{account_id}】收到前端未知消息类型: {msg_type}"
                )
    except WebSocketDisconnect:
        raise
    except Exception as e:
        logger.error(f"【{account_id}】接收前端消息异常: {e}")
        raise
    finally:
        if receive_task is not None and not receive_task.done():
            receive_task.cancel()
            try:
                await receive_task
            except asyncio.CancelledError:
                pass
            except Exception:
                pass
