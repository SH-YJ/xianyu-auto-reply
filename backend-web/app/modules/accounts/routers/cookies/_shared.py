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


def _status_to_enabled(status: str | None) -> bool:
    if not status:
        return True
    normalized = status.strip().lower()
    return normalized not in {"inactive", "disabled", "suspended", "deleted"}


def _normalize_delivery_excluded_items(raw: object) -> list[str]:
    """归一化禁止发货排除商品列表，兼容 JSON 字段返回的 None / list / 字符串

    - None / 空 -> []
    - list[Any] -> 逐项 str().strip()，过滤空白
    - str -> 尝试按 JSON 解析（部分驱动可能返回字符串）
    其余非法类型一律返回 []。
    """
    if not raw:
        return []
    candidate = raw
    if isinstance(candidate, str):
        try:
            import json as _json
            candidate = _json.loads(candidate)
        except Exception:
            return []
    if not isinstance(candidate, list):
        return []
    result: list[str] = []
    for item in candidate:
        if item is None:
            continue
        text_item = str(item).strip()
        if text_item:
            result.append(text_item)
    return result


def _normalize_batch_account_ids(account_ids: list[str]) -> list[str]:
    return list(dict.fromkeys(account_id.strip() for account_id in account_ids if account_id and account_id.strip()))


async def _get_batch_account_map(
    current_user: User,
    account_ids: list[str],
    account_service: AccountService,
) -> tuple[list[str], dict[str, XYAccount]]:
    normalized_account_ids = _normalize_batch_account_ids(account_ids)
    owner_id, _ = resolve_owner_scope(current_user)
    accounts = await account_service.get_accounts_for_user(owner_id, normalized_account_ids)
    return normalized_account_ids, {account.account_id: account for account in accounts}


def _build_batch_operation_response(
    action_text: str,
    success_ids: list[str],
    failed_items: list[dict[str, str]],
) -> ApiResponse:
    success_count = len(success_ids)
    failed_count = len(failed_items)
    if failed_count > 0:
        return ApiResponse(
            success=False,
            message=f"批量{action_text}完成，成功 {success_count} 个，失败 {failed_count} 个",
            data={
                "success_count": success_count,
                "failed_count": failed_count,
                "success_ids": success_ids,
                "failed_items": failed_items,
            },
        )

    return ApiResponse(
        success=True,
        message=f"批量{action_text}成功，共处理 {success_count} 个账号",
        data={
            "success_count": success_count,
            "failed_count": failed_count,
            "success_ids": success_ids,
            "failed_items": failed_items,
        },
    )


async def _get_account_or_404(
    current_user: User,
    account_id: str,
    account_service: AccountService,
) -> XYAccount:
    """
    获取账号，如果不存在或无权限则抛出404
    
    权限规则：
    - 管理员可以访问所有账号
    - 普通用户只能访问自己的账号
    """
    from loguru import logger

    owner_id, is_admin = resolve_owner_scope(current_user)
    # 管理员可以访问所有账号
    if is_admin:
        logger.info(f"管理员 {current_user.username} 访问账号 {account_id}，owner_id=None")
    else:
        logger.info(f"普通用户 {current_user.username} (ID:{current_user.id}) 访问账号 {account_id}，owner_id={owner_id}")
    
    account = await account_service.get_account_for_user(owner_id, account_id)
    if not account:
        logger.warning(f"账号 {account_id} 不存在或用户 {current_user.username} 无权限访问")
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="账号不存在或无权限访问")
    
    logger.info(f"成功获取账号 {account_id}，所有者ID: {account.owner_id}")
    return account


async def _update_account_status_and_task(
    account: XYAccount,
    enabled: bool,
    account_service: AccountService,
) -> tuple[bool, str | None]:
    current_enabled = _status_to_enabled(account.status)
    if current_enabled == enabled:
        return True, None

    from app.core.websocket_client import websocket_client

    original_disable_reason = account.disable_reason
    await account_service.update_status(
        account, enabled, disable_reason="手动禁用" if not enabled else None
    )

    if enabled:
        task_result = await websocket_client.start_account(account.account_id, account.cookie or "", account.owner_id)
    else:
        task_result = await websocket_client.stop_account(account.account_id)

    task_success = True
    task_message = None
    if isinstance(task_result, dict):
        task_success = bool(task_result.get("success", True))
        task_message = task_result.get("message")

    if not task_success:
        await account_service.update_status(account, current_enabled, original_disable_reason)
        return False, task_message or ("账号任务启动失败" if enabled else "账号任务停止失败")

    return True, None


