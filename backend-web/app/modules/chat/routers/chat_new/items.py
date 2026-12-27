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
from common.utils.account.cookie_refresh import save_account_cookies_delta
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

@router.get("/item-stats/{account_id}/{item_id}")
async def get_item_stats(
    account_id: str,
    item_id: str,
    current_user: User = Depends(require_permission("online-chat-new", op="auto")),
    db: AsyncSession = Depends(get_db_session),
):
    """查询商品实时效果统计（曝光/浏览/想要，对应闲鱼PC聊天页商品卡片）"""
    account = await _get_owned_chat_account(account_id, current_user, db)
    if not account or not account.cookie:
        return ApiResponse(success=False, message="账号不存在或Cookie为空")
    # 抓包请求体里 itemId 是数字，转成数字提交；非纯数字ID原样透传
    try:
        item_id_val = int(item_id)
    except ValueError:
        item_id_val = item_id
    result = await mtop_call(
        account_id=account_id,
        cookies_str=account.cookie,
        api="mtop.alibaba.idle.seller.pc.item.stats.query",
        version="1.0",
        data={"itemId": item_id_val},
        owner_id=account.owner_id,
        extra_params={"spm_cnt": "a21107h.42060437.0.0"},
    )
    if not result.get("success"):
        return ApiResponse(success=False, message=result.get("error") or "查询商品统计失败")
    # 实测响应结构：{"code": "success", "data": {"exposureNum": 曝光, "showNum": 浏览, "wantNum": 想要}}
    payload = (result.get("res") or {}).get("data") or {}
    inner = payload.get("data") if isinstance(payload, dict) else None
    inner = inner if isinstance(inner, dict) else {}
    raw_stats = {
        "exposure": inner.get("exposureNum"),
        "views": inner.get("showNum"),
        "wants": inner.get("wantNum"),
    }
    stats = {k: v for k, v in raw_stats.items() if isinstance(v, (int, float)) and not isinstance(v, bool)}
    if not stats:
        logger.info(f"【{account_id}】商品统计无数据，itemId={item_id} data: {payload}")
    return ApiResponse(success=True, data=stats)


# 会话商品在售状态实时核对：本地状态由商品同步任务维护（默认 20 分钟一轮），
# 刚成交的商品可能仍显示在售。只对「近期有成交订单且本地仍在售」的商品调一次平台接口。
ITEM_SHELF_RECENT_ORDER_MINUTES = 60
# 核对后仍在售的结果缓存时长：短于前端的二次核对间隔（30 秒），拍下后平台下架有延迟时仍能核对到
ITEM_SHELF_ON_SALE_CACHE_SECONDS = 20
# 视为「已成交」的订单状态：待付款、取消、退款不触发核对
ITEM_SHELF_SOLD_ORDER_STATUSES = (
    "pending_ship", "pending", "paid", "shipped", "completed", "processing", "processed",
)


async def _check_item_shelf_live(db: AsyncSession, account: XYAccount, item_id: str) -> str:
    """近 60 分钟内有成交订单时，核对该商品是否已被平台下架（on_sale / off_shelf）。

    用卖家编辑详情接口的 itemStatus 核对（与重新上架共用接口，不调买家侧公开详情），
    确认已下架则同步本地状态；没有近期成交、缓存命中或核对失败时按本地状态返回。
    """
    account_id = account.account_id
    order_time = func.coalesce(XYOrder.placed_at, XYOrder.created_at)
    latest_sold_at = (
        await db.execute(
            select(order_time)
            .where(
                XYOrder.owner_id == account.owner_id,
                XYOrder.account_id == account_id,
                XYOrder.item_id == item_id,
                XYOrder.status.in_(ITEM_SHELF_SOLD_ORDER_STATUSES),
            )
            .order_by(order_time.desc())
            .limit(1)
        )
    ).scalar()
    sold_at = naive_beijing(latest_sold_at)
    if sold_at is None or get_beijing_now_naive() - sold_at > timedelta(minutes=ITEM_SHELF_RECENT_ORDER_MINUTES):
        return "on_sale"

    cache_key = f"chat_item_shelf:{account_id}:{item_id}"
    redis_client = None
    try:
        redis_client = await get_redis_client()
        if await redis_client.get(cache_key) == "on_sale":
            return "on_sale"
    except Exception as e:
        logger.warning(f"【{account_id}】商品在售状态缓存读取失败，继续核对平台: {e}")

    # 系统代理启用时与重新上架共用同一出口，避免两次请求 IP 不一致反而增加风控概率
    proxy = await get_system_proxy(account_id=account_id)
    result = await fetch_item_platform_status(
        account_id=account_id,
        cookie=account.cookie,
        item_id=item_id,
        owner_id=account.owner_id,
        proxy=proxy,
    )
    # 平台可能刷新了登录令牌：只把变化的字段合并写回数据库，内存账号对象同步且不标记为脏
    if result.get("cookies_str"):
        await save_account_cookies_delta(account, result["cookies_str"])

    shelf_status = "on_sale"
    if result.get("success"):
        # itemStatus：0-在售；其余（1-已售出 / -2-已下架）视为已下架
        platform_status = str(result.get("item_status") or "").strip()
        if platform_status and platform_status != "0":
            await update_item_shelf_status(db, account_id, [item_id], "off_shelf")
            shelf_status = "off_shelf"
        elif redis_client is not None:
            try:
                await redis_client.set(
                    cache_key, "on_sale", ex=ITEM_SHELF_ON_SALE_CACHE_SECONDS
                )
            except Exception as e:
                logger.warning(f"【{account_id}】商品在售状态缓存写入失败: {e}")
    else:
        logger.warning(
            f"【{account_id}】商品 {item_id} 在售状态核对失败，按本地状态展示: "
            f"{result.get('message') or '未知错误'}"
        )
    # 提交令牌刷新后的 Cookie 与可能更新的本地在售状态
    await db.commit()
    return shelf_status


@router.get("/item-shelf/{account_id}/{item_id}")
async def get_item_shelf_status(
    account_id: str,
    item_id: str,
    current_user: User = Depends(require_permission("online-chat-new", op="auto")),
    db: AsyncSession = Depends(get_db_session),
):
    """查询会话商品能否重新上架，供聊天头部商品卡决定是否展示「上架」按钮。

    relistable：商品已下架（含已售出）。平台是买家付款后才把单件商品下架，
    待付款期间商品仍在售，不需要额外判断订单状态。
    本地仍标记在售时交给 _check_item_shelf_live 处理：仅近期有成交才调一次平台接口。
    """
    account = await _get_owned_chat_account(account_id, current_user, db)
    if not account:
        return ApiResponse(success=False, message="账号不存在或无权操作")

    item_status = (
        await db.execute(
            select(XYCatalogItem.item_status).where(
                XYCatalogItem.account_pk == account.id,
                XYCatalogItem.item_id == item_id,
            )
        )
    ).scalar_one_or_none() or "on_sale"
    if item_status == "on_sale" and account.cookie:
        item_status = await _check_item_shelf_live(db, account, item_id)
    return ApiResponse(success=True, data={
        "item_status": item_status,
        "relistable": item_status == "off_shelf",
    })


