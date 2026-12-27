"""默认回复 API 类型公共工具

职责（被后端保存校验、websocket 运行时调用共同复用，避免重复实现）：
1. 校验用户填写的 API 地址合法性，并防范 SSRF（禁止指向内网/回环地址）。
2. 调用外部 API（POST），将消息内容传给对方接口。
3. 解析对方返回内容：兼容 JSON（{"reply": "..."} / {"success", "reply"}）与纯文本两种格式。
"""
from __future__ import annotations

import json
from typing import Optional, Tuple

import aiohttp
from loguru import logger

from common.utils.net.safe_http import (
    TEXT_RESPONSE_MAX_BYTES,
    ensure_not_redirected,
    pinned_aiohttp_session,
    read_aiohttp_text_limited,
    resolve_public_target,
    resolve_public_target_sync,
)

# API 默认超时时间（秒）
DEFAULT_API_TIMEOUT = 80
# 超时时间允许范围（秒）
MIN_API_TIMEOUT = 1
MAX_API_TIMEOUT = 120


def validate_api_url(api_url: str) -> Tuple[bool, str]:
    """校验默认回复 API 地址是否合法且安全（防 SSRF）。

    地址规则统一由 common.utils.net.safe_http 维护（显式拒绝网段 + is_global 兜底，
    IPv4-mapped IPv6 按内嵌 IPv4 校验），避免这里重复实现后与运行时校验产生差异。

    Args:
        api_url: 用户填写的 API 地址

    Returns:
        (是否合法, 错误消息)。合法时错误消息为空字符串。
    """
    if not api_url or not api_url.strip():
        return False, "API地址不能为空"

    try:
        # 同步解析：域名无法解析时 fail-closed，避免解析失败被用于后续 DNS 重绑定绕过
        resolve_public_target_sync(api_url, "API地址")
    except ValueError as exc:
        return False, str(exc)

    return True, ""


def normalize_api_timeout(timeout: Optional[int]) -> int:
    """将超时时间归一到合法范围，非法时回退默认值。"""
    if timeout is None:
        return DEFAULT_API_TIMEOUT
    try:
        value = int(timeout)
    except (TypeError, ValueError):
        return DEFAULT_API_TIMEOUT
    if value < MIN_API_TIMEOUT:
        return MIN_API_TIMEOUT
    if value > MAX_API_TIMEOUT:
        return MAX_API_TIMEOUT
    return value


def parse_api_reply(status: int, body_text: str) -> Optional[str]:
    """解析外部 API 的返回内容，提取要发送给买家的文本。

    兼容两种格式：
    1. JSON：``{"success": true, "reply": "..."}`` 或 ``{"reply": "..."}``、``{"data": "..."}``
       - 含 success 字段且为 false 时视为失败，返回 None
    2. 纯文本：整个响应体即为要发送的内容

    Args:
        status: HTTP 状态码
        body_text: 响应体文本

    Returns:
        要发送的文本；无有效内容或失败时返回 None
    """
    if status != 200:
        logger.warning(f"默认回复API返回非200状态码: {status}")
        return None

    if body_text is None:
        return None

    text = body_text.strip()
    if not text:
        return None

    # 优先尝试 JSON 解析
    try:
        data = json.loads(text)
    except (json.JSONDecodeError, ValueError):
        data = None

    if isinstance(data, dict):
        # 含 success 字段且明确为 False，视为业务失败
        if "success" in data and not data.get("success"):
            logger.warning(f"默认回复API返回失败标志: {data.get('message') or data}")
            return None
        # 依次尝试常见字段
        for key in ("reply", "data", "content", "message"):
            value = data.get(key)
            if isinstance(value, str) and value.strip():
                return value.strip()
        return None

    if isinstance(data, str) and data.strip():
        # JSON 字符串字面量
        return data.strip()

    # 非 JSON，按纯文本处理
    return text


async def call_reply_api(
    account_id: str,
    message: str,
    api_url: str,
    timeout: Optional[int] = DEFAULT_API_TIMEOUT,
    chat_id: Optional[str] = None,
    item_id: Optional[str] = None,
    send_user_id: Optional[str] = None,
    send_user_name: Optional[str] = None,
    msg_time: Optional[str] = None,
) -> Optional[str]:
    """调用外部 API 获取默认回复内容。

    默认 POST 请求体: ``{"account_id": "...", "message": "..."}``
    如果传入上下文字段，则额外透传，便于外部系统按会话、商品和买家管理状态。

    Args:
        account_id: 闲鱼账号标识
        message: 买家发来的消息内容
        api_url: 外部 API 地址
        timeout: 请求超时时间（秒）
        chat_id: 会话ID
        item_id: 商品ID
        send_user_id: 买家ID
        send_user_name: 买家昵称
        msg_time: 消息时间

    Returns:
        外部 API 返回的回复文本；失败/超时/无内容时返回 None
    """
    try:
        target = await resolve_public_target(api_url, "API地址")
    except ValueError as exc:
        logger.warning(f"【{account_id}】默认回复API地址非法，跳过调用: {exc}")
        return None

    timeout_seconds = normalize_api_timeout(timeout)
    payload = {"account_id": account_id, "message": message}
    context_payload = {
        "chat_id": chat_id,
        "item_id": item_id,
        "send_user_id": send_user_id,
        "send_user_name": send_user_name,
        "msg_time": msg_time,
    }
    payload.update({key: value for key, value in context_payload.items() if value is not None})

    try:
        client_timeout = aiohttp.ClientTimeout(total=timeout_seconds)
        async with pinned_aiohttp_session(target, timeout=client_timeout) as session:
            # 禁止自动跟随重定向：防止外部域名通过 30x 跳转到内网/回环地址
            # （如云元数据 169.254.169.254）绕过保存时的 SSRF 地址校验。
            async with session.post(
                api_url.strip(), json=payload, allow_redirects=False
            ) as response:
                # 收到 301/302/303/307/308 抛出带中文提示的 UnsafeRedirectError，
                # 命中重定向直接视为非法响应，不发送任何回复
                ensure_not_redirected(
                    response.status, response.headers, "API地址", request_url=api_url
                )
                # 响应体来自用户配置的外部接口：限制读取上限，按响应声明的字符集解码
                body_text = await read_aiohttp_text_limited(
                    response, TEXT_RESPONSE_MAX_BYTES, encoding=response.get_encoding()
                )
                reply = parse_api_reply(response.status, body_text)
                if reply:
                    logger.info(f"【{account_id}】默认回复API调用成功，返回内容长度: {len(reply)}")
                else:
                    logger.info(f"【{account_id}】默认回复API未返回有效内容")
                return reply
    except aiohttp.ClientError as exc:
        logger.warning(f"【{account_id}】默认回复API网络请求失败: {exc}")
        return None
    except ValueError as exc:
        # 返回重定向（出于安全考虑不跟随）或响应体超过大小限制
        logger.warning(f"【{account_id}】默认回复API响应被拒绝: {exc}")
        return None
    except Exception as exc:
        logger.warning(f"【{account_id}】默认回复API调用异常: {exc}")
        return None
