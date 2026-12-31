"""团购券配置套餐管理路由。

功能：
1. 按 config_id 查询套餐列表
2. 单条 CRUD
3. 批量保存（同配置全量替换模式）

写入侧校验：config_id 必须归属当前用户。
"""
from __future__ import annotations

import logging
from decimal import Decimal, InvalidOperation
from typing import Optional

from fastapi import APIRouter, Depends, Query
from pydantic import BaseModel, Field, field_validator
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.api import deps
from app.modules.items.routers.voucher._shared import _get_owned_config
from common.models.user import User
from common.models.xy_voucher_package import VoucherPackage
from common.schemas.common import ApiResponse

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/voucher/packages", tags=["团购券套餐"])


class PackageUpsertRequest(BaseModel):
    """套餐新增/更新请求体"""

    config_id: int = Field(ge=1, description="团购券配置ID")
    package_name: str = Field(min_length=1, max_length=200, description="套餐名称")
    people_count: Optional[int] = Field(default=None, ge=1, le=999, description="适用人数（可空）")
    package_content: Optional[str] = Field(default=None, max_length=20000, description="套餐内容明细")
    # 与 Numeric(10,2) 列定义一致：0 <= price < 10^8，两位小数
    price: Optional[str] = Field(default=None, description="套餐价格（元），字符串两位小数")
    sort_order: int = Field(default=0, ge=0, le=99999, description="排序序号（越小越靠前）")
    status: str = Field(default="active", pattern="^(active|inactive)$", description="状态")

    @field_validator("package_name")
    @classmethod
    def strip_name(cls, value: str) -> str:
        text = value.strip()
        if not text:
            raise ValueError("套餐名称不能为空白")
        return text

    @field_validator("package_content")
    @classmethod
    def strip_content(cls, value: Optional[str]) -> Optional[str]:
        if value is None:
            return None
        text = value.strip()
        return text or None

    @field_validator("price")
    @classmethod
    def parse_price(cls, value: Optional[str]) -> Optional[Decimal]:
        """前端传字符串价格，这里统一解析为 Decimal（保留两位小数）"""
        if value is None or str(value).strip() == "":
            return None
        try:
            parsed = Decimal(str(value).strip()).quantize(Decimal("0.01"))
        except (InvalidOperation, ValueError):
            raise ValueError("套餐价格格式不正确")
        # NaN/Infinity 的两端界比较均返回 False，会漏过范围检查进入 ORM
        # （MySQL 报 500，SQLite 静默写 NULL），必须显式拒绝
        if not parsed.is_finite():
            raise ValueError("套餐价格格式不正确")
        # Numeric(10,2)：最大 99999999.99
        if parsed < 0 or parsed > Decimal("99999999.99"):
            raise ValueError("套餐价格需在 0 ~ 99999999.99 之间")
        return parsed


# 批量保存单条套餐输入（不含 config_id，由外层统一提供）
class PackageEntryInput(BaseModel):
    """批量保存时的单条套餐输入"""

    package_name: str = Field(min_length=1, max_length=200, description="套餐名称")
    people_count: Optional[int] = Field(default=None, ge=1, le=999, description="适用人数（可空）")
    package_content: Optional[str] = Field(default=None, max_length=20000, description="套餐内容明细")
    price: Optional[str] = Field(default=None, description="套餐价格（元），字符串两位小数")
    sort_order: int = Field(default=0, ge=0, le=99999, description="排序序号（越小越靠前）")
    status: str = Field(default="active", pattern="^(active|inactive)$", description="状态")

    @field_validator("package_name")
    @classmethod
    def strip_name(cls, value: str) -> str:
        text = value.strip()
        if not text:
            raise ValueError("套餐名称不能为空白")
        return text

    @field_validator("package_content")
    @classmethod
    def strip_content(cls, value: Optional[str]) -> Optional[str]:
        if value is None:
            return None
        text = value.strip()
        return text or None

    @field_validator("price")
    @classmethod
    def parse_price(cls, value: Optional[str]) -> Optional[Decimal]:
        if value is None or str(value).strip() == "":
            return None
        try:
            parsed = Decimal(str(value).strip()).quantize(Decimal("0.01"))
        except (InvalidOperation, ValueError):
            raise ValueError("套餐价格格式不正确")
        # 同上：NaN/Infinity 显式拒绝，防止漏过范围检查
        if not parsed.is_finite():
            raise ValueError("套餐价格格式不正确")
        if parsed < 0 or parsed > Decimal("99999999.99"):
            raise ValueError("套餐价格需在 0 ~ 99999999.99 之间")
        return parsed


class PackageBatchRequest(BaseModel):
    """套餐批量保存请求（全量替换该配置的套餐列表，单次最多 100 条）"""

    config_id: int = Field(ge=1, description="团购券配置ID")
    packages: list[PackageEntryInput] = Field(
        default_factory=list, max_length=100, description="套餐列表（全量替换，≤100）"
    )


def _package_data(package: VoucherPackage) -> dict:
    """套餐 ORM 对象转响应字典"""
    return {
        "id": package.id,
        "config_id": package.config_id,
        "package_name": package.package_name,
        "people_count": package.people_count,
        "package_content": package.package_content,
        "price": str(package.price) if package.price is not None else None,
        "sort_order": package.sort_order,
        "status": package.status,
        "created_at": package.created_at.isoformat() if package.created_at else None,
        "updated_at": package.updated_at.isoformat() if package.updated_at else None,
    }


@router.get("")
async def list_packages(
    config_id: int = Query(..., ge=1, description="团购券配置ID"),
    current_user: User = Depends(deps.require_permission("items", op="auto")),
    session: AsyncSession = Depends(deps.get_db_session),
) -> ApiResponse:
    """按配置查询套餐列表（sort_order 升序）"""
    if await _get_owned_config(session, current_user, config_id) is None:
        return ApiResponse(success=False, message="团购券配置不存在或无权访问")
    result = await session.execute(
        select(VoucherPackage)
        .where(VoucherPackage.config_id == config_id)
        .order_by(VoucherPackage.sort_order.asc(), VoucherPackage.id.asc())
    )
    return ApiResponse(
        success=True, message="查询成功", data=[_package_data(p) for p in result.scalars().all()]
    )


@router.post("")
async def create_package(
    req: PackageUpsertRequest,
    current_user: User = Depends(deps.require_permission("items", op="auto")),
    session: AsyncSession = Depends(deps.get_db_session),
) -> ApiResponse:
    """新增套餐"""
    if await _get_owned_config(session, current_user, req.config_id) is None:
        return ApiResponse(success=False, message="团购券配置不存在或无权操作")
    package = VoucherPackage(
        config_id=req.config_id,
        package_name=req.package_name,
        people_count=req.people_count,
        package_content=req.package_content,
        price=req.price,
        sort_order=req.sort_order,
        status=req.status,
    )
    session.add(package)
    await session.commit()
    await session.refresh(package)
    return ApiResponse(success=True, message="套餐已创建", data=_package_data(package))


@router.put("/{package_id}")
async def update_package(
    package_id: int,
    req: PackageUpsertRequest,
    current_user: User = Depends(deps.require_permission("items", op="auto")),
    session: AsyncSession = Depends(deps.get_db_session),
) -> ApiResponse:
    """更新套餐（先校验套餐原 config 归属）"""
    result = await session.execute(
        select(VoucherPackage).where(VoucherPackage.id == package_id).limit(1)
    )
    package = result.scalar_one_or_none()
    if package is None:
        return ApiResponse(success=False, message="套餐不存在或无权操作")
    if await _get_owned_config(session, current_user, package.config_id) is None:
        return ApiResponse(success=False, message="套餐不存在或无权操作")
    if req.config_id != package.config_id:
        return ApiResponse(success=False, message="不能跨配置移动套餐")

    package.package_name = req.package_name
    package.people_count = req.people_count
    package.package_content = req.package_content
    package.price = req.price
    package.sort_order = req.sort_order
    package.status = req.status
    await session.commit()
    await session.refresh(package)
    return ApiResponse(success=True, message="套餐已更新", data=_package_data(package))


@router.delete("/{package_id}")
async def delete_package(
    package_id: int,
    current_user: User = Depends(deps.require_permission("items", op="auto")),
    session: AsyncSession = Depends(deps.get_db_session),
) -> ApiResponse:
    """删除套餐"""
    result = await session.execute(
        select(VoucherPackage).where(VoucherPackage.id == package_id).limit(1)
    )
    package = result.scalar_one_or_none()
    if package is None:
        return ApiResponse(success=False, message="套餐不存在或无权操作")
    if await _get_owned_config(session, current_user, package.config_id) is None:
        return ApiResponse(success=False, message="套餐不存在或无权操作")
    await session.delete(package)
    await session.commit()
    return ApiResponse(success=True, message="套餐已删除")


@router.post("/batch")
async def batch_save_packages(
    req: PackageBatchRequest,
    current_user: User = Depends(deps.require_permission("items", op="auto")),
    session: AsyncSession = Depends(deps.get_db_session),
) -> ApiResponse:
    """批量保存套餐（同配置全量替换模式）"""
    if await _get_owned_config(session, current_user, req.config_id) is None:
        return ApiResponse(success=False, message="团购券配置不存在或无权操作")

    result = await session.execute(
        select(VoucherPackage).where(VoucherPackage.config_id == req.config_id)
    )
    for package in result.scalars().all():
        await session.delete(package)
    await session.flush()

    for entry in req.packages:
        session.add(
            VoucherPackage(
                config_id=req.config_id,
                package_name=entry.package_name,
                people_count=entry.people_count,
                package_content=entry.package_content,
                price=entry.price,
                sort_order=entry.sort_order,
                status=entry.status,
            )
        )
    await session.commit()

    result = await session.execute(
        select(VoucherPackage)
        .where(VoucherPackage.config_id == req.config_id)
        .order_by(VoucherPackage.sort_order.asc(), VoucherPackage.id.asc())
    )
    return ApiResponse(
        success=True,
        message="套餐已保存",
        data=[_package_data(p) for p in result.scalars().all()],
    )
