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

# ========== 货源管理 ==========

@router.get("/supply")
async def get_supply_cards(
    page: int = Query(default=1, ge=1, description="页码"),
    page_size: int = Query(default=20, ge=1, le=100, description="每页数量"),
    search: str = Query(default="", description="搜索关键词（名称或描述）"),
    card_type: str = Query(default="", alias="type", description="卡券类型过滤"),
    current_user: User = Depends(deps.require_permission("distribution", op="auto")),
    card_service: CardService = Depends(get_card_service),
):
    """获取所有可对接卡券列表（货源管理）"""
    _, is_admin = resolve_owner_scope(current_user)
    result = await card_service.get_dockable_cards_paginated(
        current_user_id=current_user.id,
        page=page,
        page_size=page_size,
        search=search,
        card_type=card_type,
        is_admin=is_admin,
    )
    return result


# ========== 对接记录管理 ==========

@router.post("/dock-records", response_model=ApiResponse)
async def create_dock_record(
    data: DockRecordCreate,
    current_user: User = Depends(deps.require_permission("distribution", op="auto")),
    service: DockRecordService = Depends(get_dock_record_service),
) -> ApiResponse:
    """创建对接记录"""
    record_id = await service.create_dock_record(
        user_id=current_user.id,
        card_id=data.card_id,
        dock_name=data.dock_name,
        markup_amount=data.markup_amount,
        remark=data.remark,
    )
    return ApiResponse(success=True, message="对接成功", data={"id": record_id})


@router.put("/dock-records/{record_id}", response_model=ApiResponse)
async def update_dock_record(
    record_id: int,
    data: DockRecordUpdate,
    current_user: User = Depends(deps.require_permission("distribution", op="auto")),
    service: DockRecordService = Depends(get_dock_record_service),
) -> ApiResponse:
    """更新对接记录"""
    _, is_admin = resolve_owner_scope(current_user)
    update_data = data.model_dump(exclude_unset=True)
    success, message = await service.update_dock_record(record_id, current_user.id, is_admin=is_admin, **update_data)
    if not success:
        return ApiResponse(success=False, message=message)
    return ApiResponse(success=True, message="更新成功")


@router.put("/dock-records/{record_id}/owner-update", response_model=ApiResponse)
async def update_dock_record_by_owner(
    record_id: int,
    data: DockRecordUpdate,
    current_user: User = Depends(deps.require_permission("distribution", op="auto")),
    service: DockRecordService = Depends(get_dock_record_service),
) -> ApiResponse:
    """分销主更新对接记录（仅限状态和禁用原因）"""
    update_data = data.model_dump(exclude_unset=True)
    success = await service.update_dock_record_by_owner(record_id, current_user.id, **update_data)
    if not success:
        return ApiResponse(success=False, message="对接记录不存在或无权限")
    return ApiResponse(success=True, message="更新成功")


@router.delete("/dock-records/{record_id}", response_model=ApiResponse)
async def delete_dock_record(
    record_id: int,
    current_user: User = Depends(deps.require_permission("distribution", op="auto")),
    service: DockRecordService = Depends(get_dock_record_service),
) -> ApiResponse:
    """删除对接记录"""
    _, is_admin = resolve_owner_scope(current_user)
    success = await service.delete_dock_record(record_id, current_user.id, is_admin=is_admin)
    if not success:
        return ApiResponse(success=False, message="对接记录不存在或无权限")
    return ApiResponse(success=True, message="删除成功")


@router.get("/dock-records")
async def get_dock_records(
    page: int = Query(default=1, ge=1, description="页码"),
    page_size: int = Query(default=20, ge=1, le=9999, description="每页数量"),
    search: str = Query(default="", description="搜索关键词（对接名称）"),
    status: Optional[bool] = Query(default=None, description="启用状态筛选：true=已启用，false=已停用"),
    level: Optional[int] = Query(default=None, ge=1, le=2, description="分销层级筛选：1=一级，2=二级"),
    allow_sub_dock: Optional[bool] = Query(default=None, description="是否开放下级对接筛选：true=已开放，false=未开放"),
    current_user: User = Depends(deps.require_permission("distribution", op="auto")),
    service: DockRecordService = Depends(get_dock_record_service),
):
    """获取对接记录列表，管理员可查看所有，支持状态、层级、开放对接筛选"""
    user_id, _ = resolve_owner_scope(current_user)
    result = await service.get_dock_records_paginated(
        user_id=user_id,
        page=page,
        page_size=page_size,
        search=search,
        status=status,
        level=level,
        allow_sub_dock=allow_sub_dock,
    )
    return result


