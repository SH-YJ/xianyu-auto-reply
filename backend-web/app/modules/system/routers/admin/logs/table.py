from __future__ import annotations

import re
from datetime import datetime
from decimal import Decimal, InvalidOperation
from pathlib import Path
from typing import Optional

from fastapi import APIRouter, Depends, HTTPException, Query, status
from fastapi.encoders import jsonable_encoder
from fastapi.responses import JSONResponse
from pydantic import BaseModel, Field
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.api import deps
from app.core.config import get_settings
from common.models.message_notification import MessageNotification
from common.models.notification_channel import NotificationChannel
from common.models.risk_control_log import XYRiskControlLog
from common.models.account_login_log import XYAccountLoginLog
from common.models.scheduled_redelivery_log import ScheduledRedeliveryLog
from common.models.scheduled_rate_log import ScheduledRateLog
from common.models.scheduled_polish_log import ScheduledPolishLog
from common.models.scheduled_red_flower_log import ScheduledRedFlowerLog
from common.models.scheduled_login_renew_log import ScheduledLoginRenewLog
from common.models.scheduled_close_notice_log import ScheduledCloseNoticeLog
from common.models.user import User, UserStatus
from common.models.user_setting import UserSetting
from common.models.rbac import Permission as RbacPermission
from common.models.rbac import Role, RolePermission, RoleStatus, UserRoleLink
from common.models.xy_account import XYAccount
from common.models.xy_catalog_item import XYCatalogItem
from common.models.xy_keyword_rule import XYKeywordRule
from common.models.xy_order import XYOrder
from common.models.agent_order import AgentOrder
from common.schemas.common import ApiResponse
from common.schemas.user import AdminUserCreate, AdminUserUpdate
from common.services.rbac.permissions import PERMISSION_DEFS
from common.services.rbac.service import bind_user_roles, get_user_roles
from app.modules.analytics.services.dashboard_stats import DashboardStatsService
from app.modules.publish.services.scheduled_batch_log import ScheduledBatchLogService
from app.modules.auth.services.user import UserService
from app.modules.payments.services.recharge import RechargeService
from common.services.orders.settlement_service import BALANCE_KEY

from common.utils.temporal.time_utils import get_beijing_now_naive, safe_isoformat
from common.utils.temporal.date_filters import date_filter_bounds

router = APIRouter(tags=["admin"])
settings = get_settings()

from ._shared import TABLE_MAP

@router.delete("/risk-control-logs", response_model=ApiResponse)
async def clear_risk_logs(
    cookie_id: str | None = None,
    processing_status: str | None = Query(default=None, description="可选：仅清空指定处理状态的日志，如 processing"),
    _: User = Depends(deps.require_role("ADMIN")),
    session: AsyncSession = Depends(deps.get_db_session),
) -> ApiResponse:
    """批量清空风控日志

    Args:
        cookie_id: 可选，指定账号ID则只清空该账号的日志，否则清空所有
        processing_status: 可选，指定处理状态（success/failed/processing/cancelled）则只清空该状态的日志
    """
    from sqlalchemy import delete

    # 状态白名单校验，防止误传导致清空范围不符合预期
    valid_statuses = {"success", "failed", "processing", "cancelled"}
    if processing_status and processing_status not in valid_statuses:
        return ApiResponse(success=False, message=f"无效的处理状态: {processing_status}")

    try:
        stmt = delete(XYRiskControlLog)
        if cookie_id:
            stmt = stmt.where(XYRiskControlLog.account_identifier == cookie_id)
        if processing_status:
            stmt = stmt.where(XYRiskControlLog.processing_status == processing_status)

        result = await session.execute(stmt)
        await session.commit()

        deleted_count = result.rowcount
        status_label = {"processing": "处理中", "success": "成功", "failed": "失败", "cancelled": "已取消"}.get(processing_status or "", "")
        scope = f"账号 {cookie_id} 的" if cookie_id else ""
        return ApiResponse(success=True, message=f"已清空{scope} {deleted_count} 条{status_label}风控日志")
    except Exception as e:
        await session.rollback()
        raise HTTPException(status_code=status.HTTP_500_INTERNAL_SERVER_ERROR, detail=f"清空风控日志失败: {str(e)}")


@router.delete("/account-login-logs", response_model=ApiResponse)
async def clear_account_login_logs(
    days: int | None = Query(default=None, ge=1, le=3650, description="保留最近多少天的日志；不传则清空全部"),
    cookie_id: str | None = Query(default=None, description="可选：仅清理指定账号的日志"),
    _: User = Depends(deps.require_role("ADMIN")),
    session: AsyncSession = Depends(deps.get_db_session),
) -> ApiResponse:
    """清理账号登录日志

    Args:
        days: 保留最近多少天的日志（如传 10 则只删除 10 天前的）；不传则清空全部
        cookie_id: 可选，指定账号ID则只清理该账号的日志，否则按全局范围清理
    """
    from datetime import timedelta
    from sqlalchemy import delete

    try:
        stmt = delete(XYAccountLoginLog)
        if days is not None:
            cutoff = get_beijing_now_naive() - timedelta(days=days)
            stmt = stmt.where(XYAccountLoginLog.created_at < cutoff)
        if cookie_id:
            stmt = stmt.where(XYAccountLoginLog.account_identifier == cookie_id)

        result = await session.execute(stmt)
        await session.commit()

        deleted_count = int(result.rowcount or 0)
        scope_label = f"账号 {cookie_id} 的" if cookie_id else ""
        if days is not None:
            return ApiResponse(success=True, message=f"已清理{scope_label} {days} 天前的 {deleted_count} 条账号登录日志")
        return ApiResponse(success=True, message=f"已清空{scope_label} {deleted_count} 条账号登录日志")
    except Exception as e:
        await session.rollback()
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail=f"清理账号登录日志失败: {str(e)}",
        )


@router.get("/data/{table_name}")
async def get_table_data(
    table_name: str,
    _: User = Depends(deps.require_role("ADMIN")),
    session: AsyncSession = Depends(deps.get_db_session),
) -> dict:
    normalized = table_name.lower()
    mapped_name = LEGACY_TABLE_ALIASES.get(normalized, normalized)
    table = TABLE_MAP.get(mapped_name)
    if table is None:
        return {"success": True, "data": [], "columns": [], "count": 0}

    stmt = select(table)
    result = await session.execute(stmt)
    rows = result.mappings().all()
    data = jsonable_encoder(rows)
    columns = [column.name for column in table.columns]
    return {"success": True, "data": data, "columns": columns, "count": len(data)}


@router.delete("/data/{table_name}")
async def clear_table_placeholder(
    table_name: str,
    _: User = Depends(deps.require_role("ADMIN")),
) -> JSONResponse:
    return JSONResponse(
        status_code=status.HTTP_501_NOT_IMPLEMENTED,
        content={"success": False, "message": f"尚未支持清空表 {table_name} 的接口"},
    )


@router.delete("/data/{table_name}/{record_id}")
async def delete_table_record_placeholder(
    table_name: str,
    record_id: str,
    _: User = Depends(deps.require_role("ADMIN")),
) -> JSONResponse:
    return JSONResponse(
        status_code=status.HTTP_501_NOT_IMPLEMENTED,
        content={"success": False, "message": f"尚未支持删除 {table_name} 记录 {record_id}"},
    )


