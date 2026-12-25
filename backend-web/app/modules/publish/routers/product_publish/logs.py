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

# ==================== 发布日志接口 ====================

@router.get("/logs", response_model=ApiResponse)
async def list_publish_logs(
    page: int = Query(1, ge=1),
    page_size: int = Query(20),
    account_id: Optional[str] = Query(None, description="按账号过滤"),
    status: Optional[str] = Query(None, description="按状态过滤：pending/publishing/success/failed"),
    current_user: User = Depends(require_permission("product-publish", op="auto")),
    session: AsyncSession = Depends(get_db_session),
) -> Dict[str, Any]:
    """分页查询发布日志（管理员可查看所有用户的发布日志）"""
    svc = PublishLogService(session)
    # 管理员查看全部，普通用户只看自己的
    query_user_id = None if _is_admin(current_user) else current_user.id
    data = await svc.list_logs(
        user_id=query_user_id,
        page=page,
        page_size=page_size,
        account_id=account_id,
        status=status,
    )
    # 管理员场景：批量补充用户名
    if _is_admin(current_user) and data.get("list"):
        from sqlalchemy import select
        user_ids = list({log["user_id"] for log in data["list"]})
        stmt = select(User.id, User.username).where(User.id.in_(user_ids))
        rows = (await session.execute(stmt)).all()
        name_map = {r.id: r.username for r in rows}
        for log in data["list"]:
            log["username"] = name_map.get(log["user_id"], "未知用户")
    return ApiResponse(success=True, message="查询成功", data=data)


@router.delete("/logs/clear", response_model=ApiResponse)
async def clear_publish_logs(
    current_user: User = Depends(require_permission("product-publish", op="auto")),
    session: AsyncSession = Depends(get_db_session),
) -> Dict[str, Any]:
    """清空发布日志（只清空10天前的数据）"""
    from datetime import timedelta

    from loguru import logger
    from sqlalchemy import delete

    from common.models.publish_log import PublishLog

    try:
        ten_days_ago = get_beijing_now_naive() - timedelta(days=10)
        stmt = delete(PublishLog).where(
            PublishLog.user_id == current_user.id,
            PublishLog.created_at < ten_days_ago,
        )

        result = await session.execute(stmt)
        await session.commit()

        deleted_count = result.rowcount or 0
        logger.info(f"[发布日志] 用户 {current_user.id} 已清空 {deleted_count} 条10天前的日志")
        return ApiResponse(
            success=True,
            message=f"已清空 {deleted_count} 条10天前的发布日志",
        )
    except Exception as e:
        await session.rollback()
        logger.error(f"[发布日志] 清空日志失败: {e}")
        return ApiResponse(success=False, message=f"清空发布日志失败: {str(e)}")


