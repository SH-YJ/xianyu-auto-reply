"""
账号管理API路由

功能：
1. 账号列表查询
2. 账号创建、更新、删除
3. 账号状态管理（启用/禁用）
4. 账号配置更新（备注、自动确认、暂停时长）
5. 自动启动/停止WebSocket任务
"""
from __future__ import annotations

from fastapi import APIRouter, Body, Depends, HTTPException, Query, Response, UploadFile, File, Form, status
from sqlalchemy import func, select, text

from app.api import deps
from common.models.user import User
from common.models.xy_account import XYAccount
from common.utils.crypto.secret_crypto import mask_secret
from common.utils.temporal.time_utils import safe_isoformat
from common.schemas.account import (
    AccountAutoPolishUpdate,
    AccountBatchIdsUpdate,
    AccountBatchStatusUpdate,
    AccountAutoRedFlowerUpdate,
    AccountAiReplyBlockOrderedUsersUpdate,
    AccountCookieUpdate,
    AccountCreate,
    AccountDeliveryDisabledUpdate,
    AccountDetail,
    AccountOption,
    AccountLoginInfoUpdate,
    AccountMessageExpireTimeUpdate,
    AccountPauseDurationUpdate,
    AccountRemarkUpdate,
    AccountReplyDelayUpdate,
    AccountRemindConfirmUpdate,
    AccountScheduledRedeliveryUpdate,
    AccountScheduledRateUpdate,
    AccountStatusUpdate,
    DeliveryBlockRulesUpdate,
)
from common.schemas.common import ApiResponse
from common.services.ai.ai_provider_service import read_ai_enabled
from common.services.accounts.token_renewal_cache_service import delete_token_cache
from common.utils.crypto.auth_scope import resolve_owner_scope
from common.utils.xianyu.xianyu_utils import close_account_notice
from app.modules.accounts.services.account import AccountService
from app.modules.chat.services.auto_reply_stats import AutoReplyStatsService
from app.modules.analytics.services.dashboard_stats import DashboardStatsService


router = APIRouter(prefix="/cookies")

@router.get("/stats", response_model=ApiResponse)
async def get_account_stats(
    current_user: User = Depends(deps.require_permission("accounts", op="auto")),
    session = Depends(deps.get_db_session),
) -> ApiResponse:
    """获取账号统计数据（包含关键词总数）
    
    返回：
    - total_accounts: 总账号数
    - active_accounts: 启用账号数
    - total_keywords: 总关键词数
    - total_orders: 总订单数
    """
    owner_id, _ = resolve_owner_scope(current_user)
    stats = await DashboardStatsService(session).get_account_dashboard_stats(
        current_user_id=current_user.id,
        account_scope_owner_id=owner_id,
        reply_scope_owner_id=current_user.id,
    )

    return ApiResponse(
        success=True,
        message="获取统计数据成功",
        data=stats,
    )


@router.get("/stats/order-trend", response_model=ApiResponse)
async def get_order_amount_trend(
    account_id: str | None = Query(default=None, description="账号标识，指定后只统计该账号的订单金额"),
    current_user: User = Depends(deps.require_permission("accounts", op="auto")),
    session = Depends(deps.get_db_session),
) -> ApiResponse:
    """获取近30天每日订单金额趋势

    - 普通用户：汇总该用户所有账号的订单金额
    - 管理员：汇总所有用户的所有账号订单金额
    - 传 account_id 时只统计该账号
    - 排除已关闭/已取消的订单
    """
    owner_id, _ = resolve_owner_scope(current_user)
    trend_data = await DashboardStatsService(session).get_order_amount_trend(
        owner_id=owner_id,
        days=30,
        account_id=account_id,
    )

    return ApiResponse(success=True, message="获取订单金额趋势成功", data={"trend": trend_data})


