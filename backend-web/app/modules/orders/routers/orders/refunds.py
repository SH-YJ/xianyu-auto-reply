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

from ._shared import (RefundAgreeRequest)

async def _load_order_refunds(order_service: OrderService, order, account) -> list[dict]:
    """拉取订单的退款记录并解析（实测结构：data.data.refundRecordList[]）"""
    result = await mtop_call(
        account_id=account.account_id,
        cookies_str=account.cookie,
        api="mtop.taobao.idle.merchant.refund.service.record",
        version="1.0",
        data={"orderId": order.order_no},
        owner_id=account.owner_id,
        extra_params={"spm_cnt": "a21ybx.home.0.0"},
        **_REFUND_SELLER_HEADERS,
    )
    if not result.get("success"):
        raise RuntimeError(result.get("error") or "查询退款记录失败")
    data = (result.get("res") or {}).get("data") or {}
    data = data.get("data") if isinstance(data, dict) else None
    data = data if isinstance(data, dict) else {}
    records = data.get("refundRecordList") if isinstance(data.get("refundRecordList"), list) else []
    refunds = []
    for rec in records:
        if not isinstance(rec, dict):
            continue
        refunds.append({
            "refundId": str(rec.get("refundId") or ""),
            "reasonText": str(rec.get("reasonText") or ""),
            "refundType": str(rec.get("refundType") or ""),
            "status": str(rec.get("status") or ""),
            "statusDesc": str(rec.get("statusDesc") or ""),
            "money": str(rec.get("money") or ""),
            "applyTime": str(rec.get("gmtCreatedTime") or ""),
            "endTime": str(rec.get("endTime") or ""),
        })
    return refunds


async def _revert_codes_if_refund_closed(order_service: OrderService, order_no: str, refunds: list[dict]) -> None:
    """退款记录显示退款已关闭/取消时，把该订单「退款待审核」的券码回退为已核销。

    判定：记录里存在 CLOSE/CANCEL 且不存在 WAIT/SUCCESS（买家撤回后又重新申请的
    场景下会有新的 WAIT 记录，此时保持退款待审核不回退）。幂等可重复调用。
    """
    if not refunds:
        return
    statuses = [str(r.get("status") or "") for r in refunds]
    has_closed = any(("CLOSE" in s or "CANCEL" in s) for s in statuses)
    has_active = any(("WAIT" in s or "SUCCESS" in s) for s in statuses)
    if not has_closed or has_active:
        return
    from common.services.cards.group_buy_code_service import GroupBuyCodeService
    reverted = await GroupBuyCodeService(order_service.session).mark_refund_closed_by_order(order_no)
    if reverted:
        logger.info(f"订单 {order_no} 退款已关闭/取消，{reverted} 张券码由退款待审核回退为已核销")


@router.get("/refund-record/{order_no}")
async def get_refund_record(
    order_no: str,
    current_user: User = Depends(deps.require_permission("orders", op="auto")),
    order_service: OrderService = Depends(deps.get_order_service),
    account_service: AccountService = Depends(deps.get_account_service),
):
    """查询订单的退款记录（退款理由/类型/状态/金额，对应闲鱼卖家中心退款信息）"""
    order = await order_service.get_order_by_no(order_no)
    if not order:
        return ApiResponse(success=False, message="订单不存在")
    owner_id, is_admin = resolve_owner_scope(current_user)
    if not is_admin and order.owner_id != current_user.id:
        return ApiResponse(success=False, message="无权查看此订单")
    if not order.account_id:
        return ApiResponse(success=False, message="订单缺少账号信息")
    account = await account_service.get_account_for_user(owner_id, order.account_id)
    if not account or not account.cookie:
        return ApiResponse(success=False, message="账号不存在或Cookie为空")
    try:
        refunds = await _load_order_refunds(order_service, order, account)
    except RuntimeError as e:
        return ApiResponse(success=False, message=str(e))
    # 退款已关闭/取消时回退「退款待审核」券码（幂等）
    try:
        await _revert_codes_if_refund_closed(order_service, order_no, refunds)
    except Exception as e:
        logger.warning(f"订单 {order_no} 退款关闭回退券码失败（不影响返回）: {e}")
    return ApiResponse(success=True, data={"refunds": refunds})


@router.post("/refund-agree")
async def refund_agree(
    request: RefundAgreeRequest,
    current_user: User = Depends(deps.require_permission("orders", op="auto")),
    order_service: OrderService = Depends(deps.get_order_service),
    account_service: AccountService = Depends(deps.get_account_service),
):
    """同意退款：仅退款中的待卖家处理单；先密码验证取 authToken，再调同意退款接口（真实资金操作）"""
    order = await order_service.get_order_by_no(request.order_no)
    if not order:
        return ApiResponse(success=False, message="订单不存在")
    owner_id, is_admin = resolve_owner_scope(current_user)
    if not is_admin and order.owner_id != current_user.id:
        return ApiResponse(success=False, message="无权操作此订单")
    if not order.account_id:
        return ApiResponse(success=False, message="订单缺少账号信息")
    account = await account_service.get_account_for_user(owner_id, order.account_id)
    if not account or not account.cookie:
        return ApiResponse(success=False, message="账号不存在或Cookie为空")

    # 服务端复核退款单状态：只有等待卖家处理的退款才能同意
    try:
        refunds = await _load_order_refunds(order_service, order, account)
    except RuntimeError as e:
        return ApiResponse(success=False, message=str(e))
    # 退款已关闭/取消时回退「退款待审核」券码（幂等；有 WAIT 记录时不会触发）
    try:
        await _revert_codes_if_refund_closed(order_service, order.order_no, refunds)
    except Exception as e:
        logger.warning(f"订单 {order.order_no} 退款关闭回退券码失败（不影响返回）: {e}")
    target = next((r for r in refunds if r["refundId"] == request.refund_id), None)
    if not target:
        return ApiResponse(success=False, message="退款单不存在或不属于该订单，请刷新后重试")
    refund_status = target["status"]
    if "SUCCESS" in refund_status or "CLOSE" in refund_status or "CANCEL" in refund_status:
        return ApiResponse(success=False, message=f"该退款已处理完成（{target['statusDesc'] or refund_status}），无需同意")
    if "WAIT" not in refund_status:
        return ApiResponse(success=False, message=f"当前退款状态（{target['statusDesc'] or refund_status}）不支持同意，请到卖家中心处理")

    # 第一步：密码验证，取 authToken（实测 data.module = {token, verifyUrl}）
    # 重试时前端会传回已核身的 auth_token，跳过重新取码——verifyUrl 里的 verifyId 就是该 token，
    # 买家在验证页完成支付密码核身后，这个 token 即变为已验证状态，可直接用于同意退款。
    auth_token = request.auth_token or ""
    verify_url = ""
    if not auth_token:
        verify_result = await mtop_call(
            account_id=account.account_id,
            cookies_str=account.cookie,
            api="mtop.idle.alipay.verify.url.query",
            version="1.0",
            data={
                "bizId": request.refund_id,
                "scene": "REFUND_PC",
                "callBackUrl": "https://seller.goofish.com/?site=COMMONPRO#/seller-trade/refund-manage",
            },
            owner_id=account.owner_id,
            extra_params={"spm_cnt": "a21107h.42829863.0.0"},
            **_REFUND_SELLER_HEADERS,
        )
        if not verify_result.get("success"):
            return ApiResponse(success=False, message=verify_result.get("error") or "获取验证凭证失败")
        verify_data = (verify_result.get("res") or {}).get("data") or {}
        module = verify_data.get("module") if isinstance(verify_data, dict) else None
        module = module if isinstance(module, dict) else {}
        auth_token = str(module.get("token") or "")
        verify_url = str(module.get("verifyUrl") or "")
        if not auth_token:
            return ApiResponse(success=False, message="未获取到验证凭证，请稍后重试")

    # 第二步：同意退款（真实资金操作）
    agree_result = await mtop_call(
        account_id=account.account_id,
        cookies_str=account.cookie,
        api="mtop.taobao.idle.merchant.refund.agree.refund",
        version="1.0",
        data={"refundId": request.refund_id, "authToken": auth_token},
        owner_id=account.owner_id,
        extra_params={"spm_cnt": "a21107h.42829863.0.0"},
        **_REFUND_SELLER_HEADERS,
    )
    if not agree_result.get("success"):
        error_text = str(agree_result.get("error") or "同意退款失败")
        # 核身未通过（如 VERIFY_NOT_PASS）等需密码验证的场景：把 token 和验证页带回，
        # 前端打开验证页让用户完成支付密码核身，token 核身通过后原样重试即可
        error_lower = error_text.lower()
        if any(k in error_lower for k in ("核身", "验证", "密码", "verify", "auth")):
            logger.warning(f"【同意退款】{request.refund_id} 需要密码核身: {error_text}")
            if not verify_url:
                # 重试路径没有重新取码，重新查一次验证页供打开
                reverify = await mtop_call(
                    account_id=account.account_id,
                    cookies_str=account.cookie,
                    api="mtop.idle.alipay.verify.url.query",
                    version="1.0",
                    data={
                        "bizId": request.refund_id,
                        "scene": "REFUND_PC",
                        "callBackUrl": "https://seller.goofish.com/?site=COMMONPRO#/seller-trade/refund-manage",
                    },
                    owner_id=account.owner_id,
                    extra_params={"spm_cnt": "a21107h.42829863.0.0"},
                    **_REFUND_SELLER_HEADERS,
                )
                reverify_data = (reverify.get("res") or {}).get("data") or {}
                reverify_module = reverify_data.get("module") if isinstance(reverify_data, dict) else None
                verify_url = str((reverify_module or {}).get("verifyUrl") or "")
            return ApiResponse(success=False, message=error_text, data={"authToken": auth_token, "verifyUrl": verify_url})
        return ApiResponse(success=False, message=error_text)
    # 首次接入，记录完整响应便于核对
    logger.info(f"【同意退款】{request.refund_id} 响应: {(agree_result.get('res') or {}).get('data')}")
    # 同步本地金额：仅退款退的是买家实付金额（改价后的价格），本地可能还留着改价前的旧值
    try:
        refund_money = Decimal(target["money"])
        if refund_money > 0 and order.amount != refund_money:
            order.amount = refund_money
            await order_service.session.commit()
    except Exception as e:
        logger.warning(f"【同意退款】{request.refund_id} 同步本地金额失败: {e}")
    # 同意退款成功 = 审核不通过：该订单「退款待审核」的券码自动作废（保留发放记录可追溯）
    try:
        from common.services.cards.group_buy_code_service import GroupBuyCodeService
        voided = await GroupBuyCodeService(order_service.session).void_refund_pending_by_order(order.order_no)
        if voided:
            logger.info(f"【同意退款】订单 {order.order_no} 退款成功，{voided} 张券码已自动作废")
    except Exception as e:
        logger.warning(f"【同意退款】订单 {order.order_no} 券码作废失败（不影响退款结果）: {e}")
    return ApiResponse(success=True, message="已同意退款")


