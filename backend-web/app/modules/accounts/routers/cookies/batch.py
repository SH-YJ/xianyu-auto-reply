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

from ._shared import _build_batch_operation_response, _get_batch_account_map, _update_account_status_and_task

@router.put("/status/batch", response_model=ApiResponse)
async def update_accounts_status_batch(
    payload: AccountBatchStatusUpdate,
    current_user: User = Depends(deps.require_permission("accounts", op="auto")),
    account_service: AccountService = Depends(deps.get_account_service),
) -> ApiResponse:
    account_ids, account_map = await _get_batch_account_map(current_user, payload.account_ids, account_service)
    if not account_ids:
        return ApiResponse(
            success=False,
            message="请选择至少一个账号",
            data={
                "success_count": 0,
                "failed_count": 0,
                "success_ids": [],
                "failed_items": [],
            },
        )

    success_ids: list[str] = []
    failed_items: list[dict[str, str]] = []

    for account_id in account_ids:
        account = account_map.get(account_id)
        if not account:
            failed_items.append({"account_id": account_id, "message": "账号不存在或无权限访问"})
            continue

        success, error_message = await _update_account_status_and_task(account, payload.enabled, account_service)
        if success:
            success_ids.append(account_id)
        else:
            failed_items.append({"account_id": account_id, "message": error_message or "账号状态更新失败"})

    return _build_batch_operation_response("启动" if payload.enabled else "禁用", success_ids, failed_items)


@router.put("/close-notice/batch", response_model=ApiResponse)
async def close_accounts_notice_batch(
    payload: AccountBatchIdsUpdate,
    current_user: User = Depends(deps.require_permission("accounts", op="auto")),
    account_service: AccountService = Depends(deps.get_account_service),
) -> ApiResponse:
    account_ids, account_map = await _get_batch_account_map(current_user, payload.account_ids, account_service)
    if not account_ids:
        return ApiResponse(
            success=False,
            message="请选择至少一个账号",
            data={
                "success_count": 0,
                "failed_count": 0,
                "success_ids": [],
                "failed_items": [],
            },
        )

    success_ids: list[str] = []
    failed_items: list[dict[str, str]] = []

    for account_id in account_ids:
        account = account_map.get(account_id)
        if not account:
            failed_items.append({"account_id": account_id, "message": "账号不存在或无权限访问"})
            continue

        success, error_message = await close_account_notice(account.account_id, account.cookie or "", "账号管理关闭通知")
        if success:
            success_ids.append(account_id)
        else:
            failed_items.append({"account_id": account_id, "message": error_message or "关闭通知失败"})

    return _build_batch_operation_response("关闭通知", success_ids, failed_items)


@router.put("/clear-token-cache/batch", response_model=ApiResponse)
async def clear_token_cache_batch(
    payload: AccountBatchIdsUpdate,
    current_user: User = Depends(deps.require_permission("accounts", op="auto")),
    account_service: AccountService = Depends(deps.get_account_service),
    session=Depends(deps.get_db_session),
) -> ApiResponse:
    """批量清除账号Token缓存并自动禁用再启用（重启）

    流程：
    1. 根据账号unb删除xy_token_cache中对应缓存记录
    2. 禁用账号（停止websocket任务）
    3. 重新启用账号（重新获取token并启动websocket任务）
    """
    import asyncio as _asyncio
    from loguru import logger as _logger

    account_ids, account_map = await _get_batch_account_map(current_user, payload.account_ids, account_service)
    if not account_ids:
        return ApiResponse(
            success=False,
            message="请选择至少一个账号",
            data={"success_count": 0, "failed_count": 0, "success_ids": [], "failed_items": []},
        )

    success_ids: list[str] = []
    failed_items: list[dict[str, str]] = []

    for account_id in account_ids:
        account = account_map.get(account_id)
        if not account:
            failed_items.append({"account_id": account_id, "message": "账号不存在或无权限访问"})
            continue

        unb = account.unb or ""
        if not unb:
            # unb 字段为空时，尝试从 cookie 中解析
            try:
                from common.utils.xianyu.xianyu_utils import trans_cookies
                cookie_dict = trans_cookies(account.cookie or "")
                unb = cookie_dict.get("unb", "")
            except Exception:
                pass
        if not unb:
            failed_items.append({"account_id": account_id, "message": "账号缺少unb信息，无法清除缓存"})
            continue

        try:
            # 1. 删除Token缓存（WebSocket侧 user_id=unb，聊天侧 user_id=chat_unb）
            invalidation_messages: list[str] = []
            for token_user_id in (unb, f"chat_{unb}"):
                invalidation = await delete_token_cache(
                    token_user_id=token_user_id,
                )
                if not invalidation.success:
                    raise RuntimeError(invalidation.message)
                invalidation_messages.append(invalidation.message)
            _logger.info(
                f"[Token缓存失效] 账号 {account_id} 的Token缓存已标记失效 "
                f"(unb={unb}, 结果={'；'.join(invalidation_messages)})"
            )

            # 2. 禁用账号
            disable_ok, disable_err = await _update_account_status_and_task(account, False, account_service)
            if not disable_ok:
                failed_items.append({"account_id": account_id, "message": f"禁用失败: {disable_err}"})
                continue

            # 短暂等待确保websocket任务完全停止
            await _asyncio.sleep(1)

            # 3. 重新启用账号
            enable_ok, enable_err = await _update_account_status_and_task(account, True, account_service)
            if not enable_ok:
                failed_items.append({"account_id": account_id, "message": f"重新启用失败: {enable_err}"})
                continue

            success_ids.append(account_id)
        except Exception as exc:
            _logger.error(f"[清除Token缓存] 账号 {account_id} 处理异常: {exc}")
            failed_items.append({"account_id": account_id, "message": f"处理异常: {str(exc)}"})

    return _build_batch_operation_response("清除Token缓存并重启", success_ids, failed_items)


