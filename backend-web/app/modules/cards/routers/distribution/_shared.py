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

async def get_card_service(session: AsyncSession = Depends(deps.get_db_session)) -> CardService:
    """获取卡券服务实例"""
    return CardService(session)


async def get_dock_record_service(session: AsyncSession = Depends(deps.get_db_session)) -> DockRecordService:
    """获取对接记录服务实例"""
    return DockRecordService(session)


async def get_fund_flow_service(session: AsyncSession = Depends(deps.get_db_session)) -> FundFlowService:
    """获取资金流水服务实例"""
    return FundFlowService(session)


# ========== Pydantic 模型 ==========

class DockRecordCreate(BaseModel):
    """创建对接记录请求"""
    card_id: int  # 来源卡券ID
    dock_name: str  # 对接名称
    markup_amount: Optional[str] = None  # 加价金额
    remark: Optional[str] = None  # 备注


class DockRecordUpdate(BaseModel):
    """更新对接记录请求"""
    dock_name: Optional[str] = None  # 对接名称
    markup_amount: Optional[str] = None  # 加价金额
    remark: Optional[str] = None  # 备注
    status: Optional[bool] = None  # 对接状态
    disable_reason: Optional[str] = None  # 禁用原因


class SubDockRecordCreate(BaseModel):
    """创建二级对接记录请求"""
    parent_dock_id: int  # 上级对接记录ID
    dock_name: str  # 对接名称
    markup_amount: Optional[str] = None  # 加价金额
    remark: Optional[str] = None  # 备注


class ToggleSubDockRequest(BaseModel):
    """开放/关闭下级对接请求"""
    allow: bool  # 是否允许下级对接
    sub_dock_price: Optional[str] = None  # 给下级的对接价格
    sub_dock_visibility: Optional[str] = None  # 下级对接可见性：public/dealer_only


class CascadeStatusUpdate(BaseModel):
    """级联状态更新请求"""
    status: bool  # 启用/禁用状态
    disable_reason: Optional[str] = None  # 禁用原因


