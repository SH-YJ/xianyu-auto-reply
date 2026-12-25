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

from ._shared import _normalize_delivery_excluded_items, _status_to_enabled

@router.get("", response_model=list[str])
async def list_cookies(
    current_user: User = Depends(deps.require_permission("accounts", op="auto")),
    account_service: AccountService = Depends(deps.get_account_service),
) -> list[str]:
    """Return the legacy list of cookie/account ids for the current user.
    管理员返回所有账号，普通用户返回自己的账号。
    """
    owner_id, _ = resolve_owner_scope(current_user)
    return await account_service.list_account_ids(owner_id)



@router.get("/options", response_model=list[AccountOption])
async def list_cookie_options(
    current_user: User = Depends(deps.require_permission("accounts", op="auto")),
    account_service: AccountService = Depends(deps.get_account_service),
) -> list[AccountOption]:
    """返回账号下拉选项，避免非账号管理页面查询完整详情。"""
    owner_id, _ = resolve_owner_scope(current_user)
    options = await account_service.list_account_options(owner_id)
    return [AccountOption(**item) for item in options]


@router.get("/details", response_model=list[AccountDetail])
async def list_cookie_details(
    current_user: User = Depends(deps.require_permission("accounts", op="auto")),
    account_service: AccountService = Depends(deps.get_account_service),
    session = Depends(deps.get_db_session),
) -> list[AccountDetail]:
    """Return legacy-compatible cookie details payload.
    管理员返回所有账号，普通用户返回自己的账号。
    """
    from sqlalchemy import text
    owner_id, _ = resolve_owner_scope(current_user)
    accounts = await account_service.list_accounts(owner_id)
    
    # 获取所有账号的消息过滤规则数量
    account_ids = [acc.account_id for acc in accounts]
    filter_counts = {}
    if account_ids:
        placeholders = ", ".join([f":acc_{i}" for i in range(len(account_ids))])
        params = {f"acc_{i}": acc_id for i, acc_id in enumerate(account_ids)}
        sql = text(f"""
            SELECT account_id, COUNT(*) as count 
            FROM xy_message_filters 
            WHERE account_id IN ({placeholders})
            GROUP BY account_id
        """)
        result = await session.execute(sql, params)
        for row in result.fetchall():
            filter_counts[row.account_id] = row.count
    
    details: list[AccountDetail] = []
    for account in accounts:
        details.append(
            AccountDetail(
                pk=account.id,  # 数据库主键
                id=account.account_id,
                value=mask_secret(account.cookie) or "",
                enabled=_status_to_enabled(account.status),
                scheduled_redelivery=bool(account.scheduled_redelivery),
                scheduled_rate=bool(account.scheduled_rate),
                remind_confirm=bool(account.remind_confirm),
                auto_polish=bool(account.auto_polish),
                auto_red_flower=bool(account.auto_red_flower),
                ai_reply_block_ordered_users=bool(account.ai_reply_block_ordered_users),
                delivery_disabled=bool(account.delivery_disabled),
                delivery_disabled_reason=account.delivery_disabled_reason or "",
                auto_close_order=bool(account.auto_close_order),
                delivery_only_card_after_close=bool(account.delivery_only_card_after_close),
                delivery_disabled_excluded_item_ids=_normalize_delivery_excluded_items(
                    account.delivery_disabled_excluded_items
                ),
                remark=account.remark or "",
                pause_duration=account.pause_duration if account.pause_duration is not None else 10,
                message_expire_time=account.message_expire_time if account.message_expire_time is not None else 3600,
                reply_delay_seconds=account.reply_delay_seconds if account.reply_delay_seconds is not None else 0,
                reply_segment_interval_ms=(
                    account.reply_segment_interval_ms
                    if account.reply_segment_interval_ms is not None
                    else 500
                ),
                username=account.username or "",
                login_password=mask_secret(account.login_password) or "",
                show_browser=bool(account.show_browser),
                disable_reason=account.disable_reason or "",
                filter_count=filter_counts.get(account.account_id, 0),
                account_type=account.account_type or "",
                account_type_detected_at=safe_isoformat(account.account_type_detected_at),
            )
        )
    return details


@router.get("/details/paginated")
async def list_cookie_details_paginated(
    page: int = Query(default=1, ge=1, description="页码"),
    page_size: int = Query(default=20, ge=1, le=100, description="每页数量"),
    status: str | None = Query(default=None, description="状态筛选：active/inactive"),
    ai_reply: bool | None = Query(default=None, description="AI回复开关筛选"),
    scheduled_redelivery: bool | None = Query(default=None, description="定时补发货筛选"),
    scheduled_rate: bool | None = Query(default=None, description="定时补评价筛选"),
    auto_polish: bool | None = Query(default=None, description="商品擦亮筛选"),
    has_password: bool | None = Query(default=None, description="是否配置密码筛选"),
    online: bool | None = Query(default=None, description="在线状态筛选：true=在线/false=离线"),
    disable_reason: str | None = Query(default=None, max_length=255, description="禁用原因模糊搜索关键词"),
    account_id: str | None = Query(default=None, max_length=255, description="账号ID模糊搜索关键词"),
    owner_username: str | None = Query(default=None, max_length=255, description="所属用户名模糊搜索关键词（管理员按账号归属用户筛选）"),
    current_user: User = Depends(deps.require_permission("accounts", op="auto")),
    account_service: AccountService = Depends(deps.get_account_service),
    session = Depends(deps.get_db_session),
):
    """获取账号详情列表（分页），支持多条件筛选
    
    管理员返回所有账号，普通用户返回自己的账号。
    
    筛选条件：
    - status: 状态（active=启用, inactive=禁用）
    - ai_reply: AI回复开关（true/false）
    - scheduled_redelivery: 定时补发货（true/false）
    - scheduled_rate: 定时补评价（true/false）
    - auto_polish: 商品擦亮（true/false）
    - has_password: 是否配置密码（true/false）
    - disable_reason: 禁用原因关键词（LIKE 模糊搜索）
    - account_id: 账号ID关键词（LIKE 模糊搜索）
    """
    owner_id, _ = resolve_owner_scope(current_user)

    # 在线状态：口径与仪表盘“在线账号”一致（websocket 真实连接的账号集合）。
    # 同时用于：①在线/离线筛选条件；②列表每行的 online 字段展示。失败时按空集合处理。
    online_ids: frozenset[str] = frozenset()
    try:
        online_ids = await DashboardStatsService(session).get_online_account_ids()
    except Exception:
        online_ids = frozenset()

    accounts, total = await account_service.list_accounts_paginated(
        owner_id=owner_id,
        page=page,
        page_size=page_size,
        status=status,
        ai_reply=ai_reply,
        scheduled_redelivery=scheduled_redelivery,
        scheduled_rate=scheduled_rate,
        auto_polish=auto_polish,
        has_password=has_password,
        disable_reason=disable_reason,
        account_id=account_id,
        online=online,
        online_account_ids=list(online_ids),
        owner_username=owner_username,
    )
    
    # 获取所有账号的消息过滤规则数量
    account_ids = [acc.account_id for acc in accounts]
    account_pks = [acc.id for acc in accounts]
    filter_counts = {}
    keyword_counts = {}
    today_reply_counts = {}
    # 批量查询账号所属用户名（管理员查看全量时需展示账号属于哪个用户）
    owner_username_map: dict[int, str] = {}
    owner_ids = list({acc.owner_id for acc in accounts if acc.owner_id is not None})
    if owner_ids:
        user_result = await session.execute(
            select(User.id, User.username).where(User.id.in_(owner_ids))
        )
        owner_username_map = {row.id: row.username for row in user_result.all()}
    if account_ids:
        placeholders = ", ".join([f":acc_{i}" for i in range(len(account_ids))])
        params = {f"acc_{i}": acc_id for i, acc_id in enumerate(account_ids)}
        sql = text(f"""
            SELECT account_id, COUNT(*) as count 
            FROM xy_message_filters 
            WHERE account_id IN ({placeholders})
            GROUP BY account_id
        """)
        result = await session.execute(sql, params)
        for row in result.fetchall():
            filter_counts[row.account_id] = row.count

    if account_pks:
        pk_placeholders = ", ".join([f":pk_{i}" for i in range(len(account_pks))])
        pk_params = {f"pk_{i}": acc_pk for i, acc_pk in enumerate(account_pks)}

        keyword_sql = text(f"""
            SELECT account_id, COUNT(*) as count
            FROM xy_keyword_rules
            WHERE account_id IN ({pk_placeholders}) AND is_active = 1
            GROUP BY account_id
        """)
        keyword_result = await session.execute(keyword_sql, pk_params)
        for row in keyword_result.fetchall():
            keyword_counts[row.account_id] = row.count

    if account_ids:
        today_reply_counts = await AutoReplyStatsService(session).get_today_success_reply_counts_by_account(account_ids)

    details = []
    for account in accounts:
        ai_settings = (account.metadata_json or {}).get("ai_reply_settings") or {}
        details.append({
            "pk": account.id,  # 数据库主键
            "id": account.account_id,
            "value": mask_secret(account.cookie) or "",
            "enabled": _status_to_enabled(account.status),
            "online": account.account_id in online_ids,
            "scheduled_redelivery": bool(account.scheduled_redelivery),
            "scheduled_rate": bool(account.scheduled_rate),
            "remind_confirm": bool(account.remind_confirm),
            "auto_polish": bool(account.auto_polish),
            "auto_red_flower": bool(account.auto_red_flower),
            "ai_reply_block_ordered_users": bool(account.ai_reply_block_ordered_users),
            "agree_deliver_enabled": bool(account.agree_deliver_enabled),
            "delivery_disabled": bool(account.delivery_disabled),
            "delivery_disabled_reason": account.delivery_disabled_reason or "",
            "auto_close_order": bool(account.auto_close_order),
            "delivery_only_card_after_close": bool(account.delivery_only_card_after_close),
            "delivery_disabled_excluded_item_ids": _normalize_delivery_excluded_items(
                account.delivery_disabled_excluded_items
            ),
            "remark": account.remark or "",
            "pause_duration": account.pause_duration if account.pause_duration is not None else 10,
            "message_expire_time": account.message_expire_time if account.message_expire_time is not None else 3600,
            "reply_delay_seconds": account.reply_delay_seconds if account.reply_delay_seconds is not None else 0,
            "reply_segment_interval_ms": (
                account.reply_segment_interval_ms
                if account.reply_segment_interval_ms is not None
                else 500
            ),
            "username": account.username or "",
            "login_password": mask_secret(account.login_password) or "",
            "show_browser": bool(account.show_browser),
            "disable_reason": account.disable_reason or "",
            "filter_count": filter_counts.get(account.account_id, 0),
            "account_type": account.account_type or "",
            "account_type_detected_at": safe_isoformat(account.account_type_detected_at),
            "today_reply_count": today_reply_counts.get(account.account_id, 0),
            "keyword_count": keyword_counts.get(account.id, 0),
            "ai_enabled": read_ai_enabled(ai_settings),
            "owner_id": account.owner_id,
            "owner_username": owner_username_map.get(account.owner_id, ""),
            "created_at": safe_isoformat(account.created_at),
            "updated_at": safe_isoformat(account.updated_at),
        })
    
    return {
        "success": True,
        "data": details,
        "total": total,
        "page": page,
        "page_size": page_size,
        "total_pages": (total + page_size - 1) // page_size if total > 0 else 0,
    }


