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

@router.get("/buyer-info/{account_id}/{cid}")
async def get_buyer_info(
    account_id: str,
    cid: str,
    current_user: User = Depends(require_permission("online-chat-new", op="auto")),
    db: AsyncSession = Depends(get_db_session),
):
    """当前会话买家的资料与在本店的消费数据（对应闲鱼PC聊天右侧「买家信息」面板）"""
    account = await _get_owned_chat_account(account_id, current_user, db)
    if not account or not account.cookie:
        return ApiResponse(success=False, message="账号不存在或Cookie为空")

    async def _call(api: str):
        return await mtop_call(
            account_id=account_id,
            cookies_str=account.cookie,
            api=api,
            version="1.0",
            data={"sessionId": cid},
            owner_id=account.owner_id,
            extra_params={"spm_cnt": "a21107h.42060437.0.0", "spm_pre": "a21107h.42829827.0.0"},
        )

    # 买家资料与本店消费互不依赖，并发请求
    user_res, stats_res = await asyncio.gather(
        _call("mtop.idle.web.user.panel.customer"),
        _call("mtop.alibaba.idle.seller.pc.shop.stats.query"),
    )

    # 买家资料实测结构：data.module.base = {displayName, avatar, buyer: {ipLocation, levelName, lastVisitTime}}
    user: dict = {}
    if user_res.get("success"):
        base = (user_res.get("res") or {}).get("data") or {}
        base = (base.get("module") or {}).get("base") if isinstance(base, dict) else None
        base = base if isinstance(base, dict) else {}
        buyer = base.get("buyer") if isinstance(base.get("buyer"), dict) else {}
        user = {k: v for k, v in {
            "nick": str(base.get("displayName") or ""),
            "avatar": str(base.get("avatar") or ""),
            "province": str(buyer.get("ipLocation") or ""),
            "levelName": str(buyer.get("levelName") or ""),
            "lastVisitTime": str(buyer.get("lastVisitTime") or ""),
            "goodRatio": str(buyer.get("buyerGoodRatio") or ""),
        }.items() if v}

    # 本店消费实测结构：data.data = {payOrderCount: 次数, payAmount: 累计消费, payAvgAmount: 平均客单价}
    stats: dict = {}
    if stats_res.get("success"):
        sdata = (stats_res.get("res") or {}).get("data") or {}
        sdata = sdata.get("data") if isinstance(sdata, dict) else None
        sdata = sdata if isinstance(sdata, dict) else {}
        count = sdata.get("payOrderCount")
        stats = {k: v for k, v in {
            "payOrderCount": count if isinstance(count, int) and not isinstance(count, bool) else None,
            "payAmount": str(sdata.get("payAmount") or ""),
            "payAvgAmount": str(sdata.get("payAvgAmount") or ""),
        }.items() if v is not None}

    if not user and not stats:
        # 两个接口都没取到（如风控/无权限），记录原始 ret 便于排查
        logger.info(f"【{account_id}】买家信息无数据，cid={cid} user_ret={user_res.get('error') or 'ok'} stats_ret={stats_res.get('error') or 'ok'}")
    return ApiResponse(success=True, data={"user": user, "stats": stats})


@router.get("/official-blacklist/{account_id}/{cid}")
async def query_official_blacklist(
    account_id: str,
    cid: str,
    current_user: User = Depends(require_permission("online-chat-new", op="auto")),
    db: AsyncSession = Depends(get_db_session),
):
    account = await _get_owned_chat_account(account_id, current_user, db)
    if not account or not account.cookie:
        return ApiResponse(success=False, message="账号不存在或Cookie为空")
    try:
        data = await official_blacklist_request(
            account.cookie, cid, "query", account_id=account.account_id
        )
        blocked = bool(data.get("isInBlack"))
    except Exception as e:
        return ApiResponse(success=False, message=f"查询黑名单状态失败: {e}")

    # 已拉黑但本地没有记录时补写一条（覆盖加入黑名单改动前、或在闲鱼 App 拉黑的老数据），
    # 保证「黑名单管理 → 闲鱼黑名单」能看到。失败不影响状态查询结果。
    if blocked:
        try:
            await BlacklistService(db).add_platform(owner_id=account.owner_id, buyer_id=cid)
        except Exception as e:
            logger.warning(f"【{account_id}】补写闲鱼黑名单失败(cid={cid}): {e}")

    return ApiResponse(success=True, data={"blocked": blocked})


@router.post("/official-blacklist/{account_id}/{cid}/{action}")
async def change_official_blacklist(
    account_id: str,
    cid: str,
    action: str,
    nick: str | None = None,
    current_user: User = Depends(require_permission("online-chat-new", op="auto")),
    db: AsyncSession = Depends(get_db_session),
):
    if action not in {"add", "remove"}:
        return ApiResponse(success=False, message="无效操作")
    account = await _get_owned_chat_account(account_id, current_user, db)
    if not account or not account.cookie:
        return ApiResponse(success=False, message="账号不存在或Cookie为空")
    try:
        await official_blacklist_request(
            account.cookie, cid, action, account_id=account.account_id
        )
    except Exception as e:
        return ApiResponse(success=False, message=f"黑名单操作失败: {e}")

    # 闲鱼侧成功后同步到本地表，供「黑名单管理 → 闲鱼黑名单」展示。
    # 本地落库失败不影响闲鱼侧已完成的拉黑操作。
    try:
        blacklist_service = BlacklistService(db)
        if action == "add":
            await blacklist_service.add_platform(
                owner_id=account.owner_id,
                buyer_id=cid,
                buyer_nick=nick.strip() if nick else None,
            )
        else:
            await blacklist_service.remove_platform(owner_id=account.owner_id, buyer_id=cid)
    except Exception as e:
        logger.warning(f"【{account_id}】同步闲鱼黑名单到本地失败(cid={cid}): {e}")

    blocked = action == "add"
    return ApiResponse(
        success=True,
        message="已加入闲鱼官方黑名单" if blocked else "已解除闲鱼官方黑名单",
        data={"blocked": blocked},
    )


