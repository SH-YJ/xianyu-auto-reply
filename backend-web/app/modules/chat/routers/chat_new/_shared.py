"""
在线聊天(新) 路由共享辅助模块

提供 chat_new 各路由文件复用的工具：归属校验、昵称有效性过滤、
IM 未连接统一响应（业务码 40091）等。
"""
from __future__ import annotations

import asyncio
import base64
import json
import time
from datetime import timedelta
from urllib.parse import unquote

from fastapi import APIRouter, Depends
from loguru import logger
from pydantic import BaseModel

from app.api.deps import get_db_session, require_permission
from app.modules.accounts.services.account import AccountService
from app.modules.chat.services.chat_new import get_im_session_manager
from app.modules.chat.services.chat_new.push_message_parser import is_system_message
from app.modules.chat.services.chat_new.avatar_service import (
    avatar_cache_key,
    get_owner_user_info,
    get_user_info,
    AVATAR_CACHE_TTL,
)
from app.modules.chat.services.blacklist import BlacklistService
from app.modules.chat.services.chat_new.official_blacklist_service import official_blacklist_request
from app.modules.items.services.xianyu_item_edit import fetch_item_platform_status
from common.services.items.auto_relist_utils import naive_beijing
from common.services.items.item_service import update_item_shelf_status
from common.services.integrations.xianyu_mtop import get_system_proxy, mtop_call
from common.db.redis_client import get_redis_client
from common.models import User, XYAccount, XYCatalogItem, XYOrder
from common.schemas.common import ApiResponse
from common.utils.crypto.auth_scope import is_admin_user
from common.utils.temporal.time_utils import get_beijing_now_naive
from common.utils.xianyu.xianyu_utils import trans_cookies
from common.utils.xianyu.xianyu_message_parser import load_content_json, interpret_content
from sqlalchemy import func, or_, select
from sqlalchemy.ext.asyncio import AsyncSession


# 无效昵称黑名单（系统生成的非真实用户昵称 / 系统消息摘要）
_INVALID_NICK_SET = {
    "交易消息", "系统消息", "卡片消息",
    "我完成了评价", "对方完成了评价", "快给ta一个评价吧～",
    "卖家已发货", "买家已付款", "买家已确认收货", "等待您发货",
    "超时未付款，系统关闭了订单",
}

# 系统通知文案关键词：平台会把这类消息文案当作 reminderTitle/昵称返回
_SYSTEM_NICK_KEYWORDS = (
    "我已付款", "我已拍下", "买家已拍下", "买家已付款", "我已交货", "已交货",
    "请添加", "请验收", "请确认", "确认收货", "交易成功", "等待买家", "等待卖家",
    "待付款", "待发货", "已发货", "自提信息", "评价",
)

# 业务码：IM 未连接（后端与前端约定，前端据此把账号标记为离线并停止自动重试）
API_CODE_ACCOUNT_NOT_CONNECTED = 40091
# 业务码：IM 流控（闲鱼网关限流 400600001）。前端据此进入冷却，避免自动加载反复触发
API_CODE_IM_FLOW_CONTROL = 40092


def account_not_connected_response() -> ApiResponse:
    """IM 连接不存在或已断开时返回的统一响应（专用业务码 40091）。"""
    return ApiResponse(
        success=False,
        code=API_CODE_ACCOUNT_NOT_CONNECTED,
        message="账号未连接，请先连接",
    )


def im_flow_control_response() -> ApiResponse:
    """闲鱼 IM 网关流控（400600001）时返回的统一响应（专用业务码 40092）。"""
    return ApiResponse(
        success=False,
        code=API_CODE_IM_FLOW_CONTROL,
        message="请求过于频繁，请稍后再试",
    )



def _is_valid_nick(name: str) -> bool:
    """
    检查昵称是否有效（非空、非纯数字、非系统昵称）

    过滤规则：
    1. 空值或纯空白
    2. 纯数字（可能是用户ID误当昵称）
    3. 精确匹配系统消息摘要黑名单
    4. 被方括号包裹的文本（如"[卡片消息]"去括号后匹配）
    """
    if not name or not name.strip():
        return False
    stripped = name.strip()
    if stripped.isdigit():
        return False
    if any(keyword in stripped for keyword in _SYSTEM_NICK_KEYWORDS):
        return False
    if stripped in _INVALID_NICK_SET:
        return False
    # 处理可能带方括号的系统消息摘要，如 "[我完成了评价]"
    if stripped.startswith("[") and stripped.endswith("]"):
        inner = stripped[1:-1]
        if inner in _INVALID_NICK_SET:
            return False
    return True


async def _get_owned_chat_account(account_id: str, current_user: User, db: AsyncSession) -> XYAccount | None:
    query = select(XYAccount).where(XYAccount.account_id == account_id)
    if not is_admin_user(current_user):
        query = query.where(XYAccount.owner_id == current_user.id)
    return (await db.execute(query)).scalar_one_or_none()


