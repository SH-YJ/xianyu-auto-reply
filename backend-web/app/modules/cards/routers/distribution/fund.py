"""
分销管理 API 路由

提供货源管理（可对接卡券浏览）、对接记录管理和二级分销功能
"""
from __future__ import annotations

from typing import Optional

from fastapi import APIRouter, Depends, Query, Request
from fastapi.responses import PlainTextResponse
from pydantic import BaseModel
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.api import deps
from app.core.config import get_settings
from common.models.dock_record import DockRecord
from common.models.user import User
from common.schemas.common import ApiResponse
from common.utils.crypto.auth_scope import resolve_owner_scope
from common.utils.crypto.security import generate_secret_key as _generate_secret_key
from app.modules.cards.services.card import CardService
from app.modules.cards.services.dock_record import DockRecordService
from app.modules.cards.services.fund_flow import FundFlowService
from app.modules.orders.services.order_delivery_query import OrderDeliveryQueryService
from app.modules.orders.services.pickup import PickupService

from common.utils.temporal.time_utils import safe_isoformat

router = APIRouter(tags=["分销管理"])

from ._shared import *

# ========== 资金流水 ==========

@router.get("/fund-flows")
async def get_fund_flows(
    page: int = Query(default=1, ge=1, description="页码"),
    page_size: int = Query(default=20, ge=1, le=100, description="每页数量"),
    flow_type: str = Query(default="", alias="type", description="流水类型：income/expense"),
    username: str = Query(default="", description="用户名模糊筛选（仅管理员生效）"),
    description: str = Query(default="", max_length=500, description="流水描述模糊筛选"),
    current_user: User = Depends(deps.require_permission("distribution", op="auto")),
    service: FundFlowService = Depends(get_fund_flow_service),
):
    """获取资金流水列表，支持按描述模糊筛选，管理员还可按用户名筛选"""
    user_id, is_admin = resolve_owner_scope(current_user)
    result = await service.get_fund_flows_paginated(
        user_id=user_id,
        flow_type=flow_type,
        # 用户名筛选仅对管理员生效，普通用户已被 user_id 限定为本人
        username=username if is_admin else "",
        description=description,
        page=page,
        page_size=page_size,
    )
    return result


