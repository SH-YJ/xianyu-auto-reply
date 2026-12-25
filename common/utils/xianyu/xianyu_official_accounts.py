"""
闲鱼官方账号识别工具。

功能：
1. 统一识别需要禁止回复的闲鱼官方机器人账号。
2. 检查完整消息报文是否包含被禁止的官方机器人接收方。
3. 提供发送前的接收方校验，统一返回明确的中文拒绝原因。
"""
from __future__ import annotations

from typing import Any

OFFICIAL_ROBOT_USER_IDS = frozenset({"2223046249624"})

# 闲鱼客服/官方账号昵称特征：这类账号的消息不推送通知
CUSTOMER_SERVICE_NAME_KEYWORDS = (
    "闲鱼客服",
    "闲鱼官方客服",
    "闲鱼小二",
    "官方客服",
    "客服小蜜",
    "闲小蜜",
)


def is_xianyu_customer_service_user(user_name: Any = "", user_id: Any = "") -> bool:
    """判断消息发送方是否为闲鱼客服/官方账号。

    客服消息由平台账号发出，既不是买家也不是卖家，放在消息推送里属于噪音。
    识别方式：命中已知官方机器人 ID，或昵称包含客服关键词。

    Args:
        user_name: 发送者昵称。
        user_id: 发送者用户 ID。

    Returns:
        是闲鱼客服/官方账号时返回 True，否则返回 False。
    """
    if is_xianyu_official_robot_user(user_id):
        return True
    name = str(user_name or "").strip()
    if not name:
        return False
    if name in ("客服", "闲鱼客服"):
        return True
    return any(keyword in name for keyword in CUSTOMER_SERVICE_NAME_KEYWORDS)


def normalize_goofish_user_id(user_id: Any) -> str:
    """标准化闲鱼用户ID，移除空白和 ``@goofish`` 后缀。

    Args:
        user_id: 原始闲鱼用户ID。

    Returns:
        标准化后的用户ID；无有效值时返回空字符串。
    """
    return str(user_id or "").strip().split("@", 1)[0].strip()


def is_xianyu_official_robot_user(user_id: Any) -> bool:
    """判断用户ID是否属于需要禁止回复的闲鱼官方机器人。

    Args:
        user_id: 原始闲鱼用户ID。

    Returns:
        是官方机器人时返回True，否则返回False。
    """
    return normalize_goofish_user_id(user_id) in OFFICIAL_ROBOT_USER_IDS


def ensure_xianyu_message_recipient(user_id: Any) -> None:
    """校验消息接收方，禁止向闲鱼官方机器人发送消息。

    Args:
        user_id: 原始闲鱼用户 ID，允许携带 @goofish 后缀。
    Returns:
        校验通过时返回 None。
    Raises:
        ValueError: 接收方是禁止发送消息的官方机器人。
    """
    if is_xianyu_official_robot_user(user_id):
        raise ValueError("禁止向闲鱼官方机器人发送消息")


def message_targets_official_robot(message: Any) -> bool:
    """检查完整闲鱼发送报文是否以官方机器人作为接收方。

    Args:
        message: 待发送的完整LWP消息报文。

    Returns:
        接收方包含官方机器人时返回True，否则返回False。
    """
    if not isinstance(message, dict):
        return False

    body = message.get("body")
    if not isinstance(body, list):
        return False

    for body_item in body:
        if not isinstance(body_item, dict):
            continue
        receivers = body_item.get("actualReceivers")
        if not isinstance(receivers, (list, tuple, set)):
            continue
        if any(is_xianyu_official_robot_user(receiver) for receiver in receivers):
            return True
    return False
