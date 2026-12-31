"""团购券配置-门店关联路由。

功能：
1. 按 config_id 查询该配置的适用门店列表
2. 批量设置（一次提交该配置的门店适用列表，全量替换）
3. 修改单条关联的 usable

写入侧校验：config_id 必须归属当前用户（超管可操作任意配置）；所引用 store_id
普通用户须与配置同属一个用户，超管可跨归属引用（仅校验门店存在）。
"""
from __future__ import annotations

import logging

from fastapi import APIRouter, Depends, Query
from pydantic import BaseModel, Field
from sqlalchemy import delete, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.api import deps
from app.modules.items.routers.voucher._shared import _get_owned_config
from common.models.user import User
from common.models.xy_voucher_product_store import VoucherProductStore
from common.models.xy_voucher_store import VoucherStore
from common.schemas.common import ApiResponse
from common.utils.crypto.auth_scope import resolve_owner_scope

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/voucher/config-stores", tags=["团购券配置门店"])


class ConfigStoreEntry(BaseModel):
    """批量设置时的单条门店关联"""

    store_id: int = Field(ge=1, description="门店ID")
    usable: bool = Field(default=True, description="该配置券在此门店是否可用")


class ConfigStoreBatchRequest(BaseModel):
    """配置适用门店批量设置请求（全量替换，单次最多 100 条门店）"""

    config_id: int = Field(ge=1, description="团购券配置ID")
    stores: list[ConfigStoreEntry] = Field(
        default_factory=list, max_length=100, description="门店适用列表（全量替换，≤100）"
    )


class ConfigStoreUpdateRequest(BaseModel):
    """单条关联 usable 修改请求

    只有显式传入的字段才会更新（通过 model_fields_set 判断）。
    """

    usable: bool | None = Field(default=None, description="是否可用；不传保持原值")


def _relation_data(relation: VoucherProductStore, store: VoucherStore | None = None) -> dict:
    """关联记录转响应字典（附带门店基础信息，便于前端展示）"""
    data = {
        "id": relation.id,
        "config_id": relation.config_id,
        "store_id": relation.store_id,
        "usable": bool(relation.usable),
        "created_at": relation.created_at.isoformat() if relation.created_at else None,
        "updated_at": relation.updated_at.isoformat() if relation.updated_at else None,
    }
    if store is not None:
        data.update(
            {
                "brand": store.brand,
                "city": store.city,
                "store_name": store.store_name,
                "address": store.address,
                "status": store.status,
            }
        )
    return data


async def _scoped_store_ids(
    session: AsyncSession, owner_id: int | None, store_ids: list[int]
) -> set[int]:
    """查询给定门店ID中可用的集合（批量与单条写入统一归属口径）。

    - owner_id 为 None（超管）：仅校验门店ID存在，不限归属
    - owner_id 非 None（普通用户）：仅保留属于该 owner 的门店
    """
    if not store_ids:
        return set()
    conditions = [VoucherStore.id.in_(store_ids)]
    if owner_id is not None:
        conditions.append(VoucherStore.owner_id == owner_id)
    result = await session.execute(select(VoucherStore.id).where(*conditions))
    return {row[0] for row in result.all()}


@router.get("")
async def list_config_stores(
    config_id: int = Query(..., ge=1, description="团购券配置ID"),
    current_user: User = Depends(deps.require_permission("items", op="auto")),
    session: AsyncSession = Depends(deps.get_db_session),
) -> ApiResponse:
    """按配置查询适用门店列表（JOIN 门店信息；普通用户仅返回与配置同属一个用户的门店，超管可跨归属）"""
    _, is_admin = resolve_owner_scope(current_user)
    config = await _get_owned_config(session, current_user, config_id)
    if config is None:
        return ApiResponse(success=False, message="团购券配置不存在或无权访问")
    conditions = [VoucherProductStore.config_id == config_id]
    if not is_admin:
        conditions.append(VoucherStore.owner_id == config.owner_id)
    result = await session.execute(
        select(VoucherProductStore, VoucherStore)
        .join(VoucherStore, VoucherStore.id == VoucherProductStore.store_id)
        .where(*conditions)
        .order_by(VoucherStore.city.asc(), VoucherStore.id.asc())
    )
    return ApiResponse(
        success=True,
        message="查询成功",
        data=[_relation_data(relation, store) for relation, store in result.all()],
    )


@router.post("/batch")
async def batch_set_config_stores(
    req: ConfigStoreBatchRequest,
    current_user: User = Depends(deps.require_permission("items", op="auto")),
    session: AsyncSession = Depends(deps.get_db_session),
) -> ApiResponse:
    """批量设置配置适用门店（全量替换该配置的关联列表）

    普通用户全量替换仅作用于同归属门店关联，保留超管建立的跨归属关联；
    超管全量替换删除该配置的全部关联后重建。
    """
    _, is_admin = resolve_owner_scope(current_user)
    config = await _get_owned_config(session, current_user, req.config_id)
    if config is None:
        return ApiResponse(success=False, message="团购券配置不存在或无权操作")

    # 入参去重（同一 store_id 只保留最后一条）
    entries: dict[int, ConfigStoreEntry] = {}
    for entry in req.stores:
        entries[entry.store_id] = entry

    # 超管跨归属引用门店时仅校验门店存在；普通用户须与配置同属一个用户
    # 只按本次提交的 store_id 做 IN 查询，避免全量拉取门店ID
    visible_set = await _scoped_store_ids(
        session, None if is_admin else config.owner_id, list(entries.keys())
    )
    invalid = [sid for sid in entries if sid not in visible_set]
    if invalid:
        message = (
            f"门店不存在：{invalid[:5]}"
            if is_admin
            else f"门店不存在或无权引用（须与配置同属一个用户）：{invalid[:5]}"
        )
        return ApiResponse(success=False, message=message)

    # 全量替换：先删旧关联，再写新关联。
    # 超管删除该配置的全部关联；普通用户只删除同归属门店关联，
    # 保留超管建立的跨归属关联（子查询限定，孤儿关联不误删）
    delete_conditions = [VoucherProductStore.config_id == req.config_id]
    if not is_admin:
        delete_conditions.append(
            VoucherProductStore.store_id.in_(
                select(VoucherStore.id).where(VoucherStore.owner_id == config.owner_id)
            )
        )
    await session.execute(delete(VoucherProductStore).where(*delete_conditions))
    await session.flush()

    for store_id, entry in entries.items():
        session.add(
            VoucherProductStore(
                config_id=req.config_id,
                store_id=store_id,
                usable=entry.usable,
            )
        )
    await session.commit()

    # 返回替换后的完整列表（与列表接口一致；普通用户按门店归属过滤作防御纵深，超管可跨归属）
    conditions = [VoucherProductStore.config_id == req.config_id]
    if not is_admin:
        conditions.append(VoucherStore.owner_id == config.owner_id)
    result = await session.execute(
        select(VoucherProductStore, VoucherStore)
        .join(VoucherStore, VoucherStore.id == VoucherProductStore.store_id)
        .where(*conditions)
        .order_by(VoucherStore.city.asc(), VoucherStore.id.asc())
    )
    return ApiResponse(
        success=True,
        message="门店适用列表已保存",
        data=[_relation_data(relation, store) for relation, store in result.all()],
    )


@router.put("/{relation_id}")
async def update_config_store(
    relation_id: int,
    req: ConfigStoreUpdateRequest,
    current_user: User = Depends(deps.require_permission("items", op="auto")),
    session: AsyncSession = Depends(deps.get_db_session),
) -> ApiResponse:
    """修改单条关联的 usable（普通用户校验配置与门店归属，超管可跨归属）"""
    _, is_admin = resolve_owner_scope(current_user)
    result = await session.execute(
        select(VoucherProductStore, VoucherStore.owner_id)
        .join(VoucherStore, VoucherStore.id == VoucherProductStore.store_id)
        .where(VoucherProductStore.id == relation_id)
        .limit(1)
    )
    row = result.first()
    if row is None:
        return ApiResponse(success=False, message="关联记录不存在或无权操作")
    relation, store_owner_id = row
    config = await _get_owned_config(session, current_user, relation.config_id)
    if config is None:
        return ApiResponse(success=False, message="团购券配置不存在或无权操作")
    if not is_admin and int(store_owner_id) != int(config.owner_id):
        return ApiResponse(success=False, message="关联门店不属于该配置所属用户")

    # P3-11：用 model_fields_set 区分「未传」与「显式 null」——
    # 只有请求中明确出现的字段才更新
    if "usable" in req.model_fields_set and req.usable is not None:
        relation.usable = req.usable
    await session.commit()
    await session.refresh(relation)
    return ApiResponse(success=True, message="关联已更新", data=_relation_data(relation))
