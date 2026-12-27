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

def _normalize_log_level(level: str | None) -> str | None:
    """把前端传入的级别筛选值归一化成 info/warning/error；无法识别时视为不过滤。"""
    if not level:
        return None
    normalized = _LOG_LEVEL_MAP.get(level.strip().upper())
    return normalized if normalized in {"info", "warning", "error"} else None


def _parse_log_entries(lines: list[str]) -> list[dict]:
    """把原始日志行解析成结构化条目。

    以日志格式前缀识别每条记录的起点，无法匹配的行（多行堆栈、异常续行）归并到
    上一条记录的正文中，避免堆栈被拆成独立的"日志"而丢失级别与时间。

    Args:
        lines: 日志文件中的原始文本行（已去除行尾换行符）。

    Returns:
        结构化条目列表，按出现顺序排列。
    """
    entries: list[dict] = []

    for line in lines:
        match = _LOG_LINE_PATTERN.match(line)
        if match is None:
            # 续行：并入上一条记录，无上一条时作为独立信息行保留
            if entries:
                entries[-1]["raw"] += "\n" + line
                entries[-1]["message"] += "\n" + line
            else:
                entries.append(
                    {
                        "level": "info",
                        "module": "system",
                        "message": line,
                        "raw": line,
                        "created_at": None,
                    }
                )
            continue

        raw_level = match.group("level").strip().upper()
        module = match.group("module").strip()
        entries.append(
            {
                "level": _LOG_LEVEL_MAP.get(raw_level, "info"),
                "module": module or "system",
                "message": match.group("message").rstrip(),
                "raw": line,
                # 日志里的时间按本机时区写出，直接作为本地时间返回
                "created_at": match.group("ts").replace(" ", "T"),
            }
        )

    return entries


