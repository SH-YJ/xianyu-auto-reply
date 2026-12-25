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

from ._shared import _get_account_or_404

@router.put("/{account_id}/remark", response_model=ApiResponse)
async def update_account_remark(
    account_id: str,
    payload: AccountRemarkUpdate,
    current_user: User = Depends(deps.require_permission("accounts", op="auto")),
    account_service: AccountService = Depends(deps.get_account_service),
) -> ApiResponse:
    account = await _get_account_or_404(current_user, account_id, account_service)
    await account_service.update_remark(account, payload.remark)
    return ApiResponse(success=True, message="备注已更新")


@router.put("/{account_id}/pause-duration", response_model=ApiResponse)
async def update_account_pause_duration(
    account_id: str,
    payload: AccountPauseDurationUpdate,
    current_user: User = Depends(deps.require_permission("accounts", op="auto")),
    account_service: AccountService = Depends(deps.get_account_service),
) -> ApiResponse:
    account = await _get_account_or_404(current_user, account_id, account_service)
    await account_service.update_pause_duration(account, payload.pause_duration)
    return ApiResponse(success=True, message="暂停时长已更新")


@router.put("/{account_id}/message-expire-time", response_model=ApiResponse)
async def update_account_message_expire_time(
    account_id: str,
    payload: AccountMessageExpireTimeUpdate,
    current_user: User = Depends(deps.require_permission("accounts", op="auto")),
    account_service: AccountService = Depends(deps.get_account_service),
) -> ApiResponse:
    """更新相同消息等待时间"""
    account = await _get_account_or_404(current_user, account_id, account_service)
    await account_service.update_message_expire_time(account, payload.message_expire_time)
    return ApiResponse(success=True, message="相同消息等待时间已更新")


@router.put("/{account_id}/reply-delay", response_model=ApiResponse)
async def update_account_reply_delay(
    account_id: str,
    payload: AccountReplyDelayUpdate,
    current_user: User = Depends(deps.require_permission("accounts", op="auto")),
    account_service: AccountService = Depends(deps.get_account_service),
) -> ApiResponse:
    """更新自动回复延迟时间"""
    account = await _get_account_or_404(current_user, account_id, account_service)
    await account_service.update_reply_delay(
        account,
        payload.reply_delay_seconds,
        payload.reply_segment_interval_ms,
    )
    return ApiResponse(success=True, message="自动回复延迟时间已更新")


@router.put("/{account_id}/login-info", response_model=ApiResponse)
async def update_account_login_info(
    account_id: str,
    payload: AccountLoginInfoUpdate,
    current_user: User = Depends(deps.require_permission("accounts", op="auto")),
    account_service: AccountService = Depends(deps.get_account_service),
) -> ApiResponse:
    """更新账号登录信息（用户名、密码、是否显示浏览器）"""
    account = await _get_account_or_404(current_user, account_id, account_service)
    await account_service.update_login_info(
        account,
        username=payload.username,
        login_password=payload.login_password,
        show_browser=payload.show_browser,
    )
    return ApiResponse(success=True, message="登录信息已更新")


@router.put("/{account_id}/scheduled-redelivery", response_model=ApiResponse)
async def update_account_scheduled_redelivery(
    account_id: str,
    payload: AccountScheduledRedeliveryUpdate,
    current_user: User = Depends(deps.require_permission("accounts", op="auto")),
    account_service: AccountService = Depends(deps.get_account_service),
) -> ApiResponse:
    """更新定时补发货开关"""
    account = await _get_account_or_404(current_user, account_id, account_service)
    await account_service.update_scheduled_redelivery(account, payload.scheduled_redelivery)
    return ApiResponse(success=True, message="定时补发货设置已更新")


@router.put("/{account_id}/remind-confirm", response_model=ApiResponse)
async def update_account_remind_confirm(
    account_id: str,
    payload: AccountRemindConfirmUpdate,
    current_user: User = Depends(deps.require_permission("accounts", op="auto")),
    account_service: AccountService = Depends(deps.get_account_service),
) -> ApiResponse:
    """更新提醒收货开关（每天21点提醒当日已发货订单的买家确认收货）"""
    account = await _get_account_or_404(current_user, account_id, account_service)
    await account_service.update_remind_confirm(account, payload.remind_confirm)
    return ApiResponse(success=True, message="提醒收货设置已更新")


@router.put("/{account_id}/scheduled-rate", response_model=ApiResponse)
async def update_account_scheduled_rate(
    account_id: str,
    payload: AccountScheduledRateUpdate,
    current_user: User = Depends(deps.require_permission("accounts", op="auto")),
    account_service: AccountService = Depends(deps.get_account_service),
) -> ApiResponse:
    """更新定时补评价开关"""
    account = await _get_account_or_404(current_user, account_id, account_service)
    await account_service.update_scheduled_rate(account, payload.scheduled_rate)
    return ApiResponse(success=True, message="定时补评价设置已更新")


@router.put("/{account_id}/auto-polish", response_model=ApiResponse)
async def update_account_auto_polish(
    account_id: str,
    payload: AccountAutoPolishUpdate,
    current_user: User = Depends(deps.require_permission("accounts", op="auto")),
    account_service: AccountService = Depends(deps.get_account_service),
) -> ApiResponse:
    """更新商品自动擦亮开关"""
    account = await _get_account_or_404(current_user, account_id, account_service)
    await account_service.update_auto_polish(account, payload.auto_polish)
    return ApiResponse(success=True, message="商品自动擦亮设置已更新")


@router.put("/{account_id}/auto-red-flower", response_model=ApiResponse)
async def update_account_auto_red_flower(
    account_id: str,
    payload: AccountAutoRedFlowerUpdate,
    current_user: User = Depends(deps.require_permission("accounts", op="auto")),
    account_service: AccountService = Depends(deps.get_account_service),
) -> ApiResponse:
    """更新自动求小红花开关"""
    account = await _get_account_or_404(current_user, account_id, account_service)
    await account_service.update_auto_red_flower(account, payload.auto_red_flower)
    return ApiResponse(success=True, message="自动求小红花设置已更新")


@router.put("/{account_id}/ai-reply-block-ordered-users", response_model=ApiResponse)
async def update_account_ai_reply_block_ordered_users(
    account_id: str,
    payload: AccountAiReplyBlockOrderedUsersUpdate,
    current_user: User = Depends(deps.require_permission("accounts", op="auto")),
    account_service: AccountService = Depends(deps.get_account_service),
) -> ApiResponse:
    """更新已下单用户禁止AI回复开关"""
    account = await _get_account_or_404(current_user, account_id, account_service)
    await account_service.update_ai_reply_block_ordered_users(account, payload.ai_reply_block_ordered_users)
    return ApiResponse(success=True, message="已下单用户禁止AI回复设置已更新")


@router.put("/{account_id}/delivery-disabled", response_model=ApiResponse)
async def update_account_delivery_disabled(
    account_id: str,
    payload: AccountDeliveryDisabledUpdate,
    current_user: User = Depends(deps.require_permission("accounts", op="auto")),
    account_service: AccountService = Depends(deps.get_account_service),
) -> ApiResponse:
    """更新禁止发货设置（旧接口，保留向后兼容）

    内部会将旧格式转换为规则引擎格式写入 xy_delivery_block_rules 表。
    """
    account = await _get_account_or_404(current_user, account_id, account_service)
    await account_service.update_delivery_disabled(
        account,
        delivery_disabled=payload.delivery_disabled,
        delivery_disabled_reason=payload.delivery_disabled_reason,
        auto_close_order=payload.auto_close_order,
        delivery_only_card_after_close=payload.delivery_only_card_after_close,
        excluded_item_ids=payload.excluded_item_ids or [],
    )
    return ApiResponse(success=True, message="禁止发货设置已更新")


@router.get("/{account_id}/delivery-block-rules", response_model=ApiResponse)
async def get_delivery_block_rules(
    account_id: str,
    current_user: User = Depends(deps.require_permission("accounts", op="auto")),
    account_service: AccountService = Depends(deps.get_account_service),
) -> ApiResponse:
    """获取账号的禁止发货规则列表"""
    account = await _get_account_or_404(current_user, account_id, account_service)
    rules = await account_service.get_delivery_block_rules(account.account_id)
    return ApiResponse(success=True, message="获取成功", data=rules)


@router.put("/{account_id}/delivery-block-rules", response_model=ApiResponse)
async def update_delivery_block_rules(
    account_id: str,
    payload: DeliveryBlockRulesUpdate,
    current_user: User = Depends(deps.require_permission("accounts", op="auto")),
    account_service: AccountService = Depends(deps.get_account_service),
) -> ApiResponse:
    """批量更新账号的禁止发货规则配置"""
    account = await _get_account_or_404(current_user, account_id, account_service)
    await account_service.update_delivery_block_rules(account.account_id, payload.rules)
    return ApiResponse(success=True, message="禁止发货规则已更新")


@router.delete("/{account_id}", response_model=ApiResponse)
async def delete_account(
    account_id: str,
    current_user: User = Depends(deps.require_permission("accounts", op="auto")),
    account_service: AccountService = Depends(deps.get_account_service),
) -> ApiResponse:
    account = await _get_account_or_404(current_user, account_id, account_service)
    
    # 先停止WebSocket任务（通过HTTP调用WebSocket服务）
    from app.core.websocket_client import websocket_client
    await websocket_client.stop_account(account_id)
    
    await account_service.delete_account(account)
    return ApiResponse(success=True, message="账号已删除")


