from __future__ import annotations

import logging
from typing import Any, Awaitable, Callable, Dict, List, Optional

from fastapi import APIRouter, Depends, HTTPException, Query, Request, status
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.api import deps
from common.models.user import User
from common.models.xy_account import XYAccount
from common.models.xy_catalog_item import XYCatalogItem
from common.models.xy_faq import VoucherFaq
from common.models.xy_faq_item import VoucherFaqItem
from common.models.xy_voucher_config import VoucherConfig
from common.db.compat import ITEM_DELIVERY_MODES
from common.schemas.common import ApiResponse
from common.utils.crypto.auth_scope import resolve_owner_scope
from common.utils.xianyu.default_reply_api import validate_api_url, normalize_api_timeout
from common.utils.xianyu.default_reply_location import EXTERNAL_CONTACT_REPLY_TYPE, validate_external_contact_fields
from common.models.user_setting import UserSetting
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

from pydantic import BaseModel as PydanticBaseModel, Field, field_validator

router = APIRouter(prefix="/items", tags=["items"])

from ._shared import _execute_batch_item_operation

# MySQL BIGINT 有符号上界（ID 入参校验用）
_MAX_BIGINT_ID = 2**63 - 1

# ==================== 商品AI提示词 ====================


class ItemAiPromptRequest(PydanticBaseModel):
    """商品AI设置请求"""
    ai_prompt: str = ""
    # 该商品是否开启AI回复：开启且账号AI总开关同时满足时才走AI
    ai_reply_enabled: bool = False
    # 绑定的团购券配置ID（null 表示不绑定/解除绑定，非 null 必须为正整数）
    voucher_config_id: Optional[int] = Field(
        default=None, ge=1, description="绑定的团购券配置ID（null 表示不绑定/解除绑定）"
    )
    # 绑定的 FAQ ID 列表；None=不修改，[]=清空
    faq_ids: Optional[List[int]] = Field(
        default=None, max_length=100,
        description="绑定的 FAQ ID 列表；不传=不修改，空数组=清空",
    )

    @field_validator("faq_ids")
    @classmethod
    def clean_faq_ids(cls, value: Optional[List[int]]) -> Optional[List[int]]:
        if value is None:
            return None
        cleaned: List[int] = []
        seen: set[int] = set()
        for faq_id in value:
            if isinstance(faq_id, bool) or not isinstance(faq_id, int) or faq_id <= 0:
                raise ValueError("FAQ ID 必须为正整数")
            if faq_id > _MAX_BIGINT_ID:
                raise ValueError("FAQ ID 超出允许范围")
            if faq_id in seen:
                continue
            seen.add(faq_id)
            cleaned.append(faq_id)
        if len(cleaned) > 100:
            raise ValueError("FAQ ID 数量不能超过 100")
        return cleaned


@router.get("/{cookie_id}/{item_id}/ai-prompt")
async def get_item_ai_prompt(
    cookie_id: str,
    item_id: str,
    current_user: User = Depends(deps.require_permission("items", op="auto")),
    account_service: AccountService = Depends(deps.get_account_service),
    item_service: ItemService = Depends(deps.get_item_service),
    session: AsyncSession = Depends(deps.get_db_session),
) -> ApiResponse:
    """获取商品AI提示词配置（含绑定的团购券配置与 FAQ ID 列表）"""
    # 管理员可以操作所有账号，普通用户只能操作自己的账号
    owner_id, _ = resolve_owner_scope(current_user)

    account = await account_service.get_account_for_user(owner_id, cookie_id)
    if not account:
        return ApiResponse(success=False, message="账号不存在")
    
    try:
        item = await item_service.get_item(owner_id, cookie_id, item_id)
        if not item:
            return ApiResponse(success=False, message="商品不存在")

        faq_rows = await session.execute(
            select(VoucherFaqItem.faq_id)
            .join(VoucherFaq, VoucherFaq.id == VoucherFaqItem.faq_id)
            .where(
                VoucherFaqItem.owner_id == account.owner_id,
                VoucherFaqItem.item_id == item_id,
            )
            .order_by(VoucherFaqItem.id.asc())
        )
        faq_ids = [int(row[0]) for row in faq_rows.all() if row[0] is not None]
        
        return ApiResponse(
            success=True,
            message="获取成功",
            data={
                "item_id": item_id,
                "ai_prompt": item.get("ai_prompt", "") or "",
                "ai_reply_enabled": bool(item.get("ai_reply_enabled")),
                "voucher_config_id": item.get("voucher_config_id"),
                "faq_ids": faq_ids,
            }
        )
    except Exception as e:
        logger.error(f"获取商品AI提示词失败: {type(e).__name__}: {e}")
        return ApiResponse(success=False, message="获取失败，请稍后重试")


@router.put("/{cookie_id}/{item_id}/ai-prompt", response_model=ApiResponse)
async def save_item_ai_prompt(
    cookie_id: str,
    item_id: str,
    payload: ItemAiPromptRequest,
    current_user: User = Depends(deps.require_permission("items", op="auto")),
    account_service: AccountService = Depends(deps.get_account_service),
    item_service: ItemService = Depends(deps.get_item_service),
    session: AsyncSession = Depends(deps.get_db_session),
) -> ApiResponse:
    """保存商品AI设置配置（PUT 为全量更新：ai_prompt/ai_reply_enabled/voucher_config_id 按传入值保存；
    faq_ids 不传=不修改 FAQ 关联，空数组=清空关联）。"""
    # 管理员可以操作所有账号，普通用户只能操作自己的账号
    owner_id, is_admin = resolve_owner_scope(current_user)

    account = await account_service.get_account_for_user(owner_id, cookie_id)
    if not account:
        return ApiResponse(success=False, message="账号不存在")

    # 绑定团购券配置时：
    # - 超管可跨归属绑定，仅校验配置存在（失败文案「团购券配置不存在」）
    # - 普通用户变更绑定时，按「配置 owner == 商品/账号所属 owner」强校验；
    #   若提交值与当前账号该商品已绑定值相同（例如超管已跨归属绑定后前端原样回传），
    #   视为未变更绑定，跳过归属校验，避免整单保存被拒；
    #   无论是否跳过归属校验，配置存在性校验始终执行
    if payload.voucher_config_id is not None:
        skip_owner_check = False
        if not is_admin:
            current_result = await session.execute(
                select(XYCatalogItem.voucher_config_id)
                .where(
                    XYCatalogItem.owner_id == account.owner_id,
                    XYCatalogItem.account_pk == account.id,
                    XYCatalogItem.item_id == item_id,
                )
                .limit(1)
            )
            current_value = current_result.scalar_one_or_none()
            skip_owner_check = (
                current_value is not None
                and int(current_value) == int(payload.voucher_config_id)
            )
        conditions = [VoucherConfig.id == payload.voucher_config_id]
        if not is_admin and not skip_owner_check:
            conditions.append(VoucherConfig.owner_id == account.owner_id)
        config_result = await session.execute(
            select(VoucherConfig.id).where(*conditions).limit(1)
        )
        if config_result.scalar_one_or_none() is None:
            message = (
                "团购券配置不存在"
                if is_admin
                else "团购券配置不存在或不属于该商品所属用户"
            )
            return ApiResponse(success=False, message=message)

    # FAQ 绑定校验（与 voucher_config_id 相同的归属语义）：
    # - 管理员可跨归属绑定任意存在的 FAQ（失败文案「FAQ 不存在」）
    # - 普通用户仅可绑定通用 FAQ（owner_id 为空）或商品所属 owner 的 FAQ；
    #   已绑定的 FAQ（含管理员跨归属绑定）原样保留时允许，移除后不能重新加回他人 FAQ
    if payload.faq_ids is not None:
        existing_rows = await session.execute(
            select(VoucherFaqItem.faq_id).where(
                VoucherFaqItem.owner_id == account.owner_id,
                VoucherFaqItem.item_id == item_id,
            )
        )
        existing_faq_ids = {
            int(row) for row in existing_rows.scalars().all() if row is not None
        }
        requested_faq_ids = payload.faq_ids
        if requested_faq_ids:
            found_rows = (
                await session.execute(
                    select(VoucherFaq.id, VoucherFaq.owner_id).where(
                        VoucherFaq.id.in_(requested_faq_ids)
                    )
                )
            ).all()
            found_owners = {
                int(row[0]): (int(row[1]) if row[1] is not None else None)
                for row in found_rows
                if row[0] is not None
            }
            if len(found_owners) != len(requested_faq_ids):
                message = (
                    "FAQ 不存在"
                    if is_admin
                    else "FAQ 不存在或不属于该商品所属用户"
                )
                return ApiResponse(success=False, message=message)
            if not is_admin:
                for faq_id in requested_faq_ids:
                    if faq_id in existing_faq_ids:
                        continue  # 原样保留已绑定 FAQ（兼容管理员跨归属绑定）
                    faq_owner_id = found_owners.get(faq_id)
                    if faq_owner_id is not None and faq_owner_id != int(account.owner_id):
                        return ApiResponse(
                            success=False,
                            message="FAQ 不存在或不属于该商品所属用户",
                        )

    try:
        updated = await item_service.update_item_ai_settings(
            account,
            item_id,
            ai_prompt=payload.ai_prompt,
            ai_reply_enabled=payload.ai_reply_enabled,
            voucher_config_id=payload.voucher_config_id,
            faq_ids=payload.faq_ids,
        )
        if not updated:
            return ApiResponse(success=False, message="商品不存在")
        return ApiResponse(success=True, message="商品AI设置已保存")
    except Exception as e:
        logger.error(f"保存商品AI提示词失败: {type(e).__name__}: {e}")
        return ApiResponse(success=False, message="保存失败，请稍后重试")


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


