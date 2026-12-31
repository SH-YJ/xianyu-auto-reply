"""团购券 FAQ 管理路由。

功能：
1. CRUD + 分页列表（intent_code/review_status/item_id/enabled/keyword 过滤）
2. FAQ 选项列表（商品 AI 设置弹窗多选绑定用）
3. 审核接口（approve/reject，支持批量）
4. enable/disable 切换

归属语义：
- FAQ 为共享知识库：xy_faq.owner_id 为空表示通用 FAQ（所有用户可见，仅管理员可管理）；
  非空表示该用户创建的 FAQ（普通用户仅可管理自己的 FAQ）。
- 普通用户可见「通用 FAQ + 自己创建的 FAQ」；管理员可见全部。
- 普通用户自有 FAQ 一旦被管理员跨归属绑定到其他用户的商品（xy_faq_items 存在
  owner_id != 当前用户 的关联），普通所有者不得再编辑/删除/启停/审核该 FAQ，
  以免单方面影响其他用户商品的 AI 回复，需联系管理员处理；仅绑定自己商品或未绑定的
  FAQ 仍可正常自审与管理。管理员不受此限制。
- FAQ 与商品为多对多关联（xy_faq_items），列表/详情返回关联商品数与部分商品ID。
- 绑定关系由商品「AI设置」接口维护，普通用户只能绑定通用 FAQ 或自己的 FAQ。
"""
from __future__ import annotations

import logging
from typing import Optional

from fastapi import APIRouter, Depends, Query
from pydantic import BaseModel, Field, field_validator
from sqlalchemy import delete, func, or_, select, true
from sqlalchemy.ext.asyncio import AsyncSession

from app.api import deps
from app.modules.items.routers.voucher._shared import ensure_item_owned, escape_like as _escape_like
from common.models.user import User
from common.models.xy_faq import VoucherFaq
from common.models.xy_faq_item import VoucherFaqItem
from common.schemas.common import ApiResponse
from common.utils.crypto.auth_scope import resolve_owner_scope

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/voucher/faqs", tags=["团购券FAQ"])

REVIEW_STATUSES = {"pending", "approved", "rejected"}

# 意图分类码白名单（与 AI 引擎/模型注释对齐；新增意图码需同步此处）
FAQ_INTENT_CODES: frozenset[str] = frozenset(
    {
        "STORE_QUERY",        # 门店查询
        "PRICE_QUERY",        # 价格查询
        "PACKAGE_QUERY",      # 套餐咨询
        "USAGE_RULE_QUERY",   # 使用规则
        "BOOKING_QUERY",      # 预约问题
        "REFUND_QUERY",       # 退款问题
        "VALIDITY_QUERY",     # 有效期问题
        "STACKING_QUERY",     # 叠加使用
        "REDEEM_QUERY",       # 核销方式
        "OTHER_QUERY",        # 其他
    }
)
# Pydantic pattern 用（10 个意图码任意一个）
_INTENT_PATTERN = "|".join(sorted(FAQ_INTENT_CODES))

# 批量审核单次上限（schema ids max_length 与此一致）
FAQ_REVIEW_MAX_IDS = 200

# 列表响应中每个 FAQ 最多返回的关联商品ID数量（item_count 为完整去重数量）
_FAQ_ITEM_IDS_PREVIEW_LIMIT = 50
# MySQL BIGINT 有符号上界（ID 入参校验用）
_MAX_BIGINT_ID = 2**63 - 1
# 普通所有者对「已被跨归属绑定」FAQ 的写操作拒绝文案
_FAQ_CROSS_OWNER_MESSAGE = "该 FAQ 正被其他用户商品使用，请联系管理员处理"


class FaqUpsertRequest(BaseModel):
    """FAQ 新增/更新请求体"""

    intent_code: str = Field(
        min_length=1,
        max_length=64,
        pattern=f"^({_INTENT_PATTERN})$",
        description="意图分类码（白名单枚举）",
    )
    canonical_question: str = Field(min_length=1, max_length=20000, description="标准问题")
    variants: list[str] = Field(
        default_factory=list, max_length=50, description="问题变体列表（用于匹配，最多 50 条）"
    )
    answer_template: str = Field(min_length=1, max_length=20000, description="答案模板")
    required_data: Optional[str] = Field(default=None, max_length=500, description="回答所需数据说明")
    is_general: Optional[bool] = Field(
        default=None, description="是否设为通用 FAQ（仅管理员可设置，true=所有用户可用）"
    )

    @field_validator("intent_code")
    @classmethod
    def clean_intent_code(cls, value: str) -> str:
        text = value.strip()
        if not text:
            raise ValueError("意图分类码不能为空白")
        if text not in FAQ_INTENT_CODES:
            raise ValueError(f"不支持的意图分类码，可选值：{', '.join(sorted(FAQ_INTENT_CODES))}")
        return text

    @field_validator("canonical_question", "answer_template")
    @classmethod
    def strip_required(cls, value: str) -> str:
        text = value.strip()
        if not text:
            raise ValueError("不能为空白")
        if len(text) > 20000:
            raise ValueError("内容长度不能超过 20000 字符")
        return text

    @field_validator("variants")
    @classmethod
    def clean_variants(cls, value: list[str]) -> list[str]:
        cleaned: list[str] = []
        for item in value:
            text = item.strip()
            if text and text not in cleaned:
                if len(text) > 1000:
                    raise ValueError("单个变体长度不能超过 1000 字符")
                cleaned.append(text)
        return cleaned

    @field_validator("required_data")
    @classmethod
    def strip_optional(cls, value: Optional[str]) -> Optional[str]:
        if value is None:
            return None
        text = value.strip()
        return text or None


class FaqReviewRequest(BaseModel):
    """FAQ 审核请求（支持批量，单次最多 200 条）"""

    ids: list[int] = Field(min_length=1, max_length=FAQ_REVIEW_MAX_IDS, description="FAQ ID 列表（≤200）")
    action: str = Field(pattern="^(approve|reject)$", description="审核动作：approve-通过，reject-驳回")

    @field_validator("ids")
    @classmethod
    def validate_ids(cls, value: list[int]) -> list[int]:
        for faq_id in value:
            if isinstance(faq_id, bool) or not isinstance(faq_id, int) or faq_id <= 0:
                raise ValueError("FAQ ID 必须为正整数")
            if faq_id > _MAX_BIGINT_ID:
                raise ValueError("FAQ ID 超出允许范围")
        return value


class FaqEnableRequest(BaseModel):
    """FAQ 启用/停用请求"""

    enabled: bool = Field(description="是否启用")


def _faq_data(
    faq: VoucherFaq,
    item_ids: Optional[list[str]] = None,
    item_count: Optional[int] = None,
) -> dict:
    """FAQ ORM 对象转响应字典（item_ids/item_count 由调用方按关联关系填充）"""
    return {
        "id": faq.id,
        "owner_id": faq.owner_id,
        "is_general": faq.owner_id is None,
        "intent_code": faq.intent_code,
        "canonical_question": faq.canonical_question,
        "variants": faq.variants or [],
        "answer_template": faq.answer_template,
        "required_data": faq.required_data,
        "review_status": faq.review_status,
        "source_message_ids": faq.source_message_ids or [],
        "enabled": bool(faq.enabled),
        "item_ids": item_ids or [],
        "item_count": int(item_count or 0),
        "created_at": faq.created_at.isoformat() if faq.created_at else None,
        "updated_at": faq.updated_at.isoformat() if faq.updated_at else None,
    }


async def _load_faq_item_summary(
    session: AsyncSession,
    faq_ids: list[int],
    *,
    owner_id: Optional[int] = None,
) -> dict[int, tuple[list[str], int]]:
    """批量查询 FAQ 关联商品信息，返回 {faq_id: (item_ids 前 50 个, 去重商品数)}。

    owner_id 非空时只统计该 owner 下的关联（普通用户仅看自己商品上的绑定），
    None 表示不限制（管理员查看全部关联）。
    """
    summary: dict[int, tuple[list[str], int]] = {}
    if not faq_ids:
        return summary
    conditions = [VoucherFaqItem.faq_id.in_(faq_ids)]
    if owner_id is not None:
        conditions.append(VoucherFaqItem.owner_id == owner_id)
    rows = (
        await session.execute(
            select(VoucherFaqItem.faq_id, VoucherFaqItem.item_id)
            .where(*conditions)
            .order_by(VoucherFaqItem.faq_id.asc(), VoucherFaqItem.item_id.asc(), VoucherFaqItem.id.asc())
        )
    ).all()

    grouped: dict[int, list[str]] = {}
    seen: dict[int, set[str]] = {}
    for raw_faq_id, raw_item_id in rows:
        if raw_faq_id is None or raw_item_id is None:
            continue
        faq_id = int(raw_faq_id)
        item_id_text = str(raw_item_id)
        item_seen = seen.setdefault(faq_id, set())
        if item_id_text in item_seen:
            continue
        item_seen.add(item_id_text)
        grouped.setdefault(faq_id, []).append(item_id_text)

    for faq_id, item_ids in grouped.items():
        summary[faq_id] = (item_ids[:_FAQ_ITEM_IDS_PREVIEW_LIMIT], len(item_ids))
    return summary


def _faq_data_with_summary(
    faq: VoucherFaq,
    summary: dict[int, tuple[list[str], int]],
) -> dict:
    """按批量查询结果填充单条 FAQ 响应"""
    item_ids, item_count = summary.get(int(faq.id), ([], 0))
    return _faq_data(faq, item_ids=item_ids, item_count=item_count)


async def _load_single_faq_data(
    session: AsyncSession,
    faq: VoucherFaq,
    *,
    owner_id: Optional[int] = None,
) -> dict:
    """查询单条 FAQ 关联商品信息并转换为响应"""
    summary = await _load_faq_item_summary(session, [faq.id], owner_id=owner_id)
    return _faq_data_with_summary(faq, summary)


def _faq_visibility_condition(current_user: User):
    """FAQ 数据可见范围条件：管理员全量；普通用户仅通用 FAQ + 自己创建的 FAQ"""
    _, is_admin = resolve_owner_scope(current_user)
    if is_admin:
        return true()
    return or_(
        VoucherFaq.owner_id.is_(None),
        VoucherFaq.owner_id == current_user.id,
    )


async def _get_faq_scoped(
    session: AsyncSession, current_user: User, faq_id: int
) -> Optional[VoucherFaq]:
    """按作用域取单条 FAQ。

    - 超管：全部可见可管理
    - 普通用户：仅可管理自己创建的 FAQ（owner_id == 当前用户）；通用 FAQ 仅超管可管理
    """
    result = await session.execute(select(VoucherFaq).where(VoucherFaq.id == faq_id).limit(1))
    faq = result.scalar_one_or_none()
    if faq is None:
        return None
    _, is_admin = resolve_owner_scope(current_user)
    if is_admin:
        return faq
    if faq.owner_id is None or int(faq.owner_id) != int(current_user.id):
        return None
    return faq


async def _load_cross_owner_referenced_faq_ids(
    session: AsyncSession, faq_ids: list[int], current_user_id: int
) -> set[int]:
    """批量查询被跨归属引用的 FAQ ID 集合。

    xy_faq_items.owner_id 为绑定商品所属用户；当关联 owner_id != 当前普通用户时，
    说明该 FAQ 已被管理员绑定到其他用户的商品，当前普通所有者不可再改动/审核该 FAQ。
    """
    if not faq_ids:
        return set()
    rows = await session.execute(
        select(VoucherFaqItem.faq_id)
        .where(
            VoucherFaqItem.faq_id.in_(faq_ids),
            VoucherFaqItem.owner_id != current_user_id,
        )
        .distinct()
    )
    return {int(row) for row in rows.scalars().all() if row is not None}


async def _is_cross_owner_referenced(
    session: AsyncSession, faq_id: int, current_user_id: int
) -> bool:
    """判断单条 FAQ 是否已被跨归属绑定（管理员可不受限，调用方仅对普通用户调用）"""
    row = (
        await session.execute(
            select(VoucherFaqItem.id)
            .where(
                VoucherFaqItem.faq_id == faq_id,
                VoucherFaqItem.owner_id != current_user_id,
            )
            .limit(1)
        )
    ).scalar_one_or_none()
    return row is not None


@router.get("")
async def list_faqs(
    page: int = Query(default=1, ge=1, description="页码"),
    page_size: int = Query(default=20, ge=1, le=100, description="每页数量"),
    intent_code: str = Query(default="", max_length=64, description="意图分类码过滤"),
    review_status: str = Query(
        default="", pattern="^(pending|approved|rejected)?$", description="审核状态过滤"
    ),
    item_id: str = Query(default="", max_length=64, description="关联商品ID过滤（传 general 查通用FAQ）"),
    keyword: str = Query(default="", max_length=255, description="关键词（问题/答案）"),
    enabled: bool | None = Query(default=None, description="启用状态过滤"),
    current_user: User = Depends(deps.require_permission("items", op="auto")),
    session: AsyncSession = Depends(deps.get_db_session),
) -> ApiResponse:
    """分页查询 FAQ 列表。

    数据可见范围：
    - 超管：全量
    - 普通用户：通用 FAQ（owner_id 为空）+ 自己创建的 FAQ（owner_id = 当前用户）
    item_id=general 表示只查通用 FAQ；指定商品ID 时按 xy_faq_items 关联过滤，
    普通用户额外校验商品归属并仅看自己 owner 下的关联。
    """
    _, is_admin = resolve_owner_scope(current_user)
    conditions = []
    # 租户隔离：非 admin 一律限制在「通用 FAQ + 自己创建的 FAQ」范围内
    conditions.append(_faq_visibility_condition(current_user))
    item_id_filter = item_id.strip()
    if item_id_filter == "general":
        conditions.append(VoucherFaq.owner_id.is_(None))
    elif item_id_filter:
        # 指定商品过滤：普通用户先校验商品归属
        if not is_admin and not await ensure_item_owned(session, current_user, item_id_filter):
            return ApiResponse(success=False, message="商品不存在或无权访问")
        mapping_conditions = [VoucherFaqItem.item_id == item_id_filter]
        if not is_admin:
            mapping_conditions.append(VoucherFaqItem.owner_id == current_user.id)
        conditions.append(
            VoucherFaq.id.in_(select(VoucherFaqItem.faq_id).where(*mapping_conditions))
        )

    if intent_code.strip():
        conditions.append(VoucherFaq.intent_code == intent_code.strip())
    if review_status:
        conditions.append(VoucherFaq.review_status == review_status)
    if enabled is not None:
        conditions.append(VoucherFaq.enabled == enabled)
    if keyword.strip():
        like = f"%{_escape_like(keyword.strip())}%"
        # 问题与答案分别 LIKE（避免使用 CONCAT 以兼容 SQLite/MySQL 方言差异）；
        # 关键词中 % 和 _ 已转义为字面量
        conditions.append(
            or_(
                VoucherFaq.canonical_question.like(like, escape="\\"),
                VoucherFaq.answer_template.like(like, escape="\\"),
            )
        )

    total = (await session.execute(select(func.count(VoucherFaq.id)).where(*conditions))).scalar_one()
    faqs: list[VoucherFaq] = []
    if total and (page - 1) * page_size < total:
        result = await session.execute(
            select(VoucherFaq)
            .where(*conditions)
            .order_by(VoucherFaq.updated_at.desc(), VoucherFaq.id.desc())
            .offset((page - 1) * page_size)
            .limit(page_size)
        )
        faqs = list(result.scalars().all())

    summary = await _load_faq_item_summary(
        session,
        [int(f.id) for f in faqs],
        owner_id=None if is_admin else current_user.id,
    )
    return ApiResponse(
        success=True,
        message="查询成功",
        data={
            "list": [_faq_data_with_summary(f, summary) for f in faqs],
            "total": total,
            "page": page,
            "page_size": page_size,
            "total_pages": (total + page_size - 1) // page_size,
            "has_more": page * page_size < total,
        },
    )


@router.get("/options")
async def list_faq_options(
    current_user: User = Depends(deps.require_permission("items", op="auto")),
    session: AsyncSession = Depends(deps.get_db_session),
) -> ApiResponse:
    """返回当前用户可见的 FAQ 选项（商品AI设置弹窗多选绑定用）。

    可见范围：管理员全量；普通用户仅通用 FAQ + 自己创建的 FAQ。
    按 id 升序全量返回（不设固定条数上限）。
    """
    conditions = [_faq_visibility_condition(current_user)]
    result = await session.execute(
        select(VoucherFaq)
        .where(*conditions)
        .order_by(VoucherFaq.id.asc())
    )
    faqs = list(result.scalars().all())
    return ApiResponse(
        success=True,
        message="查询成功",
        data={
            "list": [
                {
                    "id": faq.id,
                    "canonical_question": faq.canonical_question,
                    "intent_code": faq.intent_code,
                    "review_status": faq.review_status,
                    "enabled": bool(faq.enabled),
                    "owner_id": faq.owner_id,
                }
                for faq in faqs
            ]
        },
    )


@router.post("")
async def create_faq(
    req: FaqUpsertRequest,
    current_user: User = Depends(deps.require_permission("items", op="auto")),
    session: AsyncSession = Depends(deps.get_db_session),
) -> ApiResponse:
    """新增 FAQ（普通用户创建的 FAQ 归属自己；通用 FAQ 仅管理员可创建）"""
    _, is_admin = resolve_owner_scope(current_user)
    is_general = bool(req.is_general)
    if is_general and not is_admin:
        return ApiResponse(success=False, message="通用 FAQ 仅管理员可创建")

    faq = VoucherFaq(
        owner_id=None if is_general else current_user.id,
        intent_code=req.intent_code,
        canonical_question=req.canonical_question,
        variants=req.variants,
        answer_template=req.answer_template,
        required_data=req.required_data,
        review_status="pending",
        enabled=True,
    )
    session.add(faq)
    await session.commit()
    await session.refresh(faq)
    return ApiResponse(success=True, message="FAQ 已创建", data=_faq_data(faq))


@router.put("/{faq_id}")
async def update_faq(
    faq_id: int,
    req: FaqUpsertRequest,
    current_user: User = Depends(deps.require_permission("items", op="auto")),
    session: AsyncSession = Depends(deps.get_db_session),
) -> ApiResponse:
    """更新 FAQ（编辑后重置为待审核状态，需要重新审核才对 AI 生效）"""
    faq = await _get_faq_scoped(session, current_user, faq_id)
    if faq is None:
        return ApiResponse(success=False, message="FAQ 不存在或无权操作")

    _, is_admin = resolve_owner_scope(current_user)
    if not is_admin and await _is_cross_owner_referenced(session, faq_id, current_user.id):
        return ApiResponse(success=False, message=_FAQ_CROSS_OWNER_MESSAGE)
    if req.is_general is not None:
        if req.is_general:
            if not is_admin:
                return ApiResponse(success=False, message="通用 FAQ 仅管理员可设置")
            faq.owner_id = None
        elif is_admin and faq.owner_id is None:
            # 管理员将通用 FAQ 取消通用：归属回管理员自己
            faq.owner_id = current_user.id

    faq.intent_code = req.intent_code
    faq.canonical_question = req.canonical_question
    faq.variants = req.variants
    faq.answer_template = req.answer_template
    faq.required_data = req.required_data
    # 内容变更后重置审核状态，避免未审核内容直接生效
    faq.review_status = "pending"
    await session.commit()
    await session.refresh(faq)
    return ApiResponse(
        success=True,
        message="FAQ 已更新",
        data=await _load_single_faq_data(
            session, faq, owner_id=None if is_admin else current_user.id
        ),
    )


@router.delete("/{faq_id}")
async def delete_faq(
    faq_id: int,
    current_user: User = Depends(deps.require_permission("items", op="auto")),
    session: AsyncSession = Depends(deps.get_db_session),
) -> ApiResponse:
    """删除 FAQ（同一事务清理商品关联关系）。

    普通用户自有 FAQ 被跨归属绑定到其他用户商品时不可删除，需联系管理员处理。
    """
    faq = await _get_faq_scoped(session, current_user, faq_id)
    if faq is None:
        return ApiResponse(success=False, message="FAQ 不存在或无权操作")
    _, is_admin = resolve_owner_scope(current_user)
    if not is_admin and await _is_cross_owner_referenced(session, faq_id, current_user.id):
        return ApiResponse(success=False, message=_FAQ_CROSS_OWNER_MESSAGE)
    await session.execute(delete(VoucherFaqItem).where(VoucherFaqItem.faq_id == faq_id))
    await session.delete(faq)
    await session.commit()
    return ApiResponse(success=True, message="FAQ 已删除")


@router.post("/review")
async def review_faqs(
    req: FaqReviewRequest,
    current_user: User = Depends(deps.require_permission("items", op="auto")),
    session: AsyncSession = Depends(deps.get_db_session),
) -> ApiResponse:
    """批量审核 FAQ（approve-通过 / reject-驳回）。

    安全边界说明：
    - 普通用户仅可审核自己创建的 FAQ（owner_id == 当前用户）；通用 FAQ（owner_id 为空）
      和他人 FAQ 均跳过。
    - 普通用户自有 FAQ 若已被跨归属绑定到其他用户商品，则跳过不可审核（避免单方面
      影响其他用户商品 AI 回复）；管理员不受限。
    - 审核是显式人工动作，编辑内容会自动重置为 pending，不存在「未经修改直接洗白」旁路。
    """
    # 条数上限由 schema（ids max_length=FAQ_REVIEW_MAX_IDS）在 422 层强制，
    # 进入本函数时 len(req.ids) 必然 <= FAQ_REVIEW_MAX_IDS
    assert len(req.ids) <= FAQ_REVIEW_MAX_IDS
    # 去重保序，避免重复 ID 导致 skipped 统计失真
    unique_ids = list(dict.fromkeys(req.ids))

    # 一次性取回候选记录，内存中按作用域过滤（避免逐条查询）
    result = await session.execute(select(VoucherFaq).where(VoucherFaq.id.in_(unique_ids)))
    candidates = list(result.scalars().all())
    _, is_admin = resolve_owner_scope(current_user)

    if is_admin:
        faqs = list(candidates)
    else:
        own_faqs = [
            faq for faq in candidates
            if faq.owner_id is not None and int(faq.owner_id) == int(current_user.id)
        ]
        cross_referenced_ids = await _load_cross_owner_referenced_faq_ids(
            session, [int(faq.id) for faq in own_faqs], int(current_user.id)
        )
        # 普通用户自有且被跨归属引用的 FAQ 跳过，不可审核
        faqs = [
            faq for faq in own_faqs if int(faq.id) not in cross_referenced_ids
        ]

    if not faqs:
        return ApiResponse(success=False, message="没有可审核的 FAQ（不存在或无权操作）")

    new_status = "approved" if req.action == "approve" else "rejected"
    for faq in faqs:
        faq.review_status = new_status
    await session.commit()

    skipped = len(unique_ids) - len(faqs)
    action_text = "通过" if req.action == "approve" else "驳回"
    message = f"已{action_text} {len(faqs)} 条 FAQ"
    if skipped > 0:
        message += f"（{skipped} 条不存在或无权操作，已跳过）"
    return ApiResponse(success=True, message=message, data={"updated": len(faqs), "skipped": skipped})


@router.post("/{faq_id}/enable")
async def set_faq_enabled(
    faq_id: int,
    req: FaqEnableRequest,
    current_user: User = Depends(deps.require_permission("items", op="auto")),
    session: AsyncSession = Depends(deps.get_db_session),
) -> ApiResponse:
    """启用/停用 FAQ（停用后 AI 客服不再检索该条）。

    普通用户自有 FAQ 被跨归属绑定到其他用户商品时不可启停，需联系管理员处理。
    """
    faq = await _get_faq_scoped(session, current_user, faq_id)
    if faq is None:
        return ApiResponse(success=False, message="FAQ 不存在或无权操作")
    _, is_admin = resolve_owner_scope(current_user)
    if not is_admin and await _is_cross_owner_referenced(session, faq_id, current_user.id):
        return ApiResponse(success=False, message=_FAQ_CROSS_OWNER_MESSAGE)
    faq.enabled = req.enabled
    await session.commit()
    await session.refresh(faq)
    return ApiResponse(
        success=True,
        message="FAQ 已启用" if req.enabled else "FAQ 已停用",
        data=await _load_single_faq_data(
            session, faq, owner_id=None if is_admin else current_user.id
        ),
    )
