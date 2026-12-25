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

from ._shared import _execute_batch_item_operation

# ==================== 商品AI提示词 ====================


class ItemAiPromptRequest(PydanticBaseModel):
    """商品AI设置请求"""
    ai_prompt: str = ""
    # 该商品是否开启AI回复：开启且账号AI总开关同时满足时才走AI
    ai_reply_enabled: bool = False


@router.get("/{cookie_id}/{item_id}/ai-prompt")
async def get_item_ai_prompt(
    cookie_id: str,
    item_id: str,
    current_user: User = Depends(deps.require_permission("items", op="auto")),
    account_service: AccountService = Depends(deps.get_account_service),
    item_service: ItemService = Depends(deps.get_item_service),
) -> ApiResponse:
    """获取商品AI提示词配置"""
    # 管理员可以操作所有账号，普通用户只能操作自己的账号
    owner_id, _ = resolve_owner_scope(current_user)

    account = await account_service.get_account_for_user(owner_id, cookie_id)
    if not account:
        return ApiResponse(success=False, message="账号不存在")
    
    try:
        item = await item_service.get_item(owner_id, cookie_id, item_id)
        if not item:
            return ApiResponse(success=False, message="商品不存在")
        
        return ApiResponse(
            success=True,
            message="获取成功",
            data={
                "item_id": item_id,
                "ai_prompt": item.get("ai_prompt", "") or "",
                "ai_reply_enabled": bool(item.get("ai_reply_enabled")),
            }
        )
    except Exception as e:
        logger.error(f"获取商品AI提示词失败: {e}")
        return ApiResponse(success=False, message=f"获取失败: {str(e)}")


@router.put("/{cookie_id}/{item_id}/ai-prompt", response_model=ApiResponse)
async def save_item_ai_prompt(
    cookie_id: str,
    item_id: str,
    payload: ItemAiPromptRequest,
    current_user: User = Depends(deps.require_permission("items", op="auto")),
    account_service: AccountService = Depends(deps.get_account_service),
    item_service: ItemService = Depends(deps.get_item_service),
) -> ApiResponse:
    """保存商品AI设置配置"""
    # 管理员可以操作所有账号，普通用户只能操作自己的账号
    owner_id, _ = resolve_owner_scope(current_user)

    account = await account_service.get_account_for_user(owner_id, cookie_id)
    if not account:
        return ApiResponse(success=False, message="账号不存在")
    
    try:
        updated = await item_service.update_item(
            account,
            item_id,
            {
                "ai_prompt": payload.ai_prompt,
                "ai_reply_enabled": payload.ai_reply_enabled,
            },
        )
        if updated:
            return ApiResponse(success=True, message="商品AI设置已保存")
        else:
            return ApiResponse(success=False, message="商品不存在")
    except Exception as e:
        logger.error(f"保存商品AI提示词失败: {e}")
        return ApiResponse(success=False, message=f"保存失败: {str(e)}")


class BatchDeleteAiPromptRequest(PydanticBaseModel):
    """批量删除商品AI提示词请求"""
    item_ids: List[str]


@router.post("/{cookie_id}/batch-delete-ai-prompt", response_model=ApiResponse)
async def batch_delete_item_ai_prompt(
    cookie_id: str,
    payload: BatchDeleteAiPromptRequest,
    current_user: User = Depends(deps.require_permission("items", op="auto")),
    account_service: AccountService = Depends(deps.get_account_service),
    item_service: ItemService = Depends(deps.get_item_service),
) -> ApiResponse:
    """批量删除商品AI提示词配置"""
    # 管理员可以操作所有账号，普通用户只能操作自己的账号
    owner_id, _ = resolve_owner_scope(current_user)

    account = await account_service.get_account_for_user(owner_id, cookie_id)
    if not account:
        return ApiResponse(success=False, message="账号不存在")
    
    if not payload.item_ids:
        return ApiResponse(success=False, message="请选择至少一个商品")
    
    return await _execute_batch_item_operation(
        item_ids=payload.item_ids,
        operation=lambda item_id: item_service.update_item(account, item_id, {"ai_prompt": ""}),
        action_verb="删除",
        subject="AI提示词",
    )


class BatchSaveAiPromptRequest(PydanticBaseModel):
    """批量保存商品AI设置请求"""
    item_ids: List[str]
    ai_prompt: str
    # 可选：是否同时批量开启/关闭AI回复；不传则保持各商品原开关不动
    ai_reply_enabled: bool | None = None


@router.post("/{cookie_id}/batch-ai-prompt", response_model=ApiResponse)
async def batch_save_item_ai_prompt(
    cookie_id: str,
    payload: BatchSaveAiPromptRequest,
    current_user: User = Depends(deps.require_permission("items", op="auto")),
    account_service: AccountService = Depends(deps.get_account_service),
    item_service: ItemService = Depends(deps.get_item_service),
) -> ApiResponse:
    """批量保存商品AI提示词配置"""
    # 管理员可以操作所有账号，普通用户只能操作自己的账号
    owner_id, _ = resolve_owner_scope(current_user)

    account = await account_service.get_account_for_user(owner_id, cookie_id)
    if not account:
        return ApiResponse(success=False, message="账号不存在")
    
    if not payload.item_ids:
        return ApiResponse(success=False, message="请选择至少一个商品")
    
    batch_update = {"ai_prompt": payload.ai_prompt}
    if payload.ai_reply_enabled is not None:
        batch_update["ai_reply_enabled"] = payload.ai_reply_enabled

    return await _execute_batch_item_operation(
        item_ids=payload.item_ids,
        operation=lambda item_id: item_service.update_item(account, item_id, batch_update),
        action_verb="保存",
        subject="AI设置",
    )


