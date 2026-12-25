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

@router.get("")
async def list_items(
    current_user: User = Depends(deps.require_permission("items", op="auto")),
    item_service: ItemService = Depends(deps.get_item_service),
) -> Dict[str, List[dict]]:
    """获取商品列表，管理员可查看所有商品"""
    owner_id, _ = resolve_owner_scope(current_user)
    items = await item_service.list_items(owner_id)
    return {"items": items}


@router.get("/paginated")
async def list_items_paginated(
    cookie_id: str | None = Query(default=None, description="账号ID"),
    page: int = Query(default=1, ge=1, description="页码"),
    page_size: int = Query(default=20, ge=1, le=1000, description="每页数量"),
    keyword: str | None = Query(default=None, description="关键字（支持商品ID、标题、详情）"),
    is_polished: bool | None = Query(default=None, description="是否擦亮筛选"),
    is_multi_spec: bool | None = Query(default=None, description="多规格筛选"),
    multi_quantity_delivery: bool | None = Query(default=None, description="多数量发货筛选"),
    item_status: str | None = Query(default=None, description="在售状态：on_sale-在售，off_shelf-已下架，不传为全部"),
    has_default_reply: bool | None = Query(default=None, description="是否已配置商品默认回复"),
    is_rebate_link: bool | None = Query(default=None, description="是否为返利链接商品"),
    current_user: User = Depends(deps.require_permission("items", op="auto")),
    item_service: ItemService = Depends(deps.get_item_service),
):
    """获取商品列表（分页），支持多条件筛选
    
    管理员可查看所有商品。
    
    筛选条件：
    - keyword: 关键字（商品ID、标题、详情）
    - is_polished: 是否擦亮（true/false）
    - is_multi_spec: 多规格（true/false）
    - multi_quantity_delivery: 多数量发货（true/false）
    - item_status: 在售状态（on_sale/off_shelf）
    - has_default_reply: 是否已配置商品默认回复（true/false）
    - is_rebate_link: 是否为返利链接商品（true/false）
    """
    owner_id, _ = resolve_owner_scope(current_user)
    items, total = await item_service.list_items_paginated(
        owner_id=owner_id,
        account_id=cookie_id,
        page=page,
        page_size=page_size,
        keyword=keyword,
        is_polished=is_polished,
        is_multi_spec=is_multi_spec,
        multi_quantity_delivery=multi_quantity_delivery,
        item_status=item_status,
        has_default_reply=has_default_reply,
        is_rebate_link=is_rebate_link,
    )
    
    return {
        "success": True,
        "data": items,
        "total": total,
        "page": page,
        "page_size": page_size,
        "total_pages": (total + page_size - 1) // page_size if total > 0 else 0,
    }


@router.get("/selectable/all")
async def list_selectable_items_all(
    keyword: str | None = Query(default=None, max_length=255, description="关键字（商品ID/标题）"),
    current_user: User = Depends(deps.require_permission("items", op="auto")),
    session: AsyncSession = Depends(deps.get_db_session),
):
    """卡券关联商品选择弹窗：获取全部匹配的可选商品轻量项（供「全选筛选结果」）

    仅返回 item_id/title/price 轻字段，管理员可查看所有商品。
    """
    owner_id, _ = resolve_owner_scope(current_user)
    items = await SelectableItemService(session).get_all_selectable_item_keys(
        owner_id=owner_id,
        search=keyword or "",
    )
    return {"list": items, "total": len(items)}


@router.get("/by-card/{card_id}")
async def list_items_by_card(
    card_id: int,
    current_user: User = Depends(deps.require_permission("items", op="auto")),
    session: AsyncSession = Depends(deps.get_db_session),
):
    """卡券关联商品选择弹窗：获取卡券已关联商品的轻量详情（供右侧「已选商品」展示）

    仅返回 item_id/title/price；已删除商品不在此返回，选中态由
    GET /cards/{card_id}/items 提供，保存时不丢失。
    """
    owner_id, _ = resolve_owner_scope(current_user)
    items = await SelectableItemService(session).get_associated_items(
        card_id=card_id,
        owner_id=owner_id,
    )
    return {"list": items, "total": len(items)}


@router.get("/cookie/{cookie_id}")
async def list_items_by_cookie(
    cookie_id: str,
    current_user: User = Depends(deps.require_permission("items", op="auto")),
    account_service: AccountService = Depends(deps.get_account_service),
    item_service: ItemService = Depends(deps.get_item_service),
) -> Dict[str, List[dict]]:
    """获取指定账号的商品列表，管理员可查看所有账号"""
    owner_id, is_admin = resolve_owner_scope(current_user)

    if is_admin:
        account = await account_service.get_account_by_identifier(cookie_id)
    else:
        account = await account_service.get_account_for_user(current_user.id, cookie_id)

    if not account:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="账号不存在")

    items = await item_service.list_items(owner_id, cookie_id)
    return {"items": items}


