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

from ._shared import (AdjustPriceRequest, BatchDeleteOrdersRequest, CancelOrderRequest, NoLogisticsDeliveryRequest, RemindConfirmRequest, UpdateOrderCostPriceRequest, _format_money, _parse_remind_confirm_at)

@router.post("/batch-delete")
async def batch_delete_orders(
    request: BatchDeleteOrdersRequest,
    current_user: User = Depends(deps.require_permission("orders", op="auto")),
    order_service: OrderService = Depends(deps.get_order_service),
):
    """批量删除订单"""
    if not request.ids:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="请选择要删除的订单")

    owner_id, _ = resolve_owner_scope(current_user)

    result = await order_service.batch_delete_orders(request.ids, owner_id)
    return {
        "success": True,
        "message": f"删除完成，成功{result['deleted']}条" + (f"，失败{result['failed']}条" if result['failed'] else ""),
        "data": result,
    }


@router.delete("/{order_id}")
async def delete_order(
    order_id: int,
    current_user: User = Depends(deps.require_permission("orders", op="auto")),
    order_service: OrderService = Depends(deps.get_order_service),
):
    """删除订单"""
    success = await order_service.delete_order(order_id, current_user.id)
    if not success:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="订单不存在或无权删除")
    return ApiResponse(success=True, message="删除成功")


@router.put("/{order_id}/cost-price")
async def update_order_cost_price(
    order_id: int,
    request: UpdateOrderCostPriceRequest,
    current_user: User = Depends(deps.require_permission("orders", op="auto")),
    order_service: OrderService = Depends(deps.get_order_service),
):
    """更新单条订单的成本价手工覆盖。

    cost_price 为整单成本价（与列表「成本价」列同口径）；库里与下单快照同口径按
    单件存储，单件 = 整单 ÷ 数量（保留两位小数），返回值的 cost_price 为单件 × 数量。
    传空值表示清除手工覆盖：生效成本回落到下单时成本价快照
    （cost_price_snapshot）；无快照的存量订单回落到商品当前成本价。
    普通用户只能修改自己的订单。
    """
    owner_id, _ = resolve_owner_scope(current_user)

    cost_price: Decimal | None = None
    if request.cost_price is not None:
        cost_price = request.cost_price.quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)
        if cost_price < 0:
            raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="成本价不能为负数")

    order = await order_service.update_order_cost_price(order_id, cost_price, owner_id)
    if not order:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="订单不存在或无权修改")

    # 返回更新后的成本价来源与重算结果，前端可就地刷新该行而无需重新拉取列表
    cost_map, fee_rate_map, order_fee_map = await order_service.get_order_profit_context([order])
    unit_cost_value, cost_source = OrderService.resolve_effective_cost(order, cost_map)
    quantity_value = Decimal(order.quantity or 0)
    cost_value = unit_cost_value * quantity_value
    amount_value = order.amount if isinstance(order.amount, Decimal) else Decimal(str(order.amount or "0"))
    fee_rate_value = fee_rate_map.get(order.account_id or "", Decimal("0.006"))
    fee_value = amount_value * fee_rate_value + order_fee_map.get(order.id, Decimal("0"))
    profit_value = amount_value - fee_value - cost_value

    if cost_price is not None:
        message = "订单成本价已更新"
        if quantity_value > 0 and cost_value != cost_price:
            # 单件保留两位小数，整单除不尽时会有分差，明确告知实际采用的计算值
            message += (
                f"（按单件 ¥{_format_money(unit_cost_value)} × {quantity_value} "
                f"= ¥{_format_money(cost_value)} 计算）"
            )
    elif cost_source == "snapshot":
        message = "已清除手工覆盖，恢复为下单时成本价快照"
    elif cost_source == "item":
        message = "已清除手工覆盖，无下单快照，暂按商品当前成本价计算"
    else:
        message = "已清除手工覆盖，未找到可用成本价，按 0 计算"

    return ApiResponse(
        success=True,
        message=message,
        data={
            "cost_price": _format_money(cost_value),
            "cost_unit_price": _format_money(unit_cost_value),
            "cost_price_source": cost_source,
            "fee_amount": _format_money(fee_value),
            "profit": _format_money(profit_value),
        },
    )


@router.post("/no-logistics-delivery")
async def no_logistics_delivery(
    request: NoLogisticsDeliveryRequest,
    current_user: User = Depends(deps.require_permission("orders", op="auto")),
    order_service: OrderService = Depends(deps.get_order_service),
    account_service: AccountService = Depends(deps.get_account_service),
):
    """无物流发货：仅在闲鱼确认发货，不发送任何卡券或聊天内容"""
    order = await order_service.get_order_by_no(request.order_no)
    if not order:
        return ApiResponse(success=False, message="订单不存在")

    owner_id, is_admin = resolve_owner_scope(current_user)
    if not is_admin and order.owner_id != current_user.id:
        return ApiResponse(success=False, message="无权操作此订单")
    if order.status not in {"pending_ship", "pending", "paid", "待发货"}:
        return ApiResponse(success=False, message="只有待发货订单可以发货")
    if not order.account_id or not order.item_id or not order.buyer_id:
        return ApiResponse(success=False, message="订单缺少账号、商品或买家信息")

    account = await account_service.get_account_for_user(owner_id, order.account_id)
    if not account:
        return ApiResponse(success=False, message="账号不存在")

    status_result = await websocket_client.get_account_status(order.account_id)
    if not status_result.get("success") or not status_result.get("data", {}).get("is_connected"):
        return ApiResponse(success=False, message="账号未连接，请先启动账号")

    result = await websocket_client.confirm_no_logistics(
        account_id=order.account_id,
        order_no=order.order_no,
        item_id=order.item_id,
        buyer_id=order.buyer_id,
        is_bargain=bool(order.is_bargain),
    )
    if not result.get("success"):
        return ApiResponse(success=False, message=result.get("message", "无物流发货失败"))
    return ApiResponse(success=True, message="无物流发货成功", data=result.get("data"))


@router.post("/cancel")
async def cancel_order(
    request: CancelOrderRequest,
    current_user: User = Depends(deps.require_permission("orders", op="auto")),
    order_service: OrderService = Depends(deps.get_order_service),
    account_service: AccountService = Depends(deps.get_account_service),
):
    """卖家关闭（取消）一笔待处理订单"""
    order = await order_service.get_order_by_no(request.order_no)
    if not order:
        return ApiResponse(success=False, message="订单不存在")
    owner_id, is_admin = resolve_owner_scope(current_user)
    if not is_admin and order.owner_id != current_user.id:
        return ApiResponse(success=False, message="无权操作此订单")
    if order.status not in {"pending_payment", "pending_ship", "pending", "paid", "待付款", "待发货"}:
        return ApiResponse(success=False, message="当前订单状态不可取消")
    if not order.account_id:
        return ApiResponse(success=False, message="订单缺少账号信息")
    if not await account_service.get_account_for_user(owner_id, order.account_id):
        return ApiResponse(success=False, message="账号不存在")

    status_result = await websocket_client.get_account_status(order.account_id)
    if not status_result.get("success") or not status_result.get("data", {}).get("is_connected"):
        return ApiResponse(success=False, message="账号未连接，请先启动账号")
    result = await websocket_client.cancel_order(order.account_id, order.order_no)
    if not result.get("success"):
        return ApiResponse(success=False, message=result.get("message", "取消订单失败"))
    return ApiResponse(success=True, message="订单已取消", data=result.get("data"))


@router.post("/remind-confirm")
async def remind_confirm_order(
    request: RemindConfirmRequest,
    current_user: User = Depends(deps.require_permission("orders", op="auto")),
    order_service: OrderService = Depends(deps.get_order_service),
    account_service: AccountService = Depends(deps.get_account_service),
):
    """提醒买家确认收货：仅已发货（shipped）后、已完成前的订单可提醒"""
    order = await order_service.get_order_by_no(request.order_no)
    if not order:
        return ApiResponse(success=False, message="订单不存在")
    owner_id, is_admin = resolve_owner_scope(current_user)
    if not is_admin and order.owner_id != current_user.id:
        return ApiResponse(success=False, message="无权操作此订单")
    if str(order.status or "").lower() != "shipped":
        return ApiResponse(success=False, message="仅已发货、未完成的订单可以提醒收货")
    if not order.account_id:
        return ApiResponse(success=False, message="订单缺少账号信息")
    account = await account_service.get_account_for_user(owner_id, order.account_id)
    if not account:
        return ApiResponse(success=False, message="账号不存在")
    if not account.cookie:
        return ApiResponse(success=False, message="账号Cookie为空")

    # 平台按天限一次提醒：本地标记只拦当天的，昨天的标记次日恢复可点
    meta = order.metadata_json if isinstance(order.metadata_json, dict) else {}
    remind_at = _parse_remind_confirm_at(order.metadata_json)
    if remind_at and remind_at.date() == datetime.now().date():
        return ApiResponse(success=False, message="该订单今天已提醒过收货，明天可再提醒")

    # 卖家中心批量提醒收货接口，与手动操作共用同一签名/风控链路
    result = await mtop_call(
        account_id=account.account_id,
        cookies_str=account.cookie,
        api="mtop.taobao.idle.trade.merchant.batch.remind.confirm",
        version="1.0",
        data={"orderIdList": [order.order_no], "remindAllOrder": False},
        owner_id=account.owner_id,
        origin="https://seller.goofish.com",
        referer="https://seller.goofish.com/",
        extra_params={"spm_cnt": "a21107h.42060437.0.0", "spm_pre": "a21107h.42829827.0.0"},
    )
    if not result.get("success"):
        return ApiResponse(success=False, message=result.get("error") or "提醒收货失败")

    # 实测响应：ret 只是"调用成功"，逐单结果在 data.module =
    # {successNum, failNum, successOrderIds, failOrderInfos: [{errorCode, errorMsg, orderId}], taskSubmitResult, totalNum}
    data = (result.get("res") or {}).get("data") or {}
    module = data.get("module") if isinstance(data, dict) else None
    module = module if isinstance(module, dict) else {}
    success_num = module.get("successNum") or 0
    fail_infos = module.get("failOrderInfos") if isinstance(module.get("failOrderInfos"), list) else []

    async def _mark_reminded_local() -> None:
        """写本地已提醒标记（含平台判定的已提醒过），手动重复点击与定时任务都据此去重"""
        try:
            order.metadata_json = {**meta, "remind_confirm_at": safe_isoformat(datetime.now())}
            await order_service.session.commit()
        except Exception as e:
            logger.warning(f"【提醒收货】订单 {order.order_no} 写入已提醒标记失败: {e}")

    if success_num > 0:
        await _mark_reminded_local()
        return ApiResponse(success=True, message="已提醒买家确认收货")
    if fail_infos:
        # 透传平台的逐单失败原因（如 ALREADY_REMIND_TODAY 今日已提醒过）
        fail = fail_infos[0] if isinstance(fail_infos[0], dict) else {}
        error_msg = str(fail.get("errorMsg") or "").strip() or "提醒收货失败"
        error_code = str(fail.get("errorCode") or "")
        # 平台判定"已提醒过"同样落本地标记，防止后续重复点击/定时任务再打扰
        if error_code == "ALREADY_REMIND_TODAY":
            await _mark_reminded_local()
        return ApiResponse(success=False, message=error_msg)
    return ApiResponse(success=False, message="提醒收货失败")


@router.post("/adjust-price")
async def adjust_order_price(
    request: AdjustPriceRequest,
    current_user: User = Depends(deps.require_permission("orders", op="auto")),
    order_service: OrderService = Depends(deps.get_order_service),
    account_service: AccountService = Depends(deps.get_account_service),
):
    """订单改价：仅待付款订单；调用卖家中心改价接口，金额单位为分"""
    order = await order_service.get_order_by_no(request.order_no)
    if not order:
        return ApiResponse(success=False, message="订单不存在")
    owner_id, is_admin = resolve_owner_scope(current_user)
    if not is_admin and order.owner_id != current_user.id:
        return ApiResponse(success=False, message="无权操作此订单")
    if str(order.status or "").lower() not in {"pending_payment", "待付款"}:
        return ApiResponse(success=False, message="仅待付款订单可以改价")
    if not order.account_id:
        return ApiResponse(success=False, message="订单缺少账号信息")
    account = await account_service.get_account_for_user(owner_id, order.account_id)
    if not account:
        return ApiResponse(success=False, message="账号不存在")
    if not account.cookie:
        return ApiResponse(success=False, message="账号Cookie为空")

    # 元 → 分（平台改价金额单位为分，四舍五入到两位小数后取整）
    try:
        yuan = Decimal(request.new_price.strip()).quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)
    except Exception:
        return ApiResponse(success=False, message="价格格式不正确")
    if yuan <= 0:
        return ApiResponse(success=False, message="价格必须大于 0")
    modify_fee = str(int(yuan * 100))

    # 卖虚拟商品不涉及运费，请求体固定不带 newTransportFee（带了会被自提订单等场景拒绝）
    result = await mtop_call(
        account_id=account.account_id,
        cookies_str=account.cookie,
        api="mtop.taobao.idle.trade.merchant.user.adjust.price",
        version="1.0",
        data={"orderId": order.order_no, "modifyFee": modify_fee},
        owner_id=account.owner_id,
        origin="https://seller.goofish.com",
        referer="https://seller.goofish.com/",
        extra_params={"spm_cnt": "a21107h.42060437.0.0", "spm_pre": "a21107h.42829827.0.0"},
    )
    if not result.get("success"):
        return ApiResponse(success=False, message=result.get("error") or "改价失败")

    # ret 成功时核对逐单结果（结构与提醒收货类似的 module 失败列表，有则透传）
    data = (result.get("res") or {}).get("data") or {}
    module = data.get("module") if isinstance(data, dict) else None
    if isinstance(module, dict):
        fail_infos = module.get("failOrderInfos") if isinstance(module.get("failOrderInfos"), list) else []
        if fail_infos:
            fail = fail_infos[0] if isinstance(fail_infos[0], dict) else {}
            error_msg = str(fail.get("errorMsg") or "").strip() or "改价失败"
            logger.warning(f"【订单改价】{order.order_no} 平台逐单失败: {error_msg}")
            return ApiResponse(success=False, message=error_msg)

    # 改价成功：同步更新本地订单金额，避免列表显示旧价
    try:
        order.amount = yuan
        await order_service.session.commit()
    except Exception as e:
        logger.warning(f"【订单改价】{order.order_no} 同步本地金额失败: {e}")
    logger.info(f"【订单改价】{order.order_no} 改价成功：{request.new_price} 元（{modify_fee} 分）")
    return ApiResponse(success=True, message="改价成功", data={"amount": str(yuan)})


_REFUND_SELLER_HEADERS = {
    "origin": "https://seller.goofish.com",
    "referer": "https://seller.goofish.com/",
}


