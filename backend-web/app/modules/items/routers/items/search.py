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

# ==================== 商品搜索 ====================


class ItemSearchRequest(PydanticBaseModel):
    """商品搜索请求"""
    keyword: str
    page: int = 1
    page_size: int = 20


@router.post("/search")
async def search_items(
    payload: ItemSearchRequest,
    current_user: User = Depends(deps.require_permission("items", op="auto")),
    session: AsyncSession = Depends(deps.get_db_session),
) -> Dict[str, Any]:
    """
    搜索闲鱼商品
    
    使用Playwright进行商品搜索
    """
    try:
        from app.modules.search.services.searcher import ItemSearchService

        service = ItemSearchService(db_session=session, user_id=str(current_user.id))
        result = await service.search_items(
            keyword=payload.keyword,
            page=payload.page,
            page_size=payload.page_size,
        )

        if result.get("error"):
            return {"success": False, "data": [], "error": result.get("error")}

        return {"success": True, "data": result.get("items", []), "total": result.get("total", 0)}
    except Exception as e:
        logger.error(f"商品搜索失败: {e}")
        return {
            "success": False,
            "data": [],
            "error": str(e),
        }
