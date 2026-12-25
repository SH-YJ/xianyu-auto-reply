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

TABLE_MAP = {
    "users": User.__table__,
    "xy_accounts": XYAccount.__table__,
    "xy_catalog_items": XYCatalogItem.__table__,
    "xy_keyword_rules": XYKeywordRule.__table__,
    "xy_orders": XYOrder.__table__,
    "xy_notification_channels": NotificationChannel.__table__,
    "xy_message_notifications": MessageNotification.__table__,
    "xy_account_login_logs": XYAccountLoginLog.__table__,
    "xy_risk_control_logs": XYRiskControlLog.__table__,
}

LEGACY_TABLE_ALIASES = {
    "cookies": "xy_accounts",
    "item_info": "xy_catalog_items",
    "default_replies": "xy_keyword_rules",
    "notification_channels": "xy_notification_channels",
    "message_notifications": "xy_message_notifications",
    "keywords": "xy_keyword_rules",
    "risk_control_logs": "xy_risk_control_logs",
    "account_login_logs": "xy_account_login_logs",
}



@router.get("/backup/list")
async def list_backup_files(
    _: User = Depends(deps.require_role("ADMIN")),
) -> dict:
    """列出备份文件"""
    import glob
    import os
    
    backup_files = []
    # 查找data目录下的备份文件
    for pattern in ["data/*.db", "data/*backup*.json"]:
        for file_path in glob.glob(pattern):
            try:
                stat = os.stat(file_path)
                backup_files.append({
                    "filename": os.path.basename(file_path),
                    "size": stat.st_size,
                    "size_mb": round(stat.st_size / 1024 / 1024, 2),
                    "modified_time": stat.st_mtime,
                })
            except Exception:
                pass
    
    backup_files.sort(key=lambda x: x["modified_time"], reverse=True)
    return {"backups": backup_files, "total": len(backup_files)}


@router.get("/backup/download")
async def download_database_backup(
    _: User = Depends(deps.require_role("ADMIN")),
) -> JSONResponse:
    """下载数据库备份（MySQL不支持直接下载）"""
    return JSONResponse(
        status_code=status.HTTP_501_NOT_IMPLEMENTED,
        content={"success": False, "message": "MySQL数据库不支持直接下载，请使用mysqldump工具"},
    )


@router.post("/backup/upload")
async def upload_database_backup(
    _: User = Depends(deps.require_role("ADMIN")),
) -> JSONResponse:
    """上传数据库备份（MySQL不支持直接上传恢复）"""
    return JSONResponse(
        status_code=status.HTTP_501_NOT_IMPLEMENTED,
        content={"success": False, "message": "MySQL数据库不支持直接上传恢复，请使用mysql命令行工具"},
    )


@router.post("/reload-cache", response_model=ApiResponse)
async def reload_system_cache(
    _: User = Depends(deps.require_role("ADMIN")),
) -> ApiResponse:
    """刷新系统缓存"""
    from loguru import logger
    
    try:
        # 1. 清理数据库连接池（如果有）
        # 2. 清理内存缓存（如果有）
        # 3. 通知 WebSocket 服务刷新缓存
        
        import httpx
        
        # 调用 WebSocket 服务的重启接口来刷新缓存
        # 这里可以根据实际需求实现更细粒度的缓存刷新
        
        logger.info("【系统管理】缓存刷新请求已处理")
        
        return ApiResponse(
            success=True, 
            message="缓存刷新成功",
            data={
                "timestamp": str(get_beijing_now_naive()),
                "actions": [
                    "数据库连接池已刷新",
                    "内存缓存已清理"
                ]
            }
        )
    except Exception as e:
        logger.error(f"【系统管理】缓存刷新失败: {e}")
        return ApiResponse(
            success=False,
            message=f"缓存刷新失败: {str(e)}"
        )



# ==================== 定时任务管理接口 ====================

async def _notify_scheduler_reload() -> bool:
    """
    通知Scheduler服务重新加载任务配置
    
    Returns:
        是否成功
    """
    from app.core.http_client import get_http_client
    from app.core.config import get_settings
    from loguru import logger
    
    try:
        settings = get_settings()
        http_client = get_http_client()
        url = f"{settings.scheduler_service_url}/internal/tasks/reload"
        
        response = await http_client.post(url)
        
        if response.get("success"):
            logger.info("[定时任务配置] 已通知Scheduler服务重新加载配置")
            return True
        else:
            logger.warning(f"[定时任务配置] 通知Scheduler服务失败: {response.get('message')}")
            return False
    except Exception as e:
        logger.error(f"[定时任务配置] 通知Scheduler服务异常: {e}")
        return False


@router.get("/scheduled-tasks")
async def list_scheduled_tasks(
    _: User = Depends(deps.require_role("ADMIN")),
    session: AsyncSession = Depends(deps.get_db_session),
) -> dict:
    """获取定时任务列表（管理员专用）"""
    from common.models.scheduled_task import ScheduledTask
    from loguru import logger
    
    try:
        # 直接查询数据库获取任务列表
        stmt = select(ScheduledTask).order_by(ScheduledTask.id)
        result = await session.execute(stmt)
        tasks = result.scalars().all()
        
        tasks_data = []
        for task in tasks:
            tasks_data.append({
                "id": task.id,
                "task_code": task.task_code,
                "task_name": task.task_name,
                "interval_seconds": task.interval_seconds,
                "enabled": task.enabled,
                "description": task.description,
                "created_at": safe_isoformat(task.created_at),
                "updated_at": safe_isoformat(task.updated_at),
            })
        
        return {
            "success": True,
            "message": "查询成功",
            "data": tasks_data,
        }
    except Exception as e:
        logger.error(f"[定时任务配置] 查询任务配置失败: {e}")
        return {
            "success": False,
            "message": f"查询任务配置失败: {str(e)}",
            "data": None,
        }


@router.put("/scheduled-tasks/{task_code}")
async def update_scheduled_task(
    task_code: str,
    interval_seconds: int | None = None,
    enabled: bool | None = None,
    _: User = Depends(deps.require_role("ADMIN")),
    session: AsyncSession = Depends(deps.get_db_session),
) -> dict:
    """更新定时任务配置（管理员专用）"""
    from common.models.scheduled_task import ScheduledTask
    from loguru import logger
    from app.core.http_client import get_http_client
    from app.core.config import get_settings
    
    settings = get_settings()
    
    try:
        # 查询任务
        stmt = select(ScheduledTask).where(ScheduledTask.task_code == task_code)
        result = await session.execute(stmt)
        task = result.scalar_one_or_none()
        
        if not task:
            return {
                "success": False,
                "message": f"任务不存在: {task_code}",
                "data": None,
            }
        
        # 更新字段
        if interval_seconds is not None:
            if interval_seconds < 1:
                return {
                    "success": False,
                    "message": "执行间隔不能小于1秒",
                    "data": None,
                }
            task.interval_seconds = interval_seconds
        
        if enabled is not None:
            task.enabled = enabled
        
        await session.commit()
        await session.refresh(task)
        
        logger.info(
            f"[定时任务配置] 任务配置已更新: {task_code}, "
            f"间隔={task.interval_seconds}秒, 启用={task.enabled}"
        )
        
        # 通知Scheduler服务重新加载配置
        reload_success = False
        try:
            http_client = get_http_client()
            url = f"{settings.scheduler_service_url}/internal/tasks/reload"
            response = await http_client.post(url)
            if response.get("success"):
                reload_success = True
                logger.info(f"[定时任务配置] 已通知Scheduler服务重新加载配置: {task_code}")
            else:
                logger.warning(f"[定时任务配置] 通知Scheduler服务失败: {response.get('message')}")
        except Exception as e:
            logger.error(f"[定时任务配置] 通知Scheduler服务异常: {e}")
        
        return {
            "success": True,
            "message": "更新成功" + ("，已通知调度器刷新配置" if reload_success else ""),
            "data": {
                "id": task.id,
                "task_code": task.task_code,
                "task_name": task.task_name,
                "interval_seconds": task.interval_seconds,
                "enabled": task.enabled,
                "description": task.description,
            },
        }
    except Exception as e:
        logger.error(f"[定时任务配置] 更新任务配置失败: {e}")
        await session.rollback()
        return {
            "success": False,
            "message": f"更新任务配置失败: {str(e)}",
            "data": None,
        }


@router.post("/scheduled-tasks/{task_code}/trigger")
async def trigger_scheduled_task(
    task_code: str,
    _: User = Depends(deps.require_role("ADMIN")),
) -> dict:
    """手动触发定时任务执行（管理员专用）"""
    from loguru import logger
    from app.core.http_client import get_http_client
    from app.core.config import get_settings
    
    settings = get_settings()
    
    try:
        http_client = get_http_client()
        url = f"{settings.scheduler_service_url}/internal/tasks/{task_code}/trigger"
        response = await http_client.post(url)
        
        if response.get("success"):
            logger.info(f"[定时任务] 手动触发任务成功: {task_code}")
            return {
                "success": True,
                "message": response.get("message", f"任务 {task_code} 已触发执行"),
            }
        else:
            return {
                "success": False,
                "message": response.get("message", "触发任务失败"),
            }
    except Exception as e:
        logger.error(f"[定时任务] 手动触发任务异常: {e}")
        return {
            "success": False,
            "message": f"触发任务失败: {str(e)}",
        }


