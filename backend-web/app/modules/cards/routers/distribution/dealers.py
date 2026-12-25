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

# ========== 分销商管理 ==========

@router.get("/dealers")
async def get_dealers(
    page: int = Query(default=1, ge=1, description="页码"),
    page_size: int = Query(default=20, ge=1, le=100, description="每页数量"),
    search: str = Query(default="", description="搜索关键词（用户名）"),
    current_user: User = Depends(deps.require_permission("distribution", op="auto")),
    service: DockRecordService = Depends(get_dock_record_service),
):
    """获取对接了当前用户卡券的分销商列表"""
    result = await service.get_dealers_paginated(
        owner_user_id=current_user.id,
        page=page,
        page_size=page_size,
        search=search,
    )
    return result


@router.get("/dealers/{dealer_user_id}/details")
async def get_dealer_details(
    dealer_user_id: int,
    page: int = Query(default=1, ge=1, description="页码"),
    page_size: int = Query(default=20, ge=1, le=100, description="每页数量"),
    current_user: User = Depends(deps.require_permission("distribution", op="auto")),
    service: DockRecordService = Depends(get_dock_record_service),
):
    """获取某个分销商对接当前用户卡券的明细"""
    result = await service.get_dealer_dock_details(
        owner_user_id=current_user.id,
        dealer_user_id=dealer_user_id,
        page=page,
        page_size=page_size,
    )
    return result


# ========== 二级分销 ==========

@router.get("/sub-supply")
async def get_sub_supply_records(
    page: int = Query(default=1, ge=1, description="页码"),
    page_size: int = Query(default=20, ge=1, le=100, description="每页数量"),
    search: str = Query(default="", description="搜索关键词"),
    current_user: User = Depends(deps.require_permission("distribution", op="auto")),
    service: DockRecordService = Depends(get_dock_record_service),
):
    """获取可对接的一级分销商记录列表（二级分销货源广场）"""
    result = await service.get_dockable_sub_records_paginated(
        current_user_id=current_user.id,
        page=page,
        page_size=page_size,
        search=search,
    )
    return result


@router.post("/sub-dock-records", response_model=ApiResponse)
async def create_sub_dock_record(
    data: SubDockRecordCreate,
    current_user: User = Depends(deps.require_permission("distribution", op="auto")),
    service: DockRecordService = Depends(get_dock_record_service),
) -> ApiResponse:
    """创建二级对接记录"""
    result = await service.create_sub_dock_record(
        user_id=current_user.id,
        parent_dock_id=data.parent_dock_id,
        dock_name=data.dock_name,
        markup_amount=data.markup_amount,
        remark=data.remark,
    )
    if not result["success"]:
        return ApiResponse(success=False, message=result["message"])
    return ApiResponse(success=True, message=result["message"], data={"id": result["id"]})


@router.put("/dock-records/{record_id}/toggle-sub-dock", response_model=ApiResponse)
async def toggle_sub_dock(
    record_id: int,
    data: ToggleSubDockRequest,
    current_user: User = Depends(deps.require_permission("distribution", op="auto")),
    service: DockRecordService = Depends(get_dock_record_service),
) -> ApiResponse:
    """开放/关闭下级对接（一级分销商可操作自己的对接记录，管理员可操作任意记录）"""
    _, is_admin = resolve_owner_scope(current_user)
    success = await service.toggle_allow_sub_dock(record_id, current_user.id, data.allow, data.sub_dock_price, data.sub_dock_visibility, is_admin=is_admin)
    if not success:
        return ApiResponse(success=False, message="对接记录不存在或无权限（仅一级分销商可操作）")
    action = "开放" if data.allow else "关闭"
    return ApiResponse(success=True, message=f"{action}下级对接成功")


@router.put("/dock-records/{record_id}/cascade-status", response_model=ApiResponse)
async def cascade_update_status(
    record_id: int,
    data: CascadeStatusUpdate,
    current_user: User = Depends(deps.require_permission("distribution", op="auto")),
    service: DockRecordService = Depends(get_dock_record_service),
) -> ApiResponse:
    """更新对接记录状态（带级联禁用下级，卡券拥有者操作）"""
    result = await service.update_dock_record_status_with_cascade(
        record_id=record_id,
        owner_user_id=current_user.id,
        status=data.status,
        disable_reason=data.disable_reason,
    )
    if not result["success"]:
        return ApiResponse(success=False, message=result["message"])
    msg = result["message"]
    if result["cascade_count"] > 0:
        msg += f"，级联禁用了 {result['cascade_count']} 条下级对接记录"
    return ApiResponse(success=True, message=msg, data={"cascade_count": result["cascade_count"]})


@router.get("/sub-dealers")
async def get_sub_dealers(
    page: int = Query(default=1, ge=1, description="页码"),
    page_size: int = Query(default=20, ge=1, le=100, description="每页数量"),
    search: str = Query(default="", description="搜索关键词（用户名）"),
    current_user: User = Depends(deps.require_permission("distribution", op="auto")),
    service: DockRecordService = Depends(get_dock_record_service),
):
    """获取当前一级分销商的下级分销商列表"""
    result = await service.get_sub_dealers_paginated(
        source_user_id=current_user.id,
        page=page,
        page_size=page_size,
        search=search,
    )
    return result


@router.put("/sub-dealers/{record_id}/disable", response_model=ApiResponse)
async def disable_sub_dealer(
    record_id: int,
    disable_reason: Optional[str] = Query(default=None, description="禁用原因"),
    current_user: User = Depends(deps.require_permission("distribution", op="auto")),
    service: DockRecordService = Depends(get_dock_record_service),
) -> ApiResponse:
    """一级分销商禁用下级分销商的对接记录"""
    success = await service.disable_sub_dealer_record(
        record_id=record_id,
        source_user_id=current_user.id,
        disable_reason=disable_reason,
    )
    if not success:
        return ApiResponse(success=False, message="对接记录不存在或无权限")
    return ApiResponse(success=True, message="禁用成功")


@router.put("/sub-dealers/{record_id}/enable", response_model=ApiResponse)
async def enable_sub_dealer(
    record_id: int,
    current_user: User = Depends(deps.require_permission("distribution", op="auto")),
    service: DockRecordService = Depends(get_dock_record_service),
) -> ApiResponse:
    """一级分销商启用（恢复）下级分销商的对接记录"""
    success = await service.enable_sub_dealer_record(
        record_id=record_id,
        source_user_id=current_user.id,
    )
    if not success:
        return ApiResponse(success=False, message="对接记录不存在或无权限")
    return ApiResponse(success=True, message="启用成功")


@router.get("/sub-dealers/{dealer_user_id}/details")
async def get_sub_dealer_details(
    dealer_user_id: int,
    page: int = Query(default=1, ge=1, description="页码"),
    page_size: int = Query(default=20, ge=1, le=100, description="每页数量"),
    current_user: User = Depends(deps.require_permission("distribution", op="auto")),
    service: DockRecordService = Depends(get_dock_record_service),
):
    """获取某个下级分销商对接当前一级分销商的明细"""
    result = await service.get_sub_dealer_dock_details(
        source_user_id=current_user.id,
        dealer_user_id=dealer_user_id,
        page=page,
        page_size=page_size,
    )
    return result


