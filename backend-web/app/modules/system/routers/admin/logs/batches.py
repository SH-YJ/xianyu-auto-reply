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


@router.get("/redelivery-batches")
async def list_redelivery_batches(
    start_date: str | None = Query(default=None, description="开始日期，格式：YYYY-MM-DD"),
    end_date: str | None = Query(default=None, description="结束日期，格式：YYYY-MM-DD"),
    page: int = Query(default=1, ge=1, description="页码"),
    page_size: int = Query(default=20, ge=1, le=100, description="每页数量"),
    _: User = Depends(deps.require_role("ADMIN")),
    session: AsyncSession = Depends(deps.get_db_session),
) -> dict:
    """获取定时补发货执行批次列表（管理员专用）"""
    try:
        date_filter_bounds(start_date, end_date)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc

    service = ScheduledBatchLogService(session)
    batches, total = await service.list_redelivery_batches(
        start_date=start_date,
        end_date=end_date,
        page=page,
        page_size=page_size,
    )

    return {
        "success": True,
        "data": batches,
        "total": total,
        "page": page,
        "page_size": page_size,
        "total_pages": (total + page_size - 1) // page_size if total > 0 else 0,
    }


@router.get("/redelivery-batches/{batch_id}")
async def get_redelivery_batch_detail(
    batch_id: str,
    _: User = Depends(deps.require_role("ADMIN")),
    session: AsyncSession = Depends(deps.get_db_session),
) -> dict:
    """获取定时补发货执行批次详情（管理员专用）"""
    service = ScheduledBatchLogService(session)
    data = await service.get_redelivery_batch_detail(batch_id)
    if data is None:
        return {"success": False, "message": "批次不存在", "data": None}

    return {
        "success": True,
        "data": data,
    }


# ==================== 定时补评价日志接口 ====================

@router.get("/rate-batches")
async def list_rate_batches(
    start_date: str | None = Query(default=None, description="开始日期，格式：YYYY-MM-DD"),
    end_date: str | None = Query(default=None, description="结束日期，格式：YYYY-MM-DD"),
    page: int = Query(default=1, ge=1, description="页码"),
    page_size: int = Query(default=20, ge=1, le=100, description="每页数量"),
    _: User = Depends(deps.require_role("ADMIN")),
    session: AsyncSession = Depends(deps.get_db_session),
) -> dict:
    """获取定时补评价执行批次列表（管理员专用）"""
    try:
        date_filter_bounds(start_date, end_date)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc

    service = ScheduledBatchLogService(session)
    batches, total = await service.list_rate_batches(
        start_date=start_date,
        end_date=end_date,
        page=page,
        page_size=page_size,
    )

    return {
        "success": True,
        "data": batches,
        "total": total,
        "page": page,
        "page_size": page_size,
        "total_pages": (total + page_size - 1) // page_size if total > 0 else 0,
    }


@router.get("/rate-batches/{batch_id}")
async def get_rate_batch_detail(
    batch_id: str,
    _: User = Depends(deps.require_role("ADMIN")),
    session: AsyncSession = Depends(deps.get_db_session),
) -> dict:
    """获取定时补评价执行批次详情（管理员专用）"""
    service = ScheduledBatchLogService(session)
    data = await service.get_rate_batch_detail(batch_id)
    if data is None:
        return {"success": False, "message": "批次不存在", "data": None}

    return {
        "success": True,
        "data": data,
    }



# ==================== 定时擦亮日志接口 ====================

@router.get("/polish-batches")
async def list_polish_batches(
    start_date: str | None = Query(default=None, description="开始日期，格式：YYYY-MM-DD"),
    end_date: str | None = Query(default=None, description="结束日期，格式：YYYY-MM-DD"),
    page: int = Query(default=1, ge=1, description="页码"),
    page_size: int = Query(default=20, ge=1, le=100, description="每页数量"),
    _: User = Depends(deps.require_role("ADMIN")),
    session: AsyncSession = Depends(deps.get_db_session),
) -> dict:
    """获取定时擦亮执行批次列表（管理员专用）"""
    try:
        date_filter_bounds(start_date, end_date)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc

    service = ScheduledBatchLogService(session)
    batches, total = await service.list_polish_batches(
        start_date=start_date,
        end_date=end_date,
        page=page,
        page_size=page_size,
    )

    return {
        "success": True,
        "data": batches,
        "total": total,
        "page": page,
        "page_size": page_size,
        "total_pages": (total + page_size - 1) // page_size if total > 0 else 0,
    }


@router.get("/polish-batches/{batch_id}")
async def get_polish_batch_detail(
    batch_id: str,
    _: User = Depends(deps.require_role("ADMIN")),
    session: AsyncSession = Depends(deps.get_db_session),
) -> dict:
    """获取定时擦亮执行批次详情（管理员专用）"""
    service = ScheduledBatchLogService(session)
    data = await service.get_polish_batch_detail(batch_id)
    if data is None:
        return {"success": False, "message": "批次不存在", "data": None}

    return {
        "success": True,
        "data": data,
    }


# ==================== 清空日志接口 ====================

@router.delete("/redelivery-logs/clear", response_model=ApiResponse)
async def clear_redelivery_logs(
    _: User = Depends(deps.require_role("ADMIN")),
    session: AsyncSession = Depends(deps.get_db_session),
) -> ApiResponse:
    """清空定时补发货日志（只清空10天前的数据）"""
    from datetime import datetime, timedelta
    from sqlalchemy import delete
    from loguru import logger
    
    try:
        # 计算10天前的时间
        ten_days_ago = get_beijing_now_naive() - timedelta(days=10)
        
        # 删除10天前的日志
        stmt = delete(ScheduledRedeliveryLog).where(
            ScheduledRedeliveryLog.created_at < ten_days_ago
        )
        
        result = await session.execute(stmt)
        await session.commit()
        
        deleted_count = result.rowcount
        logger.info(f"[定时补发货日志] 已清空 {deleted_count} 条10天前的日志")
        
        return ApiResponse(
            success=True,
            message=f"已清空 {deleted_count} 条10天前的补发货日志"
        )
    except Exception as e:
        await session.rollback()
        logger.error(f"[定时补发货日志] 清空日志失败: {e}")
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail=f"清空补发货日志失败: {str(e)}"
        )


@router.delete("/rate-logs/clear", response_model=ApiResponse)
async def clear_rate_logs(
    _: User = Depends(deps.require_role("ADMIN")),
    session: AsyncSession = Depends(deps.get_db_session),
) -> ApiResponse:
    """清空定时补评价日志（只清空10天前的数据）"""
    from datetime import datetime, timedelta
    from sqlalchemy import delete
    from loguru import logger
    
    try:
        # 计算10天前的时间
        ten_days_ago = get_beijing_now_naive() - timedelta(days=10)
        
        # 删除10天前的日志
        stmt = delete(ScheduledRateLog).where(
            ScheduledRateLog.created_at < ten_days_ago
        )
        
        result = await session.execute(stmt)
        await session.commit()
        
        deleted_count = result.rowcount
        logger.info(f"[定时补评价日志] 已清空 {deleted_count} 条10天前的日志")
        
        return ApiResponse(
            success=True,
            message=f"已清空 {deleted_count} 条10天前的补评价日志"
        )
    except Exception as e:
        await session.rollback()
        logger.error(f"[定时补评价日志] 清空日志失败: {e}")
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail=f"清空补评价日志失败: {str(e)}"
        )


@router.delete("/polish-logs/clear", response_model=ApiResponse)
async def clear_polish_logs(
    _: User = Depends(deps.require_role("ADMIN")),
    session: AsyncSession = Depends(deps.get_db_session),
) -> ApiResponse:
    """清空定时擦亮日志（只清空10天前的数据）"""
    from datetime import datetime, timedelta
    from sqlalchemy import delete
    from loguru import logger
    
    try:
        # 计算10天前的时间
        ten_days_ago = get_beijing_now_naive() - timedelta(days=10)
        
        # 删除10天前的日志
        stmt = delete(ScheduledPolishLog).where(
            ScheduledPolishLog.created_at < ten_days_ago
        )
        
        result = await session.execute(stmt)
        await session.commit()
        
        deleted_count = result.rowcount
        logger.info(f"[定时擦亮日志] 已清空 {deleted_count} 条10天前的日志")
        
        return ApiResponse(
            success=True,
            message=f"已清空 {deleted_count} 条10天前的擦亮日志"
        )
    except Exception as e:
        await session.rollback()
        logger.error(f"[定时擦亮日志] 清空日志失败: {e}")
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail=f"清空擦亮日志失败: {str(e)}"
        )


# ==================== 求小红花日志接口 ====================

@router.get("/red-flower-batches")
async def list_red_flower_batches(
    start_date: str | None = Query(default=None, description="开始日期，格式：YYYY-MM-DD"),
    end_date: str | None = Query(default=None, description="结束日期，格式：YYYY-MM-DD"),
    page: int = Query(default=1, ge=1, description="页码"),
    page_size: int = Query(default=20, ge=1, le=100, description="每页数量"),
    _: User = Depends(deps.require_role("ADMIN")),
    session: AsyncSession = Depends(deps.get_db_session),
) -> dict:
    """获取求小红花执行批次列表（管理员专用）"""
    try:
        date_filter_bounds(start_date, end_date)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc

    from app.modules.publish.services.scheduled_batch_log import ScheduledBatchLogService

    service = ScheduledBatchLogService(session)
    batches, total = await service.list_red_flower_batches(
        start_date=start_date,
        end_date=end_date,
        page=page,
        page_size=page_size,
    )
    return {
        "success": True,
        "data": batches,
        "total": total,
        "page": page,
        "page_size": page_size,
        "total_pages": (total + page_size - 1) // page_size if total > 0 else 0,
    }


@router.get("/red-flower-batches/{batch_id}")
async def get_red_flower_batch_detail(
    batch_id: str,
    _: User = Depends(deps.require_role("ADMIN")),
    session: AsyncSession = Depends(deps.get_db_session),
) -> dict:
    """获取求小红花批次详情（管理员专用）"""
    from app.modules.publish.services.scheduled_batch_log import ScheduledBatchLogService

    service = ScheduledBatchLogService(session)
    detail = await service.get_red_flower_batch_detail(batch_id)
    if not detail:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="批次不存在")
    return {"success": True, "data": detail}


@router.delete("/red-flower-logs/clear", response_model=ApiResponse)
async def clear_red_flower_logs(
    _: User = Depends(deps.require_role("ADMIN")),
    session: AsyncSession = Depends(deps.get_db_session),
) -> ApiResponse:
    """清空求小红花日志（只清空10天前的数据）"""
    from datetime import datetime, timedelta
    from sqlalchemy import delete
    from loguru import logger

    try:
        ten_days_ago = get_beijing_now_naive() - timedelta(days=10)
        stmt = delete(ScheduledRedFlowerLog).where(
            ScheduledRedFlowerLog.created_at < ten_days_ago
        )
        result = await session.execute(stmt)
        await session.commit()

        deleted_count = result.rowcount
        logger.info(f"[求小红花日志] 已清空 {deleted_count} 条10天前的日志")
        return ApiResponse(
            success=True,
            message=f"已清空 {deleted_count} 条10天前的求小红花日志"
        )
    except Exception as e:
        await session.rollback()
        from loguru import logger as _logger
        _logger.error(f"[求小红花日志] 清空日志失败: {e}")
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail=f"清空求小红花日志失败: {str(e)}"
        )


# ==================== 登录续期日志接口 ====================

@router.get("/login-renew-batches")
async def list_login_renew_batches(
    start_date: str | None = Query(default=None, description="开始日期，格式：YYYY-MM-DD"),
    end_date: str | None = Query(default=None, description="结束日期，格式：YYYY-MM-DD"),
    page: int = Query(default=1, ge=1, description="页码"),
    page_size: int = Query(default=20, ge=1, le=100, description="每页数量"),
    _: User = Depends(deps.require_role("ADMIN")),
    session: AsyncSession = Depends(deps.get_db_session),
) -> dict:
    """获取登录续期执行批次列表（管理员专用）"""
    from datetime import datetime
    from sqlalchemy import case
    
    # 构建基础查询 - 按batch_id分组统计
    base_query = select(
        ScheduledLoginRenewLog.batch_id,
        func.min(ScheduledLoginRenewLog.created_at).label("executed_at"),
        func.count().label("total_accounts"),
        func.sum(case((ScheduledLoginRenewLog.status == "success", 1), else_=0)).label("success_count"),
        func.sum(case((ScheduledLoginRenewLog.status == "token_refreshed", 1), else_=0)).label("token_refreshed_count"),
        func.sum(case((ScheduledLoginRenewLog.status == "session_expired", 1), else_=0)).label("session_expired_count"),
        func.sum(case((ScheduledLoginRenewLog.status == "failed", 1), else_=0)).label("failed_count"),
    ).group_by(ScheduledLoginRenewLog.batch_id)
    
    try:
        start_dt, end_dt = date_filter_bounds(start_date, end_date)
    except ValueError as exc:
        return {"success": False, "code": 40001, "message": str(exc), "data": None}

    if start_dt is not None:
        base_query = base_query.having(func.min(ScheduledLoginRenewLog.created_at) >= start_dt)
    if end_dt is not None:
        base_query = base_query.having(func.min(ScheduledLoginRenewLog.created_at) < end_dt)
    
    # 查询总数
    count_subquery = base_query.subquery()
    count_stmt = select(func.count()).select_from(count_subquery)
    total_result = await session.execute(count_stmt)
    total = total_result.scalar() or 0
    
    # 分页查询
    offset = (page - 1) * page_size
    stmt = base_query.order_by(func.min(ScheduledLoginRenewLog.created_at).desc()).offset(offset).limit(page_size)
    result = await session.execute(stmt)
    rows = result.all()
    
    batches = []
    for row in rows:
        batches.append({
            "batch_id": row.batch_id,
            "executed_at": safe_isoformat(row.executed_at),
            "total_accounts": row.total_accounts or 0,
            "success_count": row.success_count or 0,
            "token_refreshed_count": row.token_refreshed_count or 0,
            "session_expired_count": row.session_expired_count or 0,
            "failed_count": row.failed_count or 0,
        })
    
    return {
        "success": True,
        "data": batches,
        "total": total,
        "page": page,
        "page_size": page_size,
        "total_pages": (total + page_size - 1) // page_size if total > 0 else 0,
    }


@router.get("/login-renew-batches/{batch_id}")
async def get_login_renew_batch_detail(
    batch_id: str,
    _: User = Depends(deps.require_role("ADMIN")),
    session: AsyncSession = Depends(deps.get_db_session),
) -> dict:
    """获取登录续期执行批次详情（管理员专用）"""
    from sqlalchemy import case
    
    # 查询批次汇总信息
    summary_stmt = select(
        func.min(ScheduledLoginRenewLog.created_at).label("executed_at"),
        func.count().label("total_accounts"),
        func.sum(case((ScheduledLoginRenewLog.status == "success", 1), else_=0)).label("success_count"),
        func.sum(case((ScheduledLoginRenewLog.status == "token_refreshed", 1), else_=0)).label("token_refreshed_count"),
        func.sum(case((ScheduledLoginRenewLog.status == "session_expired", 1), else_=0)).label("session_expired_count"),
        func.sum(case((ScheduledLoginRenewLog.status == "failed", 1), else_=0)).label("failed_count"),
    ).where(ScheduledLoginRenewLog.batch_id == batch_id)
    
    summary_result = await session.execute(summary_stmt)
    summary = summary_result.first()
    
    if not summary or summary.total_accounts == 0:
        from fastapi import HTTPException
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="批次不存在")
    
    # 查询批次所有日志
    logs_stmt = select(ScheduledLoginRenewLog).where(
        ScheduledLoginRenewLog.batch_id == batch_id
    ).order_by(ScheduledLoginRenewLog.created_at)
    
    logs_result = await session.execute(logs_stmt)
    logs = logs_result.scalars().all()
    
    logs_data = []
    for log in logs:
        logs_data.append({
            "id": log.id,
            "batch_id": log.batch_id,
            "account_id": log.account_id,
            "status": log.status,
            "error_message": log.error_message,
            "created_at": safe_isoformat(log.created_at),
        })
    
    return {
        "success": True,
        "data": {
            "batch_id": batch_id,
            "executed_at": safe_isoformat(summary.executed_at),
            "total_accounts": summary.total_accounts or 0,
            "success_count": summary.success_count or 0,
            "token_refreshed_count": summary.token_refreshed_count or 0,
            "session_expired_count": summary.session_expired_count or 0,
            "failed_count": summary.failed_count or 0,
            "logs": logs_data,
        }
    }


@router.delete("/login-renew-logs/clear", response_model=ApiResponse)
async def clear_login_renew_logs(
    _: User = Depends(deps.require_role("ADMIN")),
    session: AsyncSession = Depends(deps.get_db_session),
) -> ApiResponse:
    """清空登录续期日志（只清空10天前的数据）"""
    from datetime import datetime, timedelta
    from sqlalchemy import delete
    from loguru import logger
    
    try:
        # 计算10天前的时间
        ten_days_ago = get_beijing_now_naive() - timedelta(days=10)
        
        # 删除10天前的日志
        stmt = delete(ScheduledLoginRenewLog).where(
            ScheduledLoginRenewLog.created_at < ten_days_ago
        )
        
        result = await session.execute(stmt)
        await session.commit()
        
        deleted_count = result.rowcount
        logger.info(f"[登录续期日志] 已清空 {deleted_count} 条10天前的日志")
        
        return ApiResponse(
            success=True,
            message=f"已清空 {deleted_count} 条10天前的登录续期日志"
        )
    except Exception as e:
        await session.rollback()
        logger.error(f"[登录续期日志] 清空日志失败: {e}")
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail=f"清空登录续期日志失败: {str(e)}"
        )


# ==================== 账号消息通知关闭日志接口 ====================

@router.get("/close-notice-batches")
async def list_close_notice_batches(
    start_date: str | None = Query(default=None, description="开始日期，格式：YYYY-MM-DD"),
    end_date: str | None = Query(default=None, description="结束日期，格式：YYYY-MM-DD"),
    page: int = Query(default=1, ge=1, description="页码"),
    page_size: int = Query(default=20, ge=1, le=100, description="每页数量"),
    _: User = Depends(deps.require_role("ADMIN")),
    session: AsyncSession = Depends(deps.get_db_session),
):
    """获取账号消息通知关闭日志批次列表"""
    from sqlalchemy import case

    # 构建基础查询 - 按batch_id分组统计
    base_query = select(
        ScheduledCloseNoticeLog.batch_id,
        func.min(ScheduledCloseNoticeLog.created_at).label("executed_at"),
        func.count().label("total_accounts"),
        func.sum(case((ScheduledCloseNoticeLog.status == "success", 1), else_=0)).label("success_count"),
        func.sum(case((ScheduledCloseNoticeLog.status == "failed", 1), else_=0)).label("failed_count"),
    ).group_by(ScheduledCloseNoticeLog.batch_id)

    try:
        start_dt, end_dt = date_filter_bounds(start_date, end_date)
    except ValueError as exc:
        return {"success": False, "code": 40001, "message": str(exc), "data": None}

    if start_dt is not None:
        base_query = base_query.having(func.min(ScheduledCloseNoticeLog.created_at) >= start_dt)
    if end_dt is not None:
        base_query = base_query.having(func.min(ScheduledCloseNoticeLog.created_at) < end_dt)

    # 统计总批次数
    count_stmt = select(func.count()).select_from(base_query.subquery())
    count_result = await session.execute(count_stmt)
    total = count_result.scalar() or 0
    total_pages = (total + page_size - 1) // page_size

    # 分页查询
    offset = (page - 1) * page_size
    stmt = base_query.order_by(func.min(ScheduledCloseNoticeLog.created_at).desc()).offset(offset).limit(page_size)
    result = await session.execute(stmt)
    rows = result.all()

    batches = [
        {
            "batch_id": row.batch_id,
            "executed_at": safe_isoformat(row.executed_at),
            "total_accounts": row.total_accounts,
            "success_count": row.success_count,
            "failed_count": row.failed_count,
        }
        for row in rows
    ]

    return {
        "success": True,
        "data": batches,
        "total": total,
        "page": page,
        "page_size": page_size,
        "total_pages": total_pages,
    }


@router.get("/close-notice-batches/{batch_id}")
async def get_close_notice_batch_detail(
    batch_id: str,
    _: User = Depends(deps.require_role("ADMIN")),
    session: AsyncSession = Depends(deps.get_db_session),
):
    """获取账号消息通知关闭日志批次详情"""
    from sqlalchemy import case

    # 查询批次汇总信息
    summary_stmt = select(
        func.min(ScheduledCloseNoticeLog.created_at).label("executed_at"),
        func.count().label("total_accounts"),
        func.sum(case((ScheduledCloseNoticeLog.status == "success", 1), else_=0)).label("success_count"),
        func.sum(case((ScheduledCloseNoticeLog.status == "failed", 1), else_=0)).label("failed_count"),
    ).where(ScheduledCloseNoticeLog.batch_id == batch_id)

    summary_result = await session.execute(summary_stmt)
    summary = summary_result.first()

    if not summary or summary.total_accounts == 0:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="批次不存在")

    # 查询批次所有日志
    logs_stmt = select(ScheduledCloseNoticeLog).where(
        ScheduledCloseNoticeLog.batch_id == batch_id
    ).order_by(ScheduledCloseNoticeLog.created_at)

    logs_result = await session.execute(logs_stmt)
    logs = logs_result.scalars().all()

    return {
        "success": True,
        "data": {
            "batch_id": batch_id,
            "executed_at": safe_isoformat(summary.executed_at),
            "total_accounts": summary.total_accounts,
            "success_count": summary.success_count,
            "failed_count": summary.failed_count,
            "logs": [
                {
                    "id": log.id,
                    "batch_id": log.batch_id,
                    "account_id": log.account_id,
                    "status": log.status,
                    "error_message": log.error_message,
                    "created_at": safe_isoformat(log.created_at),
                }
                for log in logs
            ],
        },
    }


@router.delete("/close-notice-logs/clear", response_model=ApiResponse)
async def clear_close_notice_logs(
    _: User = Depends(deps.require_role("ADMIN")),
    session: AsyncSession = Depends(deps.get_db_session),
) -> ApiResponse:
    """清空账号消息通知关闭日志（只清空10天前的数据）"""
    from datetime import timedelta
    from sqlalchemy import delete
    from loguru import logger

    try:
        # 计算10天前的时间
        ten_days_ago = get_beijing_now_naive() - timedelta(days=10)

        # 删除10天前的日志
        stmt = delete(ScheduledCloseNoticeLog).where(
            ScheduledCloseNoticeLog.created_at < ten_days_ago
        )

        result = await session.execute(stmt)
        await session.commit()

        deleted_count = result.rowcount
        logger.info(f"[消息通知关闭日志] 已清空 {deleted_count} 条10天前的日志")

        return ApiResponse(
            success=True,
            message=f"已清空 {deleted_count} 条10天前的消息通知关闭日志"
        )
    except Exception as e:
        await session.rollback()
        logger.error(f"[消息通知关闭日志] 清空日志失败: {e}")
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail=f"清空消息通知关闭日志失败: {str(e)}"
        )
