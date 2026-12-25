"""
在线聊天(新) API路由

功能：
1. 获取当前用户的账号列表（供前端选择）
2. 连接/断开指定账号的IM
3. 获取会话列表
4. 获取聊天记录
5. 获取已连接账号列表
6. WebSocket接口，实时推送IM消息给前端

与自动回复WebSocket隔离，使用独立的token和device_id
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



router = APIRouter(prefix="/chat-new")
from .conversations import AvatarQueryRequest

from ._shared import _is_valid_nick

@router.post("/avatars/{account_id}")
async def query_avatars(
    account_id: str,
    req: AvatarQueryRequest,
    current_user: User = Depends(require_permission("online-chat-new", op="auto")),
    db: AsyncSession = Depends(get_db_session),
):
    """
    批量查询用户头像

    优先从Redis缓存获取，缓存未命中时调用mtop API查询，结果缓存24小时

    Args:
        account_id: 账号ID
        req: 包含 session_ids 列表
    """
    try:
        # 校验账号归属并获取cookie（管理员可操作任意账号）
        query = select(XYAccount).where(XYAccount.account_id == account_id)
        if not is_admin_user(current_user):
            query = query.where(XYAccount.owner_id == current_user.id)
        result = await db.execute(query)
        account = result.scalar_one_or_none()
        if not account or not account.cookie:
            return ApiResponse(success=False, message="账号不存在或Cookie为空")

        user_infos = {}
        for idx, item in enumerate(req.queries):
            # 每次请求间隔 0.3 秒，防止 mtop API 限流
            if idx > 0:
                await asyncio.sleep(0.3)
            info = await get_user_info(
                account_id=account_id,
                cid=item.cid,
                cookies_str=account.cookie,
                db=db,
                user_id=item.userId,
            )
            if info:
                user_infos[item.userId] = info

        return ApiResponse(success=True, data=user_infos)

    except Exception as e:
        logger.error(f"【{account_id}】批量查询头像失败: {e}")
        return ApiResponse(success=False, message=f"查询头像失败: {str(e)}")


# ==================== 消息解析辅助函数 ====================


@router.get("/account-profile/{account_id}")
async def get_account_profile(
    account_id: str,
    cid: str,
    current_user: User = Depends(require_permission("online-chat-new", op="auto")),
    db: AsyncSession = Depends(get_db_session),
):
    """查询并持久化卖家在闲鱼的真实昵称"""
    query = select(XYAccount).where(XYAccount.account_id == account_id)
    if not is_admin_user(current_user):
        query = query.where(XYAccount.owner_id == current_user.id)
    account = (await db.execute(query)).scalar_one_or_none()
    if not account or not account.cookie:
        return ApiResponse(success=False, message="账号不存在或Cookie为空")

    info = await get_owner_user_info(account_id, cid, account.cookie, db)
    if info and _is_valid_nick(info.get("nick", "")):
        account.display_name = info["nick"]
        await db.commit()
    return ApiResponse(success=True, data=info or {})


