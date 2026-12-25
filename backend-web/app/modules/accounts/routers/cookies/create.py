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

from ._shared import _get_account_or_404, _update_account_status_and_task

@router.get("/delivery-block-rules/available", response_model=ApiResponse)
async def get_available_delivery_block_rules(
    current_user: User = Depends(deps.require_permission("accounts", op="auto")),
) -> ApiResponse:
    """获取所有可用的禁止发货规则类型（前端展示用）"""
    from common.services.orders.delivery_block_rule_meta import get_all_rule_metadata
    metadata = get_all_rule_metadata()
    return ApiResponse(success=True, message="获取成功", data=metadata)


@router.post("", response_model=ApiResponse)
async def create_account(
    payload: AccountCreate,
    current_user: User = Depends(deps.require_permission("accounts", op="auto")),
    account_service: AccountService = Depends(deps.get_account_service),
) -> ApiResponse:
    try:
        account = await account_service.create_account(current_user.id, payload.id, payload.value)
        
        # 启动WebSocket任务（通过HTTP调用WebSocket服务）
        from app.core.websocket_client import websocket_client
        task_result = await websocket_client.start_account(account.account_id, account.cookie or "", account.owner_id)
        if isinstance(task_result, dict) and not task_result.get("success", True):
            return ApiResponse(success=False, message=task_result.get("message") or "账号已添加，但启动任务失败")
        
    except ValueError as exc:
        return ApiResponse(success=False, message=str(exc))
    except Exception as exc:
        return ApiResponse(success=False, message=f"添加账号失败: {str(exc)}")
    return ApiResponse(success=True, message="账号已添加")


@router.put("/{account_id}", response_model=ApiResponse)
async def update_account_cookie(
    account_id: str,
    payload: AccountCookieUpdate,
    current_user: User = Depends(deps.require_permission("accounts", op="auto")),
    account_service: AccountService = Depends(deps.get_account_service),
) -> ApiResponse:
    account = await _get_account_or_404(current_user, account_id, account_service)
    await account_service.update_cookie(account, payload.value)
    
    # 更新Cookie并重启WebSocket任务（通过HTTP调用WebSocket服务）
    from app.core.websocket_client import websocket_client
    await websocket_client.restart_account(account_id)
    
    return ApiResponse(success=True, message="Cookie 已更新")


@router.put("/{account_id}/status", response_model=ApiResponse)
async def update_account_status(
    account_id: str,
    payload: AccountStatusUpdate,
    current_user: User = Depends(deps.require_permission("accounts", op="auto")),
    account_service: AccountService = Depends(deps.get_account_service),
) -> ApiResponse:
    account = await _get_account_or_404(current_user, account_id, account_service)
    success, error_message = await _update_account_status_and_task(account, payload.enabled, account_service)
    if not success:
        return ApiResponse(success=False, message=error_message or "账号状态更新失败")
    return ApiResponse(success=True, message="账号状态已更新")


