from __future__ import annotations

import re
from datetime import datetime
from decimal import Decimal, InvalidOperation
from pathlib import Path
from typing import Optional

from fastapi import APIRouter, Depends, HTTPException, Query, status
from fastapi.encoders import jsonable_encoder
from fastapi.responses import JSONResponse
from pydantic import BaseModel, Field
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.api import deps
from app.core.config import get_settings
from common.models.message_notification import MessageNotification
from common.models.notification_channel import NotificationChannel
from common.models.risk_control_log import XYRiskControlLog
from common.models.account_login_log import XYAccountLoginLog
from common.models.scheduled_redelivery_log import ScheduledRedeliveryLog
from common.models.scheduled_rate_log import ScheduledRateLog
from common.models.scheduled_polish_log import ScheduledPolishLog
from common.models.scheduled_red_flower_log import ScheduledRedFlowerLog
from common.models.scheduled_login_renew_log import ScheduledLoginRenewLog
from common.models.scheduled_close_notice_log import ScheduledCloseNoticeLog
from common.models.user import User, UserStatus
from common.models.user_setting import UserSetting
from common.models.rbac import Permission as RbacPermission
from common.models.rbac import Role, RolePermission, RoleStatus, UserRoleLink
from common.models.xy_account import XYAccount
from common.models.xy_catalog_item import XYCatalogItem
from common.models.xy_keyword_rule import XYKeywordRule
from common.models.xy_order import XYOrder
from common.models.agent_order import AgentOrder
from common.schemas.common import ApiResponse
from common.schemas.user import AdminUserCreate, AdminUserUpdate
from common.services.rbac.permissions import PERMISSION_DEFS
from common.services.rbac.service import bind_user_roles, get_user_roles
from app.modules.analytics.services.dashboard_stats import DashboardStatsService
from app.modules.publish.services.scheduled_batch_log import ScheduledBatchLogService
from app.modules.auth.services.user import UserService
from app.modules.payments.services.recharge import RechargeService
from common.services.orders.settlement_service import BALANCE_KEY

from common.utils.temporal.time_utils import get_beijing_now_naive, safe_isoformat
from common.utils.temporal.date_filters import date_filter_bounds
router = APIRouter(tags=["admin"])
settings = get_settings()

TABLE_MAP = {
    "users": User.__table__,
    "xy_accounts": XYAccount.__table__,
    "xy_catalog_items": XYCatalogItem.__table__,
    "xy_keyword_rules": XYKeywordRule.__table__,
    "xy_orders": XYOrder.__table__,
    "xy_notification_channels": NotificationChannel.__table__,
    "xy_message_notifications": MessageNotification.__table__,
    "xy_account_login_logs": XYAccountLoginLog.__table__,
    "xy_risk_control_logs": XYRiskControlLog.__table__,
}

LEGACY_TABLE_ALIASES = {
    "cookies": "xy_accounts",
    "item_info": "xy_catalog_items",
    "default_replies": "xy_keyword_rules",
    "notification_channels": "xy_notification_channels",
    "message_notifications": "xy_message_notifications",
    "keywords": "xy_keyword_rules",
    "risk_control_logs": "xy_risk_control_logs",
    "account_login_logs": "xy_account_login_logs",
}


def _format_balance(val: str | None) -> str:
    """将余额原始值（xy_user_settings 中的字符串）格式化为两位小数字符串。

    取不到 / 解析失败一律视为 0.00，避免前端展示异常。
    """
    if val is None:
        return "0.00"
    try:
        return f"{Decimal(str(val)):.2f}"
    except (InvalidOperation, ValueError):
        return "0.00"


async def _fetch_user_balances(session: AsyncSession, user_ids: list[int]) -> dict[int, str]:
    """批量查询用户余额（存于 xy_user_settings，key=balance）。

    Args:
        session: 数据库会话
        user_ids: 用户ID列表

    Returns:
        {user_id: 余额原始字符串}，无记录的用户不在结果中
    """
    if not user_ids:
        return {}
    stmt = select(UserSetting.user_id, UserSetting.value).where(
        UserSetting.key == BALANCE_KEY,
        UserSetting.user_id.in_(user_ids),
    )
    return {uid: val for uid, val in (await session.execute(stmt)).all()}


def _build_user_payload(
    user: User,
    cookie_counts: dict[int, int] | None = None,
    balances: dict[int, str] | None = None,
    roles: list[Role] | None = None,
) -> dict:
    counts = cookie_counts or {}
    balance_map = balances or {}
    role_list = roles or []
    return {
        "id": user.id,
        "username": user.username,
        "email": user.email,
        "phone": user.phone,
        "status": user.status.value if user.status else None,
        # 超管身份由绑定角色推导（不再读取已废弃的 xy_users.role）
        "is_admin": any(role.code == "ADMIN" for role in role_list),
        "role_codes": [role.code for role in role_list],
        "account_limit": user.account_limit,
        "cookie_count": counts.get(user.id, 0),
        "card_count": 0,
        "balance": _format_balance(balance_map.get(user.id)),
        "expire_at": safe_isoformat(user.expire_at),
        # RBAC：绑定的角色列表
        "roles": [
            {"id": role.id, "code": role.code, "name": role.name, "is_system": bool(role.is_system)}
            for role in (roles or [])
        ],
    }


@router.get("/users")
async def list_users(
    limit: int = Query(20, ge=1, le=100),
    offset: int = Query(0, ge=0),
    username: str | None = Query(default=None, description="用户名筛选（模糊匹配，忽略大小写）"),
    _: User = Depends(deps.require_role("ADMIN")),
    session: AsyncSession = Depends(deps.get_db_session),
) -> dict:
    # 构建用户名筛选条件，同时作用于总数统计与分页查询，保证翻页数据一致
    username_keyword = username.strip() if username else None

    # 获取总数
    total_stmt = select(func.count()).select_from(User)
    if username_keyword:
        total_stmt = total_stmt.where(User.username.ilike(f"%{username_keyword}%"))
    total_result = await session.execute(total_stmt)
    total = total_result.scalar() or 0

    # 分页查询用户
    users_stmt = select(User).order_by(User.created_at.desc())
    if username_keyword:
        users_stmt = users_stmt.where(User.username.ilike(f"%{username_keyword}%"))
    users_stmt = users_stmt.limit(limit).offset(offset)
    users_result = await session.execute(users_stmt)
    users = users_result.scalars().all()

    cookie_counts_stmt = select(XYAccount.owner_id, func.count()).group_by(XYAccount.owner_id)
    cookie_counts = {
        owner_id: count
        for owner_id, count in (await session.execute(cookie_counts_stmt)).all()
    }

    # 批量查询当前页用户的余额，避免逐行查询
    balances = await _fetch_user_balances(session, [user.id for user in users])

    # 批量查询当前页用户绑定的 RBAC 角色
    roles_map: dict[int, list[Role]] = {}
    if users:
        role_rows = (
            await session.execute(
                select(UserRoleLink.user_id, Role)
                .join(Role, Role.id == UserRoleLink.role_id)
                .where(UserRoleLink.user_id.in_([user.id for user in users]))
                .order_by(Role.id)
            )
        ).all()
        for user_id, role in role_rows:
            roles_map.setdefault(user_id, []).append(role)

    payload = [
        _build_user_payload(user, cookie_counts, balances, roles_map.get(user.id, []))
        for user in users
    ]
    return {"users": payload, "success": True, "total": total, "limit": limit, "offset": offset}


@router.post("/users", response_model=ApiResponse)
async def create_user(
    payload: AdminUserCreate,
    _: User = Depends(deps.require_role("ADMIN")),
    session: AsyncSession = Depends(deps.get_db_session),
    user_service: UserService = Depends(deps.get_user_service),
) -> ApiResponse:
    existing_user = await user_service.get_by_username(payload.username)
    if existing_user:
        return ApiResponse(success=False, message="用户名已存在")

    existing_email = await user_service.get_by_email(payload.email)
    if existing_email:
        return ApiResponse(success=False, message="邮箱已存在")

    try:
        user = await user_service.create_admin_user(payload)
        # RBAC：按主角色规范化绑定（超管只绑 ADMIN，非超管剔除 ADMIN 角色）
        await _normalize_role_binding(session, user, payload.role_ids)
        await session.commit()
    except Exception as exc:
        await session.rollback()
        return ApiResponse(success=False, message=f"创建用户失败: {str(exc)}")

    roles = await get_user_roles(session, user.id)
    return ApiResponse(success=True, message="用户创建成功", data={"user": _build_user_payload(user, roles=roles)})


@router.put("/users/{user_id}", response_model=ApiResponse)
async def update_user(
    user_id: int,
    payload: AdminUserUpdate,
    current_admin: User = Depends(deps.require_role("ADMIN")),
    session: AsyncSession = Depends(deps.get_db_session),
    user_service: UserService = Depends(deps.get_user_service),
) -> ApiResponse:
    update_data = payload.model_dump(exclude_unset=True)
    if not update_data:
        return ApiResponse(success=False, message="请至少填写一个修改项")

    user = await user_service.get(user_id)
    if not user:
        return ApiResponse(success=False, message="用户不存在")

    if current_admin.id == user_id and payload.status is not None and payload.status != UserStatus.ACTIVE:
        return ApiResponse(success=False, message="当前登录管理员不能停用自己")

    if payload.username and payload.username != user.username:
        existing_user = await user_service.get_by_username(payload.username)
        if existing_user and existing_user.id != user_id:
            return ApiResponse(success=False, message="用户名已存在")

    if payload.email and payload.email != user.email:
        existing_email = await user_service.get_by_email(payload.email)
        if existing_email and existing_email.id != user_id:
            return ApiResponse(success=False, message="邮箱已存在")

    try:
        updated_user = await user_service.update_admin_user(user, payload)
        # RBAC：主角色可能已变化，统一按主角色规范化绑定
        await _normalize_role_binding(session, updated_user, payload.role_ids)
        await session.commit()
    except Exception as exc:
        await session.rollback()
        return ApiResponse(success=False, message=f"更新用户失败: {str(exc)}")

    balances = await _fetch_user_balances(session, [updated_user.id])
    roles = await get_user_roles(session, updated_user.id)
    return ApiResponse(
        success=True,
        message="用户更新成功",
        data={"user": _build_user_payload(updated_user, balances=balances, roles=roles)},
    )


class AdminRechargeRequest(BaseModel):
    """管理员手动调整用户余额请求"""
    amount: str = Field(..., description="调整金额，正数为充值，负数为扣减，例如：10.00 或 -5.00")
    remark: str = Field(default="", description="备注（可选）")


@router.post("/users/{user_id}/recharge", response_model=ApiResponse)
async def recharge_user(
    user_id: int,
    payload: AdminRechargeRequest,
    current_admin: User = Depends(deps.require_role("ADMIN")),
    session: AsyncSession = Depends(deps.get_db_session),
    user_service: UserService = Depends(deps.get_user_service),
) -> ApiResponse:
    """管理员手动调整指定用户余额（正数充值 / 负数扣减）

    余额调整与流水写入在 RechargeService.manual_recharge 内加行锁防并发，
    并在 service 内部 commit，路由层不重复 commit。
    """
    user = await user_service.get(user_id)
    if not user:
        return ApiResponse(success=False, message="用户不存在")

    service = RechargeService(session)
    result = await service.manual_recharge(
        admin_user_id=current_admin.id,
        target_user_id=user_id,
        amount=payload.amount,
        remark=payload.remark,
    )
    if not result.get("success"):
        return ApiResponse(success=False, message=result.get("message", "余额调整失败"))
    return ApiResponse(success=True, message=result.get("message", "余额调整成功"), data=result.get("data"))


@router.delete("/users/{user_id}", response_model=ApiResponse)
async def delete_user(
    user_id: int,
    current_admin: User = Depends(deps.require_role("ADMIN")),
    session: AsyncSession = Depends(deps.get_db_session),
    user_service: UserService = Depends(deps.get_user_service),
) -> ApiResponse:
    if user_id == current_admin.id:
        return ApiResponse(success=False, message="不能停用当前管理员账号")

    user = await user_service.get(user_id)
    if not user:
        return ApiResponse(success=False, message="用户不存在")

    try:
        user.status = UserStatus.INACTIVE
        await session.commit()
    except Exception as exc:
        await session.rollback()
        return ApiResponse(success=False, message=f"停用用户失败: {str(exc)}")

    return ApiResponse(success=True, message="用户已停用")


# ==================== RBAC 角色与权限管理（仅超管） ====================

# 内置角色编码：自定义角色禁止占用
RESERVED_ROLE_CODES = {"ADMIN", "OPERATOR", "MEMBER", "VIEWER"}


class RoleCreateRequest(BaseModel):
    """创建自定义角色请求"""
    code: str = Field(min_length=1, max_length=64, description="角色编码（全局唯一）")
    name: str = Field(min_length=1, max_length=64, description="角色名称")
    description: str = Field(default="", max_length=255, description="角色描述")
    permission_codes: list[str] = Field(default_factory=list, description="授权的权限点编码列表")
    status: str = Field(default="ENABLED", description="角色状态：ENABLED/DISABLED")


class RoleUpdateRequest(BaseModel):
    """更新角色请求（编码不可改；内置角色可改名称/描述/权限/状态，不可删除）"""
    name: Optional[str] = Field(default=None, min_length=1, max_length=64)
    description: Optional[str] = Field(default=None, max_length=255)
    permission_codes: Optional[list[str]] = None
    status: Optional[str] = None


async def _validate_permission_codes(
    codes: list[str], session: AsyncSession
) -> tuple[bool, str]:
    """校验权限点编码均存在于数据库，返回 (是否通过, 非法编码)。

    权限点已数据库化（权限管理页可增删），因此不能再用静态常量做白名单；
    同时要兼容目录（dir:xxx）、操作级（items.view）与子菜单 code。
    """
    if not codes:
        return True, ""
    unique_codes = list(dict.fromkeys(codes))
    rows = (
        await session.execute(
            select(RbacPermission.code).where(RbacPermission.code.in_(unique_codes))
        )
    ).scalars().all()
    known = set(rows)
    unknown = [code for code in unique_codes if code not in known]
    if unknown:
        return False, ",".join(unknown)
    return True, ""


def _build_role_payload(
    role: Role,
    permission_codes: list[str],
    user_count: int = 0,
) -> dict:
    return {
        "id": role.id,
        "code": role.code,
        "name": role.name,
        "description": role.description or "",
        "is_system": bool(role.is_system),
        "status": role.status.value if role.status else RoleStatus.ENABLED.value,
        "permissions": sorted(permission_codes),
        "user_count": user_count,
    }


async def _normalize_role_binding(
    session: AsyncSession,
    user: User,
    role_ids: list[int] | None,
) -> None:
    """按主角色规范化用户的 RBAC 角色绑定（调用方负责 commit）。

    规则（避免「角色」下拉与「附加角色」多选互相矛盾，并防止提权）：
    - role_ids 为 None：沿用现有绑定，不改动
    - role_ids 中含 ADMIN 角色：只保留 ADMIN
      （超管本就硬编码全量权限，附加角色无意义）
    - role_ids 中不含 ADMIN 角色：剔除任何指向 ADMIN 的角色ID
      （防止伪造 role_ids 把 ADMIN 角色挂到普通用户上实现提权）

    Args:
        session: 数据库会话
        user: 目标用户
        role_ids: 前端提交的角色ID列表；None 表示未提交、沿用现有绑定
    """
    if role_ids is None:
        return

    # 查 ADMIN 角色ID（按 code 唯一键，正常只有一个；用列表容错）
    admin_role_ids = set(
        (await session.execute(select(Role.id).where(Role.code == "ADMIN"))).scalars().all()
    )

    submitted = list(dict.fromkeys(int(rid) for rid in role_ids))
    has_admin = any(rid in admin_role_ids for rid in submitted)

    if has_admin:
        # 授予超管：只保留 ADMIN，其余附加角色一并清除
        final_ids = [rid for rid in submitted if rid in admin_role_ids]
    else:
        # 普通用户：剔除所有 ADMIN 角色绑定，防止越权提权
        final_ids = [rid for rid in submitted if rid not in admin_role_ids]

    await bind_user_roles(session, user.id, final_ids)


@router.get("/permission-defs", response_model=ApiResponse)
async def list_rbac_permission_defs(
    _: User = Depends(deps.require_role("ADMIN")),
) -> ApiResponse:
    """代码内定义的权限点清单（只读参考，供排查/对照使用）。

    注意：实际授权树请用 GET /admin/permissions/tree（数据库驱动）。
    """
    from common.services.rbac.permissions import ALL_OPS, OP_LABELS, build_operation_code

    data = [
        {
            "code": p.code,
            "name": p.name,
            "group": p.group,
            "is_viewable": bool(p.is_viewable),
            "operations": [
                {
                    "code": build_operation_code(p.code, op),
                    "op": op,
                    "name": OP_LABELS[op],
                }
                for op in ALL_OPS
            ],
            "sub_menus": [{"code": sub.key, "name": sub.name} for sub in p.sub_menus],
        }
        for p in PERMISSION_DEFS
    ]
    return ApiResponse(success=True, message="获取成功", data={"permissions": data})


@router.get("/roles", response_model=ApiResponse)
async def list_roles(
    _: User = Depends(deps.require_role("ADMIN")),
    session: AsyncSession = Depends(deps.get_db_session),
) -> ApiResponse:
    """角色列表（含各自权限点与用户数）"""
    roles = (await session.execute(select(Role).order_by(Role.id))).scalars().all()

    role_ids = [role.id for role in roles]
    perm_map: dict[int, list[str]] = {}
    if role_ids:
        rp_rows = (
            await session.execute(
                select(RolePermission.role_id, RbacPermission.code)
                .join(RbacPermission, RbacPermission.id == RolePermission.permission_id)
                .where(RolePermission.role_id.in_(role_ids))
            )
        ).all()
        for role_id, code in rp_rows:
            perm_map.setdefault(role_id, []).append(code)

    count_map: dict[int, int] = {}
    if role_ids:
        count_rows = (
            await session.execute(
                select(UserRoleLink.role_id, func.count()).where(
                    UserRoleLink.role_id.in_(role_ids)
                ).group_by(UserRoleLink.role_id)
            )
        ).all()
        count_map = {role_id: count for role_id, count in count_rows}

    data = [_build_role_payload(role, perm_map.get(role.id, []), count_map.get(role.id, 0)) for role in roles]
    return ApiResponse(success=True, message="获取成功", data={"roles": data})


@router.post("/roles", response_model=ApiResponse)
async def create_role(
    payload: RoleCreateRequest,
    _: User = Depends(deps.require_role("ADMIN")),
    session: AsyncSession = Depends(deps.get_db_session),
) -> ApiResponse:
    """创建自定义角色"""
    code = payload.code.strip().upper()
    if not code:
        return ApiResponse(success=False, message="角色编码不能为空")
    if code in RESERVED_ROLE_CODES:
        return ApiResponse(success=False, message="该角色编码为内置角色保留，请换一个编码")

    existing = (await session.execute(select(Role).where(Role.code == code))).scalar_one_or_none()
    if existing:
        return ApiResponse(success=False, message="角色编码已存在")

    ok, invalid = await _validate_permission_codes(payload.permission_codes, session)
    if not ok:
        return ApiResponse(success=False, message=f"存在未知权限点：{invalid}")

    try:
        status_value = RoleStatus(payload.status) if payload.status else RoleStatus.ENABLED
    except ValueError:
        return ApiResponse(success=False, message="角色状态仅支持 ENABLED/DISABLED")

    role = Role(
        code=code,
        name=payload.name.strip(),
        description=payload.description.strip() or None,
        is_system=False,
        status=status_value,
    )
    session.add(role)
    await session.flush()

    if payload.permission_codes:
        perms = (
            await session.execute(
                select(RbacPermission).where(RbacPermission.code.in_(payload.permission_codes))
            )
        ).scalars().all()
        for perm in perms:
            # 目录只是侧边栏分组容器，不参与权限判定，不写入角色授权
            if (perm.type or "menu") == "directory":
                continue
            session.add(RolePermission(role_id=role.id, permission_id=perm.id))
    await session.commit()
    await session.refresh(role)

    return ApiResponse(
        success=True,
        message="角色创建成功",
        data=_build_role_payload(role, list(payload.permission_codes)),
    )


@router.put("/roles/{role_id}", response_model=ApiResponse)
async def update_role(
    role_id: int,
    payload: RoleUpdateRequest,
    _: User = Depends(deps.require_role("ADMIN")),
    session: AsyncSession = Depends(deps.get_db_session),
) -> ApiResponse:
    """更新角色（名称/描述/状态/权限；编码不可改；内置角色权限可调整但不可删除）"""
    role = (await session.execute(select(Role).where(Role.id == role_id))).scalar_one_or_none()
    if not role:
        return ApiResponse(success=False, message="角色不存在")

    # ADMIN 角色权限硬编码全量，不允许通过接口改动其权限集（前端已锁，后端同样兜底）
    if role.code == "ADMIN" and payload.permission_codes is not None:
        return ApiResponse(
            success=False,
            message="超级管理员角色拥有全部权限（代码硬编码），不可调整其权限集",
        )

    update_data = payload.model_dump(exclude_unset=True)
    if not update_data:
        return ApiResponse(success=False, message="请至少填写一个修改项")

    if payload.permission_codes is not None:
        ok, invalid = await _validate_permission_codes(payload.permission_codes, session)
        if not ok:
            return ApiResponse(success=False, message=f"存在未知权限点：{invalid}")

    try:
        new_status = RoleStatus(payload.status) if payload.status else None
    except ValueError:
        return ApiResponse(success=False, message="角色状态仅支持 ENABLED/DISABLED")

    if payload.name is not None:
        role.name = payload.name.strip()
    if payload.description is not None:
        role.description = payload.description.strip() or None
    if new_status is not None:
        role.status = new_status

    if payload.permission_codes is not None:
        # 整体替换角色-权限关联
        old_links = (
            (await session.execute(select(RolePermission).where(RolePermission.role_id == role.id)))
            .scalars().all()
        )
        for link in old_links:
            await session.delete(link)
        if payload.permission_codes:
            perms = (
                await session.execute(
                    select(RbacPermission).where(RbacPermission.code.in_(payload.permission_codes))
                )
            ).scalars().all()
            for perm in perms:
                # 目录只是侧边栏分组容器，不参与权限判定，不写入角色授权，
                # 否则会在目录节点上留下无意义的引用（导致目录删不掉）
                if (perm.type or "menu") == "directory":
                    continue
                session.add(RolePermission(role_id=role.id, permission_id=perm.id))

    await session.commit()
    await session.refresh(role)

    codes = sorted(
        (await session.execute(
            select(RbacPermission.code)
            .join(RolePermission, RolePermission.permission_id == RbacPermission.id)
            .where(RolePermission.role_id == role.id)
        )).scalars().all()
    )
    return ApiResponse(success=True, message="角色更新成功", data=_build_role_payload(role, codes))


@router.delete("/roles/{role_id}", response_model=ApiResponse)
async def delete_role(
    role_id: int,
    _: User = Depends(deps.require_role("ADMIN")),
    session: AsyncSession = Depends(deps.get_db_session),
) -> ApiResponse:
    """删除自定义角色（内置角色禁删；仍被用户绑定的角色禁删）"""
    role = (await session.execute(select(Role).where(Role.id == role_id))).scalar_one_or_none()
    if not role:
        return ApiResponse(success=False, message="角色不存在")
    if role.is_system:
        return ApiResponse(success=False, message="内置角色不可删除，可调整为需要的权限集")

    bound_count = (
        await session.execute(
            select(func.count()).select_from(UserRoleLink).where(UserRoleLink.role_id == role_id)
        )
    ).scalar() or 0
    if bound_count:
        return ApiResponse(success=False, message=f"该角色仍被 {bound_count} 个用户使用，请先解绑")

    links = (
        (await session.execute(select(RolePermission).where(RolePermission.role_id == role_id)))
        .scalars().all()
    )
    for link in links:
        await session.delete(link)
    await session.delete(role)
    await session.commit()

    return ApiResponse(success=True, message="角色已删除")


