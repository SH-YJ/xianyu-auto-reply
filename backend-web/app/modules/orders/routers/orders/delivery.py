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

from ._shared import (ManualDeliveryRequest)

@router.post("/manual-delivery")
async def manual_delivery(
    request: ManualDeliveryRequest,
    current_user: User = Depends(deps.require_permission("orders", op="auto")),
    order_service: OrderService = Depends(deps.get_order_service),
    account_service: AccountService = Depends(deps.get_account_service),
    card_service: CardService = Depends(deps.get_card_service),
):
    """手动发货
    
    通过WebSocket服务发送卡券给买家
    """
    try:
        logger.info(f"开始手动发货: order_no={request.order_no}")
        
        # 获取订单信息
        order = await order_service.get_order_by_no(request.order_no)
        if not order:
            logger.warning(f"订单不存在: {request.order_no}")
            raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="订单不存在")
        
        logger.info(f"订单信息: account_id={order.account_id}, item_id={order.item_id}, chat_id={order.chat_id}, buyer_id={order.buyer_id}")
        
        # 管理员可以操作所有订单，普通用户只能操作自己的订单
        owner_id, is_admin = resolve_owner_scope(current_user)
        if not is_admin and order.owner_id != current_user.id:
            raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="无权操作此订单")

        if order.card_only_delivered:
            return ApiResponse(
                success=False,
                message="该订单已执行过只发卡券，本次未重复发送；如需确认平台发货，请关闭该开关后使用无物流发货",
            )
        if str(order.status or '').lower() in {'shipped', 'completed'}:
            return ApiResponse(success=False, message="该订单已发货，本次未重复发送卡券")
        
        # 检查必要字段（chat_id 允许为空，后面会自动创建会话）
        if not order.account_id:
            raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="订单缺少账号信息")
        if not order.item_id:
            raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="订单缺少商品信息")
        if not order.buyer_id:
            raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="订单缺少买家信息")
        
        # 获取账号信息（管理员可以操作所有账号）
        account = await account_service.get_account_for_user(owner_id, order.account_id)
        if not account:
            raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="账号不存在")
        
        # 如果订单来源是"获取闲鱼订单"按钮，发货前先调用订单详情API刷新小刀状态
        if order.source == 'fetch_xianyu':
            try:
                from common.services.orders.order_service import OrderDetailService
                cookies_str = account.cookie if hasattr(account, 'cookie') else ''
                if cookies_str:
                    detail_service = OrderDetailService(order.account_id, cookies_str)
                    await detail_service.fetch_and_update_order_detail(
                        order_id=order.order_no,
                        item_id=order.item_id,
                        buyer_id=order.buyer_id
                    )
                    # 重新获取订单（小刀状态可能已更新）
                    order = await order_service.get_order_by_no(request.order_no)
                    logger.info(f"订单详情已刷新: order_no={request.order_no}, is_bargain={order.is_bargain}")
                else:
                    logger.warning(f"账号 {order.account_id} 缺少cookies，跳过订单详情刷新")
            except Exception as e:
                logger.warning(f"刷新订单详情失败（不影响发货流程）: {e}")

        # 检查账号WebSocket连接状态
        from app.core.websocket_client import websocket_client
        status_result = await websocket_client.get_account_status(order.account_id)
        if not status_result.get('success') or not status_result.get('data', {}).get('is_connected'):
            logger.warning(f"账号未连接: {order.account_id}")
            raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="账号未连接，请先启动账号")
        
        # 如果订单缺少 chat_id，先调用闲鱼创建会话接口获取，然后回写到订单
        # 通过 LWP /r/SingleChatConversation/create 幂等创建，已存在会直接返回现有 cid
        if not order.chat_id:
            logger.info(
                f"订单 {request.order_no} 缺少 chat_id，开始自动创建会话: "
                f"account_id={order.account_id}, buyer_id={order.buyer_id}, item_id={order.item_id}"
            )
            create_result = await websocket_client.create_chat(
                account_id=order.account_id,
                buyer_id=order.buyer_id,
                item_id=order.item_id,
            )
            if not isinstance(create_result, dict) or not create_result.get('success'):
                result_message = (
                    create_result.get('message')
                    if isinstance(create_result, dict)
                    else create_result
                )
                err_msg = str(result_message or '未知原因')
                fail_reason = f"创建会话失败：{err_msg}"
                logger.error(f"自动创建会话失败: order_no={request.order_no}, 错误={err_msg}")
                recorded = await order_service.update_order_delivery_fail_reason(
                    request.order_no, fail_reason
                )
                if not recorded:
                    logger.warning(
                        f"自动创建会话失败原因写入订单失败: order_no={request.order_no}"
                    )
                raise HTTPException(
                    status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
                    detail=f"订单缺少会话ID且自动创建失败: {err_msg}",
                )
            new_chat_id = (create_result.get('data') or {}).get('chat_id')
            if not new_chat_id:
                fail_reason = "创建会话响应缺少 chat_id"
                recorded = await order_service.update_order_delivery_fail_reason(
                    request.order_no, fail_reason
                )
                if not recorded:
                    logger.warning(
                        f"创建会话响应异常原因写入订单失败: order_no={request.order_no}"
                    )
                raise HTTPException(
                    status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
                    detail=fail_reason,
                )
            # 持久化到订单表
            updated = await order_service.update_order_chat_id(request.order_no, new_chat_id)
            if not updated:
                logger.warning(f"回写订单 chat_id 失败，但本次发货流程继续使用新 chat_id: {new_chat_id}")
            # 同步内存对象属性（session 配置 expire_on_commit=False，
            # commit 后 identity map 仍持有旧实例，重查会命中缓存拿不到新值）
            order.chat_id = new_chat_id
            logger.info(f"订单 {request.order_no} 已自动补写 chat_id={new_chat_id}")
        
        # 获取卡券
        spec_name = order.spec_name
        spec_value = order.spec_value
        logger.info(f"查询卡券: item_id={order.item_id}, spec_name={spec_name}, spec_value={spec_value}")
        
        cards = await card_service.get_cards_by_item_id_and_spec(order.item_id, spec_name, spec_value)
        logger.info(f"匹配到 {len(cards)} 个卡券")
        
        # 多规格商品按规格精确匹配，带上规格才能区分「整个商品没配」和「这个规格没配」
        spec_hint = f"（规格 {spec_name}:{spec_value}）" if spec_name and spec_value else ""

        if not cards:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail=f"未找到匹配的卡券{spec_hint}，请先配置发货卡券",
            )
        
        if len(cards) > 1:
            card_names = [c.get('name') for c in cards]
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail=f"匹配到{len(cards)}个卡券({', '.join(card_names)}){spec_hint}，需要唯一匹配"
            )
        
        card = cards[0]
        card_type = card.get('type')
        logger.info(f"使用卡券: {card.get('name')} ({card_type})")
        
        # 调用WebSocket服务的内部API进行发货前获取订单级分布式锁。
        # 自动发货和定时补发也使用同一把锁，避免多个入口同时消费卡券。
        from common.db.redis_client import try_acquire_delivery_lock, release_delivery_lock
        delivery_lock = None
        redis_lock_acquired = False
        try:
            try:
                delivery_lock = await try_acquire_delivery_lock(
                    order.order_no,
                    expire=120,
                    holder_info=f"manual:{order.account_id}",
                    wait_timeout=5,
                )
                if delivery_lock.success:
                    redis_lock_acquired = True
                elif delivery_lock.is_locked_by_other:
                    return ApiResponse(
                        success=False,
                        message="订单正在被其他发货流程处理，请稍后再试",
                    )
                elif delivery_lock.has_error:
                    logger.warning(
                        f"手动发货获取Redis订单锁失败，降级继续: order_no={order.order_no}"
                    )
            except Exception as lock_err:
                logger.warning(
                    f"手动发货获取Redis订单锁异常，降级继续: order_no={order.order_no}, error={lock_err}"
                )

            # quantity 从订单表读取，>1 时让 internal API 循环发送 N 张卡券（多数量发货）
            delivery_result = await websocket_client.deliver_order(
                account_id=order.account_id,
                order_no=request.order_no,
                item_id=order.item_id,
                buyer_id=order.buyer_id,
                chat_id=order.chat_id,
                card_id=card.get('id'),
                is_bargain=order.is_bargain or False,
                delivery_method="manual",
                quantity=int(order.quantity) if order.quantity and order.quantity > 0 else 1,
            )
        finally:
            if redis_lock_acquired and delivery_lock:
                try:
                    await release_delivery_lock(delivery_lock)
                except Exception as release_err:
                    logger.warning(
                        f"手动发货释放Redis订单锁异常: order_no={order.order_no}, error={release_err}"
                    )
        
        if not delivery_result.get('success'):
            error_msg = delivery_result.get('message', '发货失败')
            logger.error(f"发货失败: {error_msg}")
            # 并发占用提示不算发货失败，不记录失败原因
            if "订单正在被其他进程处理" not in error_msg:
                # 将失败原因记录到订单表
                try:
                    await order_service.update_order_delivery_fail_reason(
                        request.order_no, error_msg
                    )
                except Exception as rec_err:
                    logger.warning(f"记录发货失败原因到订单表失败: {rec_err}")
            raise HTTPException(status_code=status.HTTP_500_INTERNAL_SERVER_ERROR, detail=error_msg)

        # 更新订单状态
        # is_card_only=True 表示 internal API 走了「禁止发货 + 主动关闭订单 + 仅发卡券」流程：
        # 订单已被卖家在闲鱼平台主动关闭，本地状态应保持原状，
        # 由后续闲鱼订单状态同步任务（check_can_ship 等）自然回写为关闭状态，
        # 这里若强制改为 'shipped' 会与闲鱼平台真实状态冲突，且会清空 delivery_fail_reason
        # 中由 pre_check 写入的禁止发货原因。
        delivery_data = delivery_result.get('data') or {}
        is_card_only = bool(delivery_data.get('is_card_only'))
        skipped_due_to_dock = bool(delivery_data.get('skipped_due_to_dock_card'))
        # 多数量退化标记：订单 quantity>1 但因卡券类型限制只发了 1 张，
        # 写入 delivery_fail_reason 提醒商家原因和后续动作
        quantity_degraded_for_dock = bool(delivery_data.get('quantity_degraded_for_dock_card'))
        quantity_degraded_for_fixed = bool(delivery_data.get('quantity_degraded_for_fixed_content'))
        degraded_warn_msg = None
        if quantity_degraded_for_dock:
            requested = delivery_data.get('quantity_requested') or order.quantity or 1
            sent = delivery_data.get('quantity_sent') or 1
            degraded_warn_msg = (
                f"⚠️ 对接卡券暂不支持多数量发货：订单数量 {requested} 张，"
                f"已发送 {sent} 张，剩余 {max(requested - sent, 0)} 张请手动补发或改用自有卡券"
            )
        elif quantity_degraded_for_fixed:
            requested = delivery_data.get('quantity_requested') or order.quantity or 1
            sent = delivery_data.get('quantity_sent') or 1
            degraded_warn_msg = (
                f"⚠️ 固定内容卡券（{delivery_data.get('delivery_type')} 类型）不支持多数量发货："
                f"订单数量 {requested} 张，仅发送 1 张固定内容（剩余 {max(requested - sent, 0)} 张未发）。"
                f"如需多数量发送不同卡密，请改用 data 或 api 类型卡券"
            )

        if degraded_warn_msg:
            try:
                await order_service.update_order_delivery_fail_reason(order.order_no, degraded_warn_msg)
                logger.warning(f"手动发货：订单 {order.order_no} {degraded_warn_msg}")
            except Exception as warn_err:
                logger.warning(
                    f"手动发货：订单 {order.order_no} 写入多数量退化提示失败: {warn_err}"
                )

        # 订单状态写入由 internal API 内部统一处理（card_only 走 record_delivery_for_closed_order，
        # 正常路径走 update_order_delivery_info(status='shipped')，多数量场景下 delivery_content
        # 是 \n--- 合并后的 N 张卡密内容）。这里不再重复写入：
        #   - 重复写入会引发并发覆盖
        #   - 历史代码在外层读取 delivery_data.get('delivery_content') 但 internal API 实际返回的是
        #     'content'，会把内层写好的 delivery_content 反向覆盖为空字符串
        if is_card_only:
            if skipped_due_to_dock:
                logger.warning(
                    f"手动发货：订单 {request.order_no} card_only + 对接卡券，"
                    f"订单已被关闭但卡券未发送（避免货主财务损失）"
                )
            else:
                logger.info(
                    f"手动发货：订单 {request.order_no} card_only 模式，"
                    f"订单已在闲鱼平台被关闭，仅补发卡券，本地状态保持不变（以闲鱼为准）"
                )

        logger.info(f"手动发货完成: 订单={request.order_no}, 卡券={card.get('name')}, "
                    f"is_card_only={is_card_only}, skipped_due_to_dock={skipped_due_to_dock}")

        # 直接复用 internal API 已生成的 message，它已经覆盖了所有场景的精确文案：
        # - 普通成功：「发货成功（共 N 张）」
        # - card_only：「card_only 模式：仅补发卡券（共 N 张），订单已被关闭」
        # - 退化：「对接卡券暂不支持多数量发货...」/「固定内容卡券不支持多数量发货...」
        # - 部分异常：「发货成功（共 2 张）（⚠️ 仅发出 2/3 张...）」
        # 旧代码自己拼 "发货成功" 会吞掉退化和部分异常提示，导致前端弹窗与订单 fail_reason 不一致。
        # 仅 skipped_due_to_dock（card_only + 对接卡券保护）这个 backend-web 视角的特殊文案保留本地拼接。
        if skipped_due_to_dock:
            response_message = "订单已被关闭，但因对接卡券保护跳过发送（避免货主财务损失，请使用自有卡券）"
        else:
            response_message = delivery_result.get('message') or "发货成功"

        return {
            "success": True,
            "message": response_message,
            "data": {
                "order_no": request.order_no,
                "card_name": card.get('name'),
                "card_type": card_type,
                **delivery_data
            }
        }
        
    except HTTPException:
        raise
    except Exception as e:
        logger.error(f"手动发货失败: {e}")
        import traceback
        logger.error(traceback.format_exc())
        raise HTTPException(status_code=status.HTTP_500_INTERNAL_SERVER_ERROR, detail=f"发货失败: {str(e)}")
