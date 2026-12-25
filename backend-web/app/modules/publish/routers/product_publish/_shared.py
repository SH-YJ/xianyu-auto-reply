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



def _auto_relist_error(message: str) -> ApiResponse:
    """构造自动续售接口统一业务错误响应。"""
    return ApiResponse(success=False, code=AUTO_RELIST_ERROR_CODE, message=message, data=None)


def _is_admin(user: User) -> bool:
    """判断用户是否为管理员"""
    return user.is_admin

# ==================== Pydantic 请求 / 响应模型 ====================

class PlatformAttributeRequest(BaseModel):
    """闲鱼平台属性标签，来源于抓包中的 itemLabelExtList。"""
    property_id: Optional[str] = Field(None, max_length=64)
    property_name: Optional[str] = Field(None, max_length=100)
    value_id: Optional[str] = Field(None, max_length=64)
    value_name: Optional[str] = Field(None, max_length=200)
    text: Optional[str] = Field(None, max_length=200)
    properties: Optional[str] = Field(None, max_length=500)


class PlatformCategoryPathItemRequest(BaseModel):
    """平台分类路径中的一级分类。"""
    id: str = Field(..., min_length=1, max_length=64)
    name: str = Field(..., min_length=1, max_length=100)


class VideoMaterialRequest(BaseModel):
    """视频素材元数据，不保存抓包中的临时上传授权。"""
    url: str = Field(..., min_length=1, max_length=2000)
    path: Optional[str] = Field(None, max_length=1000)
    name: Optional[str] = Field(None, max_length=255)
    size: Optional[int] = Field(None, ge=0, le=200 * 1024 * 1024)
    file_id: Optional[str] = Field(None, max_length=128)
    width: Optional[int] = Field(None, ge=1, le=10000)
    height: Optional[int] = Field(None, ge=1, le=10000)
    duration_ms: Optional[int] = Field(None, ge=1, le=86400000)


class SpecificationValueRequest(BaseModel):
    """单个商品规格值。"""

    name: str = Field(..., min_length=1, max_length=100)
    image: Optional[str] = Field(None, max_length=2000)


class ProductSpecificationRequest(BaseModel):
    """商品规格类型及其可选值。"""

    name: str = Field(..., min_length=1, max_length=100)
    values: List[SpecificationValueRequest] = Field(default_factory=list, max_length=50)
    support_image: bool = False


class PublishSkuRowRequest(BaseModel):
    """规格组合对应的固定价格、随机价格区间和库存。"""

    specs: Dict[str, str] = Field(default_factory=dict, max_length=4)
    price: float = Field(..., gt=0)
    price_min: Optional[float] = Field(None, gt=0)
    price_max: Optional[float] = Field(None, gt=0)
    stock: int = Field(0, ge=0, le=999999)

class MaterialCreateRequest(BaseModel):
    """创建素材请求"""
    title: str = Field(..., min_length=1, max_length=200, description="商品标题")
    description: str = Field(..., min_length=1, max_length=1500, description="商品描述")
    price: Optional[float] = Field(None, gt=0, description="固定价格或兼容价格")
    price_mode: str = Field("fixed", pattern="^(fixed|random)$", description="价格模式")
    price_min: Optional[float] = Field(None, gt=0, description="随机价格最小值")
    price_max: Optional[float] = Field(None, gt=0, description="随机价格最大值")
    original_price: Optional[float] = Field(None, description="原价（划线价）")
    category: Optional[str] = Field(None, max_length=100, description="商品分类")
    platform_category_id: Optional[str] = Field(None, max_length=64, description="平台末级分类ID（catId）")
    platform_category_name: Optional[str] = Field(None, max_length=100, description="平台末级分类名称（catName）")
    platform_channel_category_id: Optional[str] = Field(None, max_length=64, description="平台频道分类ID（channelCatId）")
    platform_channel_category_name: Optional[str] = Field(None, max_length=100, description="平台频道分类名称（channelCatName）")
    platform_leaf_id: Optional[str] = Field(None, max_length=64, description="平台叶子分类ID（leafId）")
    platform_tb_category_id: Optional[str] = Field(None, max_length=64, description="淘宝分类ID（tbCatId）")
    platform_category_path: List[PlatformCategoryPathItemRequest] = Field(default_factory=list)
    platform_attributes: List[PlatformAttributeRequest] = Field(default_factory=list, max_length=30)
    category_source: str = Field("manual", pattern="^(manual|recommendation)$")
    category_confidence: Optional[float] = Field(None, ge=0, le=1)
    images: List[str] = Field(..., min_length=1, max_length=9, description="图片URL列表（至少1张，最多9张）")
    videos: List[VideoMaterialRequest] = Field(default_factory=list, max_length=3)
    specifications: List[ProductSpecificationRequest] = Field(default_factory=list, max_length=2)
    sku_rows: List[PublishSkuRowRequest] = Field(default_factory=list, max_length=200)
    quantity: int = Field(1, ge=1, le=999999, description="发布数量")
    delivery_method: str = Field("express", pattern="^(express|pickup)$", description="发货方式：express/pickup")
    shipping_method: str = Field("free", pattern="^(free|distance|fixed|template|none)$")
    support_pickup: bool = False
    postage: float = Field(0, ge=0, le=1000, description="邮费，0表示包邮")
    address: Optional[str] = Field(None, max_length=200, description="宝贝所在地")
    address_expected_text: Optional[str] = Field(None, max_length=200)
    brand: Optional[str] = Field(None, max_length=100, description="品牌")
    condition: str = Field("全新", description="成色")
    remark: Optional[str] = Field(None, max_length=500, description="备注（内部使用）")

    @model_validator(mode="after")
    def normalize_delivery_method(self) -> "MaterialCreateRequest":
        """以 shipping_method 为发布载荷事实来源，统一兼容字段。"""
        self.delivery_method = "pickup" if self.shipping_method == "none" else "express"
        return self


class MaterialUpdateRequest(BaseModel):
    """更新素材请求（所有字段均可选）"""
    title: Optional[str] = Field(None, max_length=200)
    description: Optional[str] = Field(None, max_length=1500)
    price: Optional[float] = Field(None, gt=0)
    price_mode: Optional[str] = Field(None, pattern="^(fixed|random)$")
    price_min: Optional[float] = Field(None, gt=0)
    price_max: Optional[float] = Field(None, gt=0)
    original_price: Optional[float] = None
    category: Optional[str] = Field(None, max_length=100)
    platform_category_id: Optional[str] = Field(None, max_length=64)
    platform_category_name: Optional[str] = Field(None, max_length=100)
    platform_channel_category_id: Optional[str] = Field(None, max_length=64)
    platform_channel_category_name: Optional[str] = Field(None, max_length=100)
    platform_leaf_id: Optional[str] = Field(None, max_length=64)
    platform_tb_category_id: Optional[str] = Field(None, max_length=64)
    platform_category_path: Optional[List[PlatformCategoryPathItemRequest]] = Field(None)
    platform_attributes: Optional[List[PlatformAttributeRequest]] = Field(None, max_length=30)
    category_source: Optional[str] = Field(None, pattern="^(manual|recommendation)$")
    category_confidence: Optional[float] = Field(None, ge=0, le=1)
    images: Optional[List[str]] = Field(None, min_length=1, max_length=9)
    videos: Optional[List[VideoMaterialRequest]] = Field(None, max_length=3)
    specifications: Optional[List[ProductSpecificationRequest]] = Field(None, max_length=2)
    sku_rows: Optional[List[PublishSkuRowRequest]] = Field(None, max_length=200)
    quantity: Optional[int] = Field(None, ge=1, le=999999)
    delivery_method: Optional[str] = Field(None, pattern="^(express|pickup)$")
    shipping_method: Optional[str] = Field(None, pattern="^(free|distance|fixed|template|none)$")
    support_pickup: Optional[bool] = None
    postage: Optional[float] = Field(None, ge=0, le=1000)
    address: Optional[str] = Field(None, max_length=200)
    address_expected_text: Optional[str] = Field(None, max_length=200)
    brand: Optional[str] = Field(None, max_length=100)
    condition: Optional[str] = Field(None, max_length=20)
    remark: Optional[str] = Field(None, max_length=500)

    @model_validator(mode="after")
    def normalize_delivery_method(self) -> "MaterialUpdateRequest":
        """保持兼容字段与实际运费方式一致。"""
        if self.shipping_method is not None:
            self.delivery_method = "pickup" if self.shipping_method == "none" else "express"
        return self


class PublishSingleRequest(BaseModel):
    """单品发布请求"""
    account_id: str = Field(..., description="闲鱼账号ID（cookie_id）")
    title: str = Field(..., min_length=1, max_length=200)
    description: str = Field(..., min_length=1, max_length=1500)
    price: float = Field(..., gt=0)
    original_price: Optional[float] = None
    category: Optional[str] = Field(None, description="商品分类")
    images: List[str] = Field(..., min_length=1, description="图片本地路径列表（至少1张）")
    platform_category_id: Optional[str] = Field(None, max_length=64)
    platform_category_name: Optional[str] = Field(None, max_length=100)
    platform_channel_category_id: Optional[str] = Field(None, max_length=64)
    platform_channel_category_name: Optional[str] = Field(None, max_length=100)
    platform_leaf_id: Optional[str] = Field(None, max_length=64)
    platform_tb_category_id: Optional[str] = Field(None, max_length=64)
    platform_category_path: List[PlatformCategoryPathItemRequest] = Field(default_factory=list)
    platform_attributes: List[PlatformAttributeRequest] = Field(default_factory=list, max_length=30)
    category_source: str = Field("manual", pattern="^(manual|recommendation)$")
    category_confidence: Optional[float] = Field(None, ge=0, le=1)
    videos: List[VideoMaterialRequest] = Field(default_factory=list, max_length=3)
    quantity: int = Field(1, ge=1, le=999999)
    stock: Optional[int] = Field(None, ge=0, le=999999)
    specifications: List[ProductSpecificationRequest] = Field(default_factory=list, max_length=2)
    sku_rows: List[PublishSkuRowRequest] = Field(default_factory=list, max_length=200)
    address: Optional[str] = None
    address_expected_text: Optional[str] = Field(None, max_length=200)
    delivery_method: str = Field("express", pattern="^(express|pickup)$", description="发货方式：express/pickup")
    shipping_method: str = Field("free", pattern="^(free|distance|fixed|template|none)$")
    support_pickup: bool = False
    postage: float = Field(0, ge=0, le=1000, description="邮费，0表示包邮")
    brand: Optional[str] = Field(None, description="品牌")
    condition: str = Field("全新", description="成色")
    # 以下两项仅写入本地商品库，不参与闲鱼发布载荷
    cost_price: Optional[float] = Field(None, ge=0, le=99999999, description="成本价（元），用于利润计算")
    is_rebate_link: Optional[bool] = Field(None, description="是否返利链接商品")
    # 服务承诺开关（serviceCode -> enable），来自动态服务卡片；不传时按平台 defaultEnable
    user_rights: Optional[Dict[str, bool]] = Field(None, max_length=30)

    @model_validator(mode="after")
    def normalize_delivery_method(self) -> "PublishSingleRequest":
        """以 shipping_method 为发布载荷事实来源，统一兼容字段。"""
        self.delivery_method = "pickup" if self.shipping_method == "none" else "express"
        return self


class ServiceCardsQueryRequest(BaseModel):
    """查询发布页动态服务承诺开关请求"""
    account_id: Optional[str] = Field(None, description="闲鱼账号ID（cookie_id），不传则轮换当前用户账号")
    title: str = Field("", max_length=200)
    description: str = Field("", max_length=5000)
    platform_category_id: Optional[str] = Field(None, max_length=64)
    platform_category_name: Optional[str] = Field(None, max_length=100)
    platform_channel_category_id: Optional[str] = Field(None, max_length=64)
    platform_tb_category_id: Optional[str] = Field(None, max_length=64)
    user_rights: Optional[Dict[str, bool]] = Field(None, max_length=30)


class BatchPublishRequest(BaseModel):
    """批量发布请求"""
    account_ids: List[str] = Field(..., min_length=1, description="账号ID列表")
    material_ids: List[int] = Field(..., min_length=1, description="素材ID列表")


class AutoRelistRuleRequest(BaseModel):
    """自动续售配置请求。关闭时资源字段允许为空。"""
    account_id: Optional[str] = Field(None, max_length=80)
    current_item_id: Optional[str] = Field(None, max_length=64)
    card_id: Optional[int] = Field(None, ge=1)
    enabled: bool = False
    delay_seconds: int = Field(60, ge=1)
    expected_version: Optional[int] = Field(None, ge=0)


class AutoRelistReconcileRequest(BaseModel):
    """人工对账请求，可确认已发布或确认平台未发布。"""

    outcome: Literal["published", "not_published"] = "published"
    new_item_id: Optional[str] = Field(None, min_length=1, max_length=64)


class CategoryRecommendRequest(BaseModel):
    """根据商品标题和描述请求平台分类推荐。"""

    title: str = Field("", max_length=200)
    description: str = Field("", max_length=1500)
    account_id: Optional[str] = Field(None, max_length=80, description="可选，指定用于请求的闲鱼账号")
    current_card_list: List[Dict[str, Any]] = Field(
        default_factory=list,
        description="分类切换时沿用上一次推荐接口返回的完整属性卡",
    )
    selected_list: List[Dict[str, Any]] = Field(
        default_factory=list,
        description="当前已选分类的属性标签列表",
    )
    cat_id: str = Field("", max_length=80, description="当前已选闲鱼末级分类ID")
    cat_name: str = Field("", max_length=200, description="当前已选分类名称")
    channel_cat_id: str = Field("", max_length=80, description="当前已选频道分类ID")


