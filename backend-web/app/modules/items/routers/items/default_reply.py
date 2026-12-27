from __future__ import annotations

import logging
import re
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

router = APIRouter(prefix="/items", tags=["items"])

from ._shared import _execute_batch_item_operation

# ==================== 商品默认回复（必须在 /{cookie_id}/{item_id} 之前定义）====================

from pydantic import BaseModel as PydanticBaseModel


class ItemDefaultReplyRequest(PydanticBaseModel):
    """商品默认回复请求"""
    reply_content: str
    reply_image: str = ""
    enabled: bool = True
    reply_once: bool = False
    reply_type: str = "text"  # text-文本(可附带图片)，api-接口，external_contact-站外联系方式
    api_url: str = ""
    api_timeout: int = 80
    location_name: str = ""
    location_longitude: str = ""
    location_latitude: str = ""
    location_title: str = ""
    location_subtitle: str = ""


@router.get("/{cookie_id}/{item_id}/default-reply")
async def get_item_default_reply(
    cookie_id: str,
    item_id: str,
    current_user: User = Depends(deps.require_permission("items", op="auto")),
    account_service: AccountService = Depends(deps.get_account_service),
    default_reply_service: DefaultReplyService = Depends(deps.get_default_reply_service),
) -> ApiResponse:
    """获取商品默认回复配置"""
    # 管理员可以操作所有账号，普通用户只能操作自己的账号
    owner_id, _ = resolve_owner_scope(current_user)

    account = await account_service.get_account_for_user(owner_id, cookie_id)
    if not account:
        return ApiResponse(success=False, message="账号不存在")
    
    try:
        reply_config = await default_reply_service.get_item_default_reply(cookie_id, item_id)
        
        if reply_config:
            return ApiResponse(
                success=True,
                message="获取成功",
                data={
                    "item_id": item_id,
                    "reply_content": reply_config.get("reply_content", ""),
                    "reply_image": reply_config.get("reply_image", ""),
                    "enabled": reply_config.get("enabled", False),
                    "reply_once": reply_config.get("reply_once", False),
                    "reply_type": reply_config.get("reply_type", "text"),
                    "api_url": reply_config.get("api_url", ""),
                    "api_timeout": reply_config.get("api_timeout", 80),
                    "location_name": reply_config.get("location_name", ""),
                    "location_longitude": reply_config.get("location_longitude", ""),
                    "location_latitude": reply_config.get("location_latitude", ""),
                    "location_title": reply_config.get("location_title", ""),
                    "location_subtitle": reply_config.get("location_subtitle", ""),
                }
            )
        else:
            return ApiResponse(
                success=True,
                message="未配置商品默认回复",
                data={
                    "item_id": item_id,
                    "reply_content": "",
                    "reply_image": "",
                    "enabled": False,
                    "reply_once": False,
                    "reply_type": "text",
                    "api_url": "",
                    "api_timeout": 80,
                    "location_name": "",
                    "location_longitude": "",
                    "location_latitude": "",
                    "location_title": "",
                    "location_subtitle": "",
                }
            )
    except Exception as e:
        logger.error(f"获取商品默认回复失败: {e}")
        return ApiResponse(success=False, message=f"获取失败: {str(e)}")


@router.put("/{cookie_id}/{item_id}/default-reply", response_model=ApiResponse)
async def save_item_default_reply(
    cookie_id: str,
    item_id: str,
    payload: ItemDefaultReplyRequest,
    current_user: User = Depends(deps.require_permission("items", op="auto")),
    account_service: AccountService = Depends(deps.get_account_service),
    default_reply_service: DefaultReplyService = Depends(deps.get_default_reply_service),
) -> ApiResponse:
    """保存商品默认回复配置"""
    # 管理员可以操作所有账号，普通用户只能操作自己的账号
    owner_id, _ = resolve_owner_scope(current_user)

    account = await account_service.get_account_for_user(owner_id, cookie_id)
    if not account:
        return ApiResponse(success=False, message="账号不存在")
    
    # API 类型需校验地址合法性（防 SSRF）
    api_timeout = normalize_api_timeout(payload.api_timeout)
    if payload.reply_type == "api":
        valid, err = validate_api_url(payload.api_url)
        if not valid:
            return ApiResponse(success=False, message=err)
    if payload.reply_type == EXTERNAL_CONTACT_REPLY_TYPE:
        setting_result = await default_reply_service.session.execute(select(UserSetting.key, UserSetting.value).where(
            UserSetting.user_id == account.owner_id,
            UserSetting.key.in_(
                ("location_chat.remote_url", "location_chat.remote_secret_key")
            ),
        ))
        location_settings = {str(key): str(value or "").strip() for key, value in setting_result.all()}
        remote_url = location_settings.get("location_chat.remote_url", "")
        if not location_settings.get("location_chat.remote_secret_key"):
            return ApiResponse(success=False, message="请先到个人设置的远程URL配置中填写位置聊天远程URL和秘钥")
        location_error = validate_external_contact_fields(
            remote_url=remote_url,
            location_name=payload.location_name,
            longitude=payload.location_longitude,
            latitude=payload.location_latitude,
            title=payload.location_title,
            subtitle=payload.location_subtitle,
        )
        if location_error:
            return ApiResponse(success=False, message=location_error)

    try:
        success = await default_reply_service.save_item_default_reply(
            account_id=cookie_id,
            item_id=item_id,
            reply_content=payload.reply_content,
            reply_image=payload.reply_image,
            enabled=payload.enabled,
            reply_once=payload.reply_once,
            reply_type=payload.reply_type,
            api_url=payload.api_url,
            api_timeout=api_timeout,
            location_name=payload.location_name,
            location_longitude=payload.location_longitude,
            location_latitude=payload.location_latitude,
            location_title=payload.location_title,
            location_subtitle=payload.location_subtitle,
        )
        
        if success:
            return ApiResponse(success=True, message="商品默认回复已保存")
        else:
            return ApiResponse(success=False, message="保存失败")
    except Exception as e:
        logger.error(f"保存商品默认回复失败: {e}")
        return ApiResponse(success=False, message=f"保存失败: {str(e)}")


from fastapi import File, UploadFile

from common.utils.media.local_image_upload import ImageUploadError, save_uploaded_image

# 图片上传目录 - 使用统一的静态文件根目录（兼容Docker共享卷）
from app.core.paths import STATIC_ROOT
ITEM_REPLY_UPLOAD_DIR = STATIC_ROOT / "uploads" / "item_reply"
ITEM_REPLY_UPLOAD_DIR.mkdir(parents=True, exist_ok=True)


@router.post("/{cookie_id}/{item_id}/default-reply/upload-image")
async def upload_item_default_reply_image(
    cookie_id: str,
    item_id: str,
    image: UploadFile = File(...),
    current_user: User = Depends(deps.require_permission("items", op="auto")),
    account_service: AccountService = Depends(deps.get_account_service),
):
    """上传商品默认回复图片"""
    # 管理员可以操作所有账号，普通用户只能操作自己的账号
    owner_id, _ = resolve_owner_scope(current_user)

    account = await account_service.get_account_for_user(owner_id, cookie_id)
    if not account:
        return ApiResponse(success=False, message="账号不存在")

    try:
        # 前缀仅保留安全字符，限制长度，使用默认 5MB 大小校验
        safe_prefix = re.sub(r"[^A-Za-z0-9_-]", "_", f"{cookie_id}_{item_id}")[:96]
        _, filename, _ = await save_uploaded_image(
            image,
            ITEM_REPLY_UPLOAD_DIR,
            filename_prefix=safe_prefix,
        )
    except ImageUploadError as exc:
        return ApiResponse(success=False, message=exc.message)

    # 返回相对URL路径
    image_url = f"/static/uploads/item_reply/{filename}"
    return {"success": True, "image_url": image_url}


@router.delete("/{cookie_id}/{item_id}/default-reply", response_model=ApiResponse)
async def delete_item_default_reply(
    cookie_id: str,
    item_id: str,
    current_user: User = Depends(deps.require_permission("items", op="auto")),
    account_service: AccountService = Depends(deps.get_account_service),
    default_reply_service: DefaultReplyService = Depends(deps.get_default_reply_service),
) -> ApiResponse:
    """删除商品默认回复配置"""
    # 管理员可以操作所有账号，普通用户只能操作自己的账号
    owner_id, _ = resolve_owner_scope(current_user)

    account = await account_service.get_account_for_user(owner_id, cookie_id)
    if not account:
        return ApiResponse(success=False, message="账号不存在")
    
    try:
        success = await default_reply_service.delete_item_default_reply(cookie_id, item_id)
        
        if success:
            return ApiResponse(success=True, message="商品默认回复已删除")
        else:
            return ApiResponse(success=False, message="删除失败")
    except Exception as e:
        logger.error(f"删除商品默认回复失败: {e}")
        return ApiResponse(success=False, message=f"删除失败: {str(e)}")


class BatchItemDefaultReplyRequest(PydanticBaseModel):
    """批量商品默认回复请求"""
    item_ids: List[str]
    reply_content: str
    reply_image: str = ""
    enabled: bool = True
    reply_once: bool = False
    reply_type: str = "text"  # text-文本(可附带图片)，api-接口，external_contact-站外联系方式
    api_url: str = ""
    api_timeout: int = 80
    location_name: str = ""
    location_longitude: str = ""
    location_latitude: str = ""
    location_title: str = ""
    location_subtitle: str = ""


@router.post("/{cookie_id}/batch-default-reply/upload-image")
async def upload_batch_default_reply_image(
    cookie_id: str,
    image: UploadFile = File(...),
    current_user: User = Depends(deps.require_permission("items", op="auto")),
    account_service: AccountService = Depends(deps.get_account_service),
):
    """上传批量默认回复图片"""
    # 管理员可以操作所有账号，普通用户只能操作自己的账号
    owner_id, _ = resolve_owner_scope(current_user)

    account = await account_service.get_account_for_user(owner_id, cookie_id)
    if not account:
        return ApiResponse(success=False, message="账号不存在")

    try:
        # 前缀仅保留安全字符，限制长度，使用默认 5MB 大小校验
        safe_prefix = re.sub(r"[^A-Za-z0-9_-]", "_", f"{cookie_id}_batch")[:96]
        _, filename, _ = await save_uploaded_image(
            image,
            ITEM_REPLY_UPLOAD_DIR,
            filename_prefix=safe_prefix,
        )
    except ImageUploadError as exc:
        return ApiResponse(success=False, message=exc.message)

    # 返回相对URL路径
    image_url = f"/static/uploads/item_reply/{filename}"
    return {"success": True, "image_url": image_url}


@router.post("/{cookie_id}/batch-default-reply", response_model=ApiResponse)
async def batch_save_item_default_reply(
    cookie_id: str,
    payload: BatchItemDefaultReplyRequest,
    current_user: User = Depends(deps.require_permission("items", op="auto")),
    account_service: AccountService = Depends(deps.get_account_service),
    default_reply_service: DefaultReplyService = Depends(deps.get_default_reply_service),
) -> ApiResponse:
    """批量保存商品默认回复配置"""
    # 管理员可以操作所有账号，普通用户只能操作自己的账号
    owner_id, _ = resolve_owner_scope(current_user)

    account = await account_service.get_account_for_user(owner_id, cookie_id)
    if not account:
        return ApiResponse(success=False, message="账号不存在")
    
    if not payload.item_ids:
        return ApiResponse(success=False, message="请选择至少一个商品")

    # API 类型需校验地址合法性（防 SSRF）
    api_timeout = normalize_api_timeout(payload.api_timeout)
    if payload.reply_type == "api":
        valid, err = validate_api_url(payload.api_url)
        if not valid:
            return ApiResponse(success=False, message=err)
    if payload.reply_type == EXTERNAL_CONTACT_REPLY_TYPE:
        setting_result = await default_reply_service.session.execute(select(UserSetting.key, UserSetting.value).where(
            UserSetting.user_id == account.owner_id,
            UserSetting.key.in_(
                ("location_chat.remote_url", "location_chat.remote_secret_key")
            ),
        ))
        location_settings = {str(key): str(value or "").strip() for key, value in setting_result.all()}
        remote_url = location_settings.get("location_chat.remote_url", "")
        if not location_settings.get("location_chat.remote_secret_key"):
            return ApiResponse(success=False, message="请先到个人设置的远程URL配置中填写位置聊天远程URL和秘钥")
        location_error = validate_external_contact_fields(
            remote_url=remote_url,
            location_name=payload.location_name,
            longitude=payload.location_longitude,
            latitude=payload.location_latitude,
            title=payload.location_title,
            subtitle=payload.location_subtitle,
        )
        if location_error:
            return ApiResponse(success=False, message=location_error)

    return await _execute_batch_item_operation(
        item_ids=payload.item_ids,
        operation=lambda item_id: default_reply_service.save_item_default_reply(
            account_id=cookie_id,
            item_id=item_id,
            reply_content=payload.reply_content,
            reply_image=payload.reply_image,
            enabled=payload.enabled,
            reply_once=payload.reply_once,
            reply_type=payload.reply_type,
            api_url=payload.api_url,
            api_timeout=api_timeout,
            location_name=payload.location_name,
            location_longitude=payload.location_longitude,
            location_latitude=payload.location_latitude,
            location_title=payload.location_title,
            location_subtitle=payload.location_subtitle,
        ),
        action_verb="保存",
        subject="默认回复",
    )


class BatchDeleteDefaultReplyRequest(PydanticBaseModel):
    """批量删除商品默认回复请求"""
    item_ids: List[str]


@router.post("/{cookie_id}/batch-delete-default-reply", response_model=ApiResponse)
async def batch_delete_item_default_reply(
    cookie_id: str,
    payload: BatchDeleteDefaultReplyRequest,
    current_user: User = Depends(deps.require_permission("items", op="auto")),
    account_service: AccountService = Depends(deps.get_account_service),
    default_reply_service: DefaultReplyService = Depends(deps.get_default_reply_service),
) -> ApiResponse:
    """批量删除商品默认回复配置"""
    # 管理员可以操作所有账号，普通用户只能操作自己的账号
    owner_id, _ = resolve_owner_scope(current_user)

    account = await account_service.get_account_for_user(owner_id, cookie_id)
    if not account:
        return ApiResponse(success=False, message="账号不存在")
    
    if not payload.item_ids:
        return ApiResponse(success=False, message="请选择至少一个商品")

    return await _execute_batch_item_operation(
        item_ids=payload.item_ids,
        operation=lambda item_id: default_reply_service.delete_item_default_reply(cookie_id, item_id),
        action_verb="删除",
        subject="默认回复",
    )


