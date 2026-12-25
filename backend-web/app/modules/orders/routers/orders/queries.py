from __future__ import annotations

from datetime import datetime, timedelta
from decimal import Decimal, ROUND_HALF_UP

from fastapi import APIRouter, Depends, HTTPException, Query, status
from pydantic import BaseModel
from loguru import logger

from app.api import deps
from common.models.user import User
from common.schemas.common import ApiResponse
from common.schemas.order import OrderOut
from common.utils.crypto.auth_scope import resolve_owner_scope
from app.modules.accounts.services.account import AccountService
from app.modules.orders.services.order import OrderService
from app.modules.cards.services.card import CardService
from app.core.websocket_client import websocket_client
from common.services.orders.order_service import OrderDetailService
from common.models.xy_account import XYAccount
from common.models.group_buy_code import GroupBuyCode
from sqlalchemy import select as order_select

from common.utils.temporal.time_utils import safe_isoformat
from common.services.integrations.xianyu_mtop import mtop_call

router = APIRouter(prefix="/orders", tags=["orders"])

from ._shared import (FetchXianyuOrdersRequest, _format_decimal, _format_money, _parse_remind_confirm_at)

@router.get("")
async def list_orders(
    cookie_id: str | None = Query(default=None, alias="cookie_id"),
    status_filter: str | None = Query(default=None, alias="status"),
    search: str | None = Query(default=None, description="搜索关键词（订单号、商品ID、买家ID）"),
    item_id: str | None = Query(default=None, description="按商品ID筛选"),
    delivery_method: str | None = Query(default=None, description="发货方式筛选：manual/auto/scheduled/none"),
    is_bargain: bool | None = Query(default=None, description="是否小刀筛选"),
    is_rated: bool | None = Query(default=None, description="是否已评价筛选"),
    start_date: str | None = Query(default=None, description="开始日期，格式：YYYY-MM-DD"),
    end_date: str | None = Query(default=None, description="结束日期，格式：YYYY-MM-DD"),
    delivery_send_status: str | None = Query(default=None, description="关联消息日志发送状态筛选：success/failed/unknown/timeout"),
    page: int = Query(default=1, ge=1, description="页码"),
    page_size: int = Query(default=20, ge=1, le=1000, description="每页数量"),
    current_user: User = Depends(deps.require_permission("orders", op="auto")),
    account_service: AccountService = Depends(deps.get_account_service),
    order_service: OrderService = Depends(deps.get_order_service),
):
    """获取订单列表，支持多条件筛选
    
    管理员可查看所有订单。
    
    筛选条件：
    - delivery_method: 发货方式（manual=手动发货, auto=自动发货, scheduled=定时发货, none=未发货）
    - is_bargain: 是否小刀（true/false）
    - is_rated: 是否已评价（true/false）
    - start_date: 开始日期（YYYY-MM-DD）
    - end_date: 结束日期（YYYY-MM-DD）
    """
    owner_id, is_admin = resolve_owner_scope(current_user)

    if cookie_id and not is_admin:
        account = await account_service.get_account_for_user(current_user.id, cookie_id)
        if not account:
            raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="账号不存在")

    # 管理员查看所有订单，普通用户只看自己的
    try:
        orders, total, item_titles = await order_service.list_orders(
            owner_id,
            account_id=cookie_id,
            item_ids=[item_id] if item_id else None,
            status=status_filter,
            search=search,
            delivery_method=delivery_method,
            is_bargain=is_bargain,
            is_rated=is_rated,
            start_date=start_date,
            end_date=end_date,
            delivery_send_status=delivery_send_status,
            page=page,
            page_size=page_size,
        )
    except ValueError as exc:
        # 日期筛选格式非法时返回 400，而不是静默忽略或 500。
        raise HTTPException(status_code=400, detail=str(exc)) from exc

    # 批量查询哪些订单是代销订单
    from sqlalchemy import select as sa_select
    from common.models.agent_order import AgentOrder
    order_nos = [o.order_no for o in orders if o.order_no]
    agent_order_nos: set[str] = set()
    if order_nos:
        from sqlalchemy import func as sa_func
        agent_stmt = sa_select(AgentOrder.order_no).where(AgentOrder.order_no.in_(order_nos))
        agent_result = await order_service.session.execute(agent_stmt)
        agent_order_nos = {row[0] for row in agent_result.all()}

    # 关联自动发货消息日志，取每个订单最新发送状态与失败原因
    delivery_log_map = await order_service.get_delivery_log_status_map(order_nos)

    # 批量取成本价与账号手续费率：成本价按 (account_id, item_id) 关联本地商品表，
    # 手续费率按账号类型（鱼小铺 1.6% / 普通 0.6%），均为查询时实时计算
    cost_map, fee_rate_map, order_fee_map = await order_service.get_order_profit_context(orders)

    payload = []
    for order in orders:
        spec_parts = [part for part in [order.spec_name, order.spec_value] if part]
        sku_info = " / ".join(spec_parts) if spec_parts else None
        # 从关联查询结果获取商品标题
        item_title = item_titles.get(order.item_id, "") if order.item_id else ""
        delivery_log = delivery_log_map.get(order.order_no) if order.order_no else None
        # 利润 = 售价 - 手续费 - 整单成本
        # 生效成本价（订单自身覆盖优先，其次下单快照/商品成本价）按单件语义存储，乘数量得到
        # 整单成本；「成本价」统一按整单口径返回，与同行的售价、手续费、利润保持同一口径
        amount_value = order.amount if isinstance(order.amount, Decimal) else Decimal(str(order.amount or "0"))
        unit_cost_value, cost_source = OrderService.resolve_effective_cost(order, cost_map)
        cost_value = unit_cost_value * Decimal(order.quantity or 0)
        fee_rate_value = fee_rate_map.get(order.account_id or "", Decimal("0.006"))
        # 基础手续费 + 普通账号当月超 1 万元部分的 1% 附加费
        fee_value = amount_value * fee_rate_value + order_fee_map.get(order.id, Decimal("0"))
        effective_rate = (fee_value / amount_value) if amount_value > 0 else fee_rate_value
        profit_value = amount_value - fee_value - cost_value
        # 马上回款：待收货且平台自动确认收货时间在 24 小时内（已过期的不再计入）
        soon_settle = bool(
            order.auto_confirm_at
            and (order.status or "").lower() == "shipped"
            and datetime.now() <= order.auto_confirm_at <= datetime.now() + timedelta(hours=24)
        )
        payload.append(
            OrderOut(
                id=str(order.id),
                order_id=order.order_no,
                cookie_id=order.account_id or "",
                item_id=order.item_id or "",
                item_title=item_title,
                buyer_id=order.buyer_id or "",
                buyer_fish_nick=order.buyer_fish_nick or "",
                chat_id=order.chat_id or "",
                sku_info=sku_info,
                quantity=order.quantity or 0,
                amount=_format_decimal(order.amount),
                cost_price=_format_money(cost_value),
                cost_unit_price=_format_money(unit_cost_value),
                cost_price_source=cost_source,
                fee_rate=format(effective_rate.quantize(Decimal("0.0001")), "f"),
                fee_amount=_format_money(fee_value),
                profit=_format_money(profit_value),
                status=(order.status or "unknown").lower(),
                is_bargain=order.is_bargain or False,
                is_rated=order.is_rated or False,
                is_red_flower=order.is_red_flower or False,
                is_unregistered=order.is_unregistered or False,
                unregister_error_reason=order.unregister_error_reason or None,
                receiver_name=order.receiver_name or "",
                receiver_phone=order.receiver_phone or "",
                receiver_address=order.receiver_address or "",
                delivery_method=order.delivery_method or "",
                delivery_content=order.delivery_content or "",
                delivery_fail_reason=order.delivery_fail_reason or "",
                card_only_delivered=bool(order.card_only_delivered),
                delivery_send_status=(delivery_log or {}).get("send_status"),
                delivery_send_fail_reason=(delivery_log or {}).get("send_fail_reason"),
                is_agent_order=order.order_no in agent_order_nos,
                source=order.source or "",
                placed_at=order.placed_at,
                auto_confirm_at=order.auto_confirm_at,
                remind_confirm_at=_parse_remind_confirm_at(order.metadata_json),
                soon_settle=soon_settle,
                created_at=order.created_at,
                updated_at=order.updated_at,
            )
        )

    # 利润汇总改由前端对当前页订单直接求和（每行已返回 profit / fee_amount / cost_price），
    # 这里不再做全量聚合，避免每次列表请求多一次全表扫描。
    return {
        "success": True,
        "data": payload,
        "total": total,
        "page": page,
        "page_size": page_size,
        "total_pages": (total + page_size - 1) // page_size if total > 0 else 0,
    }


@router.post("/fetch-xianyu")
async def fetch_xianyu_orders(
    request: FetchXianyuOrdersRequest,
    current_user: User = Depends(deps.require_permission("orders", op="auto")),
    account_service: AccountService = Depends(deps.get_account_service),
    order_service: OrderService = Depends(deps.get_order_service),
):
    """获取闲鱼卖家订单并同步到数据库"""
    owner_id, _ = resolve_owner_scope(current_user)

    if request.cookie_id:
        account = await account_service.get_account_for_user(owner_id, request.cookie_id)
        if not account:
            raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="账号不存在")
        accounts = [account]
    else:
        accounts = await account_service.list_accounts(owner_id)
        inactive_statuses = {"inactive", "disabled", "suspended", "deleted"}
        accounts = [acc for acc in accounts if (acc.status or "active") not in inactive_statuses]

    if not accounts:
        return {
            "success": True,
            "message": "没有可同步的账号",
            "data": {
                "total_fetched": 0,
                "new_inserted": 0,
                "updated": 0,
                "failed": 0,
                "accounts_processed": 0,
                "errors": [],
            },
        }

    total_fetched = 0
    new_inserted = 0
    updated = 0
    failed = 0
    errors: list[str] = []

    for account in accounts:
        try:
            logger.info(f"开始同步闲鱼订单: account_id={account.account_id}")
            result = await order_service.fetch_xianyu_orders(account)
            total_fetched += result.get("total_fetched", 0)
            new_inserted += result.get("new_inserted", 0)
            updated += result.get("updated", 0)
            failed += result.get("failed", 0)
            for error in result.get("errors", []):
                errors.append(f"{account.account_id}: {error}")
        except Exception as e:
            logger.error(f"同步闲鱼订单失败: account_id={account.account_id}, error={e}")
            errors.append(f"{account.account_id}: {str(e)}")

    return {
        "success": True,
        "message": f"同步完成，共处理 {len(accounts)} 个账号",
        "data": {
            "total_fetched": total_fetched,
            "new_inserted": new_inserted,
            "updated": updated,
            "failed": failed,
            "accounts_processed": len(accounts),
            "errors": errors,
        },
    }


@router.get("/stats")
async def get_order_stats(
    cookie_id: str | None = Query(default=None, description="账号标识，按单账号统计"),
    item_id: str | None = Query(default=None, description="按商品ID筛选"),
    search: str | None = Query(default=None, description="搜索关键词（订单号、商品ID、买家ID）"),
    start_date: str | None = Query(default=None, description="开始日期，格式：YYYY-MM-DD"),
    end_date: str | None = Query(default=None, description="结束日期，格式：YYYY-MM-DD"),
    current_user: User = Depends(deps.require_permission("orders", op="auto")),
    account_service: AccountService = Depends(deps.get_account_service),
    order_service: OrderService = Depends(deps.get_order_service),
):
    """订单资金统计：未回款 / 退款中 / 马上回款（自动确认收货 ≤24 小时）

    口径与订单列表完全一致，用于列表上方的汇总卡片。
    """
    owner_id, is_admin = resolve_owner_scope(current_user)

    if cookie_id and not is_admin:
        account = await account_service.get_account_for_user(current_user.id, cookie_id)
        if not account:
            raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="账号不存在")

    try:
        data = await order_service.get_order_stats(
            owner_id,
            account_id=cookie_id,
            item_ids=[item_id] if item_id else None,
            search=search,
            start_date=start_date,
            end_date=end_date,
        )
        return {"success": True, "data": data}
    except Exception as e:
        logger.error(f"订单资金统计失败: {e}")
        return {"success": False, "message": f"统计失败: {str(e)}"}


@router.get("/{order_no}")
async def get_order_detail(
    order_no: str,
    refresh: bool = Query(default=False),
    current_user: User = Depends(deps.require_permission("orders", op="auto")),
    order_service: OrderService = Depends(deps.get_order_service),
):
    """获取订单详情，管理员可查看所有订单"""
    order = await order_service.get_order_by_id(order_no)
    if not order:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="订单不存在")

    # 验证订单属于当前用户（管理员可查看所有）
    _, is_admin = resolve_owner_scope(current_user)
    if not is_admin and order.owner_id != current_user.id:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="无权查看此订单")
    
    if refresh and order.account_id:
        try:
            account_result = await order_service.session.execute(
                order_select(XYAccount).where(XYAccount.account_id == order.account_id)
            )
            account = account_result.scalar_one_or_none()
            if account and account.cookie:
                await OrderDetailService(order.account_id, account.cookie).fetch_and_update_order_detail(
                    order_id=order.order_no,
                    item_id=order.item_id,
                    buyer_id=order.buyer_id,
                )
                order_service.session.expire_all()
                order = await order_service.get_order_by_id(order_no)
        except Exception as e:
            logger.warning(f"刷新订单详情失败，返回本地数据: order_no={order_no}, error={e}")

    spec_parts = [part for part in [order.spec_name, order.spec_value] if part]
    sku_info = " / ".join(spec_parts) if spec_parts else None
    
    # 关联查询商品标题
    item_title = await order_service.get_item_title(order.owner_id, order.item_id)
    
    # 查询是否为代销订单
    from sqlalchemy import select as sa_select, func as sa_func
    from common.models.agent_order import AgentOrder
    agent_stmt = sa_select(sa_func.count(AgentOrder.id)).where(AgentOrder.order_no == order_no)
    agent_result = await order_service.session.execute(agent_stmt)
    is_agent_order = (agent_result.scalar() or 0) > 0

    # 关联自动发货消息日志，取最新发送状态与失败原因
    delivery_log_map = await order_service.get_delivery_log_status_map([order.order_no] if order.order_no else [])
    delivery_log = delivery_log_map.get(order.order_no) if order.order_no else None

    # 关联团购券码发货凭证：发码发券时发出的票夹图（按核销时间排序）
    proof_stmt = (
        sa_select(GroupBuyCode)
        .where(
            GroupBuyCode.order_no == order_no,
            GroupBuyCode.image_url.isnot(None),
        )
        .order_by(GroupBuyCode.delivered_at.asc(), GroupBuyCode.id.asc())
    )
    proof_result = await order_service.session.execute(proof_stmt)
    proof_codes = proof_result.scalars().all()

    return {
        "success": True,
        "data": {
            "id": str(order.id),
            "order_id": order.order_no,
            "cookie_id": order.account_id or "",
            "item_id": order.item_id or "",
            "item_title": item_title,
            "buyer_id": order.buyer_id or "",
            "buyer_fish_nick": order.buyer_fish_nick or "",
            "chat_id": order.chat_id or "",
            "spec_name": order.spec_name or "",
            "spec_value": order.spec_value or "",
            "sku_info": sku_info,
            "quantity": order.quantity or 0,
            "amount": _format_decimal(order.amount),
            "status": (order.status or "unknown").lower(),
            "is_bargain": order.is_bargain or False,
            "is_rated": order.is_rated or False,
            "is_red_flower": order.is_red_flower or False,
            "is_unregistered": order.is_unregistered or False,
            "unregister_error_reason": order.unregister_error_reason or None,
            "receiver_name": order.receiver_name or "",
            "receiver_phone": order.receiver_phone or "",
            "receiver_address": order.receiver_address or "",
            "delivery_method": order.delivery_method or "",
            "delivery_content": order.delivery_content or "",
            "delivery_fail_reason": order.delivery_fail_reason or "",
            "card_only_delivered": bool(order.card_only_delivered),
            "delivery_send_status": (delivery_log or {}).get("send_status"),
            "delivery_send_fail_reason": (delivery_log or {}).get("send_fail_reason"),
            "delivery_proof_images": [
                {
                    "code_id": str(code.id),
                    "code": code.code,
                    "image_url": code.image_url or "",
                    "delivered_at": safe_isoformat(code.delivered_at),
                }
                for code in proof_codes
            ],
            "is_agent_order": is_agent_order,
            "source": order.source or "",
            "placed_at": safe_isoformat(order.placed_at),
            "created_at": safe_isoformat(order.created_at),
            "updated_at": safe_isoformat(order.updated_at),
        }
    }


