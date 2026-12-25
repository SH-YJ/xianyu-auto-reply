"""团购券码路由

提供券码的批量导入、列表查询、删除，以及聊天工作台的「发码发券」能力：
在客户订单的发货区域选中多张券码后，本地生成二维码图片，上传闲鱼 CDN
并发送给买家，发送成功后券码标记为已核销并绑定订单号与买家。
"""
from __future__ import annotations

import asyncio
import base64
import os
from typing import List, Optional

from fastapi import APIRouter, Depends, Query
from loguru import logger
from PIL import Image
from pydantic import BaseModel, Field
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.api import deps
from app.modules.chat.services.chat_new import get_im_session_manager
from app.modules.cards.services.group_buy_code import (
    MAX_IMPORT_CODES,
    GroupBuyCodeService,
    format_spec_text,
    load_item_ticket_info,
    render_code_ticket_image,
    resolve_sku_price,
)
from common.models import User, XYAccount, XYCatalogItem
from common.schemas.common import ApiResponse
from common.utils.crypto.auth_scope import is_admin_user, resolve_owner_scope
from common.utils.media.image_uploader import ImageUploader
from common.utils.xianyu.xianyu_official_accounts import ensure_xianyu_message_recipient

router = APIRouter(prefix="/group-buy-codes")

# 单次发码发券上限，避免误选大量券码触发风控
MAX_SEND_PER_REQUEST = 20
# 多张图片之间的发送间隔（秒），降低连续发图触发风控的概率
SEND_INTERVAL_SECONDS = 0.4


class BatchImportRequest(BaseModel):
    """批量导入券码请求"""

    account_id: str
    item_id: str
    item_title: Optional[str] = None
    remark: Optional[str] = None
    platform: str = Field(..., pattern="^(mt|dp|dy)$", description="券码平台简写（必填：mt=美团，dp=大众点评，dy=抖音）")
    spec_name: Optional[str] = Field(default=None, description="规格名称（多规格商品按规格分池导入，空=不区分规格）")
    spec_value: Optional[str] = Field(default=None, description="规格值（与规格名称成对匹配）")
    codes: str = Field(..., description="券码文本，一行一个")


class SendCodesRequest(BaseModel):
    """按订单发码发券请求（手动发货，可选择多张券码）"""

    account_id: str
    cid: str
    to_user_id: str
    code_ids: List[int]
    item_id: str = ""
    order_no: str = Field(default="", description="绑定的订单号，手动发货时传入")


class BatchDeleteRequest(BaseModel):
    """批量删除券码请求"""

    ids: List[int]


class RefundReviewRequest(BaseModel):
    """退款待审核券码人工审核请求"""

    action: str = Field(..., description="approve-审核通过退回可用，void-审核不通过作废")


class PreviewImageRequest(BaseModel):
    """预览券码图片请求

    platform_name 为 None（或不传请求体）时使用券码自身 platform；
    显式传空串可预览无平台效果，传具体平台名则临时覆盖预览（不写入数据库）。
    """

    platform_name: Optional[str] = Field(default=None, max_length=32, description="临时指定平台名称，None 表示用券码自身平台")


class BatchPlatformRequest(BaseModel):
    """批量设置券码平台请求（platform 为空表示清空平台）"""

    ids: List[int] = Field(..., min_length=1, description="券码ID列表")
    platform: str = Field(default="", max_length=32, description="券码平台名称")


async def get_group_buy_code_service(
    session: AsyncSession = Depends(deps.get_db_session),
) -> GroupBuyCodeService:
    return GroupBuyCodeService(session)


async def _get_owned_account(
    account_id: str, current_user: User, session: AsyncSession
) -> Optional[XYAccount]:
    """校验账号归属：管理员可操作任意账号，普通用户仅能操作自己的账号"""
    query = select(XYAccount).where(XYAccount.account_id == account_id)
    if not is_admin_user(current_user):
        query = query.where(XYAccount.owner_id == current_user.id)
    return (await session.execute(query)).scalar_one_or_none()


@router.get("")
async def list_group_buy_codes(
    page: int = Query(default=1, ge=1),
    page_size: int = Query(default=20, ge=1, le=1000),
    account_id: str = Query(default=""),
    item_id: str = Query(default=""),
    status: str = Query(default=""),
    search: str = Query(default=""),
    spec_name: str = Query(default=""),
    spec_value: str = Query(default=""),
    unspec_only: bool = Query(default=False),
    platform: str = Query(default=""),
    current_user: User = Depends(deps.require_permission("group-buy-codes", op="auto")),
    service: GroupBuyCodeService = Depends(get_group_buy_code_service),
):
    """分页查询团购券码（spec_name/spec_value 成对过滤规格；unspec_only 只取无规格券码）"""
    owner_id, _ = resolve_owner_scope(current_user)
    result = await service.get_paginated(
        owner_id=owner_id,
        page=page,
        page_size=page_size,
        account_id=account_id,
        item_id=item_id,
        status=status,
        search=search,
        spec_name=spec_name,
        spec_value=spec_value,
        unspec_only=unspec_only,
        platform=platform,
    )
    return ApiResponse(success=True, data=result)


@router.get("/available")
async def list_available_codes(
    account_id: str = Query(...),
    item_id: str = Query(...),
    current_user: User = Depends(deps.require_permission("group-buy-codes", op="auto")),
    service: GroupBuyCodeService = Depends(get_group_buy_code_service),
):
    """查询指定商品当前可用的券码（发货选择用）"""
    owner_id, _ = resolve_owner_scope(current_user)
    codes = await service.get_available(owner_id, account_id, item_id)
    return ApiResponse(success=True, data=codes)


@router.get("/stats")
async def get_group_buy_code_stats(
    item_ids: str = Query(..., description="商品ID列表，逗号分隔"),
    current_user: User = Depends(deps.require_permission("group-buy-codes", op="auto")),
    service: GroupBuyCodeService = Depends(get_group_buy_code_service),
):
    """按商品统计各状态券码数量（卡券管理-团购券码详情展示用）"""
    owner_id, _ = resolve_owner_scope(current_user)
    ids = [s.strip() for s in item_ids.split(",") if s.strip()]
    stats = await service.stats_by_items(owner_id, ids[:200])
    return ApiResponse(success=True, data=stats)


@router.post("/{code_id}/refund-review")
async def review_refund_code(
    code_id: int,
    request: RefundReviewRequest,
    current_user: User = Depends(deps.require_permission("group-buy-codes", op="auto")),
    session: AsyncSession = Depends(deps.get_db_session),
):
    """人工审核退款待审核的券码：通过则清空绑定退回可用池，不通过则作废（保留发放记录）"""
    if request.action not in ("approve", "void"):
        return ApiResponse(success=False, message="无效的审核动作")
    owner_id, _ = resolve_owner_scope(current_user)
    service = GroupBuyCodeService(session)
    code_data = await service.review_refund_code(owner_id, code_id, approve=(request.action == "approve"))
    if code_data is None:
        return ApiResponse(success=False, message="券码不存在或不是退款待审核状态")
    if request.action == "approve":
        return ApiResponse(success=True, message="审核通过，券码已退回可用池", data=code_data)
    return ApiResponse(success=True, message="券码已作废", data=code_data)


@router.post("/batch-platform")
async def batch_update_platform(
    request: BatchPlatformRequest,
    current_user: User = Depends(deps.require_permission("group-buy-codes", op="auto")),
    service: GroupBuyCodeService = Depends(get_group_buy_code_service),
):
    """批量设置（或清空）券码平台，便于给已导入的存量券码补设平台"""
    owner_id, _ = resolve_owner_scope(current_user)
    try:
        result = await service.update_platform(owner_id, request.ids, request.platform)
    except ValueError as e:
        return ApiResponse(success=False, message=str(e))
    from common.services.cards.group_buy_code_service import normalize_platform_name
    platform_text = normalize_platform_name(request.platform) or ""
    label_map = {"mt": "美团", "dp": "大众点评", "dy": "抖音"}
    label_text = label_map.get(platform_text, platform_text)
    message = f"已将 {result['updated']} 个券码平台设为「{label_text}」" if platform_text else f"已清空 {result['updated']} 个券码的平台"
    return ApiResponse(success=True, message=message, data=result)


@router.get("/summary")
async def get_group_buy_code_summary(
    account_id: str = Query(default=""),
    current_user: User = Depends(deps.require_permission("group-buy-codes", op="auto")),
    service: GroupBuyCodeService = Depends(get_group_buy_code_service),
):
    """按 账号+商品+规格+状态 聚合统计券码数量（券码页「按商品汇总」视图用）"""
    owner_id, _ = resolve_owner_scope(current_user)
    summary = await service.summary_by_product(owner_id, account_id)
    return ApiResponse(success=True, data=summary)


@router.post("/batch-import")
async def batch_import_codes(
    request: BatchImportRequest,
    current_user: User = Depends(deps.require_permission("group-buy-codes", op="auto")),
    session: AsyncSession = Depends(deps.get_db_session),
    service: GroupBuyCodeService = Depends(get_group_buy_code_service),
):
    """按账号 + 商品批量导入券码"""
    account = await _get_owned_account(request.account_id, current_user, session)
    if not account:
        return ApiResponse(success=False, message="账号不存在或无权操作")

    if not request.item_id.strip():
        return ApiResponse(success=False, message="请选择绑定商品")

    raw_codes = request.codes.splitlines()
    if len([c for c in raw_codes if c.strip()]) > MAX_IMPORT_CODES:
        return ApiResponse(success=False, message=f"单次最多导入 {MAX_IMPORT_CODES} 个券码")

    item_title = (request.item_title or "").strip()
    if not item_title:
        title_row = await session.execute(
            select(XYCatalogItem.title).where(
                XYCatalogItem.account_pk == account.id,
                XYCatalogItem.item_id == request.item_id,
            )
        )
        item_title = title_row.scalar_one_or_none() or ""

    try:
        result = await service.batch_import(
            owner_id=account.owner_id,
            account_id=request.account_id,
            item_id=request.item_id,
            item_title=item_title or None,
            remark=(request.remark or "").strip() or None,
            codes=raw_codes,
            spec_name=(request.spec_name or "").strip() or None,
            spec_value=(request.spec_value or "").strip() or None,
            platform=request.platform,
        )
    except ValueError as e:
        return ApiResponse(success=False, message=str(e))

    return ApiResponse(
        success=True,
        message=f"导入完成：新增 {result['added']}，重复 {result['duplicated']}，无效 {result['invalid']}",
        data=result,
    )


@router.post("/{code_id}/preview-image")
async def preview_code_image(
    code_id: int,
    request: Optional[PreviewImageRequest] = None,
    current_user: User = Depends(deps.require_permission("group-buy-codes", op="auto")),
    session: AsyncSession = Depends(deps.get_db_session),
    service: GroupBuyCodeService = Depends(get_group_buy_code_service),
):
    """预览券码票夹图：按券码绑定的账号+商品+规格渲染买家收到的图片，返回 base64 PNG（不领码、不核销）"""
    owner_id, _ = resolve_owner_scope(current_user)
    code_data = await service.get_by_id(owner_id, code_id)
    if not code_data:
        return ApiResponse(success=False, message="券码不存在或无权操作")

    # 商品信息（标题/价格/首图）取自券码绑定账号的商品表；账号已移除或查不到商品时按券码上的标题快照渲染
    ticket_info = {"title": code_data["item_title"], "price": "", "thumbnail": None, "skus": []}
    account = (
        await session.execute(
            select(XYAccount).where(XYAccount.account_id == code_data["account_id"])
        )
    ).scalar_one_or_none()
    if account:
        ticket_info = await load_item_ticket_info(
            session, account.id, code_data["item_id"],
            spec_name=code_data["spec_name"] or None,
            spec_value=code_data["spec_value"] or None,
        )
        ticket_info["title"] = ticket_info["title"] or code_data["item_title"]

    temp_path = None
    try:
        temp_path = render_code_ticket_image(
            code_data["code"],
            item_title=ticket_info["title"],
            item_price=ticket_info["price"],
            item_id=code_data["item_id"],
            spec_text=format_spec_text(code_data["spec_name"], code_data["spec_value"]),
            platform_name=(
                request.platform_name
                if request and request.platform_name is not None
                else (code_data.get("platform") or "")
            ),
            qr_content=code_data.get("qr_content") or "",
            thumbnail=ticket_info["thumbnail"],
        )
        with Image.open(temp_path) as img:
            width, height = img.size
        with open(temp_path, "rb") as f:
            image_base64 = base64.b64encode(f.read()).decode("ascii")
    except Exception as e:
        logger.warning(f"【团购券码】券码预览渲染失败: code_id={code_id}, error={e}")
        return ApiResponse(success=False, message="券码图片渲染失败，请稍后重试")
    finally:
        if temp_path and os.path.exists(temp_path):
            try:
                os.remove(temp_path)
            except Exception:
                pass

    return ApiResponse(
        success=True,
        data={
            "code": code_data["code"],
            "image_base64": image_base64,
            "width": width,
            "height": height,
        },
    )


@router.post("/{code_id}/export")
async def export_group_buy_code(
    code_id: int,
    current_user: User = Depends(deps.require_permission("group-buy-codes", op="auto")),
    service: GroupBuyCodeService = Depends(get_group_buy_code_service),
):
    """券码图片被下载/复制后标记为已导出（不再参与自动发货与手动发码）"""
    owner_id, _ = resolve_owner_scope(current_user)
    try:
        code_data = await service.mark_exported(owner_id, code_id)
    except ValueError as e:
        return ApiResponse(success=False, message=str(e))
    if code_data is None:
        return ApiResponse(success=False, message="券码不存在或无权操作")
    message = "券码已标记为已导出" if code_data.get("changed") else "券码已是已导出状态"
    return ApiResponse(success=True, message=message, data=code_data)


@router.delete("/{code_id}")
async def delete_group_buy_code(
    code_id: int,
    current_user: User = Depends(deps.require_permission("group-buy-codes", op="auto")),
    service: GroupBuyCodeService = Depends(get_group_buy_code_service),
):
    """删除券码（已作废的可删除；已核销、退款待审核的不可删除）"""
    owner_id, _ = resolve_owner_scope(current_user)
    try:
        deleted = await service.delete_code(owner_id, code_id)
    except ValueError as e:
        return ApiResponse(success=False, message=str(e))
    if not deleted:
        return ApiResponse(success=False, message="券码不存在或无权操作")
    return ApiResponse(success=True, message="券码已删除")


@router.post("/batch-delete")
async def batch_delete_codes(
    request: BatchDeleteRequest,
    current_user: User = Depends(deps.require_permission("group-buy-codes", op="auto")),
    service: GroupBuyCodeService = Depends(get_group_buy_code_service),
):
    """批量删除券码（含已作废），已核销/退款待审核的自动跳过"""
    if not request.ids:
        return ApiResponse(success=False, message="请选择要删除的券码")
    owner_id, _ = resolve_owner_scope(current_user)
    result = await service.batch_delete(owner_id, request.ids)
    if result["deleted"] == 0:
        return ApiResponse(
            success=False,
            message="没有可删除的券码（已核销、退款待审核或不存在）",
            data=result,
        )
    message = f"已删除 {result['deleted']} 个券码"
    if result["skipped"]:
        message += f"，跳过已核销/退款待审核 {result['skipped']} 个"
    return ApiResponse(success=True, message=message, data=result)


async def _confirm_shipping_after_send(
    session: AsyncSession,
    current_user: User,
    account_id: str,
    order_no: str,
    item_id: str,
    buyer_id: str,
    sent_codes: List[str],
) -> tuple:
    """发码发券成功后自动确认发货，返回 (是否成功, 失败原因)"""
    from app.core.websocket_client import websocket_client
    from common.services.orders.order_service import OrderService

    try:
        order = await OrderService(session).get_order_by_no(order_no)
        if not order:
            return False, "订单不存在"
        _, is_admin = resolve_owner_scope(current_user)
        if not is_admin and order.owner_id != current_user.id:
            return False, "无权操作此订单"
        if order.account_id and order.account_id != account_id:
            return False, "订单与账号不匹配"
        if order.status not in {"pending_ship", "pending", "paid", "待发货"}:
            return False, f"订单当前状态（{order.status}）无需确认发货"

        result = await websocket_client.confirm_no_logistics(
            account_id=account_id,
            order_no=order_no,
            item_id=order.item_id or item_id,
            buyer_id=order.buyer_id or buyer_id,
            is_bargain=bool(getattr(order, "is_bargain", False)),
            delivery_method="manual",
            delivery_content=f"团购券码：{'、'.join(sent_codes)}（二维码已发送）",
        )
        if not result.get("success"):
            return False, result.get("message") or "确认发货接口返回失败"
        logger.info(f"【团购券码】订单 {order_no} 发券成功后已自动确认发货")
        return True, ""
    except Exception as e:
        logger.warning(f"【团购券码】自动确认发货异常: order={order_no}, error={e}")
        return False, str(e)


@router.post("/send")
async def send_codes(
    request: SendCodesRequest,
    current_user: User = Depends(deps.require_permission("group-buy-codes", op="auto")),
    session: AsyncSession = Depends(deps.get_db_session),
    service: GroupBuyCodeService = Depends(get_group_buy_code_service),
):
    """发码发券：按订单手动选择多张券码，生成二维码图片发给买家并绑定订单"""
    account = await _get_owned_account(request.account_id, current_user, session)
    if not account:
        return ApiResponse(success=False, message="账号不存在或无权操作")

    if not request.cid:
        return ApiResponse(success=False, message="当前会话不存在，请先选择会话")
    if not request.to_user_id:
        return ApiResponse(success=False, message="缺少接收人信息")
    try:
        ensure_xianyu_message_recipient(request.to_user_id)
    except ValueError as exc:
        return ApiResponse(success=False, code=40001, message=str(exc))

    if not request.code_ids:
        return ApiResponse(success=False, message="请至少选择一个券码")
    if len(request.code_ids) > MAX_SEND_PER_REQUEST:
        return ApiResponse(success=False, message=f"单次最多发送 {MAX_SEND_PER_REQUEST} 张券码")

    manager = get_im_session_manager()
    client = manager.clients.get(request.account_id)
    if not client or not client.is_connected:
        return ApiResponse(success=False, message="账号未连接，请先在该账号下点击连接")

    owner_id, is_admin = resolve_owner_scope(current_user)
    bound_order_no = (request.order_no or "").strip()

    # 与自动发货/定时补发货/手动发卡共用订单级分布式锁，避免用户点「发码」时
    # 自动发货在同一订单上并发发码，导致买家收到两份券码。
    delivery_lock = None
    redis_lock_acquired = False
    if bound_order_no:
        from common.db.redis_client import try_acquire_delivery_lock
        try:
            delivery_lock = await try_acquire_delivery_lock(
                bound_order_no,
                expire=120,
                holder_info=f"manual-codes:{request.account_id}",
                wait_timeout=5,
            )
            if delivery_lock.success:
                redis_lock_acquired = True
            elif delivery_lock.is_locked_by_other:
                return ApiResponse(success=False, message="订单正在被其他发货流程处理，请稍后再试")
            elif delivery_lock.has_error:
                logger.warning(
                    f"【团购券码】发码发券获取Redis订单锁失败，降级继续: order_no={bound_order_no}"
                )
        except Exception as lock_err:
            logger.warning(
                f"【团购券码】发码发券获取Redis订单锁异常，降级继续: "
                f"order_no={bound_order_no}, error={lock_err}"
            )

    try:
        # 绑定订单时做与手动发卡一致的前置检查：订单已发货或已只发卡券完成时
        # 不再重复发码，避免与自动发货互相补发。
        if bound_order_no:
            from common.services.orders.order_service import OrderService
            order = await OrderService(session).get_order_by_no(bound_order_no)
            if not order:
                return ApiResponse(success=False, message="订单不存在")
            if not is_admin and order.owner_id != current_user.id:
                return ApiResponse(success=False, message="无权操作此订单")
            if order.account_id and order.account_id != request.account_id:
                return ApiResponse(success=False, message="订单与账号不匹配")
            if order.card_only_delivered:
                return ApiResponse(
                    success=False,
                    message="该订单已执行过只发卡券，本次未重复发送券码；如需确认平台发货，请关闭该开关后使用无物流发货",
                )
            if str(order.status or '').lower() in {'shipped', 'completed'}:
                return ApiResponse(success=False, message="该订单已发货，本次未重复发送券码")

        # 回滚异常中断遗留的「发放中」券码，避免永久不可用
        await service.reset_stale_sending()

        codes = await service.claim_codes(
            owner_id=owner_id,
            account_id=request.account_id,
            code_ids=request.code_ids,
            item_id=request.item_id.strip(),
        )
        if not codes:
            return ApiResponse(success=False, message="选中的券码已被使用或不可用，请刷新后重试")

        results = []
        success_count = 0
        # 票夹图所需的商品信息只需读取/下载一次；价格按每张券码的规格匹配 SKU 价
        ticket_item_id = request.item_id.strip() or codes[0].item_id
        ticket_info = await load_item_ticket_info(session, account.id, ticket_item_id)
        for index, code in enumerate(codes):
            item_price = resolve_sku_price(
                ticket_info.get("skus") or [], code.spec_name, code.spec_value,
                fallback=ticket_info["price"],
            )
            temp_path = None
            try:
                temp_path = render_code_ticket_image(
                    code.code,
                    item_title=ticket_info["title"] or code.item_title or "",
                    item_price=item_price,
                    item_id=code.item_id,
                    spec_text=format_spec_text(code.spec_name, code.spec_value),
                    platform_name=code.platform or "",
                    qr_content=code.qr_content or "",
                    thumbnail=ticket_info["thumbnail"],
                )
                with Image.open(temp_path) as img:
                    width, height = img.size

                uploader = ImageUploader(client.cookies_str)
                async with uploader:
                    # 票夹图文字与二维码线条较细，用更高 JPEG 质量减少边缘噪点
                    cdn_url = await uploader.upload_image(temp_path, quality=92)
                if not cdn_url:
                    raise ValueError("券码图片上传失败")

                send_result = await client.send_image_message(
                    cid=request.cid,
                    to_user_id=request.to_user_id,
                    image_url=cdn_url,
                    width=width,
                    height=height,
                )

                await service.mark_delivered(
                    code.id,
                    image_url=cdn_url,
                    order_no=bound_order_no or None,
                    buyer_id=request.to_user_id or None,
                )
                success_count += 1
                results.append(
                    {
                        "id": code.id,
                        "code": code.code,
                        "success": True,
                        "message": "发送成功",
                        "image_url": cdn_url,
                        "message_id": (send_result or {}).get("messageId", ""),
                    }
                )
                logger.info(
                    f"【团购券码】发送成功: account_id={request.account_id}, code_id={code.id}, "
                    f"code={code.code}, cid={request.cid}, to_user_id={request.to_user_id}, "
                    f"order_no={request.order_no or '-'}"
                )
            except Exception as e:
                await service.release_codes([code.id])
                results.append(
                    {
                        "id": code.id,
                        "code": code.code,
                        "success": False,
                        "message": str(e),
                    }
                )
                logger.warning(
                    f"【团购券码】发送失败: account_id={request.account_id}, code_id={code.id}, "
                    f"code={code.code}, error={e}"
                )
            finally:
                if temp_path and os.path.exists(temp_path):
                    try:
                        os.remove(temp_path)
                    except Exception:
                        pass

            # 最后一张后不再等待
            if index < len(codes) - 1:
                await asyncio.sleep(SEND_INTERVAL_SECONDS)

        fail_count = len(results) - success_count
        sent_codes = [item["code"] for item in results if item.get("success")]

        # 全部发送成功时自动确认发货；存在失败则保留待发货状态，便于重试失败券码
        confirm_ok = False
        confirm_note = ""
        if success_count > 0 and fail_count == 0 and bound_order_no:
            confirm_ok, confirm_note = await _confirm_shipping_after_send(
                session=session,
                current_user=current_user,
                account_id=request.account_id,
                order_no=bound_order_no,
                item_id=ticket_item_id,
                buyer_id=request.to_user_id,
                sent_codes=sent_codes,
            )
            # 券码已全部发出但平台确认失败（如商品开了只发卡券/同意后发货，或确认接口临时异常）：
            # 订单仍会停留在待发货，必须落防重标记，避免自动发货/定时补发货再次领取券码重发。
            if not confirm_ok:
                try:
                    from common.services.orders.order_service import OrderService
                    marked = await OrderService(session).record_card_only_delivery(
                        order_no=bound_order_no,
                        delivery_method="manual",
                        delivery_content=f"团购券码：{'、'.join(sent_codes)}（二维码已发送）",
                    )
                    if marked:
                        logger.info(
                            f"【团购券码】订单 {bound_order_no} 已发码但未确认发货，"
                            f"已写入防重标记 card_only_delivered"
                        )
                    else:
                        logger.warning(
                            f"【团购券码】订单 {bound_order_no} 写入防重标记失败"
                        )
                except Exception as mark_err:
                    logger.warning(
                        f"【团购券码】订单 {bound_order_no} 写入防重标记异常: {mark_err}"
                    )

        if success_count == 0:
            message = "券码发送失败，请检查账号连接与 Cookie 后重试"
        elif fail_count > 0:
            message = f"已发送 {success_count} 张，失败 {fail_count} 张（失败券码已退回可用）"
        else:
            message = f"已发送 {success_count} 张券码并标记核销"

        if bound_order_no and success_count > 0:
            if confirm_ok:
                message += f"，订单 {bound_order_no} 已确认发货"
            elif fail_count > 0:
                message += f"，已绑定订单 {bound_order_no}（存在失败券码，未自动确认发货）"
            else:
                message += (
                    f"，已绑定订单 {bound_order_no}，但自动确认发货失败："
                    f"{confirm_note or '未知原因'}，请手动确认发货"
                )

        return ApiResponse(
            success=success_count > 0,
            message=message,
            data={
                "results": results,
                "success_count": success_count,
                "fail_count": fail_count,
                "order_confirmed": confirm_ok,
                "order_confirm_note": confirm_note,
            },
        )
    finally:
        if redis_lock_acquired and delivery_lock:
            from common.db.redis_client import release_delivery_lock
            try:
                await release_delivery_lock(delivery_lock)
            except Exception as release_err:
                logger.warning(
                    f"【团购券码】发码发券释放Redis订单锁异常: "
                    f"order_no={bound_order_no}, error={release_err}"
                )
