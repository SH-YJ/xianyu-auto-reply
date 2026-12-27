from __future__ import annotations

import logging
from typing import Any, Awaitable, Callable, Dict, List

from fastapi import APIRouter, Depends, HTTPException, Query, Request, status
from sqlalchemy.ext.asyncio import AsyncSession

from app.api import deps
from common.models.user import User
from common.models.xy_account import XYAccount
from common.models.xy_catalog_item import XYCatalogItem
from common.db.compat import ITEM_DELIVERY_MODES
from common.schemas.common import ApiResponse
from common.utils.crypto.auth_scope import resolve_owner_scope
from common.utils.xianyu.default_reply_api import validate_api_url, normalize_api_timeout
from common.utils.xianyu.default_reply_location import EXTERNAL_CONTACT_REPLY_TYPE, validate_external_contact_fields
from common.models.user_setting import UserSetting
from sqlalchemy import select
from common.schemas.item import (
    ItemAutoRelistRequest,
    ItemBatchDeleteRequest,
    ItemBatchOfflineRequest,
    ItemFullFetchRequest,
    ItemMessageNotifyRequest,
    ItemRebateLinkRequest,
    ItemPageFetchRequest,
    SellerItemEditRequest,
)
from common.services.items.item_offline_service import batch_offline_items_from_xianyu
from common.services.items.item_service import update_item_shelf_status
from common.services.items.item_delete_service import batch_delete_items_from_xianyu
from app.modules.accounts.services.account import AccountService
from app.modules.items.services.item import ItemService
from app.modules.items.services.item_auto_relist import ItemAutoRelistService
from app.modules.items.services.selectable_item import SelectableItemService
from app.modules.items.services.xianyu_item_edit import edit_seller_item, fetch_seller_item_edit_detail
from common.utils.account.cookie_refresh import save_account_cookies_delta

logger = logging.getLogger(__name__)

from pydantic import BaseModel as PydanticBaseModel

router = APIRouter(prefix="/items", tags=["items"])

@router.put("/{cookie_id}/{item_id}/price", response_model=ApiResponse)
async def update_item_price(
    cookie_id: str,
    item_id: str,
    payload: dict,
    current_user: User = Depends(deps.require_permission("items", op="auto")),
    account_service: AccountService = Depends(deps.get_account_service),
    item_service: ItemService = Depends(deps.get_item_service),
) -> ApiResponse:
    """商品改价（价格与库存一并提交）。

    单规格：payload = {"price": 22.22, "quantity": 242}
    多规格：payload = {"skus": [{"sku_id": "...", "price": 11.11, "quantity": 111}, ...]}
    鱼小铺与普通账号均支持，服务层会按账号类型选择对应平台接口。
    """
    # 管理员可以操作所有账号，普通用户只能操作自己的账号
    owner_id, _ = resolve_owner_scope(current_user)

    account = await account_service.get_account_for_user(owner_id, cookie_id)
    if not account:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="账号不存在")

    skus = payload.get("skus")
    if isinstance(skus, list) and skus:
        result = await item_service.update_item_price(account, item_id, skus=skus)
    else:
        single = {"price": payload.get("price"), "quantity": payload.get("quantity")}
        result = await item_service.update_item_price(account, item_id, single=single)

    return ApiResponse(
        success=bool(result.get("success")),
        message=result.get("message", ""),
    )


@router.get("/{cookie_id}/{item_id}/auto-relist", response_model=ApiResponse)
async def get_item_auto_relist(
    cookie_id: str,
    item_id: str,
    current_user: User = Depends(deps.require_permission("items", op="auto")),
    item_service: ItemService = Depends(deps.get_item_service),
) -> ApiResponse:
    """查询商品的自动上架配置。

    自动上架：商品成交并被平台下架后，系统调用闲鱼重新上架接口恢复在售。
    """
    owner_id, _ = resolve_owner_scope(current_user)
    config = await ItemAutoRelistService(item_service.session).get_config(
        owner_id=owner_id, account_id=cookie_id, item_id=item_id
    )
    return ApiResponse(success=True, message="获取成功", data=config)


@router.put("/{cookie_id}/{item_id}/auto-relist", response_model=ApiResponse)
async def save_item_auto_relist(
    cookie_id: str,
    item_id: str,
    payload: ItemAutoRelistRequest,
    current_user: User = Depends(deps.require_permission("items", op="auto")),
    item_service: ItemService = Depends(deps.get_item_service),
) -> ApiResponse:
    """保存商品的自动上架配置（启用/关闭与成交后等待秒数）。"""
    owner_id, _ = resolve_owner_scope(current_user)
    try:
        config = await ItemAutoRelistService(item_service.session).save(
            owner_id=owner_id,
            account_id=cookie_id,
            item_id=item_id,
            enabled=payload.enabled,
            delay_seconds=payload.delay_seconds,
        )
    except ValueError as exc:
        return ApiResponse(success=False, message=str(exc))
    message = "自动上架已开启" if payload.enabled else "自动上架已关闭"
    return ApiResponse(success=True, message=message, data=config)


@router.post("/{cookie_id}/{item_id}/auto-relist/relist-now", response_model=ApiResponse)
async def relist_item_now(
    cookie_id: str,
    item_id: str,
    current_user: User = Depends(deps.require_permission("items", op="auto")),
    item_service: ItemService = Depends(deps.get_item_service),
) -> ApiResponse:
    """手动触发一次重新上架。

    用于自动上架因风控暂停、用户完成验证后立即恢复在售，无需等待调度任务。
    """
    owner_id, _ = resolve_owner_scope(current_user)
    try:
        result = await ItemAutoRelistService(item_service.session).relist_now(
            owner_id=owner_id, account_id=cookie_id, item_id=item_id
        )
    except ValueError as exc:
        return ApiResponse(success=False, message=str(exc))
    return ApiResponse(
        success=bool(result.get("success")),
        message=result.get("message", ""),
        data={"config": result.get("config"), "punish_url": result.get("punish_url") or ""},
    )


@router.put("/{cookie_id}/{item_id}/message-notify", response_model=ApiResponse)
async def save_item_message_notify(
    cookie_id: str,
    item_id: str,
    payload: ItemMessageNotifyRequest,
    current_user: User = Depends(deps.require_permission("items", op="auto")),
    item_service: ItemService = Depends(deps.get_item_service),
) -> ApiResponse:
    """设置单个商品的消息通知开关。

    关闭后，该商品产生的新消息不再推送外部通知（站内聊天不受影响）。
    """
    owner_id, is_admin = resolve_owner_scope(current_user)
    conditions = [
        XYAccount.account_id == cookie_id,
        XYCatalogItem.item_id == item_id,
    ]
    # 管理员不限制 owner，普通用户只能操作自己的商品
    if not is_admin:
        conditions.append(XYCatalogItem.owner_id == owner_id)
    stmt = (
        select(XYCatalogItem)
        .join(XYAccount, XYAccount.id == XYCatalogItem.account_pk)
        .where(*conditions)
        .limit(1)
    )
    result = await item_service.session.execute(stmt)
    item = result.scalars().first()
    if item is None:
        return ApiResponse(success=False, message="未找到该商品，请先同步商品列表")
    item.message_notify_enabled = bool(payload.enabled)
    await item_service.session.commit()
    return ApiResponse(
        success=True,
        message="已开启该商品的消息通知" if payload.enabled else "已关闭该商品的消息通知",
        data={"message_notify_enabled": bool(payload.enabled)},
    )


@router.put("/{cookie_id}/{item_id}/rebate-link", response_model=ApiResponse)
async def save_item_rebate_link(
    cookie_id: str,
    item_id: str,
    payload: ItemRebateLinkRequest,
    current_user: User = Depends(deps.require_permission("items", op="auto")),
    item_service: ItemService = Depends(deps.get_item_service),
) -> ApiResponse:
    """设置单个商品是否为返利链接。

    启用后：买家直拍（已拍下待付款）也触发自动回复/默认回复，
    且该商品被下单时会自动关闭（取消）对方订单；关闭后保持原有逻辑。
    """
    owner_id, is_admin = resolve_owner_scope(current_user)
    conditions = [
        XYAccount.account_id == cookie_id,
        XYCatalogItem.item_id == item_id,
    ]
    # 管理员不限制 owner，普通用户只能操作自己的商品
    if not is_admin:
        conditions.append(XYCatalogItem.owner_id == owner_id)
    stmt = (
        select(XYCatalogItem)
        .join(XYAccount, XYAccount.id == XYCatalogItem.account_pk)
        .where(*conditions)
        .limit(1)
    )
    result = await item_service.session.execute(stmt)
    item = result.scalars().first()
    if item is None:
        return ApiResponse(success=False, message="未找到该商品，请先同步商品列表")
    item.is_rebate_link = bool(payload.enabled)
    await item_service.session.commit()
    return ApiResponse(
        success=True,
        message="已启用返利链接：该商品下单后会自动取消订单" if payload.enabled else "已取消返利链接标记",
        data={"is_rebate_link": bool(payload.enabled)},
    )


@router.get("/{cookie_id}/{item_id}/seller-detail", response_model=ApiResponse)
async def get_seller_item_edit_detail(
    cookie_id: str,
    item_id: str,
    current_user: User = Depends(deps.require_permission("items", op="auto")),
    account_service: AccountService = Depends(deps.get_account_service),
) -> ApiResponse:
    """拉取平台商品的编辑详情，返回与单品发布同构的表单数据。

    鱼小铺账号走卖家后台接口，普通账号走个人版接口。
    """
    # 管理员可以操作所有账号，普通用户只能操作自己的账号
    owner_id, _ = resolve_owner_scope(current_user)

    account = await account_service.get_account_for_user(owner_id, cookie_id)
    if not account:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="账号不存在")

    result = await fetch_seller_item_edit_detail(
        account_id=account.account_id,
        cookie=account.cookie,
        item_id=item_id,
        owner_id=account.owner_id,
    )
    return ApiResponse(
        success=bool(result.get("success")),
        message=result.get("message", ""),
        data=result.get("data"),
    )


@router.put("/{cookie_id}/{item_id}/seller-edit", response_model=ApiResponse)
async def update_seller_item(
    cookie_id: str,
    item_id: str,
    payload: SellerItemEditRequest,
    current_user: User = Depends(deps.require_permission("items", op="auto")),
    account_service: AccountService = Depends(deps.get_account_service),
    item_service: ItemService = Depends(deps.get_item_service),
) -> ApiResponse:
    """提交商品编辑到闲鱼平台（鱼小铺/普通账号），成功后重新同步该账号商品。

    编辑为全量覆盖式提交，服务层会先拉取平台详情作为快照，
    未改动的图片/视频/宝贝所在地/发货设置直接复用平台数据。
    """
    # 管理员可以操作所有账号，普通用户只能操作自己的账号
    owner_id, _ = resolve_owner_scope(current_user)

    account = await account_service.get_account_for_user(owner_id, cookie_id)
    if not account:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="账号不存在")

    result = await edit_seller_item(
        account_id=account.account_id,
        cookie=account.cookie,
        item_id=item_id,
        item_data=payload.model_dump(),
        owner_id=account.owner_id,
    )
    if not result.get("success"):
        if result.get("account_invalid"):
            logger.warning(
                f"商品编辑时账号登录状态失效: cookie_id={cookie_id}, item_id={item_id}, "
                f"message={result.get('message')}"
            )
        return ApiResponse(success=False, message=result.get("message", "商品编辑失败"))

    # mtop 令牌刷新可能返回合并后的 Cookie：只把变化的字段合并写回数据库，
    # 内存账号对象同步为合并结果且不标记为脏，后续同步继续使用该账号的新 Cookie
    refreshed_cookies = result.get("cookies_str")
    if refreshed_cookies:
        await save_account_cookies_delta(account, refreshed_cookies)

    # 平台编辑成功后重新同步该账号商品，保证本地列表与平台一致
    message = result.get("message") or "商品编辑成功"
    try:
        sync_result = await item_service.fetch_all_items_from_account(account=account)
        if sync_result.get("success"):
            synced_total = sync_result.get("total_count", 0) or 0
            sync_message = str(sync_result.get("message") or "")
            if not synced_total and sync_message:
                # 同步锁被占用等场景也是 success，此时拼「已同步 0 个商品」会误导用户
                message = f"{message}，{sync_message}，请稍后手动刷新商品列表"
            else:
                message = (
                    f"{message}，已重新同步 {synced_total} 个商品，"
                    f"入库 {sync_result.get('saved_count', 0)} 个商品"
                )
        else:
            message = (
                f"{message}，但商品同步失败：{sync_result.get('message') or '未知错误'}，"
                "请手动刷新商品列表"
            )
    except Exception as exc:  # noqa: BLE001
        logger.error(f"编辑成功后同步商品失败: cookie_id={cookie_id}, item_id={item_id}, error={exc}")
        message = f"{message}，但商品同步失败：{exc}，请手动刷新商品列表"
    return ApiResponse(success=True, message=message)


@router.put("/{cookie_id}/{item_id}/multi-quantity-delivery", response_model=ApiResponse)
async def update_item_multi_quantity_delivery(
    cookie_id: str,
    item_id: str,
    payload: dict,
    current_user: User = Depends(deps.require_permission("items", op="auto")),
    account_service: AccountService = Depends(deps.get_account_service),
    item_service: ItemService = Depends(deps.get_item_service),
) -> ApiResponse:
    """更新商品的多数量发货状态"""
    # 管理员可以操作所有账号，普通用户只能操作自己的账号
    owner_id, _ = resolve_owner_scope(current_user)

    account = await account_service.get_account_for_user(owner_id, cookie_id)
    if not account:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="账号不存在")
    multi_quantity_delivery = payload.get("multi_quantity_delivery", False)
    updated = await item_service.update_item(account, item_id, {"multi_quantity_delivery": multi_quantity_delivery})
    if not updated:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="商品不存在")
    status_text = "开启" if multi_quantity_delivery else "关闭"
    return ApiResponse(success=True, message=f"商品多数量发货状态已{status_text}")


@router.put("/{cookie_id}/{item_id}/delivery-mode", response_model=ApiResponse)
async def update_item_delivery_mode(
    cookie_id: str,
    item_id: str,
    payload: dict,
    current_user: User = Depends(deps.require_permission("items", op="auto")),
    account_service: AccountService = Depends(deps.get_account_service),
    item_service: ItemService = Depends(deps.get_item_service),
) -> ApiResponse:
    """更新商品的自动发货模式（商品级，替代原账号级自动发货开关）"""
    # 管理员可以操作所有账号，普通用户只能操作自己的账号
    owner_id, _ = resolve_owner_scope(current_user)

    account = await account_service.get_account_for_user(owner_id, cookie_id)
    if not account:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="账号不存在")
    delivery_mode = str(payload.get("delivery_mode", "") or "")
    if delivery_mode == "none":
        # "不自动发货"存空串，与未配置语义一致
        delivery_mode = ""
    if delivery_mode and delivery_mode not in ITEM_DELIVERY_MODES:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="无效的发货模式")
    updated = await item_service.update_item(account, item_id, {"auto_delivery_mode": delivery_mode})
    if not updated:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="商品不存在")
    mode_labels = {
        "": "未配置",
        "auto_confirm": "自动确认发货",
        "confirm_before_send": "发货成功再发卡券",
        "send_before_confirm": "卡券发送成功再确认发货",
        "only_send_card": "只发卡券不确认发货",
    }
    return ApiResponse(success=True, message=f"商品自动发货模式已设为：{mode_labels.get(delivery_mode, delivery_mode)}")


class ItemDeleteRequest(PydanticBaseModel):
    """统一删除商品请求（账号可选）

    - cookie_id 传入：按账号删除（校验归属）；
    - cookie_id 不传：商品所属账号仍存在则要求指定账号，账号已删除（孤儿商品）则直接按商品ID删除。
    """
    item_id: str
    cookie_id: str | None = None


