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

# ========== 代理订单 ==========


async def _paginate_agent_orders(
    session: AsyncSession,
    base_where,
    page: int,
    page_size: int,
    *,
    extra_select=(),
    extra_joins=(),
):
    """代理订单分页查询的通用逻辑。

    功能：
    1. 基于 ``base_where`` 统计 AgentOrder 总数并计算总页数
    2. 关联 DockRecord / Card 取出 dock_name 与 card_name
    3. 调用方可通过 ``extra_select`` / ``extra_joins`` 追加更多字段与 join

    参数：
    - ``session`` : 异步数据库会话
    - ``base_where`` : 基础 where 条件列表（is_admin / user_id / upstream_user_id / status）
    - ``page`` / ``page_size`` : 分页参数
    - ``extra_select`` : 额外要在 SELECT 中查询的列表达式，按顺序追加
    - ``extra_joins`` : 形如 ``[(target, on_clause), ...]`` 的额外外连接

    返回：
    - ``rows`` : 每行结构为 ``(AgentOrder, dock_name, card_name, *extra_select)``
    - ``total`` : 满足 where 的总数
    - ``total_pages`` : 总页数
    """
    from sqlalchemy import select, func
    from common.models.agent_order import AgentOrder
    from common.models.dock_record import DockRecord
    from common.models.card import Card

    count_stmt = select(func.count(AgentOrder.id))
    if base_where:
        count_stmt = count_stmt.where(*base_where)
    total = (await session.execute(count_stmt)).scalar() or 0
    total_pages = (total + page_size - 1) // page_size if total > 0 else 0

    select_columns = [AgentOrder, DockRecord.dock_name, Card.name.label("card_name"), *extra_select]
    stmt = (
        select(*select_columns)
        .outerjoin(DockRecord, DockRecord.id == AgentOrder.dock_record_id)
        .outerjoin(Card, Card.id == AgentOrder.card_id)
    )
    for target, on_clause in extra_joins:
        stmt = stmt.outerjoin(target, on_clause)
    if base_where:
        stmt = stmt.where(*base_where)
    stmt = (
        stmt.order_by(AgentOrder.created_at.desc())
        .offset((page - 1) * page_size)
        .limit(page_size)
    )
    rows = (await session.execute(stmt)).all()
    return rows, total, total_pages


def _serialize_agent_order_common(
    order,
    dock_name,
    card_name,
    *,
    extra_after_owner: dict | None = None,
    extra_at_end: dict | None = None,
) -> dict:
    """两个代理订单接口共用的字段序列化。

    为保持与原版返回 JSON 完全一致的字段顺序：
    - 通用前缀（id 到 owner_user_id）写在前面
    - ``extra_after_owner`` 紧跟 owner_user_id 之后（用于 upstream 的 dealer / upstream 信息）
    - 通用后缀（delivery_content / buyer_id / status / source / created_at）
    - ``extra_at_end`` 写在最末尾（用于 my 的 user_id / user_name）
    """
    item: dict = {
        "id": order.id,
        "order_no": order.order_no,
        "item_id": order.item_id,
        "card_id": order.card_id,
        "card_name": card_name,
        "dock_record_id": order.dock_record_id,
        "dock_name": dock_name,
        "dock_level": order.dock_level,
        "sale_price": order.sale_price,
        "dock_price": order.dock_price,
        "card_price": order.card_price or '0',
        "level2_cost": order.level2_cost or '0',
        "profit": order.profit,
        "fee_amount": order.fee_amount or '0',
        "fee_payer": order.fee_payer,
        "owner_user_id": order.owner_user_id,
    }
    if extra_after_owner:
        item.update(extra_after_owner)
    item["delivery_content"] = order.delivery_content
    item["buyer_id"] = order.buyer_id
    item["status"] = order.status
    item["source"] = _resolve_agent_order_source(order.order_no)
    item["created_at"] = safe_isoformat(order.created_at)
    if extra_at_end:
        item.update(extra_at_end)
    return item


def _resolve_agent_order_source(order_no: str | None) -> str:
    """根据订单号判断代理订单来源

    提货接口使用 PICKUP 前缀的虚拟订单号，其余为闲鱼订单发货产生。

    Returns:
        'pickup'-提货，'order'-闲鱼订单
    """
    if order_no and str(order_no).startswith('PICKUP'):
        return 'pickup'
    return 'order'


def _build_agent_orders_response(data, total: int, page: int, page_size: int, total_pages: int) -> dict:
    """两个代理订单接口共用的响应包装。"""
    return {
        "success": True,
        "data": {
            "list": data,
            "total": total,
            "page": page,
            "page_size": page_size,
            "total_pages": total_pages,
        },
    }


@router.get("/agent-orders/my")
async def get_my_agent_orders(
    page: int = Query(default=1, ge=1, description="页码"),
    page_size: int = Query(default=20, ge=1, le=100, description="每页数量"),
    status: str = Query(default="", description="状态筛选：delivered/settled/failed"),
    current_user: User = Depends(deps.require_permission("distribution", op="auto")),
    session: AsyncSession = Depends(deps.get_db_session),
):
    """获取我的代理订单（我作为分销商发出的订单）
    管理员返回所有订单，普通用户返回自己的订单
    """
    from common.models.agent_order import AgentOrder
    from common.models.user import User as UserModel

    # 管理员查看全部，普通用户只看自己
    _, is_admin = resolve_owner_scope(current_user)
    base_where = []
    if not is_admin:
        base_where.append(AgentOrder.user_id == current_user.id)
    if status:
        base_where.append(AgentOrder.status == status)

    rows, total, total_pages = await _paginate_agent_orders(
        session,
        base_where,
        page,
        page_size,
        extra_select=[UserModel.username.label("user_name")],
        extra_joins=[(UserModel, UserModel.id == AgentOrder.user_id)],
    )

    data = []
    for order, dock_name, card_name, user_name in rows:
        item = _serialize_agent_order_common(
            order,
            dock_name,
            card_name,
            extra_at_end={"user_id": order.user_id, "user_name": user_name},
        )
        data.append(item)

    return _build_agent_orders_response(data, total, page, page_size, total_pages)


@router.get("/agent-orders/upstream")
async def get_upstream_agent_orders(
    page: int = Query(default=1, ge=1, description="页码"),
    page_size: int = Query(default=20, ge=1, le=100, description="每页数量"),
    status: str = Query(default="", description="状态筛选：delivered/settled/failed"),
    current_user: User = Depends(deps.require_permission("distribution", op="auto")),
    session: AsyncSession = Depends(deps.get_db_session),
):
    """获取代理我的订单（别人使用我的卡券发货产生的订单）
    管理员返回所有订单，普通用户返回自己作为上游的订单
    """
    from common.models.agent_order import AgentOrder
    from common.models.user import User as UserModel

    # 管理员查看全部，普通用户只看自己作为上游的
    _, is_admin = resolve_owner_scope(current_user)
    base_where = []
    if not is_admin:
        base_where.append(AgentOrder.upstream_user_id == current_user.id)
    if status:
        base_where.append(AgentOrder.status == status)

    # 关联用户表两次：分销商(dealer) 和上游用户(upstream)
    DealerUser = UserModel.__table__.alias("dealer_user")
    UpstreamUser = UserModel.__table__.alias("upstream_user")

    rows, total, total_pages = await _paginate_agent_orders(
        session,
        base_where,
        page,
        page_size,
        extra_select=[
            DealerUser.c.username.label("dealer_name"),
            UpstreamUser.c.username.label("upstream_name"),
        ],
        extra_joins=[
            (DealerUser, DealerUser.c.id == AgentOrder.user_id),
            (UpstreamUser, UpstreamUser.c.id == AgentOrder.upstream_user_id),
        ],
    )

    data = []
    for order, dock_name, card_name, dealer_name, upstream_name in rows:
        item = _serialize_agent_order_common(
            order,
            dock_name,
            card_name,
            extra_after_owner={
                "dealer_user_id": order.user_id,
                "dealer_name": dealer_name,
                "upstream_user_id": order.upstream_user_id,
                "upstream_name": upstream_name,
            },
        )
        data.append(item)

    return _build_agent_orders_response(data, total, page, page_size, total_pages)


@router.get("/agent-orders/detail/{order_id}")
async def get_agent_order_detail(
    order_id: int,
    current_user: User = Depends(deps.require_permission("distribution", op="auto")),
    session: AsyncSession = Depends(deps.get_db_session),
):
    """获取代理订单明细
    管理员可查看任意订单，普通用户只能查看与自己相关的订单
    """
    from sqlalchemy import select
    from common.models.agent_order import AgentOrder
    from common.models.dock_record import DockRecord
    from common.models.card import Card
    from common.models.user import User as UserModel

    DealerUser = UserModel.__table__.alias("dealer_user")
    UpstreamUser = UserModel.__table__.alias("upstream_user")
    OwnerUser = UserModel.__table__.alias("owner_user")
    stmt = (
        select(
            AgentOrder,
            DockRecord.dock_name,
            Card.name.label("card_name"),
            DealerUser.c.username.label("dealer_name"),
            UpstreamUser.c.username.label("upstream_name"),
            OwnerUser.c.username.label("owner_name"),
        )
        .outerjoin(DockRecord, DockRecord.id == AgentOrder.dock_record_id)
        .outerjoin(Card, Card.id == AgentOrder.card_id)
        .outerjoin(DealerUser, DealerUser.c.id == AgentOrder.user_id)
        .outerjoin(UpstreamUser, UpstreamUser.c.id == AgentOrder.upstream_user_id)
        .outerjoin(OwnerUser, OwnerUser.c.id == AgentOrder.owner_user_id)
        .where(AgentOrder.id == order_id)
    )
    result = await session.execute(stmt)
    row = result.one_or_none()
    if not row:
        return {"success": False, "message": "订单不存在"}

    order, dock_name, card_name, dealer_name, upstream_name, owner_name = row

    # 权限校验
    _, is_admin = resolve_owner_scope(current_user)
    if not is_admin:
        related = (
            order.user_id == current_user.id
            or order.upstream_user_id == current_user.id
            or order.owner_user_id == current_user.id
        )
        if not related:
            return {"success": False, "message": "无权查看该订单"}

    return {
        "success": True,
        "data": {
            "id": order.id,
            "order_no": order.order_no,
            "item_id": order.item_id,
            "card_id": order.card_id,
            "card_name": card_name,
            "dock_record_id": order.dock_record_id,
            "dock_name": dock_name,
            "dock_level": order.dock_level,
            "sale_price": order.sale_price,
            "dock_price": order.dock_price,
            "card_price": order.card_price or "0",
            "level2_cost": order.level2_cost or "0",
            "profit": order.profit,
            "fee_amount": order.fee_amount or "0",
            "fee_payer": order.fee_payer,
            "owner_user_id": order.owner_user_id,
            "owner_name": owner_name,
            "delivery_content": order.delivery_content,
            "buyer_id": order.buyer_id,
            "user_id": order.user_id,
            "dealer_name": dealer_name,
            "upstream_user_id": order.upstream_user_id,
            "upstream_name": upstream_name,
            "status": order.status,
            "settle_remark": order.settle_remark,
            "source": _resolve_agent_order_source(order.order_no),
            "created_at": safe_isoformat(order.created_at),
            "updated_at": safe_isoformat(order.updated_at),
        },
    }


