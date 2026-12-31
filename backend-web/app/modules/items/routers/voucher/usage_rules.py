"""团购券配置使用规则管理路由。

功能：
1. 按 config_id 查询使用规则（一个配置一条，config_id 唯一）
2. upsert（存在则更新，不存在则创建）
3. 标记确认（置 confirmed_at 为当前时间）

写入侧校验：config_id 必须归属当前用户。
"""
from __future__ import annotations

import logging
from datetime import datetime
from typing import Optional

from fastapi import APIRouter, Depends, Query
from pydantic import BaseModel, Field, field_validator
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.api import deps
from app.modules.items.routers.voucher._shared import _get_owned_config
from common.models.user import User
from common.models.xy_voucher_usage_rule import VoucherUsageRule
from common.schemas.common import ApiResponse
from common.utils.temporal.time_utils import get_beijing_now_naive

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/voucher/usage-rules", tags=["团购券使用规则"])

# 可用日期允许的星期值（与模型注释一致）；也允许自由文本说明
WEEKDAY_VALUES = {"周一", "周二", "周三", "周四", "周五", "周六", "周日"}


class UsageRuleUpsertRequest(BaseModel):
    """使用规则 upsert 请求体（config_id 唯一）"""

    config_id: int = Field(ge=1, description="团购券配置ID")
    validity_start: Optional[str] = Field(default=None, description="有效期开始 ISO 时间")
    validity_end: Optional[str] = Field(default=None, description="有效期结束 ISO 时间")
    available_days: list[str] = Field(
        default_factory=list, max_length=20, description="可用日期（星期值或说明文本，最多 20 项）"
    )
    time_slots: list[str] = Field(
        default_factory=list, max_length=20, description="可用时段（如 11:00-14:00，最多 20 项）"
    )
    holiday_limit: Optional[str] = Field(default=None, max_length=2000, description="节假日使用限制说明")
    need_booking: bool = Field(default=False, description="是否需要提前预约")
    room_limit: Optional[str] = Field(default=None, max_length=2000, description="房间/包间限制说明")
    stacking: Optional[str] = Field(default=None, max_length=2000, description="叠加使用规则说明")
    redeem_method: Optional[str] = Field(default=None, max_length=2000, description="核销方式说明")
    refund_policy: Optional[str] = Field(default=None, max_length=2000, description="退款政策说明")
    source: Optional[str] = Field(default=None, max_length=120, description="数据来源说明")

    @field_validator("validity_start", "validity_end")
    @classmethod
    def parse_datetime(cls, value: Optional[str]) -> Optional[datetime]:
        """前端传 ISO 字符串（YYYY-MM-DDTHH:mm 或带秒），解析为 datetime"""
        if value is None or str(value).strip() == "":
            return None
        text = str(value).strip().replace(" ", "T")
        for fmt in ("%Y-%m-%dT%H:%M:%S", "%Y-%m-%dT%H:%M"):
            try:
                return datetime.strptime(text, fmt)
            except ValueError:
                continue
        raise ValueError("时间格式不正确，应为 YYYY-MM-DDTHH:mm[:ss]")

    @field_validator("available_days", "time_slots")
    @classmethod
    def clean_str_list(cls, value: list[str]) -> list[str]:
        cleaned: list[str] = []
        for item in value:
            text = item.strip()
            if text and text not in cleaned:
                if len(text) > 100:
                    raise ValueError("单项长度不能超过 100 字符")
                cleaned.append(text)
        return cleaned

    @field_validator("holiday_limit", "room_limit", "stacking", "redeem_method", "refund_policy", "source")
    @classmethod
    def strip_optional(cls, value: Optional[str]) -> Optional[str]:
        if value is None:
            return None
        text = value.strip()
        return text or None


# 使用规则内容字段：任一字段发生实际变化时需重置 confirmed_at（重新要求商家确认）
_RULE_CONTENT_FIELDS = (
    "validity_start",
    "validity_end",
    "available_days",
    "time_slots",
    "holiday_limit",
    "need_booking",
    "room_limit",
    "stacking",
    "redeem_method",
    "refund_policy",
    "source",
)
_RULE_LIST_FIELDS = frozenset({"available_days", "time_slots"})
_RULE_TEXT_FIELDS = frozenset(
    {"holiday_limit", "room_limit", "stacking", "redeem_method", "refund_policy", "source"}
)


def _normalize_rule_content(values: dict) -> dict:
    """把规则内容字段归一化为可比较快照（None/空列表、空白文本按语义等价处理）"""
    snapshot: dict = {}
    for field in _RULE_CONTENT_FIELDS:
        value = values.get(field)
        if field in _RULE_LIST_FIELDS:
            snapshot[field] = list(value) if isinstance(value, list) else []
        elif field in _RULE_TEXT_FIELDS:
            if isinstance(value, str):
                value = value.strip() or None
            snapshot[field] = value
        elif field == "need_booking":
            snapshot[field] = bool(value)
        else:
            snapshot[field] = value
    return snapshot


def _rule_content_changed(rule: VoucherUsageRule, req: "UsageRuleUpsertRequest") -> bool:
    """判断本次 upsert 是否实际修改了规则内容字段"""
    current = _normalize_rule_content(
        {field: getattr(rule, field) for field in _RULE_CONTENT_FIELDS}
    )
    incoming = _normalize_rule_content(
        {field: getattr(req, field) for field in _RULE_CONTENT_FIELDS}
    )
    return current != incoming


def _rule_data(rule: VoucherUsageRule) -> dict:
    """规则 ORM 对象转响应字典"""
    return {
        "id": rule.id,
        "config_id": rule.config_id,
        "validity_start": rule.validity_start.isoformat() if rule.validity_start else None,
        "validity_end": rule.validity_end.isoformat() if rule.validity_end else None,
        "available_days": rule.available_days or [],
        "time_slots": rule.time_slots or [],
        "holiday_limit": rule.holiday_limit,
        "need_booking": bool(rule.need_booking),
        "room_limit": rule.room_limit,
        "stacking": rule.stacking,
        "redeem_method": rule.redeem_method,
        "refund_policy": rule.refund_policy,
        "source": rule.source,
        "confirmed_at": rule.confirmed_at.isoformat() if rule.confirmed_at else None,
        "created_at": rule.created_at.isoformat() if rule.created_at else None,
        "updated_at": rule.updated_at.isoformat() if rule.updated_at else None,
    }


@router.get("")
async def get_usage_rule(
    config_id: int = Query(..., ge=1, description="团购券配置ID"),
    current_user: User = Depends(deps.require_permission("items", op="auto")),
    session: AsyncSession = Depends(deps.get_db_session),
) -> ApiResponse:
    """按配置查询使用规则（一个配置一条；未配置时返回 None 数据）"""
    if await _get_owned_config(session, current_user, config_id) is None:
        return ApiResponse(success=False, message="团购券配置不存在或无权访问")
    result = await session.execute(
        select(VoucherUsageRule).where(VoucherUsageRule.config_id == config_id).limit(1)
    )
    rule = result.scalar_one_or_none()
    return ApiResponse(success=True, message="查询成功", data=_rule_data(rule) if rule else None)


@router.post("")
async def upsert_usage_rule(
    req: UsageRuleUpsertRequest,
    current_user: User = Depends(deps.require_permission("items", op="auto")),
    session: AsyncSession = Depends(deps.get_db_session),
) -> ApiResponse:
    """保存使用规则（config_id 唯一，存在则更新，不存在则创建）"""
    if await _get_owned_config(session, current_user, req.config_id) is None:
        return ApiResponse(success=False, message="团购券配置不存在或无权操作")
    if req.validity_start and req.validity_end and req.validity_start > req.validity_end:
        return ApiResponse(success=False, message="有效期开始时间不能晚于结束时间")

    result = await session.execute(
        select(VoucherUsageRule).where(VoucherUsageRule.config_id == req.config_id).limit(1)
    )
    rule = result.scalar_one_or_none()
    if rule is None:
        rule = VoucherUsageRule(config_id=req.config_id)
        session.add(rule)
    elif _rule_content_changed(rule, req):
        # 内容发生实际变化：原有确认失效，需重新通过确认接口标记
        rule.confirmed_at = None

    rule.validity_start = req.validity_start
    rule.validity_end = req.validity_end
    rule.available_days = req.available_days
    rule.time_slots = req.time_slots
    rule.holiday_limit = req.holiday_limit
    rule.need_booking = req.need_booking
    rule.room_limit = req.room_limit
    rule.stacking = req.stacking
    rule.redeem_method = req.redeem_method
    rule.refund_policy = req.refund_policy
    rule.source = req.source
    await session.commit()
    await session.refresh(rule)
    return ApiResponse(success=True, message="使用规则已保存", data=_rule_data(rule))


@router.post("/{config_id}/confirm")
async def confirm_usage_rule(
    config_id: int,
    current_user: User = Depends(deps.require_permission("items", op="auto")),
    session: AsyncSession = Depends(deps.get_db_session),
) -> ApiResponse:
    """标记规则已确认（confirmed_at 置为当前时间；仅已存在规则可确认）"""
    if await _get_owned_config(session, current_user, config_id) is None:
        return ApiResponse(success=False, message="团购券配置不存在或无权操作")
    result = await session.execute(
        select(VoucherUsageRule).where(VoucherUsageRule.config_id == config_id).limit(1)
    )
    rule = result.scalar_one_or_none()
    if rule is None:
        return ApiResponse(success=False, message="该配置尚未配置使用规则，请先保存")
    # 与项目口径一致：数据库 DateTime 为 naive，统一按北京时间取当前时间
    rule.confirmed_at = get_beijing_now_naive()
    await session.commit()
    await session.refresh(rule)
    return ApiResponse(success=True, message="使用规则已标记确认", data=_rule_data(rule))
