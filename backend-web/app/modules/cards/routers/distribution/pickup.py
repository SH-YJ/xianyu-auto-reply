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

# ========== 提货地址 ==========

@router.get("/dock-records/{record_id}/pickup-url", response_model=ApiResponse)
async def get_pickup_url(
    record_id: int,
    request: Request,
    current_user: User = Depends(deps.require_permission("distribution", op="auto")),
    session: AsyncSession = Depends(deps.get_db_session),
) -> ApiResponse:
    """获取对接记录的提货地址（免认证GET链接）

    返回一个拼接了用户提货秘钥和对接记录ID的URL，外部系统GET访问即可提货。
    秘钥为空时自动生成。地址优先使用站点对外域名（前端地址），否则使用当前请求来源。

    权限：记录归属人可获取；管理员可获取任意用户的对接记录提货地址。
    注意：提货校验以"对接记录归属人"的秘钥为准，因此管理员代为获取时，
    使用并按需生成该记录归属人的提货秘钥，保证生成的链接可正常提货。
    """
    # 校验对接记录归属（管理员不限制归属）
    _, is_admin = resolve_owner_scope(current_user)
    record = await session.get(DockRecord, record_id)
    if not record:
        return ApiResponse(success=False, message="对接记录不存在")
    if not is_admin and record.user_id != current_user.id:
        return ApiResponse(success=False, message="无权操作该对接记录")

    # 提货秘钥归属于"对接记录归属人"：本人操作即当前用户；管理员代为操作时取记录归属人
    if record.user_id == current_user.id:
        key_owner = current_user
    else:
        key_owner = await session.get(User, record.user_id)
        if not key_owner:
            return ApiResponse(success=False, message="对接记录归属用户不存在")

    # 获取或生成提货秘钥
    if not key_owner.secret_key:
        for _ in range(10):
            key = _generate_secret_key()
            key_owner.secret_key = key
            try:
                await session.commit()
                break
            except Exception:
                await session.rollback()
                key_owner.secret_key = None
                continue
        else:
            return ApiResponse(success=False, message="生成提货秘钥失败，请重试")

    # 计算站点基础地址：优先用配置的前端对外地址，否则用当前请求来源（避免写死localhost）
    settings = get_settings()
    base = (settings.frontend_public_url or '').strip().rstrip('/')
    if not base:
        base = str(request.base_url).rstrip('/')

    pickup_url = f"{base}/api/v1/distribution/pickup?key={key_owner.secret_key}&dock_id={record_id}"
    return ApiResponse(success=True, message="获取成功", data={"pickup_url": pickup_url})


@router.get("/pickup", response_class=PlainTextResponse)
async def pickup(
    key: str = Query(default="", description="用户提货秘钥"),
    dock_id: int = Query(default=0, description="对接记录ID"),
    session: AsyncSession = Depends(deps.get_db_session),
) -> PlainTextResponse:
    """提货接口（免认证，纯文本返回）

    通过 提货秘钥 + 对接记录ID 触发一次提货：
    参照自动发货逻辑取卡券内容，按对接记录的对接价格扣费并分润结算。
    成功返回卡券内容文本，失败返回错误提示文本（HTTP 200）。
    """
    service = PickupService(session)
    result = await service.pickup(key.strip(), dock_id)
    return PlainTextResponse(content=result.content, status_code=200)


# ========== 订单发货内容查询（公开接口，免认证，支持 GET/POST） ==========

class OrderDeliveryQueryRequest(BaseModel):
    """查询订单发货内容请求（POST 使用）"""
    order_no: str  # 闲鱼订单号
    key: str  # 分销秘钥（个人设置-分销管理-秘钥）


async def _query_order_delivery(order_no: str, key: str, session: AsyncSession) -> ApiResponse:
    """查询订单发货内容的公共逻辑，供 GET/POST 复用。

    校验秘钥是否存在、订单是否归属该秘钥用户，均满足后返回发货内容。
    """
    service = OrderDeliveryQueryService(session)
    success, message, data = await service.query_delivery_content(order_no, key)
    return ApiResponse(success=success, message=message, data=data)


@router.get("/order-delivery", response_model=ApiResponse)
async def get_order_delivery(
    order_no: str = Query(default="", description="闲鱼订单号"),
    key: str = Query(default="", description="分销秘钥（个人设置-分销管理-秘钥）"),
    session: AsyncSession = Depends(deps.get_db_session),
) -> ApiResponse:
    """查询订单发货内容（公开接口，免认证，GET）

    通过 分销秘钥 + 闲鱼订单号 查询订单发货内容：
    先校验秘钥是否存在，再校验订单是否归属该秘钥对应的用户，都满足后返回发货内容。
    """
    return await _query_order_delivery(order_no, key, session)


@router.post("/order-delivery", response_model=ApiResponse)
async def post_order_delivery(
    data: OrderDeliveryQueryRequest,
    session: AsyncSession = Depends(deps.get_db_session),
) -> ApiResponse:
    """查询订单发货内容（公开接口，免认证，POST）

    参数通过 JSON 请求体传递，校验逻辑与 GET 一致。
    """
    return await _query_order_delivery(data.order_no, data.key, session)


