"""
数据分析路由模块

提供卖家数据概览接口，支持多账号、多时间范围查询
"""
from __future__ import annotations

from fastapi import APIRouter, Depends
from pydantic import BaseModel, Field
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession
from typing import Optional

from app.api import deps
from app.modules.analytics.services.data_analysis import (
    fetch_browse_summary,
    fetch_item_list,
    fetch_item_summary,
    fetch_repurchase_summary,
    fetch_seller_summary,
    fetch_trade_detail,
)
from common.models import User
from common.models.xy_account import XYAccount
from common.schemas.common import ApiResponse
from common.utils.crypto.auth_scope import resolve_owner_scope

router = APIRouter(prefix="/data-analysis", tags=["数据分析"])


class SellerSummaryRequest(BaseModel):
    """卖家数据概览请求"""
    account_id: int = Field(..., description="账号ID")
    date_type: str = Field("recent7d", description="时间范围类型: recent1d/recent7d/recent30d")
    date_range: Optional[str] = Field("", description="自定义日期范围（可选）")


@router.post("/seller-summary")
async def get_seller_summary(
    request: SellerSummaryRequest,
    current_user: User = Depends(deps.require_permission("data-analysis")),
    db: AsyncSession = Depends(deps.get_db_session),
) -> ApiResponse:
    """
    获取卖家数据概览

    根据账号Cookie调用闲鱼卖家数据罗盘API，返回指定时间范围内的数据概览。
    支持近1天、近7天、近30天三种时间范围。

    Args:
        request: 请求参数（账号ID、时间范围）
        current_user: 当前登录用户
        db: 数据库会话

    Returns:
        ApiResponse: 包含卖家数据概览
    """
    # 查询账号信息（带权限检查）
    owner_id, is_admin = resolve_owner_scope(current_user)
    query = select(XYAccount).where(XYAccount.id == request.account_id)
    if not is_admin:
        query = query.where(XYAccount.owner_id == owner_id)

    result = await db.execute(query)
    account = result.scalar_one_or_none()

    if not account:
        return ApiResponse(success=False, message="账号不存在或无权限访问", data=None)

    if not account.cookie:
        return ApiResponse(success=False, message="账号Cookie为空，请先登录", data=None)

    # 校验date_type参数
    valid_date_types = ["recent1d", "recent7d", "recent30d", "customDate"]
    if request.date_type not in valid_date_types:
        return ApiResponse(
            success=False,
            message=f"无效的时间范围类型，支持: {', '.join(valid_date_types)}",
            data=None,
        )

    # 自定义日期范围校验
    if request.date_type == "customDate":
        if not request.date_range:
            return ApiResponse(
                success=False,
                message="自定义日期范围不能为空，格式: yyyyMMdd|yyyyMMdd",
                data=None,
            )
        parts = (request.date_range or "").split("|")
        if len(parts) != 2 or len(parts[0]) != 8 or len(parts[1]) != 8:
            return ApiResponse(
                success=False,
                message="日期范围格式错误，正确格式: yyyyMMdd|yyyyMMdd",
                data=None,
            )

    # 调用服务获取数据
    api_result = await fetch_seller_summary(
        cookies_str=account.cookie,
        date_type=request.date_type,
        date_range=request.date_range or "",
    )

    if api_result.get("success"):
        return ApiResponse(
            success=True,
            message="获取成功",
            data=api_result.get("data"),
        )
    else:
        return ApiResponse(
            success=False,
            message=api_result.get("message", "获取数据失败"),
            data=None,
        )


class ItemListRequest(BaseModel):
    """商品数据列表请求"""
    account_id: int = Field(..., description="账号ID")
    date_type: str = Field("recent1d", description="时间范围类型: recent1d/recent7d/recent30d/customDate")
    date_range: Optional[str] = Field("", description="自定义日期范围（customDate时必填，格式: yyyyMMdd|yyyyMMdd）")
    page: int = Field(1, ge=1, description="页码，从1开始")
    page_size: int = Field(20, ge=1, le=100, description="每页条数，最大100")


def _validate_custom_date_range(date_range: str) -> Optional[str]:
    """校验自定义日期范围格式与跨度（含首尾最多30天），非法时返回错误信息。"""
    parts = (date_range or "").split("|")
    if len(parts) != 2 or len(parts[0]) != 8 or len(parts[1]) != 8:
        return "日期范围格式错误，正确格式: yyyyMMdd|yyyyMMdd"
    try:
        from datetime import datetime
        start = datetime.strptime(parts[0], "%Y%m%d")
        end = datetime.strptime(parts[1], "%Y%m%d")
    except ValueError:
        return "日期范围格式错误，正确格式: yyyyMMdd|yyyyMMdd"
    if end < start:
        return "结束日期不能早于开始日期"
    if (end - start).days + 1 > 30:
        return "自定义日期范围最多可选30天"
    return None


@router.post("/item-list")
async def get_item_list(
    request: ItemListRequest,
    current_user: User = Depends(deps.require_permission("data-analysis")),
    db: AsyncSession = Depends(deps.get_db_session),
) -> ApiResponse:
    """
    获取商品数据列表

    按账号调用生意参谋商品明细接口，返回指定时间范围内每个商品的
    曝光/浏览/询单/支付等指标，支持分页。

    Args:
        request: 请求参数（账号ID、时间范围、分页）
        current_user: 当前登录用户
        db: 数据库会话

    Returns:
        ApiResponse: 包含商品数据列表
    """
    # 查询账号信息（带权限检查）
    owner_id, is_admin = resolve_owner_scope(current_user)
    query = select(XYAccount).where(XYAccount.id == request.account_id)
    if not is_admin:
        query = query.where(XYAccount.owner_id == owner_id)

    result = await db.execute(query)
    account = result.scalar_one_or_none()

    if not account:
        return ApiResponse(success=False, message="账号不存在或无权限访问", data=None)

    if not account.cookie:
        return ApiResponse(success=False, message="账号Cookie为空，请先登录", data=None)

    # 校验date_type参数
    valid_date_types = ["recent1d", "recent7d", "recent30d", "customDate"]
    if request.date_type not in valid_date_types:
        return ApiResponse(
            success=False,
            message=f"无效的时间范围类型，支持: {', '.join(valid_date_types)}",
            data=None,
        )

    # 自定义日期范围校验（格式 + 最多30天）
    date_range = request.date_range or ""
    if request.date_type == "customDate":
        if not date_range:
            return ApiResponse(
                success=False,
                message="自定义日期范围不能为空，格式: yyyyMMdd|yyyyMMdd",
                data=None,
            )
        error = _validate_custom_date_range(date_range)
        if error:
            return ApiResponse(success=False, message=error, data=None)

    # 调用服务获取数据
    api_result = await fetch_item_list(
        cookies_str=account.cookie,
        date_type=request.date_type,
        date_range=date_range,
        page=request.page,
        page_size=request.page_size,
    )

    if api_result.get("success"):
        return ApiResponse(
            success=True,
            message="获取成功",
            data=api_result.get("data"),
        )
    else:
        return ApiResponse(
            success=False,
            message=api_result.get("message", "获取数据失败"),
            data=None,
        )


class BrowseSummaryRequest(BaseModel):
    """流量分布请求"""
    account_id: int = Field(..., description="账号ID")
    date_type: str = Field("recent7d", description="时间范围类型: recent1d/recent7d/recent30d/customDate")
    date_range: Optional[str] = Field("", description="自定义日期范围（可选，格式: yyyyMMdd|yyyyMMdd）")


@router.post("/browse-summary")
async def get_browse_summary(
    request: BrowseSummaryRequest,
    current_user: User = Depends(deps.require_permission("data-analysis")),
    db: AsyncSession = Depends(deps.get_db_session),
) -> ApiResponse:
    """
    获取流量分布数据

    返回来源分布、商品分布、时间分布、地域分布数据。

    Args:
        request: 请求参数（账号ID、时间范围）
        current_user: 当前登录用户
        db: 数据库会话

    Returns:
        ApiResponse: 包含流量分布数据
    """
    # 查询账号信息（带权限检查）
    owner_id, is_admin = resolve_owner_scope(current_user)
    query = select(XYAccount).where(XYAccount.id == request.account_id)
    if not is_admin:
        query = query.where(XYAccount.owner_id == owner_id)

    result = await db.execute(query)
    account = result.scalar_one_or_none()

    if not account:
        return ApiResponse(success=False, message="账号不存在或无权限访问", data=None)

    if not account.cookie:
        return ApiResponse(success=False, message="账号Cookie为空，请先登录", data=None)

    # 校验date_type参数
    valid_date_types = ["recent1d", "recent7d", "recent30d", "customDate"]
    if request.date_type not in valid_date_types:
        return ApiResponse(
            success=False,
            message=f"无效的时间范围类型，支持: {', '.join(valid_date_types)}",
            data=None,
        )

    # 自定义日期范围校验
    if request.date_type == "customDate":
        if not request.date_range:
            return ApiResponse(
                success=False,
                message="自定义日期范围不能为空，格式: yyyyMMdd|yyyyMMdd",
                data=None,
            )
        parts = (request.date_range or "").split("|")
        if len(parts) != 2 or len(parts[0]) != 8 or len(parts[1]) != 8:
            return ApiResponse(
                success=False,
                message="日期范围格式错误，正确格式: yyyyMMdd|yyyyMMdd",
                data=None,
            )

    # 调用服务获取数据
    api_result = await fetch_browse_summary(
        cookies_str=account.cookie,
        date_type=request.date_type,
        date_range=request.date_range or "",
    )

    if api_result.get("success"):
        return ApiResponse(
            success=True,
            message="获取成功",
            data=api_result.get("data"),
        )
    else:
        return ApiResponse(
            success=False,
            message=api_result.get("message", "获取数据失败"),
            data=None,
        )


class ItemSummaryRequest(BaseModel):
    """商品数据总览请求"""
    account_id: int = Field(..., description="账号ID")
    date_type: str = Field("recent1d", description="时间范围类型: recent1d/recent7d/recent30d/customDate")
    date_range: Optional[str] = Field("", description="自定义日期范围（customDate时必填，格式: yyyyMMdd|yyyyMMdd）")


@router.post("/item-summary")
async def get_item_summary(
    request: ItemSummaryRequest,
    current_user: User = Depends(deps.require_permission("data-analysis")),
    db: AsyncSession = Depends(deps.get_db_session),
) -> ApiResponse:
    """
    获取商品数据总览

    按账号调用生意参谋商品总览接口，返回在线商品数/被浏览商品数/动销商品数
    等指标（含前日对比）。

    Args:
        request: 请求参数（账号ID、时间范围）
        current_user: 当前登录用户
        db: 数据库会话

    Returns:
        ApiResponse: 包含商品数据总览
    """
    # 查询账号信息（带权限检查）
    owner_id, is_admin = resolve_owner_scope(current_user)
    query = select(XYAccount).where(XYAccount.id == request.account_id)
    if not is_admin:
        query = query.where(XYAccount.owner_id == owner_id)

    result = await db.execute(query)
    account = result.scalar_one_or_none()

    if not account:
        return ApiResponse(success=False, message="账号不存在或无权限访问", data=None)

    if not account.cookie:
        return ApiResponse(success=False, message="账号Cookie为空，请先登录", data=None)

    # 校验date_type参数
    valid_date_types = ["recent1d", "recent7d", "recent30d", "customDate"]
    if request.date_type not in valid_date_types:
        return ApiResponse(
            success=False,
            message=f"无效的时间范围类型，支持: {', '.join(valid_date_types)}",
            data=None,
        )

    # 自定义日期范围校验（格式 + 最多30天）
    date_range = request.date_range or ""
    if request.date_type == "customDate":
        if not date_range:
            return ApiResponse(
                success=False,
                message="自定义日期范围不能为空，格式: yyyyMMdd|yyyyMMdd",
                data=None,
            )
        error = _validate_custom_date_range(date_range)
        if error:
            return ApiResponse(success=False, message=error, data=None)

    # 调用服务获取数据
    api_result = await fetch_item_summary(
        cookies_str=account.cookie,
        date_type=request.date_type,
        date_range=date_range,
    )

    if api_result.get("success"):
        return ApiResponse(
            success=True,
            message="获取成功",
            data=api_result.get("data"),
        )
    else:
        return ApiResponse(
            success=False,
            message=api_result.get("message", "获取数据失败"),
            data=None,
        )

class TradeDetailRequest(BaseModel):
    """交易数据请求"""
    account_id: int = Field(..., description="账号ID")
    date_type: str = Field("recent1d", description="时间范围类型: recent1d/recent7d/recent30d/customDate")
    date_range: Optional[str] = Field("", description="自定义日期范围（customDate时必填，格式: yyyyMMdd|yyyyMMdd）")


@router.post("/trade-detail")
async def get_trade_detail(
    request: TradeDetailRequest,
    current_user: User = Depends(deps.require_permission("data-analysis")),
    db: AsyncSession = Depends(deps.get_db_session),
) -> ApiResponse:
    """
    获取交易数据

    按账号调用生意参谋交易数据接口，返回询单人数/响应率与
    曝光-浏览-支付漏斗等指标（含前日对比）。
    """
    # 查询账号信息（带权限检查）
    owner_id, is_admin = resolve_owner_scope(current_user)
    query = select(XYAccount).where(XYAccount.id == request.account_id)
    if not is_admin:
        query = query.where(XYAccount.owner_id == owner_id)

    result = await db.execute(query)
    account = result.scalar_one_or_none()

    if not account:
        return ApiResponse(success=False, message="账号不存在或无权限访问", data=None)

    if not account.cookie:
        return ApiResponse(success=False, message="账号Cookie为空，请先登录", data=None)

    # 校验date_type参数
    valid_date_types = ["recent1d", "recent7d", "recent30d", "customDate"]
    if request.date_type not in valid_date_types:
        return ApiResponse(
            success=False,
            message=f"无效的时间范围类型，支持: {', '.join(valid_date_types)}",
            data=None,
        )

    # 自定义日期范围校验（格式 + 最多30天）
    date_range = request.date_range or ""
    if request.date_type == "customDate":
        if not date_range:
            return ApiResponse(
                success=False,
                message="自定义日期范围不能为空，格式: yyyyMMdd|yyyyMMdd",
                data=None,
            )
        error = _validate_custom_date_range(date_range)
        if error:
            return ApiResponse(success=False, message=error, data=None)

    # 调用服务获取数据
    api_result = await fetch_trade_detail(
        cookies_str=account.cookie,
        date_type=request.date_type,
        date_range=date_range,
    )

    if api_result.get("success"):
        return ApiResponse(
            success=True,
            message="获取成功",
            data=api_result.get("data"),
        )
    else:
        return ApiResponse(
            success=False,
            message=api_result.get("message", "获取数据失败"),
            data=None,
        )

class RepurchaseSummaryRequest(BaseModel):
    """复购情况请求"""
    account_id: int = Field(..., description="账号ID")
    date_type: str = Field("recent7d", description="时间范围类型: recent1d/recent7d/recent30d/customDate")
    date_range: Optional[str] = Field("", description="自定义日期范围（customDate时必填，格式: yyyyMMdd|yyyyMMdd）")


@router.post("/repurchase-summary")
async def get_repurchase_summary(
    request: RepurchaseSummaryRequest,
    current_user: User = Depends(deps.require_permission("data-analysis")),
    db: AsyncSession = Depends(deps.get_db_session),
) -> ApiResponse:
    """
    获取复购情况

    按账号调用生意参谋复购数据接口，返回复购率/复购订单数/复购人数
    等指标（含前N日对比）。
    """
    # 查询账号信息（带权限检查）
    owner_id, is_admin = resolve_owner_scope(current_user)
    query = select(XYAccount).where(XYAccount.id == request.account_id)
    if not is_admin:
        query = query.where(XYAccount.owner_id == owner_id)

    result = await db.execute(query)
    account = result.scalar_one_or_none()

    if not account:
        return ApiResponse(success=False, message="账号不存在或无权限访问", data=None)

    if not account.cookie:
        return ApiResponse(success=False, message="账号Cookie为空，请先登录", data=None)

    # 校验date_type参数
    valid_date_types = ["recent1d", "recent7d", "recent30d", "customDate"]
    if request.date_type not in valid_date_types:
        return ApiResponse(
            success=False,
            message=f"无效的时间范围类型，支持: {', '.join(valid_date_types)}",
            data=None,
        )

    # 自定义日期范围校验（格式 + 最多30天）
    date_range = request.date_range or ""
    if request.date_type == "customDate":
        if not date_range:
            return ApiResponse(
                success=False,
                message="自定义日期范围不能为空，格式: yyyyMMdd|yyyyMMdd",
                data=None,
            )
        error = _validate_custom_date_range(date_range)
        if error:
            return ApiResponse(success=False, message=error, data=None)

    # 调用服务获取数据
    api_result = await fetch_repurchase_summary(
        cookies_str=account.cookie,
        date_type=request.date_type,
        date_range=date_range,
    )

    if api_result.get("success"):
        return ApiResponse(
            success=True,
            message="获取成功",
            data=api_result.get("data"),
        )
    else:
        return ApiResponse(
            success=False,
            message=api_result.get("message", "获取数据失败"),
            data=None,
        )
