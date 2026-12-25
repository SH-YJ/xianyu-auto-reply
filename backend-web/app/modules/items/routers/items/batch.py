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

logger = logging.getLogger(__name__)

from pydantic import BaseModel as PydanticBaseModel

router = APIRouter(prefix="/items", tags=["items"])
from .settings import ItemDeleteRequest

@router.delete("/delete", response_model=ApiResponse)
async def delete_item_unified(
    payload: ItemDeleteRequest,
    current_user: User = Depends(deps.require_permission("items", op="auto")),
    account_service: AccountService = Depends(deps.get_account_service),
    item_service: ItemService = Depends(deps.get_item_service),
) -> ApiResponse:
    """删除商品（统一入口，账号可选，兼容账号已删除的孤儿商品）

    - 传入 cookie_id：校验账号归属后按账号删除；账号不存在直接报错。
    - 未传 cookie_id：若商品所属账号仍存在则要求指定账号；账号已删除（孤儿商品）则按商品ID删除。
    """
    owner_id, _ = resolve_owner_scope(current_user)

    account = None
    # 将 "null"、空字符串等无效值统一视为未传入 cookie_id
    cookie_id = payload.cookie_id
    if cookie_id and cookie_id.lower() not in ("null", ""):
        account = await account_service.get_account_for_user(owner_id, cookie_id)
        if not account:
            return ApiResponse(success=False, message="账号不存在")

    result = await item_service.delete_item_smart(owner_id, payload.item_id, account)
    if result == "ok":
        return ApiResponse(success=True, message="商品已删除")
    if result == "account_required":
        return ApiResponse(success=False, message="该商品所属账号仍存在，请指定账号后再删除")
    return ApiResponse(success=False, message="商品不存在")


@router.delete("/{cookie_id}/{item_id}", response_model=ApiResponse)
async def delete_item(
    cookie_id: str,
    item_id: str,
    current_user: User = Depends(deps.require_permission("items", op="auto")),
    account_service: AccountService = Depends(deps.get_account_service),
    item_service: ItemService = Depends(deps.get_item_service),
) -> ApiResponse:
    # 管理员可以操作所有账号，普通用户只能操作自己的账号
    owner_id, _ = resolve_owner_scope(current_user)

    account = await account_service.get_account_for_user(owner_id, cookie_id)
    if not account:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="账号不存在")
    deleted = await item_service.delete_item(account, item_id)
    if not deleted:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="商品不存在")
    return ApiResponse(success=True, message="商品已删除")


@router.delete("/batch", response_model=ApiResponse)
async def batch_delete_items(
    payload: ItemBatchDeleteRequest,
    current_user: User = Depends(deps.require_permission("items", op="auto")),
    account_service: AccountService = Depends(deps.get_account_service),
    item_service: ItemService = Depends(deps.get_item_service),
) -> ApiResponse:
    from loguru import logger

    # 管理员可以操作所有账号，普通用户只能操作自己的账号
    owner_id, _ = resolve_owner_scope(current_user)
    accounts = await account_service.list_accounts(owner_id)
    account_map = {account.account_id: account for account in accounts}
    removed = 0
    not_found_items = []
    for entry in payload.items:
        # 将 "null"、空字符串等无效 cookie_id 视为未指定账号（孤儿商品场景）
        cookie_id = entry.cookie_id
        account = None
        if cookie_id and cookie_id.lower() not in ("null", ""):
            account = account_map.get(cookie_id)

        # 使用 delete_item_smart 统一处理，兼容孤儿商品
        result = await item_service.delete_item_smart(owner_id, entry.item_id, account)
        if result == "ok":
            removed += 1
        else:
            not_found_items.append(entry.item_id)
    logger.info(f"批量删除商品: 请求={len(payload.items)}, 成功={removed}, 商品未找到={not_found_items}")
    if removed == 0 and len(payload.items) > 0:
        return ApiResponse(success=False, message=f"未能删除任何商品（共 {len(payload.items)} 个），请检查商品是否存在")
    return ApiResponse(success=True, message=f"已删除 {removed} 个商品")


@router.post("/batch-offline", response_model=ApiResponse)
async def batch_offline_items(
    payload: ItemBatchOfflineRequest,
    current_user: User = Depends(deps.require_permission("items", op="auto")),
    account_service: AccountService = Depends(deps.get_account_service),
    item_service: ItemService = Depends(deps.get_item_service),
) -> ApiResponse:
    """批量下架商品（调用闲鱼接口，使用所选账号的Cookie）

    下架 ≠ 删除：商品在卖家后台下架后仍可重新上架，本接口不改动本地商品库记录。
    所选账号必须是这些商品的归属账号，否则闲鱼会对不属于该账号的商品返回失败。
    """
    # 管理员可操作所有账号，普通用户只能操作自己的账号
    owner_id, _ = resolve_owner_scope(current_user)

    if not payload.item_ids:
        return ApiResponse(success=False, message="请选择要下架的商品")

    account = await account_service.get_account_for_user(owner_id, payload.cookie_id)
    if not account:
        return ApiResponse(success=False, message="账号不存在")
    if not account.cookie:
        return ApiResponse(success=False, message="该账号未登录（Cookie为空），无法下架")

    result = await batch_offline_items_from_xianyu(
        account.account_id, account.cookie, payload.item_ids
    )
    suc_count = result.get("suc_count", 0)
    fail_count = result.get("fail_count", 0)
    # 下架成功后把本地商品标记为已下架，供列表状态与上架/下架按钮切换使用
    succeeded_ids = [
        str(item.get("item_id"))
        for item in result.get("results", [])
        if item.get("success") and item.get("item_id")
    ]
    if suc_count > 0 and not succeeded_ids:
        succeeded_ids = payload.item_ids
    if succeeded_ids:
        await update_item_shelf_status(
            item_service.session, account.account_id, succeeded_ids, "off_shelf"
        )
        await item_service.session.commit()
    logger.info(
        f"批量下架商品: 账号={account.account_id}, 请求={len(payload.item_ids)}, "
        f"成功={suc_count}, 失败={fail_count}"
    )

    data = {"results": result.get("results", []), "suc_count": suc_count, "fail_count": fail_count}
    # 全部失败：透传闲鱼返回的失败原因，便于前端展示
    if suc_count == 0:
        return ApiResponse(
            success=False,
            message=result.get("message") or "下架失败",
            data=data,
        )
    # 部分/全部成功
    message = f"已下架 {suc_count} 个商品" + (f"，{fail_count} 个失败" if fail_count else "")
    return ApiResponse(success=True, message=message, data=data)


@router.post("/batch-delete-xianyu", response_model=ApiResponse)
async def batch_delete_xianyu_items(
    request: Request,
    current_user: User = Depends(deps.require_permission("items", op="auto")),
    account_service: AccountService = Depends(deps.get_account_service),
    item_service: ItemService = Depends(deps.get_item_service),
) -> ApiResponse:
    """使用指定账号 Cookie 批量删除闲鱼平台商品，并同步删除本地库记录。

    平台删除成功的商品会同步删除本地商品记录及其卡券关联，保持本地与平台一致；
    平台删除失败的商品保留本地记录。本地清理失败不影响平台删除结果，仅记录日志。
    """
    owner_id, _ = resolve_owner_scope(current_user)
    try:
        payload = await request.json()
    except Exception as exc:
        logger.warning(
            f"批量删除闲鱼商品请求体解析失败: {type(exc).__name__}: {exc}"
        )
        return ApiResponse(success=False, message="请求体不是有效的JSON格式")
    if not isinstance(payload, dict):
        return ApiResponse(success=False, message="请求参数必须是JSON对象")

    raw_item_ids = payload.get("item_ids")
    if not isinstance(raw_item_ids, list):
        return ApiResponse(success=False, message="商品ID列表格式错误")
    invalid_item_id_index = next(
        (
            index
            for index, raw_item_id in enumerate(raw_item_ids)
            if not isinstance(raw_item_id, str)
        ),
        None,
    )
    if invalid_item_id_index is not None:
        return ApiResponse(
            success=False,
            message=f"第 {invalid_item_id_index + 1} 个商品ID格式错误",
        )

    cleaned_item_ids = list(
        dict.fromkeys(
            item_id
            for raw_item_id in raw_item_ids
            if (item_id := str(raw_item_id or "").strip())
        )
    )
    if not cleaned_item_ids:
        return ApiResponse(success=False, message="请选择要删除的闲鱼商品")
    if len(cleaned_item_ids) > 100:
        return ApiResponse(success=False, message="单次最多删除 100 个闲鱼商品")

    raw_cookie_id = payload.get("cookie_id")
    if raw_cookie_id is not None and not isinstance(raw_cookie_id, str):
        return ApiResponse(success=False, message="闲鱼账号ID格式错误")
    cookie_id = str(raw_cookie_id or "").strip()
    if not cookie_id:
        return ApiResponse(success=False, message="请选择用于删除商品的闲鱼账号")

    try:
        account = await account_service.get_account_for_user(owner_id, cookie_id)
    except Exception as exc:
        logger.error(
            f"批量删除闲鱼商品查询账号失败: cookie_id={cookie_id}, "
            f"error={type(exc).__name__}: {exc}"
        )
        return ApiResponse(
            success=False,
            message=f"查询闲鱼账号失败，请检查数据库连接（{type(exc).__name__}）",
        )
    if not account:
        return ApiResponse(success=False, message="账号不存在或无权操作")
    if not account.cookie:
        return ApiResponse(
            success=False,
            message="该账号未登录（Cookie为空），无法删除闲鱼商品",
        )

    try:
        existing_item_ids = await item_service.get_existing_item_ids_for_account(
            account,
            cleaned_item_ids,
        )
    except Exception as exc:
        logger.error(
            f"批量删除闲鱼商品校验归属失败: account_id={account.account_id}, "
            f"item_count={len(cleaned_item_ids)}, error={type(exc).__name__}: {exc}"
        )
        return ApiResponse(
            success=False,
            message=f"校验商品归属失败，请检查数据库连接（{type(exc).__name__}）",
        )
    invalid_item_ids = [
        item_id for item_id in cleaned_item_ids if item_id not in existing_item_ids
    ]
    if invalid_item_ids:
        preview = "、".join(invalid_item_ids[:5])
        suffix = f" 等 {len(invalid_item_ids)} 个" if len(invalid_item_ids) > 5 else ""
        return ApiResponse(
            success=False,
            message=f"以下商品不属于所选账号或本地记录不存在：{preview}{suffix}",
        )

    result = await batch_delete_items_from_xianyu(
        account_id=account.account_id,
        account_row_id=int(account.id),
        owner_id=int(account.owner_id),
        cookies_str=account.cookie,
        item_ids=cleaned_item_ids,
    )
    success_count = int(result.get("success_count", 0) or 0)
    fail_count = int(result.get("fail_count", 0) or 0)

    # 平台删除成功的商品，同步删除本地库记录（含卡券关联），保持本地与平台一致
    platform_deleted_ids = [
        str(entry.get("item_id") or "").strip()
        for entry in result.get("results", [])
        if entry.get("success") and str(entry.get("item_id") or "").strip()
    ]
    local_delete = await item_service.delete_local_items(account, platform_deleted_ids)
    local_deleted_count = len(local_delete.get("deleted", []))
    local_failed_ids = local_delete.get("failed", [])

    data = {
        "results": result.get("results", []),
        "success_count": success_count,
        "fail_count": fail_count,
        "local_deleted_count": local_deleted_count,
        "local_failed_ids": local_failed_ids,
    }
    logger.info(
        f"批量删除闲鱼商品: 账号={account.account_id}, 请求={len(cleaned_item_ids)}, "
        f"成功={success_count}, 失败={fail_count}, "
        f"本地同步删除={local_deleted_count}, 本地删除失败={len(local_failed_ids)}"
    )
    if success_count == 0:
        return ApiResponse(
            success=False,
            message=result.get("message") or "删除闲鱼商品失败",
            data=data,
        )
    base_message = result.get("message") or f"已删除 {success_count} 个闲鱼商品"
    if local_failed_ids:
        base_message = (
            f"{base_message}；其中 {len(local_failed_ids)} 个本地记录清理失败，请稍后重试"
        )
    return ApiResponse(
        success=True,
        message=base_message,
        data=data,
    )


@router.post("/get-by-page")
async def fetch_items_from_account(
    payload: ItemPageFetchRequest,
    current_user: User = Depends(deps.require_permission("items", op="auto")),
    account_service: AccountService = Depends(deps.get_account_service),
    item_service: ItemService = Depends(deps.get_item_service),
) -> Dict[str, Any]:
    """从闲鱼API获取指定页的商品列表"""
    # 管理员可以操作所有账号，普通用户只能操作自己的账号
    owner_id, _ = resolve_owner_scope(current_user)

    account = await account_service.get_account_for_user(owner_id, payload.cookie_id)
    if not account:
        return ApiResponse(success=False, message="account not found")

    page = payload.page or payload.page_number or 1
    size = payload.page_size or payload.size or 20
    try:
        page = int(page)
        size = int(size)
    except (TypeError, ValueError):
        return ApiResponse(success=False, message="page and page_size must be integers")

    if page < 1:
        return ApiResponse(success=False, message="page must be greater than 0")
    if size < 1 or size > 100:
        return ApiResponse(success=False, message="page_size must be between 1 and 100")

    return await item_service.fetch_items_page_from_account(
        account=account,
        page=page,
        page_size=size,
    )


@router.post("/get-all-from-account")
async def fetch_all_items_from_account(
    payload: ItemFullFetchRequest,
    current_user: User = Depends(deps.require_permission("items", op="auto")),
    account_service: AccountService = Depends(deps.get_account_service),
    item_service: ItemService = Depends(deps.get_item_service),
) -> Dict[str, Any]:
    """获取账号所有商品（自动遍历所有页）"""
    # 管理员可以操作所有账号，普通用户只能操作自己的账号
    owner_id, _ = resolve_owner_scope(current_user)

    page_size = payload.page_size or 20
    max_pages = payload.max_pages
    try:
        page_size = int(page_size)
    except (TypeError, ValueError):
        return ApiResponse(success=False, message="page_size必须是整数")
    if page_size < 1 or page_size > 100:
        return ApiResponse(success=False, message="page_size必须在1-100之间")
    if max_pages is not None:
        try:
            max_pages = int(max_pages)
        except (TypeError, ValueError):
            return ApiResponse(success=False, message="max_pages必须是整数")
        if max_pages < 1:
            return ApiResponse(success=False, message="max_pages必须大于0")

    if payload.cookie_id:
        account = await account_service.get_account_for_user(owner_id, payload.cookie_id)
        if not account:
            return ApiResponse(success=False, message="账号不存在")

        return await item_service.fetch_all_items_from_account(
            account=account,
            page_size=page_size,
            max_pages=max_pages,
            # 手动触发且未限制页数时做完整核对，把已在平台下架的商品同步标记为已下架
            reconcile_missing_items=max_pages is None,
        )

    accounts = await account_service.list_accounts(owner_id)
    return await item_service.fetch_all_items_from_accounts(
        accounts=accounts,
        page_size=page_size,
        max_pages=max_pages,
        reconcile_missing_items=max_pages is None,
    )

