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

from ._shared import _normalize_log_level, _parse_log_entries

@router.get("/operation-logs", response_model=ApiResponse)
async def list_operation_logs(
    limit: int = Query(20, ge=1, le=200),
    offset: int = Query(0, ge=0),
    owner_id: int | None = Query(default=None, description="按操作者用户ID筛选"),
    module: str | None = Query(default=None, description="按功能模块筛选"),
    action: str | None = Query(default=None, description="按动作筛选：create/update/delete/other"),
    success: bool | None = Query(default=None, description="按成功与否筛选"),
    keyword: str | None = Query(default=None, description="按操作者/描述/路径模糊搜索"),
    _: User = Depends(deps.require_role("ADMIN")),
    session: AsyncSession = Depends(deps.get_db_session),
) -> ApiResponse:
    """操作审计日志查询（仅超管）"""
    from app.modules.system.services.operation_log import list_operation_logs as query_logs

    rows, total = await query_logs(
        session,
        limit=limit,
        offset=offset,
        owner_id=owner_id,
        module=module,
        action=action,
        success=success,
        keyword=keyword,
    )
    data = [
        {
            "id": row.id,
            "owner_id": row.owner_id,
            "operator_name": row.operator_name,
            "module": row.module,
            "action": row.action,
            "summary": row.summary,
            "http_method": row.http_method,
            "request_path": row.request_path,
            "target": row.target,
            "success": row.success,
            "status_code": row.status_code,
            "duration_ms": row.duration_ms,
            "message": row.message,
            "client_ip": row.client_ip,
            "created_at": safe_isoformat(row.created_at),
        }
        for row in rows
    ]
    return ApiResponse(
        success=True,
        message="获取成功",
        data={"logs": data, "total": total, "limit": limit, "offset": offset},
    )


# 日志文件格式（common/utils/logging_utils.py 的 _FILE_LOG_FORMAT）：
# 2026-12-02 13:35:05 | INFO     | module:function:line - message
_LOG_LINE_PATTERN = re.compile(
    r"^(?P<ts>\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2})"
    r"\s*\|\s*(?P<level>[A-Za-z]+)\s*\|"
    r"\s*(?P<module>[^\s|]+)\s*-\s*(?P<message>.*)$"
)
# loguru 的级别名称 -> 前端展示用的三分类
_LOG_LEVEL_MAP = {
    "TRACE": "info",
    "DEBUG": "info",
    "INFO": "info",
    "SUCCESS": "info",
    "WARNING": "warning",
    "WARN": "warning",
    "ERROR": "error",
    "CRITICAL": "error",
    "FATAL": "error",
}



@router.get("/logs")
async def get_system_logs(
    lines: int = Query(100, ge=1, le=1000),
    level: str | None = Query(None),
    _: User = Depends(deps.require_role("ADMIN")),
) -> dict:
    backend_dir = Path(__file__).resolve().parents[3]
    log_dir = backend_dir / "logs"
 
    if not log_dir.exists():
        return {"success": False, "message": "日志目录不存在", "logs": [], "data": [], "total": 0}
 
    # 普通日志已经包含 ERROR 及以上级别；error.log 是其副本，聚合展示时排除，避免同一条错误重复出现。
    log_files = sorted(
        (
            log_file
            for log_file in log_dir.glob("*.log")
            if log_file.name != "error.log" and not log_file.name.startswith("error.")
        ),
        key=lambda item: item.stat().st_mtime,
    )
    if not log_files:
        return {"success": True, "logs": [], "data": [], "total": 0}
 
    collected_lines: list[str] = []
    level_filter = _normalize_log_level(level)
 
    try:
        for log_file in log_files:
            with log_file.open("r", encoding="utf-8", errors="ignore") as fh:
                for line in fh:
                    normalized_line = line.rstrip("\r\n")
                    if normalized_line:
                        collected_lines.append(normalized_line)
    except Exception as exc:
        return {"success": False, "message": f"读取系统日志失败: {str(exc)}", "logs": [], "data": [], "total": 0}
 
    entries = _parse_log_entries(collected_lines)
    if level_filter:
        entries = [entry for entry in entries if entry["level"] == level_filter]
 
    entries = entries[-lines:]
 
    # 补 id/content：移动端日志页沿用 LogEntry（id + content）结构消费同一接口
    for index, entry in enumerate(entries):
        entry["id"] = index
        entry["content"] = entry["message"]
 
    return {
        "success": True,
        # 保留原始文本行，兼容仍按字符串消费的调用方
        "logs": [entry["raw"] for entry in entries],
        # 结构化数据：时间/级别/模块/正文均由日志格式解析得出，供前端直接展示
        "data": entries,
        "total": len(entries),
    }


@router.post("/logs/clear", response_model=ApiResponse)
async def clear_system_logs(
    _: User = Depends(deps.require_role("ADMIN")),
) -> ApiResponse:
    """清空系统日志"""
    backend_dir = Path(__file__).resolve().parents[3]
    log_dir = backend_dir / "logs"
    
    try:
        cleared = 0
        for log_file in log_dir.glob("*.log"):
            # 清空文件内容而不是删除
            with log_file.open("w", encoding="utf-8") as fh:
                fh.write("")
            cleared += 1
        return ApiResponse(success=True, message=f"已清空 {cleared} 个日志文件")
    except Exception as e:
        raise HTTPException(status_code=status.HTTP_500_INTERNAL_SERVER_ERROR, detail=f"清空日志失败: {str(e)}")


@router.get("/logs/export")
async def export_log_file(
    file: str,
    _: User = Depends(deps.require_role("ADMIN")),
):
    """导出指定的日志文件"""
    from fastapi.responses import StreamingResponse
    
    backend_dir = Path(__file__).resolve().parents[3]
    log_dir = backend_dir / "logs"
    
    # 安全检查：只允许导出log目录下的.log文件
    safe_name = Path(file).name
    if not safe_name.endswith(".log"):
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="只能导出.log文件")
    
    log_path = log_dir / safe_name
    if not log_path.exists():
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="日志文件不存在")
    
    def iter_file():
        with log_path.open("rb") as f:
            while chunk := f.read(8192):
                yield chunk
    
    return StreamingResponse(
        iter_file(),
        media_type="text/plain",
        headers={"Content-Disposition": f"attachment; filename={safe_name}"},
    )


@router.get("/stats")
async def get_system_stats(
    current_user: User = Depends(deps.require_role("ADMIN")),
    session: AsyncSession = Depends(deps.get_db_session),
) -> dict:
    """获取系统统计信息"""
    stats = await DashboardStatsService(session).get_admin_dashboard_stats(current_user_id=current_user.id)
    return {
        "success": True,
        **stats,
    }


@router.get("/stats/today")
async def get_today_stats(
    account_id: str | None = Query(default=None, description="账号标识，指定后订单类统计只算该账号"),
    _: User = Depends(deps.require_role("ADMIN")),
    session: AsyncSession = Depends(deps.get_db_session),
) -> dict:
    """获取今日统计信息（管理员专用）"""
    stats = await DashboardStatsService(session).get_admin_today_stats(account_id=account_id)
    return {
        "success": True,
        **stats,
    }


@router.get("/log-files")
async def get_log_files(
    _: User = Depends(deps.require_role("ADMIN")),
) -> dict:
    """获取日志文件列表"""
    backend_dir = Path(__file__).resolve().parents[3]
    log_dir = backend_dir / "logs"
    
    files = []
    if log_dir.exists():
        for log_file in sorted(log_dir.glob("*.log"), key=lambda p: p.stat().st_mtime, reverse=True):
            stat = log_file.stat()
            files.append({
                "name": log_file.name,
                "size": stat.st_size,
                "modified_time": stat.st_mtime,
            })
    
    return {"success": True, "files": files}



