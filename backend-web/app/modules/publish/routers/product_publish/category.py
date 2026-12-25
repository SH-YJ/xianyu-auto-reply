"""
商品发布 API 路由

功能：
1. 素材库管理（CRUD）
2. 单品发布（调用闲鱼卖家工作台接口）
3. 批量发布（后台任务异步执行，逐条调用闲鱼发布接口）
4. 发布日志查询（分页+过滤）
"""
from __future__ import annotations

from typing import Any, Dict, List, Literal, Optional

import uuid

from fastapi import APIRouter, BackgroundTasks, Depends, File, Query, UploadFile
from loguru import logger
from pydantic import BaseModel, Field, model_validator
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.exc import IntegrityError

from app.api.deps import get_db_session, require_permission
from app.modules.publish.services.product_publish import MaterialValidationError, ProductMaterialService
from app.modules.accounts.services.account import AccountService
from app.modules.publish.services.platform_category import CategoryRecommendationError, PlatformCategoryService
from app.modules.publish.services.publish_batch_status import PublishBatchStatusService
from app.modules.publish.services.publish_execution import PublishExecutorService, PublishLogService
from app.modules.items.services.auto_relist_rule import AutoRelistRuleService
from app.modules.items.services.auto_relist_serializers import serialize_auto_relist_event, serialize_auto_relist_rule
from common.models.user import User, UserRole
from common.schemas.common import ApiResponse
from common.utils.media.local_image_upload import ImageUploadError, save_uploaded_image
from common.utils.media.local_video_upload import VideoUploadError, save_uploaded_video
from app.core.paths import get_upload_path
from common.utils.temporal.time_utils import get_beijing_now_naive


# 自动续售接口业务错误码。HTTP 层仍统一返回 200，由前端依据 success/code 处理。
AUTO_RELIST_ERROR_CODE = 40001



router = APIRouter(prefix="/product-publish", tags=["商品发布"])

from ._shared import *
from ._shared import _is_admin

@router.post("/category/recommend", response_model=ApiResponse)
async def recommend_category(
    req: CategoryRecommendRequest,
    current_user: User = Depends(require_permission("product-publish", op="auto")),
    session: AsyncSession = Depends(get_db_session),
) -> Dict[str, Any]:
    """按商品标题和描述调用闲鱼分类推荐接口，素材库自动轮换当前用户的账号。"""
    title = req.title.strip()
    description = req.description.strip()
    if not title and not description:
        return ApiResponse(success=False, message="请先填写商品标题或商品描述")

    account_service = AccountService(session)
    requested_account_id = (req.account_id or "").strip()
    if requested_account_id:
        owner_scope = None if _is_admin(current_user) else current_user.id
        account = await account_service.get_account_for_user(owner_scope, requested_account_id)
        if not account:
            return ApiResponse(success=False, message="指定的闲鱼账号不存在或无权使用")
        candidate_accounts = [account] if account.cookie else []
    else:
        # 素材库不指定账号，与单品发布一致不校验启用状态，只要求账号有 Cookie；
        # 管理员也不跨用户取账号。已启用账号排在前面，减少无效的平台请求。
        current_user_accounts = await account_service.list_accounts(current_user.id)
        candidate_accounts = sorted(
            (item for item in current_user_accounts if item.cookie and item.cookie.strip()),
            key=lambda item: (item.status or "").strip().lower() != "active",
        )

    if not candidate_accounts:
        message = (
            "指定的闲鱼账号缺少Cookie，请重新登录账号"
            if requested_account_id
            else "当前用户的闲鱼账号均缺少Cookie，请先添加账号或重新登录账号"
        )
        return ApiResponse(success=False, message=message)

    category_service = PlatformCategoryService()
    last_error = "分类推荐失败，请稍后重试"
    for account_index, account in enumerate(candidate_accounts):
        try:
            data = await category_service.recommend(
                # 闲鱼接口要求两个字段都有值，单独填写描述时用描述作为标题，反之亦然。
                title=title or description[:200],
                description=description or title,
                cookie=account.cookie,
                account_id=account.account_id,
                owner_id=account.owner_id,
                current_card_list=req.current_card_list or None,
                selected_list=req.selected_list or None,
                cat_id=req.cat_id,
                cat_name=req.cat_name,
                channel_cat_id=req.channel_cat_id,
            )
            return ApiResponse(success=True, message="分类推荐成功", data=data)
        except CategoryRecommendationError as exc:
            last_error = str(exc)
            logger.warning(
                f"分类推荐账号不可用: user_id={current_user.id}, "
                f"account_id={account.account_id}, error={last_error}"
            )
        except Exception as exc:
            last_error = "分类推荐失败，请稍后重试"
            logger.error(
                f"分类推荐接口异常: user_id={current_user.id}, "
                f"account_id={account.account_id}, error={exc}"
            )

        if account_index < len(candidate_accounts) - 1:
            logger.info(
                f"分类推荐自动切换下一个账号: user_id={current_user.id}, "
                f"failed_account_id={account.account_id}"
            )

    if requested_account_id:
        return ApiResponse(success=False, message=last_error)
    return ApiResponse(
        success=False,
        message=f"当前用户的闲鱼账号均不可用：{last_error}",
    )


