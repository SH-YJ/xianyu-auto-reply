"""团购券门店管理路由。

功能：
1. 门店 CRUD + 分页列表（city/brand/关键词过滤）+ 按品牌聚合查询（供「按品牌查看」）
2. 门店归属当前用户（owner_id），普通用户仅管理自己的门店，超管可见全部

说明：门店是"门店库"维度的资源（非商品维度），供团购券配置选择适用门店时引用。
"""
from __future__ import annotations

import logging
from typing import List, Optional

from fastapi import APIRouter, Depends, Query
from pydantic import BaseModel, Field, field_validator
from sqlalchemy import String, cast, func, or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.api import deps
from app.modules.items.routers.voucher._shared import escape_like as _escape_like
from common.models.user import User
from common.models.xy_voucher_store import VoucherStore
from common.schemas.common import ApiResponse
from common.utils.crypto.auth_scope import resolve_owner_scope

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/voucher/stores", tags=["团购券门店"])


class StoreUpsertRequest(BaseModel):
    """门店新增/更新请求体"""

    brand: str = Field(min_length=1, max_length=120, description="品牌名称")
    city: str = Field(min_length=1, max_length=64, description="门店所在城市")
    store_name: str = Field(min_length=1, max_length=200, description="门店名称")
    aliases: List[str] = Field(
        default_factory=list, max_length=50, description="门店别名列表（用于模糊匹配，最多 50 条）"
    )
    address: Optional[str] = Field(default=None, max_length=500, description="门店详细地址")
    status: str = Field(default="active", pattern="^(active|inactive)$", description="状态")

    @field_validator("aliases")
    @classmethod
    def normalize_aliases(cls, value: List[str]) -> List[str]:
        """别名去空格去重去空项，单条不超过 200 字符"""
        cleaned: List[str] = []
        for alias in value:
            text = alias.strip()
            if text and text not in cleaned:
                if len(text) > 200:
                    raise ValueError("单个别名长度不能超过 200 字符")
                cleaned.append(text)
        return cleaned

    @field_validator("brand", "city", "store_name")
    @classmethod
    def strip_required(cls, value: str) -> str:
        text = value.strip()
        if not text:
            raise ValueError("不能为空白")
        return text

    @field_validator("address")
    @classmethod
    def strip_optional(cls, value: Optional[str]) -> Optional[str]:
        if value is None:
            return None
        text = value.strip()
        return text or None


def _store_data(store: VoucherStore) -> dict:
    """门店 ORM 对象转响应字典"""
    return {
        "id": store.id,
        "brand": store.brand,
        "city": store.city,
        "store_name": store.store_name,
        "aliases": store.aliases or [],
        "address": store.address,
        "status": store.status,
        "owner_id": store.owner_id,
        "created_at": store.created_at.isoformat() if store.created_at else None,
        "updated_at": store.updated_at.isoformat() if store.updated_at else None,
    }


async def _get_owned_store(
    session: AsyncSession, current_user: User, store_id: int
) -> Optional[VoucherStore]:
    """按归属作用域取单条门店；普通用户仅能操作自己的门店"""
    owner_id, is_admin = resolve_owner_scope(current_user)
    conditions = [VoucherStore.id == store_id]
    if not is_admin:
        conditions.append(VoucherStore.owner_id == owner_id)
    result = await session.execute(select(VoucherStore).where(*conditions).limit(1))
    return result.scalar_one_or_none()


@router.get("")
async def list_stores(
    page: int = Query(default=1, ge=1, description="页码"),
    page_size: int = Query(default=20, ge=1, le=100, description="每页数量"),
    city: str = Query(default="", max_length=64, description="城市过滤"),
    brand: str = Query(default="", max_length=120, description="品牌过滤"),
    keyword: str = Query(
        default="", max_length=255, description="关键词（门店名/品牌/城市/别名/地址）"
    ),
    status: str = Query(default="", pattern="^(active|inactive)?$", description="状态过滤"),
    current_user: User = Depends(deps.require_permission("items", op="auto")),
    session: AsyncSession = Depends(deps.get_db_session),
) -> ApiResponse:
    """分页查询门店库（按当前用户作用域过滤；关键词模糊匹配门店名/品牌/城市/别名/地址）"""
    owner_id, is_admin = resolve_owner_scope(current_user)
    conditions = []
    if not is_admin:
        conditions.append(VoucherStore.owner_id == owner_id)
    if city.strip():
        conditions.append(VoucherStore.city == city.strip())
    if brand.strip():
        conditions.append(VoucherStore.brand == brand.strip())
    if status:
        conditions.append(VoucherStore.status == status)
    if keyword.strip():
        like = f"%{_escape_like(keyword.strip())}%"
        # 别名是 JSON 数组，MySQL/SQLite 方言不同，这里 CAST 成文本后统一 LIKE 模糊匹配；
        # 关键词中 % 和 _ 已转义为字面量
        conditions.append(
            or_(
                VoucherStore.store_name.like(like, escape="\\"),
                VoucherStore.brand.like(like, escape="\\"),
                VoucherStore.city.like(like, escape="\\"),
                VoucherStore.address.like(like, escape="\\"),
                cast(VoucherStore.aliases, String).like(like, escape="\\"),
            )
        )

    total = (
        await session.execute(select(func.count(VoucherStore.id)).where(*conditions))
    ).scalar_one()
    stores: list[VoucherStore] = []
    if total and (page - 1) * page_size < total:
        result = await session.execute(
            select(VoucherStore)
            .where(*conditions)
            .order_by(VoucherStore.updated_at.desc(), VoucherStore.id.desc())
            .offset((page - 1) * page_size)
            .limit(page_size)
        )
        stores = list(result.scalars().all())

    return ApiResponse(
        success=True,
        message="查询成功",
        data={
            "list": [_store_data(s) for s in stores],
            "total": total,
            "page": page,
            "page_size": page_size,
            "total_pages": (total + page_size - 1) // page_size,
            "has_more": page * page_size < total,
        },
    )


@router.get("/brands")
async def list_store_brands(
    keyword: str = Query(default="", max_length=120, description="品牌关键词（模糊匹配）"),
    city: str = Query(default="", max_length=64, description="城市过滤"),
    status: str = Query(default="", pattern="^(active|inactive)?$", description="状态过滤"),
    current_user: User = Depends(deps.require_permission("items", op="auto")),
    session: AsyncSession = Depends(deps.get_db_session),
) -> ApiResponse:
    """按品牌聚合查询门店数量（按当前用户作用域过滤，支持城市/状态/关键词过滤，供「按品牌查看」使用）"""
    owner_id, is_admin = resolve_owner_scope(current_user)
    conditions = []
    if not is_admin:
        conditions.append(VoucherStore.owner_id == owner_id)
    if city.strip():
        conditions.append(VoucherStore.city == city.strip())
    if status:
        conditions.append(VoucherStore.status == status)
    if keyword.strip():
        like = f"%{_escape_like(keyword.strip())}%"
        conditions.append(VoucherStore.brand.like(like, escape="\\"))

    result = await session.execute(
        select(VoucherStore.brand, func.count(VoucherStore.id))
        .where(*conditions)
        .group_by(VoucherStore.brand)
        .order_by(VoucherStore.brand.asc())
    )
    data = [
        {"brand": brand, "store_count": int(store_count)}
        for brand, store_count in result.all()
    ]
    return ApiResponse(success=True, message="查询成功", data=data)


@router.post("")
async def create_store(
    req: StoreUpsertRequest,
    current_user: User = Depends(deps.require_permission("items", op="auto")),
    session: AsyncSession = Depends(deps.get_db_session),
) -> ApiResponse:
    """新增门店（归属当前用户）"""
    store = VoucherStore(
        owner_id=current_user.id,
        brand=req.brand,
        city=req.city,
        store_name=req.store_name,
        aliases=req.aliases,
        address=req.address,
        status=req.status,
    )
    session.add(store)
    await session.commit()
    await session.refresh(store)
    return ApiResponse(success=True, message="门店已创建", data=_store_data(store))


@router.put("/{store_id}")
async def update_store(
    store_id: int,
    req: StoreUpsertRequest,
    current_user: User = Depends(deps.require_permission("items", op="auto")),
    session: AsyncSession = Depends(deps.get_db_session),
) -> ApiResponse:
    """更新门店（仅限归属者/超管）"""
    store = await _get_owned_store(session, current_user, store_id)
    if store is None:
        return ApiResponse(success=False, message="门店不存在或无权操作")
    store.brand = req.brand
    store.city = req.city
    store.store_name = req.store_name
    store.aliases = req.aliases
    store.address = req.address
    store.status = req.status
    await session.commit()
    await session.refresh(store)
    return ApiResponse(success=True, message="门店已更新", data=_store_data(store))


@router.delete("/{store_id}")
async def delete_store(
    store_id: int,
    current_user: User = Depends(deps.require_permission("items", op="auto")),
    session: AsyncSession = Depends(deps.get_db_session),
) -> ApiResponse:
    """删除门店（同时清理配置-门店关联）"""
    store = await _get_owned_store(session, current_user, store_id)
    if store is None:
        return ApiResponse(success=False, message="门店不存在或无权操作")
    # 清理引用该门店的配置关联（xy_voucher_product_stores 无外键，需手动清理）
    from common.models.xy_voucher_product_store import VoucherProductStore

    result = await session.execute(
        select(VoucherProductStore).where(VoucherProductStore.store_id == store_id)
    )
    for relation in result.scalars().all():
        await session.delete(relation)
    await session.delete(store)
    await session.commit()
    return ApiResponse(success=True, message="门店已删除")
