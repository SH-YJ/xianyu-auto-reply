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

from ._shared import _get_owned_chat_account

@router.get("/accounts")
async def list_accounts(
    page: int = 1,
    page_size: int = 20,
    current_user: User = Depends(require_permission("online-chat-new", op="auto")),
    db: AsyncSession = Depends(get_db_session),
):
    """
    获取账号列表（管理员查看所有账号，普通用户只看自己的），支持分页
    """
    try:
        is_admin = is_admin_user(current_user)

        # 基础条件：有cookie的账号
        base_where = [XYAccount.cookie.isnot(None), XYAccount.cookie != ""]
        if not is_admin:
            base_where.append(XYAccount.owner_id == current_user.id)

        # 查总数
        count_q = select(func.count()).select_from(XYAccount).where(*base_where)
        total = (await db.execute(count_q)).scalar() or 0

        # 分页查询，按状态排序（active在前）
        query = (
            select(XYAccount)
            .where(*base_where)
            .order_by(
                # active排前面
                func.IF(XYAccount.status == "active", 0, 1),
                XYAccount.id.desc(),
            )
            .offset((page - 1) * page_size)
            .limit(page_size)
        )
        result = await db.execute(query)
        accounts = result.scalars().all()

        # 管理员场景批量查用户名
        owner_map: dict[int, str] = {}
        if is_admin:
            owner_ids = list({acc.owner_id for acc in accounts if acc.owner_id})
            if owner_ids:
                user_result = await db.execute(
                    select(User).where(User.id.in_(owner_ids))
                )
                for u in user_result.scalars().all():
                    owner_map[u.id] = u.username or str(u.id)

        manager = get_im_session_manager()
        connected_ids = manager.get_connected_account_ids()

        items = []
        display_names_updated = False
        for acc in accounts:
            display_name = acc.display_name or ""
            if not display_name and acc.cookie:
                try:
                    tracknick = trans_cookies(acc.cookie).get("tracknick")
                    if tracknick:
                        display_name = unquote(tracknick)
                        acc.display_name = display_name
                        display_names_updated = True
                except Exception as e:
                    logger.warning(f"账号 {acc.account_id} 解析昵称失败: {e}")
            item = {
                "account_id": acc.account_id,
                "display_name": display_name,
                "remark": acc.remark or "",
                "connected": acc.account_id in connected_ids,
                "status": acc.status or "active",
            }
            if is_admin:
                item["owner"] = owner_map.get(acc.owner_id, str(acc.owner_id))
            items.append(item)
        if display_names_updated:
            await db.commit()

        return {
            "success": True,
            "data": items,
            "total": total,
            "hasMore": page * page_size < total,
        }

    except Exception as e:
        logger.error(f"获取账号列表失败: {e}")
        return ApiResponse(success=False, message=f"获取账号列表失败: {str(e)}")


@router.get("/connected-accounts")
async def list_connected_accounts(
    current_user: User = Depends(require_permission("online-chat-new", op="auto")),
    db: AsyncSession = Depends(get_db_session),
):
    """
    获取当前用户可访问且后端 IM 已连接的账号 ID 列表。

    用于页面刷新后自动恢复前端 WebSocket 实时消息订阅。
    """
    try:
        connected_ids = set(get_im_session_manager().get_connected_account_ids())
        if not connected_ids:
            return ApiResponse(success=True, message="查询成功", data={"account_ids": []})

        owner_id = None if is_admin_user(current_user) else current_user.id
        accounts = await AccountService(db).get_accounts_for_user(owner_id, list(connected_ids))
        account_ids = [account.account_id for account in accounts]
        return ApiResponse(
            success=True,
            message="查询成功",
            data={"account_ids": account_ids},
        )

    except Exception as e:
        logger.error(f"获取已连接账号列表失败: {e}")
        return ApiResponse(success=False, message=f"获取已连接账号列表失败: {str(e)}")


@router.post("/connect/{account_id}")
async def connect_account(
    account_id: str,
    current_user: User = Depends(require_permission("online-chat-new", op="auto")),
    db: AsyncSession = Depends(get_db_session),
):
    """
    连接指定账号的IM WebSocket
    """
    try:
        # 校验账号归属（管理员可操作任意账号）
        query = select(XYAccount).where(XYAccount.account_id == account_id)
        if not is_admin_user(current_user):
            query = query.where(XYAccount.owner_id == current_user.id)
        result = await db.execute(query)
        account = result.scalar_one_or_none()
        if not account:
            return ApiResponse(success=False, message="账号不存在或无权操作")

        manager = get_im_session_manager()
        await manager.get_or_connect(account_id)
        return ApiResponse(success=True, message="连接成功")

    except ValueError as e:
        return ApiResponse(success=False, message=str(e))
    except Exception as e:
        logger.error(f"【{account_id}】连接IM失败: {e}")
        return ApiResponse(success=False, message=f"连接失败: {str(e)}")


@router.post("/disconnect/{account_id}")
async def disconnect_account(
    account_id: str,
    current_user: User = Depends(require_permission("online-chat-new", op="auto")),
    db: AsyncSession = Depends(get_db_session),
):
    """
    断开指定账号的IM WebSocket
    """
    try:
        if not await _get_owned_chat_account(account_id, current_user, db):
            return ApiResponse(success=False, message="账号不存在或无权操作")
        manager = get_im_session_manager()
        await manager.disconnect(account_id)
        return ApiResponse(success=True, message="已断开连接")

    except Exception as e:
        logger.error(f"【{account_id}】断开IM失败: {e}")
        return ApiResponse(success=False, message=f"断开失败: {str(e)}")


