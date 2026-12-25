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

async def _execute_batch_item_operation(
    *,
    item_ids: List[str],
    operation: Callable[[str], Awaitable[Any]],
    action_verb: str,
    subject: str,
) -> ApiResponse:
    """对一批商品执行同一个操作，统一处理 成功/失败 计数与响应文案。

    4 个商品批量接口 (``batch_save_item_default_reply`` /
    ``batch_delete_item_default_reply`` / ``batch_delete_item_ai_prompt`` /
    ``batch_save_item_ai_prompt``) 共用此 helper，避免重复书写
    “计数循环 + 三分支消息组装 + 外层 try/except”的模板代码。

    Args:
        item_ids: 待处理的商品 ID 列表。
        operation: 对单个 ``item_id`` 的异步操作；返回真值视为成功，
            返回假值或抛出异常视为失败（与原 4 处实现一致）。
        action_verb: 中文动词（“保存” / “删除”），用于组装日志与提示文案。
        subject: 操作主体（“默认回复” / “AI提示词”），用于组装日志与提示文案。

    Returns:
        ``ApiResponse``：
          - 全部成功: ``success=True, message="已成功{动词} N 个商品的{主体}"``
          - 部分成功: ``success=True, message="已{动词} N 个商品，M 个失败"``
          - 全部失败: ``success=False, message="{动词}失败"``
          - 整体异常: ``success=False, message="{动词}失败: <异常>"``
    """
    try:
        success_count = 0
        fail_count = 0

        for item_id in item_ids:
            try:
                result = await operation(item_id)
                if result:
                    success_count += 1
                else:
                    fail_count += 1
            except Exception as exc:
                logger.error(f"{action_verb}商品 {item_id} {subject}失败: {exc}")
                fail_count += 1

        if fail_count == 0:
            return ApiResponse(
                success=True,
                message=f"已成功{action_verb} {success_count} 个商品的{subject}",
            )
        if success_count > 0:
            return ApiResponse(
                success=True,
                message=f"已{action_verb} {success_count} 个商品，{fail_count} 个失败",
            )
        return ApiResponse(success=False, message=f"{action_verb}失败")
    except Exception as exc:
        logger.error(f"批量{action_verb}商品{subject}失败: {exc}")
        return ApiResponse(success=False, message=f"{action_verb}失败: {exc}")


