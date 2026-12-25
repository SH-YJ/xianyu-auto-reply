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

# ========== 货源管理（对接码绑定） ==========

class DockCodeBindRequest(BaseModel):
    """绑定对接码请求"""
    dock_code: str  # 对接码


@router.get("/source-bindings")
async def get_source_bindings(
    current_user: User = Depends(deps.require_permission("distribution", op="auto")),
    session: AsyncSession = Depends(deps.get_db_session),
):
    """获取当前用户已绑定的货源列表"""
    from sqlalchemy import select
    from common.models.dock_code_binding import DockCodeBinding
    from common.models.user import User as UserModel

    stmt = (
        select(DockCodeBinding, UserModel.username)
        .join(UserModel, UserModel.id == DockCodeBinding.target_user_id)
        .where(DockCodeBinding.user_id == current_user.id)
        .order_by(DockCodeBinding.created_at.desc())
    )
    result = await session.execute(stmt)
    rows = result.all()
    data = []
    for binding, username in rows:
        data.append({
            "id": binding.id,
            "dock_code": binding.dock_code,
            "target_user_id": binding.target_user_id,
            "target_username": username,
            "created_at": safe_isoformat(binding.created_at),
        })
    return ApiResponse(success=True, data=data)


@router.post("/source-bindings", response_model=ApiResponse)
async def bind_dock_code(
    data: DockCodeBindRequest,
    current_user: User = Depends(deps.require_permission("distribution", op="auto")),
    session: AsyncSession = Depends(deps.get_db_session),
):
    """通过对接码绑定货源供应商"""
    from sqlalchemy import select
    from sqlalchemy.exc import IntegrityError
    from common.models.dock_code_binding import DockCodeBinding
    from common.models.user import User as UserModel

    code = data.dock_code.strip().upper()
    if not code:
        return ApiResponse(success=False, message="对接码不能为空")

    # 查找对接码对应的用户
    stmt = select(UserModel).where(UserModel.dock_code == code)
    result = await session.execute(stmt)
    target_user = result.scalar_one_or_none()
    if not target_user:
        return ApiResponse(success=False, message="对接码无效，未找到对应的供应商")

    if target_user.id == current_user.id:
        return ApiResponse(success=False, message="不能绑定自己的对接码")

    # 检查是否已绑定
    check_stmt = select(DockCodeBinding).where(
        DockCodeBinding.user_id == current_user.id,
        DockCodeBinding.target_user_id == target_user.id,
    )
    existing = await session.execute(check_stmt)
    if existing.scalar_one_or_none():
        return ApiResponse(success=False, message="已绑定该供应商的对接码")

    # 创建绑定
    binding = DockCodeBinding(
        user_id=current_user.id,
        dock_code=code,
        target_user_id=target_user.id,
    )
    session.add(binding)
    try:
        await session.commit()
    except IntegrityError:
        await session.rollback()
        return ApiResponse(success=False, message="绑定失败，可能已绑定该供应商")

    return ApiResponse(success=True, message=f"已成功绑定供应商 {target_user.username}")


@router.delete("/source-bindings/{binding_id}", response_model=ApiResponse)
async def unbind_dock_code(
    binding_id: int,
    current_user: User = Depends(deps.require_permission("distribution", op="auto")),
    session: AsyncSession = Depends(deps.get_db_session),
):
    """解绑货源供应商，同时删除相关的一级和二级对接记录"""
    from sqlalchemy import select, delete as sql_delete
    from common.models.dock_code_binding import DockCodeBinding
    from common.models.dock_record import DockRecord
    from common.models.card import Card

    # 确认归属
    stmt = select(DockCodeBinding).where(
        DockCodeBinding.id == binding_id,
        DockCodeBinding.user_id == current_user.id,
    )
    result = await session.execute(stmt)
    binding = result.scalar_one_or_none()
    if not binding:
        return ApiResponse(success=False, message="绑定记录不存在")

    target_user_id = binding.target_user_id

    # 查出当前用户对接该供应商卡券的所有一级对接记录ID
    level1_ids_stmt = (
        select(DockRecord.id)
        .join(Card, Card.id == DockRecord.card_id)
        .where(
            DockRecord.user_id == current_user.id,
            DockRecord.level == 1,
            Card.user_id == target_user_id,
        )
    )
    level1_result = await session.execute(level1_ids_stmt)
    level1_ids = [row[0] for row in level1_result.all()]

    if level1_ids:
        # 先删除这些一级记录下的所有二级对接记录
        await session.execute(
            sql_delete(DockRecord).where(DockRecord.parent_dock_id.in_(level1_ids))
        )
        # 再删除一级对接记录
        await session.execute(
            sql_delete(DockRecord).where(DockRecord.id.in_(level1_ids))
        )

    # 删除绑定记录
    await session.delete(binding)
    await session.commit()
    return ApiResponse(success=True, message="已解绑，相关对接记录已清除")


# ========== 对接我的（供应商视角） ==========

@router.get("/bound-to-me")
async def get_bound_to_me(
    current_user: User = Depends(deps.require_permission("distribution", op="auto")),
    session: AsyncSession = Depends(deps.get_db_session),
):
    """获取所有绑定了当前用户对接码的分销商列表"""
    from sqlalchemy import select, func
    from common.models.dock_code_binding import DockCodeBinding
    from common.models.user import User as UserModel
    from common.models.dock_record import DockRecord
    from common.models.card import Card

    stmt = (
        select(DockCodeBinding, UserModel.username)
        .join(UserModel, UserModel.id == DockCodeBinding.user_id)
        .where(DockCodeBinding.target_user_id == current_user.id)
        .order_by(DockCodeBinding.created_at.desc())
    )
    result = await session.execute(stmt)
    rows = result.all()

    data = []
    for binding, username in rows:
        # 统计该分销商对接了当前供应商多少卡券
        count_stmt = (
            select(func.count(DockRecord.id))
            .join(Card, Card.id == DockRecord.card_id)
            .where(
                DockRecord.user_id == binding.user_id,
                DockRecord.level == 1,
                Card.user_id == current_user.id,
            )
        )
        count_result = await session.execute(count_stmt)
        dock_count = count_result.scalar() or 0

        data.append({
            "id": binding.id,
            "user_id": binding.user_id,
            "username": username,
            "dock_code": binding.dock_code,
            "dock_count": dock_count,
            "created_at": safe_isoformat(binding.created_at),
        })
    return ApiResponse(success=True, data=data)



@router.delete("/bound-to-me/{binding_id}", response_model=ApiResponse)
async def remove_bound_user(
    binding_id: int,
    current_user: User = Depends(deps.require_permission("distribution", op="auto")),
    session: AsyncSession = Depends(deps.get_db_session),
):
    """删除绑定了当前用户对接码的分销商，同时级联删除对接记录"""
    from sqlalchemy import select, delete as sql_delete
    from common.models.dock_code_binding import DockCodeBinding
    from common.models.dock_record import DockRecord
    from common.models.card import Card

    # 确认归属：必须是绑定到当前用户的记录
    stmt = select(DockCodeBinding).where(
        DockCodeBinding.id == binding_id,
        DockCodeBinding.target_user_id == current_user.id,
    )
    result = await session.execute(stmt)
    binding = result.scalar_one_or_none()
    if not binding:
        return ApiResponse(success=False, message="记录不存在")

    distributor_user_id = binding.user_id

    # 查出该分销商对接当前供应商卡券的所有一级对接记录ID
    level1_ids_stmt = (
        select(DockRecord.id)
        .join(Card, Card.id == DockRecord.card_id)
        .where(
            DockRecord.user_id == distributor_user_id,
            DockRecord.level == 1,
            Card.user_id == current_user.id,
        )
    )
    level1_result = await session.execute(level1_ids_stmt)
    level1_ids = [row[0] for row in level1_result.all()]

    if level1_ids:
        # 先删除二级对接记录
        await session.execute(
            sql_delete(DockRecord).where(DockRecord.parent_dock_id.in_(level1_ids))
        )
        # 再删除一级对接记录
        await session.execute(
            sql_delete(DockRecord).where(DockRecord.id.in_(level1_ids))
        )

    # 删除绑定记录
    await session.delete(binding)
    await session.commit()
    return ApiResponse(success=True, message="已删除，相关对接记录已清除")
