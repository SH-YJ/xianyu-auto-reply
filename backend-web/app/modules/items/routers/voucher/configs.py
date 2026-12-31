"""团购券配置管理路由。

功能：
1. 配置 CRUD + 分页列表（关键词过滤名称/说明）
2. 配置归属当前用户（owner_id），普通用户仅管理自己的配置，超管可见全部
3. 删除配置时级联清理其子数据（门店/套餐/使用规则）并解除商品绑定

说明：团购券配置是独立可复用的实体，门店适用/套餐/使用规则挂在 config_id 上，
多个商品（xy_catalog_items.voucher_config_id）可复用同一配置。
"""
from __future__ import annotations

import logging
from typing import Optional

from fastapi import APIRouter, Depends, Query
from pydantic import BaseModel, Field, field_validator
from sqlalchemy import delete, func, or_, select, update
from sqlalchemy.ext.asyncio import AsyncSession

from app.api import deps
from app.modules.items.routers.voucher._shared import _get_owned_config, escape_like as _escape_like
from common.models.user import User
from common.models.xy_catalog_item import XYCatalogItem
from common.models.xy_voucher_config import VoucherConfig
from common.models.xy_voucher_package import VoucherPackage
from common.models.xy_voucher_product_store import VoucherProductStore
from common.models.xy_voucher_usage_rule import VoucherUsageRule
from common.schemas.common import ApiResponse
from common.utils.crypto.auth_scope import resolve_owner_scope

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/voucher/configs", tags=["团购券配置"])


class ConfigUpsertRequest(BaseModel):
    """配置新增/更新请求体"""

    name: str = Field(min_length=1, max_length=100, description="配置名称")
    description: Optional[str] = Field(default=None, max_length=500, description="配置说明")

    @field_validator("name")
    @classmethod
    def strip_name(cls, value: str) -> str:
        text = value.strip()
        if not text:
            raise ValueError("配置名称不能为空白")
        return text

    @field_validator("description")
    @classmethod
    def strip_description(cls, value: Optional[str]) -> Optional[str]:
        if value is None:
            return None
        text = value.strip()
        return text or None


def _config_data(config: VoucherConfig) -> dict:
    """配置 ORM 对象转响应字典"""
    return {
        "id": config.id,
        "name": config.name,
        "description": config.description,
        "owner_id": config.owner_id,
        "created_at": config.created_at.isoformat() if config.created_at else None,
        "updated_at": config.updated_at.isoformat() if config.updated_at else None,
    }


@router.get("")
async def list_configs(
    page: int = Query(default=1, ge=1, description="页码"),
    page_size: int = Query(default=20, ge=1, le=100, description="每页数量"),
    keyword: str = Query(default="", max_length=100, description="关键词（配置名称/说明）"),
    current_user: User = Depends(deps.require_permission("items", op="auto")),
    session: AsyncSession = Depends(deps.get_db_session),
) -> ApiResponse:
    """分页查询团购券配置（按当前用户作用域过滤）"""
    owner_id, is_admin = resolve_owner_scope(current_user)
    conditions = []
    if not is_admin:
        conditions.append(VoucherConfig.owner_id == owner_id)
    if keyword.strip():
        like = f"%{_escape_like(keyword.strip())}%"
        # 关键词中 % 和 _ 已转义为字面量，按字面量匹配名称/说明
        conditions.append(
            or_(
                VoucherConfig.name.like(like, escape="\\"),
                VoucherConfig.description.like(like, escape="\\"),
            )
        )

    total = (
        await session.execute(select(func.count(VoucherConfig.id)).where(*conditions))
    ).scalar_one()
    configs: list[VoucherConfig] = []
    if total and (page - 1) * page_size < total:
        result = await session.execute(
            select(VoucherConfig)
            .where(*conditions)
            .order_by(VoucherConfig.updated_at.desc(), VoucherConfig.id.desc())
            .offset((page - 1) * page_size)
            .limit(page_size)
        )
        configs = list(result.scalars().all())

    return ApiResponse(
        success=True,
        message="查询成功",
        data={
            "list": [_config_data(c) for c in configs],
            "total": total,
            "page": page,
            "page_size": page_size,
            "total_pages": (total + page_size - 1) // page_size,
            "has_more": page * page_size < total,
        },
    )


@router.post("")
async def create_config(
    req: ConfigUpsertRequest,
    current_user: User = Depends(deps.require_permission("items", op="auto")),
    session: AsyncSession = Depends(deps.get_db_session),
) -> ApiResponse:
    """新增团购券配置（归属当前用户）"""
    config = VoucherConfig(
        owner_id=current_user.id,
        name=req.name,
        description=req.description,
    )
    session.add(config)
    await session.commit()
    await session.refresh(config)
    return ApiResponse(success=True, message="配置已创建", data=_config_data(config))


@router.put("/{config_id}")
async def update_config(
    config_id: int,
    req: ConfigUpsertRequest,
    current_user: User = Depends(deps.require_permission("items", op="auto")),
    session: AsyncSession = Depends(deps.get_db_session),
) -> ApiResponse:
    """更新团购券配置（仅限归属者/超管）"""
    config = await _get_owned_config(session, current_user, config_id)
    if config is None:
        return ApiResponse(success=False, message="配置不存在或无权操作")
    config.name = req.name
    config.description = req.description
    await session.commit()
    await session.refresh(config)
    return ApiResponse(success=True, message="配置已更新", data=_config_data(config))


@router.delete("/{config_id}")
async def delete_config(
    config_id: int,
    current_user: User = Depends(deps.require_permission("items", op="auto")),
    session: AsyncSession = Depends(deps.get_db_session),
) -> ApiResponse:
    """删除团购券配置（级联删除子数据并解除商品绑定）"""
    config = await _get_owned_config(session, current_user, config_id)
    if config is None:
        return ApiResponse(success=False, message="配置不存在或无权操作")
    # 子表无外键：手动级联清理配置下的门店/套餐/使用规则数据
    await session.execute(
        delete(VoucherProductStore).where(VoucherProductStore.config_id == config_id)
    )
    await session.execute(
        delete(VoucherPackage).where(VoucherPackage.config_id == config_id)
    )
    await session.execute(
        delete(VoucherUsageRule).where(VoucherUsageRule.config_id == config_id)
    )
    # 解除商品绑定（保留商品本身）
    await session.execute(
        update(XYCatalogItem)
        .where(XYCatalogItem.voucher_config_id == config_id)
        .values(voucher_config_id=None)
    )
    await session.delete(config)
    await session.commit()
    return ApiResponse(success=True, message="配置已删除")
