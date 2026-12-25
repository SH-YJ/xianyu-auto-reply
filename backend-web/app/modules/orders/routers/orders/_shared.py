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


class ManualDeliveryRequest(BaseModel):
    """手动发货请求"""
    order_no: str  # 订单号


class NoLogisticsDeliveryRequest(BaseModel):
    order_no: str


class CancelOrderRequest(BaseModel):
    order_no: str


class RemindConfirmRequest(BaseModel):
    """提醒收货请求"""
    order_no: str


class AdjustPriceRequest(BaseModel):
    """订单改价请求"""
    order_no: str
    new_price: str  # 新价格（元，最多两位小数）


class RefundAgreeRequest(BaseModel):
    """同意退款请求；auth_token 为已通过核身的验证凭证（重试时传入，避免重新取码）"""
    order_no: str
    refund_id: str
    auth_token: str | None = None


class FetchXianyuOrdersRequest(BaseModel):
    """获取闲鱼订单请求"""
    cookie_id: str | None = None


class BatchDeleteOrdersRequest(BaseModel):
    """批量删除订单请求"""
    ids: list[int]


class UpdateOrderCostPriceRequest(BaseModel):
    """更新订单成本价请求"""
    # 整单成本价（与列表「成本价」列同口径）；为空表示清除手工覆盖，回到下单快照成本价
    cost_price: Decimal | None = None


def _parse_remind_confirm_at(metadata: dict | None) -> datetime | None:
    """从订单 metadata 提取已提醒收货时间；解析失败视为未提醒，避免脏数据导致列表报错"""
    value = (metadata or {}).get("remind_confirm_at") if isinstance(metadata, dict) else None
    if not isinstance(value, str) or not value.strip():
        return None
    try:
        return datetime.fromisoformat(value.strip())
    except ValueError:
        return None


def _format_decimal(value: Decimal | None) -> str:
    if value is None:
        return "0.00"
    return format(value, "f")


def _format_money(value: Decimal) -> str:
    """金额统一保留两位小数（四舍五入）"""
    return format(value.quantize(Decimal("0.01"), rounding=ROUND_HALF_UP), "f")


