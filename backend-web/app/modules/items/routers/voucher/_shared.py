"""团购券 AI 客服管理端公共工具。

提供商品/配置归属校验与 LIKE 转义等共享逻辑，供 voucher 子域各路由复用。
"""
from __future__ import annotations

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from common.models.user import User
from common.models.xy_catalog_item import XYCatalogItem
from common.models.xy_voucher_config import VoucherConfig
from common.utils.crypto.auth_scope import resolve_owner_scope

# 统一长度上限说明（与模型列定义一致）：
#   store_name ≤200, brand ≤120, city ≤64, address ≤500, package_name ≤200,
#   intent_code ≤64, item_id ≤64, source ≤120, config name ≤100, description ≤500
#   （Pydantic schema 已逐字段约束）


async def ensure_item_owned(session: AsyncSession, current_user: User, item_id: str) -> bool:
    """校验当前用户对 item_id 的归属（item_id 关联 xy_catalog_items.owner_id）。

    - 普通用户：仅允许操作自己（owner_id=当前用户）的商品
    - 超管：不限制 owner，可操作任意商品
    - 找不到归属记录时返回 False（商品未同步或非本人商品），由调用方拒绝

    Args:
        session: 数据库会话
        current_user: 当前登录用户
        item_id: 闲鱼商品ID

    Returns:
        True 表示校验通过。
    """
    owner_id, is_admin = resolve_owner_scope(current_user)
    conditions = [XYCatalogItem.item_id == item_id]
    if not is_admin:
        conditions.append(XYCatalogItem.owner_id == owner_id)
    result = await session.execute(select(XYCatalogItem.id).where(*conditions).limit(1))
    return result.scalar_one_or_none() is not None


async def _get_owned_config(
    session: AsyncSession, current_user: User, config_id: int
) -> VoucherConfig | None:
    """按归属作用域取单条团购券配置；普通用户仅能操作自己的配置。

    Args:
        session: 数据库会话
        current_user: 当前登录用户
        config_id: 团购券配置ID

    Returns:
        命中且有权操作时返回 VoucherConfig；不存在或无权操作返回 None。
    """
    owner_id, is_admin = resolve_owner_scope(current_user)
    conditions = [VoucherConfig.id == config_id]
    if not is_admin:
        conditions.append(VoucherConfig.owner_id == owner_id)
    result = await session.execute(select(VoucherConfig).where(*conditions).limit(1))
    return result.scalar_one_or_none()


def escape_like(keyword: str) -> str:
    """LIKE 关键词转义：反斜杠、%、_ 按字面量匹配。

    SQLite/MySQL 的 LIKE 均支持 ``ESCAPE '\\'``，调用方需配套传
    ``column.like(pattern, escape="\\")``。
    """
    return (
        keyword
        .replace("\\", "\\\\")
        .replace("%", "\\%")
        .replace("_", "\\_")
    )


__all__ = ["ensure_item_owned", "_get_owned_config", "escape_like"]
