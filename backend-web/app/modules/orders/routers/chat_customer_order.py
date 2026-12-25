"""
在线聊天(新) - 客户订单 API 路由

功能：
1. 查询某账号下指定买家（会话对方）的近期订单列表，供聊天工作台右侧订单面板展示

与 chat_new.py 共用同一 prefix="/chat-new"，按功能拆分为独立 router 以控制单文件体积。
"""
from __future__ import annotations

from fastapi import APIRouter, Depends
from pydantic import BaseModel, Field
from sqlalchemy import and_, func, or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.deps import get_db_session, require_permission
from common.models import User, XYAccount, XYOrder
from common.schemas.common import ApiResponse
from common.services.orders.order_service import OrderService
from common.utils.crypto.auth_scope import is_admin_user


router = APIRouter(prefix="/chat-new")


class ConversationOrderQuery(BaseModel):
    """会话与买家/商品的匹配信息"""
    cid: str = ""
    buyer_id: str = ""
    item_id: str = ""


class ConversationOrderQueryBody(BaseModel):
    """批量查询会话订单状态的请求体"""
    conversations: list[ConversationOrderQuery] = Field(default_factory=list)


@router.post("/conversation-order-status/{account_id}")
async def get_conversation_order_statuses(
    account_id: str,
    body: ConversationOrderQueryBody,
    current_user: User = Depends(require_permission("orders", op="auto")),
    db: AsyncSession = Depends(get_db_session),
):
    """
    批量查询会话的订单状态（用于会话列表展示）

    每个会话取该会话内最近一单的状态；没有订单的会话不返回。
    匹配规则与客户订单面板一致：会话ID命中，或「买家 + 商品ID」命中兜底。
    """
    account_query = select(XYAccount).where(XYAccount.account_id == account_id)
    if not is_admin_user(current_user):
        account_query = account_query.where(XYAccount.owner_id == current_user.id)
    account = (await db.execute(account_query)).scalar_one_or_none()
    if not account:
        return ApiResponse(success=False, message="账号不存在或无权操作")

    queries = [q for q in body.conversations if q.cid][:300]
    if not queries:
        return ApiResponse(success=True, data={})

    buyer_ids = {q.buyer_id for q in queries if q.buyer_id}
    chat_ids = {q.cid for q in queries}
    conditions = [XYOrder.chat_id.in_(chat_ids)]
    if buyer_ids:
        conditions.append(XYOrder.buyer_id.in_(buyer_ids))

    result = await db.execute(
        select(XYOrder.chat_id, XYOrder.buyer_id, XYOrder.item_id, XYOrder.status)
        .where(
            XYOrder.owner_id == account.owner_id,
            XYOrder.account_id == account_id,
            or_(*conditions),
        )
        # 最近一单优先（下单时间缺失时退回创建时间）
        .order_by(func.coalesce(XYOrder.placed_at, XYOrder.created_at).desc())
        .limit(2000)
    )
    rows = result.all()

    status_map: dict[str, str] = {}
    for chat_id, buyer_id, item_id, status in rows:
        if not status:
            continue
        for q in queries:
            if q.cid in status_map:
                continue
            # 会话ID命中，或「买家 + 商品」兜底：rows 已按下单时间倒序，
            # 命中即代表该会话最新的一单。
            matched = chat_id == q.cid or (
                q.buyer_id and q.item_id and buyer_id == q.buyer_id and item_id == q.item_id
            )
            if matched:
                status_map[q.cid] = status
        if len(status_map) >= len(queries):
            break

    return ApiResponse(success=True, data=status_map)


@router.get("/customer-orders/{account_id}/{buyer_id}")
async def get_customer_orders(
    account_id: str,
    buyer_id: str,
    chat_id: str | None = None,
    item_id: str | None = None,
    current_user: User = Depends(require_permission("orders", op="auto")),
    db: AsyncSession = Depends(get_db_session),
):
    """查询指定账号下某买家的近期订单（最多 20 条，按下单时间倒序）"""
    account_query = select(XYAccount).where(XYAccount.account_id == account_id)
    if not is_admin_user(current_user):
        account_query = account_query.where(XYAccount.owner_id == current_user.id)
    account = (await db.execute(account_query)).scalar_one_or_none()
    if not account:
        return ApiResponse(success=False, message="账号不存在或无权操作")

    # 匹配规则：
    # 1. 会话ID直接命中（同一对话的订单）；
    # 2. 买家 + 商品ID命中（兜底平台同步的订单没有会话ID，或会话ID不一致）；
    # 只有两者都拿不到时才退回按买家匹配，避免同一买家咨询不同商品时订单串到一起。
    customer_match = []
    if chat_id:
        customer_match.append(XYOrder.chat_id == chat_id)
    if item_id:
        customer_match.append(and_(XYOrder.buyer_id == buyer_id, XYOrder.item_id == item_id))
    if not customer_match:
        customer_match.append(XYOrder.buyer_id == buyer_id)
    result = await db.execute(
        select(XYOrder)
        .where(
            XYOrder.owner_id == account.owner_id,
            XYOrder.account_id == account_id,
            or_(*customer_match),
        )
        .order_by(XYOrder.placed_at.desc(), XYOrder.created_at.desc())
        .limit(20)
    )
    orders = result.scalars().all()
    order_service = OrderService(db)
    data = []
    for order in orders:
        item_title = await order_service.get_item_title(order.owner_id, order.item_id) if order.item_id else ""
        data.append({
            "order_no": order.order_no,
            "item_id": order.item_id or "",
            "item_title": item_title or order.item_id or "未知商品",
            "buyer_id": order.buyer_id or "",
            # 多规格订单显示买家所购规格（自提/无需邮寄单同样返回）
            "spec_name": order.spec_name or "",
            "spec_value": order.spec_value or "",
            "quantity": order.quantity or 1,
            "amount": str(order.amount) if order.amount is not None else "",
            "status": order.status or "unknown",
            "delivery_method": order.delivery_method or "",
            "delivery_fail_reason": order.delivery_fail_reason or "",
            "card_only_delivered": bool(order.card_only_delivered),
            "placed_at": order.placed_at.isoformat() if order.placed_at else "",
            # 已提醒收货时间（有值则前端禁用提醒按钮，平台同一订单每天仅支持提醒一次）
            "remind_confirm_at": (order.metadata_json or {}).get("remind_confirm_at") or ""
            if isinstance(order.metadata_json, dict) else "",
        })
    return ApiResponse(success=True, data=data)
