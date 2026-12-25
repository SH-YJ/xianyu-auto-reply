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
from ._shared import _auto_relist_error, _is_admin

# ==================== 素材库接口 ====================

@router.post("/materials", response_model=ApiResponse)
async def create_material(
    req: MaterialCreateRequest,
    current_user: User = Depends(require_permission("product-publish", op="auto")),
    session: AsyncSession = Depends(get_db_session),
) -> Dict[str, Any]:
    """创建商品素材"""
    svc = ProductMaterialService(session)
    try:
        material = await svc.create(
            current_user.id,
            req.model_dump(),
        )
    except MaterialValidationError as exc:
        return ApiResponse(success=False, message=str(exc))
    return ApiResponse(success=True, message="素材创建成功", data={"id": material.id})


@router.get("/materials", response_model=ApiResponse)
async def list_materials(
    page: int = Query(1, ge=1, description="页码"),
    page_size: int = Query(20, description="每页条数"),
    title: str = Query(None, description="标题模糊搜索"),
    category: str = Query(None, description="分类筛选"),
    condition: str = Query(None, description="成色筛选"),
    platform_category_id: str = Query(None, description="平台分类ID筛选"),
    current_user: User = Depends(require_permission("product-publish", op="auto")),
    session: AsyncSession = Depends(get_db_session),
) -> Dict[str, Any]:
    """分页查询素材列表（管理员可查看所有用户的素材）"""
    svc = ProductMaterialService(session)
    # 管理员查看全部，普通用户只看自己的
    query_user_id = None if _is_admin(current_user) else current_user.id
    data = await svc.list_materials(
        query_user_id, page=page, page_size=page_size,
        title=title, category=category, condition=condition,
        platform_category_id=platform_category_id,
    )
    # 管理员场景：批量补充用户名
    if _is_admin(current_user) and data.get("list"):
        from sqlalchemy import select
        user_ids = list({m["user_id"] for m in data["list"]})
        stmt = select(User.id, User.username).where(User.id.in_(user_ids))
        rows = (await session.execute(stmt)).all()
        name_map = {r.id: r.username for r in rows}
        for m in data["list"]:
            m["username"] = name_map.get(m["user_id"], "未知用户")
    material_ids = [int(item["id"]) for item in data.get("list", [])]
    relist_service = AutoRelistRuleService(session)
    rule_map = await relist_service.get_map(material_ids, None if _is_admin(current_user) else current_user.id)
    for item in data.get("list", []):
        rule = rule_map.get(int(item["id"]))
        can_configure = bool(item.get("user_id") == current_user.id)
        if rule:
            # 管理员跨用户素材只读，不能沿用序列化函数的默认可配置值。
            rule["can_configure"] = can_configure
        item["auto_relist"] = rule
        item["auto_relist_owner_id"] = rule.get("owner_id") if rule else item.get("user_id")
        item["auto_relist_can_configure"] = can_configure
    return ApiResponse(success=True, message="查询成功", data=data)


@router.get("/materials/price-modes", response_model=ApiResponse)
async def list_material_price_modes(
    current_user: User = Depends(require_permission("product-publish", op="auto")),
    session: AsyncSession = Depends(get_db_session),
) -> Dict[str, Any]:
    """从数据字典查询素材价格模式。"""
    del current_user
    options = await ProductMaterialService(session).list_price_modes()
    if not options:
        return ApiResponse(success=False, message="素材价格模式字典未初始化，请联系管理员", data=None)
    return ApiResponse(success=True, message="查询成功", data=options)


class BatchDeleteRequest(BaseModel):
    """批量删除素材请求"""
    ids: List[int] = Field(..., min_length=1, description="素材ID列表")


@router.post("/materials/batch-delete", response_model=ApiResponse)
async def batch_delete_materials(
    req: BatchDeleteRequest,
    current_user: User = Depends(require_permission("product-publish", op="auto")),
    session: AsyncSession = Depends(get_db_session),
) -> Dict[str, Any]:
    """批量删除素材（管理员可删除任意素材）"""
    svc = ProductMaterialService(session)
    query_user_id = None if _is_admin(current_user) else current_user.id
    count = await svc.batch_delete(req.ids, query_user_id)
    return ApiResponse(success=True, message=f"成功移出 {count} 条素材", data={"deleted_count": count})


@router.get("/materials/{material_id}/auto-relist", response_model=ApiResponse)
async def get_auto_relist_rule(
    material_id: int,
    current_user: User = Depends(require_permission("product-publish", op="auto")),
    session: AsyncSession = Depends(get_db_session),
) -> Dict[str, Any]:
    """查询素材自动续售配置；管理员跨用户素材只读。"""
    try:
        service = AutoRelistRuleService(session)
        material = await service.get_material_for_owner(
            material_id, None if _is_admin(current_user) else current_user.id
        )
        if not material:
            return _auto_relist_error("素材不存在或无权访问")
        # 管理员可以读取跨用户素材，但规则和事件仍必须按素材实际所有者隔离。
        rule = await service.get(material_id, material.user_id)
        latest_event = (
            await service.get_latest_event(rule.id, material.user_id) if rule else None
        )
        return ApiResponse(
            success=True,
            message="查询成功",
            data=serialize_auto_relist_rule(
                rule,
                can_configure=material.user_id == current_user.id,
                latest_event=latest_event,
            ),
        )
    except Exception as exc:
        await session.rollback()
        logger.opt(exception=exc).error(
            "查询自动续售配置失败 material_id={} user_id={}", material_id, current_user.id
        )
        return _auto_relist_error(f"查询自动续售配置失败：{exc}")


@router.put("/materials/{material_id}/auto-relist", response_model=ApiResponse)
async def save_auto_relist_rule(
    material_id: int,
    req: AutoRelistRuleRequest,
    current_user: User = Depends(require_permission("product-publish", op="auto")),
    session: AsyncSession = Depends(get_db_session),
) -> Dict[str, Any]:
    """创建或更新自动续售配置，仅允许素材所有者操作。"""
    if _is_admin(current_user):
        material = await AutoRelistRuleService(session).get_material_for_owner(material_id, None)
        if material and material.user_id != current_user.id:
            return _auto_relist_error("管理员跨用户素材暂不支持配置自动续售")
    service = AutoRelistRuleService(session)
    try:
        rule = await service.save(material_id=material_id, user_id=current_user.id, **req.model_dump())
    except ValueError as exc:
        return _auto_relist_error(str(exc))
    except IntegrityError:
        await session.rollback()
        return _auto_relist_error("自动续售配置已被其他操作更新，请刷新后重试")
    try:
        latest_event = await service.get_latest_event(rule.id, rule.user_id)
    except Exception as exc:
        await session.rollback()
        logger.opt(exception=exc).error(
            "查询自动续售最新事件失败 material_id={} rule_id={}", material_id, rule.id
        )
        return _auto_relist_error(f"查询自动续售状态失败：{exc}")
    return ApiResponse(
        success=True,
        message="自动续售已启用" if rule.enabled else "自动续售已关闭",
        data=serialize_auto_relist_rule(rule, latest_event=latest_event),
    )


@router.get("/materials/{material_id}/auto-relist/events", response_model=ApiResponse)
async def list_auto_relist_events(
    material_id: int,
    page: int = Query(1, ge=1),
    page_size: int = Query(20, ge=1, le=100),
    current_user: User = Depends(require_permission("product-publish", op="auto")),
    session: AsyncSession = Depends(get_db_session),
) -> Dict[str, Any]:
    """分页查询自动续售执行记录。"""
    try:
        service = AutoRelistRuleService(session)
        material = await service.get_material_for_owner(
            material_id, None if _is_admin(current_user) else current_user.id
        )
        if not material:
            return _auto_relist_error("素材不存在或无权访问")
        # 管理员跨用户素材只读，但事件仍按素材 owner 隔离。
        data = await service.list_events(material_id, material.user_id, page, page_size)
        return ApiResponse(success=True, message="查询成功", data=data)
    except Exception as exc:
        await session.rollback()
        logger.opt(exception=exc).error(
            "查询自动续售记录失败 material_id={} user_id={}", material_id, current_user.id
        )
        return _auto_relist_error(f"查询自动续售记录失败：{exc}")


@router.get("/auto-relist/events", response_model=ApiResponse)
async def list_all_auto_relist_events(
    page: int = Query(1, ge=1),
    page_size: int = Query(20, ge=1, le=100),
    status: Optional[str] = Query(None, max_length=24),
    current_user: User = Depends(require_permission("product-publish", op="auto")),
    session: AsyncSession = Depends(get_db_session),
) -> Dict[str, Any]:
    """集中查询自动续售事件，管理员可跨用户筛选未知/人工对账事件。"""
    try:
        service = AutoRelistRuleService(session)
        data = await service.list_all_events(
            user_id=None if _is_admin(current_user) else current_user.id,
            status=status.strip() if status and status.strip() else None,
            page=page,
            page_size=page_size,
        )
        return ApiResponse(success=True, message="查询成功", data=data)
    except Exception as exc:
        await session.rollback()
        logger.opt(exception=exc).error(
            "集中查询自动续售事件失败 user_id={} status={}", current_user.id, status
        )
        return _auto_relist_error(f"查询自动续售事件失败：{exc}")


@router.post("/materials/{material_id}/auto-relist/events/{event_id}/reconcile", response_model=ApiResponse)
async def reconcile_auto_relist_event(
    material_id: int,
    event_id: int,
    req: AutoRelistReconcileRequest,
    current_user: User = Depends(require_permission("product-publish", op="auto")),
    session: AsyncSession = Depends(get_db_session),
) -> Dict[str, Any]:
    """人工确认未知发布结果，后续只执行本地关联迁移。"""
    service = AutoRelistRuleService(session)
    material = await service.get_material_for_owner(
        material_id, None if _is_admin(current_user) else current_user.id
    )
    if not material:
        return _auto_relist_error("素材不存在或无权访问")
    if material.user_id != current_user.id:
        return _auto_relist_error("管理员跨用户素材暂不支持人工对账")
    try:
        event = await service.reconcile_event(
            material_id=material_id,
            user_id=current_user.id,
            event_id=event_id,
            new_item_id=req.new_item_id,
            outcome=req.outcome,
        )
    except ValueError as exc:
        return _auto_relist_error(str(exc))
    except IntegrityError:
        await session.rollback()
        return _auto_relist_error("人工对账状态已被其他操作更新，请刷新后重试")
    except Exception as exc:
        await session.rollback()
        logger.opt(exception=exc).error(
            "人工对账失败 material_id={} event_id={} user_id={}",
            material_id,
            event_id,
            current_user.id,
        )
        return _auto_relist_error(f"人工对账失败：{exc}")
    return ApiResponse(
        success=True,
        message=(
            "已确认发布结果，已安排关联迁移"
            if req.outcome == "published"
            else "已确认本次续售失败，系统将继续重试发布"
        ),
        data=serialize_auto_relist_event(event),
    )


@router.post("/materials/{material_id}/auto-relist/events/{event_id}/mark-failed", response_model=ApiResponse)
async def mark_auto_relist_event_failed(
    material_id: int,
    event_id: int,
    current_user: User = Depends(require_permission("product-publish", op="auto")),
    session: AsyncSession = Depends(get_db_session),
) -> Dict[str, Any]:
    """将发布结果未知的续售记录标记失败，并继续监听后续订单。"""
    service = AutoRelistRuleService(session)
    material = await service.get_material_for_owner(
        material_id, None if _is_admin(current_user) else current_user.id
    )
    if not material:
        return _auto_relist_error("素材不存在或无权访问")
    if material.user_id != current_user.id:
        return _auto_relist_error("管理员跨用户素材暂不支持标记失败")
    try:
        event = await service.mark_event_failed(
            material_id=material_id,
            user_id=current_user.id,
            event_id=event_id,
        )
    except ValueError as exc:
        return _auto_relist_error(str(exc))
    except Exception as exc:
        await session.rollback()
        logger.opt(exception=exc).error(
            "标记自动续售失败记录异常 material_id={} event_id={} user_id={}",
            material_id,
            event_id,
            current_user.id,
        )
        return _auto_relist_error(f"标记失败操作失败：{exc}")
    return ApiResponse(
        success=True,
        message="已标记本次续售失败，系统将继续重试发布；后续订单将继续自动续售",
        data=serialize_auto_relist_event(event),
    )


@router.get("/materials/{material_id}", response_model=ApiResponse)
async def get_material(
    material_id: int,
    current_user: User = Depends(require_permission("product-publish", op="auto")),
    session: AsyncSession = Depends(get_db_session),
) -> Dict[str, Any]:
    """获取单条素材详情（管理员可访问任意素材）"""
    svc = ProductMaterialService(session)
    query_user_id = None if _is_admin(current_user) else current_user.id
    material = await svc.get(material_id, query_user_id)
    if not material:
        return ApiResponse(success=False, message="素材不存在或无权访问")
    from app.modules.publish.services.product_publish import _material_to_dict
    return ApiResponse(success=True, message="查询成功", data=_material_to_dict(material))


@router.put("/materials/{material_id}", response_model=ApiResponse)
async def update_material(
    material_id: int,
    req: MaterialUpdateRequest,
    current_user: User = Depends(require_permission("product-publish", op="auto")),
    session: AsyncSession = Depends(get_db_session),
) -> Dict[str, Any]:
    """更新素材信息（管理员可修改任意素材）"""
    svc = ProductMaterialService(session)
    query_user_id = None if _is_admin(current_user) else current_user.id
    try:
        updated = await svc.update(
            material_id,
            query_user_id,
            # 只忽略请求中未出现的字段；显式传入的空数组、False 或 null 都要保存，
            # 否则编辑素材时清空规格/属性会被旧值覆盖。
            req.model_dump(exclude_unset=True),
        )
    except MaterialValidationError as exc:
        return ApiResponse(success=False, message=str(exc))
    if not updated:
        return ApiResponse(success=False, message="素材不存在或无权修改")
    return ApiResponse(success=True, message="素材更新成功")


@router.delete("/materials/{material_id}", response_model=ApiResponse)
async def delete_material(
    material_id: int,
    current_user: User = Depends(require_permission("product-publish", op="auto")),
    session: AsyncSession = Depends(get_db_session),
) -> Dict[str, Any]:
    """删除素材（管理员可删除任意素材）"""
    svc = ProductMaterialService(session)
    query_user_id = None if _is_admin(current_user) else current_user.id
    deleted = await svc.delete(material_id, query_user_id)
    if not deleted:
        return ApiResponse(success=False, message="素材不存在或无权删除")
    return ApiResponse(success=True, message="素材已移出素材库")


