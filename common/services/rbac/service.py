"""
RBAC 权限解析服务

功能：
1. 解析用户的有效权限点集合（ADMIN 硬编码全量，其余按角色绑定解析）
2. 判断用户是否拥有指定权限点
3. 用户-角色绑定的查询/替换/默认绑定辅助方法

兜底规则：
- 未绑定任何角色（历史脏数据/注册初期）→ 按 MEMBER 预设权限集兜底，
  与 RBAC 上线前普通用户的行为保持一致
"""
from __future__ import annotations

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from common.models.rbac import Permission, Role, RolePermission, RoleStatus, UserRoleLink
from common.models.user import User, UserRole

from common.services.rbac.permissions import (
    ALL_PERMISSION_CODES,
    PRESET_ROLE_PERMISSIONS,
    VIEWER_DEFAULT_CODES,
    build_operation_code,
)


async def get_user_permission_codes(session: AsyncSession, user: User) -> set[str]:
    """解析用户的有效权限点集合（含模块级与操作级）。

    - 超管（绑定 ADMIN 角色）：返回数据库中全部启用权限点，保证不会锁死系统，
      同时让「权限管理页新建的权限点」立即对超管生效（不再依赖硬编码常量）
    - 其他用户：按绑定的启用角色 + 启用权限点解析
    - 无任何绑定：按主角色预设权限集兜底（历史数据兼容）
    """
    # 超管：直接读库取全量，避免新增权限点因代码常量未更新而对超管不可用
    if getattr(user, "is_admin", False):
        all_codes = (
            (await session.execute(
                select(Permission.code).where(Permission.enabled.is_(True))
            )).scalars().all()
        )
        # 库异常为空时退回代码常量，保证超管永远不会被锁死
        return set(all_codes) if all_codes else set(ALL_PERMISSION_CODES)

    # 先取全部绑定（含停用角色）：区分"从未绑定"（走兜底）与"绑定已被停用"（返回空集）
    bound_role_ids = (
        (await session.execute(
            select(UserRoleLink.role_id).where(UserRoleLink.user_id == user.id)
        )).scalars().all()
    )
    if not bound_role_ids:
        return set(PRESET_ROLE_PERMISSIONS.get("MEMBER", VIEWER_DEFAULT_CODES))

    enabled_role_ids = (
        (await session.execute(
            select(Role.id).where(
                Role.id.in_(bound_role_ids),
                Role.status == RoleStatus.ENABLED,
            )
        )).scalars().all()
    )
    if not enabled_role_ids:
        return set()

    codes = (
        (await session.execute(
            select(Permission.code)
            .join(RolePermission, RolePermission.permission_id == Permission.id)
            .where(
                RolePermission.role_id.in_(enabled_role_ids),
                Permission.enabled.is_(True),
            )
        )).scalars().all()
    )
    return set(codes)


async def get_keep_alive_paths(session: AsyncSession) -> list[str]:
    """返回管理员开启了页面缓存（KeepAlive）的菜单路由路径。

    只统计启用的菜单节点（keep_alive=1、type=menu、有 path）。
    这里按全量返回、不按用户过滤：该列表只是前端「切换页面是否卸载」的提示，
    无权限的页面前端路由守卫本来就会拦截，用户也进不去。
    """
    rows = (
        await session.execute(
            select(Permission.path).where(
                Permission.enabled.is_(True),
                Permission.type == "menu",
                Permission.keep_alive.is_(True),
                Permission.path.is_not(None),
            )
        )
    ).scalars().all()
    return sorted({path for path in rows if path})


async def load_user_admin_context(session: AsyncSession, user: User) -> None:
    """解析用户绑定的启用角色，回填超管身份与角色编码到 User 对象。

    由查询层（deps.get_current_user / promotion deps）在加载用户后调用一次，
    后续所有 is_admin 判定与数据作用域解析均为纯内存操作。

    Args:
        session: 数据库会话
        user: 待回填的 User 对象
    """
    role_codes = (
        (await session.execute(
            select(Role.code)
            .join(UserRoleLink, UserRoleLink.role_id == Role.id)
            .where(
                UserRoleLink.user_id == user.id,
                Role.status == RoleStatus.ENABLED,
            )
        )).scalars().all()
    )
    codes = list(role_codes)
    user.set_admin_context(is_admin="ADMIN" in codes, role_codes=codes)


async def has_permission(session: AsyncSession, user: User, permission_code: str) -> bool:
    """判断用户是否拥有指定权限点（支持模块级 -> 操作级/子菜单继承）。

    - 传入模块级 code（如 `items`）：直接判断该模块是否被授权
    - 传入操作级 code（如 `items.delete`）：拥有模块级即视为拥有其全部操作级；
      否则再精确匹配操作级授权
    - 传入子菜单 key（如 `product-publish-batch`）：拥有父模块即视为可见；
      否则再精确匹配子菜单授权
    """
    codes = await get_user_permission_codes(session, user)
    if permission_code in codes:
        return True

    # 操作级：模块级授权即覆盖其全部操作
    if "." in permission_code:
        module_code = permission_code.rsplit(".", 1)[0]
        return module_code in codes

    # 子菜单：父模块授权即覆盖其全部子菜单。
    # 优先查库取 parent_code（权限管理页可新建子菜单），库里查不到时回退代码常量。
    parent_code = (
        await session.execute(
            select(Permission.parent_code).where(Permission.code == permission_code)
        )
    ).scalar_one_or_none()
    if parent_code:
        return parent_code in codes

    from common.services.rbac.permissions import SUB_MENU_TO_MODULE

    parent_module = SUB_MENU_TO_MODULE.get(permission_code)
    if parent_module is not None:
        return parent_module in codes

    return False


async def get_user_roles(session: AsyncSession, user_id: int) -> list[Role]:
    """查询用户绑定的角色列表（含停用角色，供管理界面展示）。"""
    return list(
        (await session.execute(
            select(Role)
            .join(UserRoleLink, UserRoleLink.role_id == Role.id)
            .where(UserRoleLink.user_id == user_id)
            .order_by(Role.id)
        )).scalars().all()
    )


async def bind_user_roles(
    session: AsyncSession,
    user_id: int,
    role_ids: list[int],
    *,
    replace: bool = True,
) -> None:
    """为用户绑定角色。

    采用差集更新（只删多余的、只加缺少的），而不是「全删再全插」：
    SQLAlchemy 的 unit of work 对同一张表先执行 INSERT 再执行 DELETE，
    若先 delete 同一 (user_id, role_id) 再 add，会撞 uk_user_role 唯一键。

    Args:
        session: 数据库会话（调用方负责 commit）
        user_id: 用户ID
        role_ids: 角色ID列表
        replace: True-目标绑定即 role_ids；False-在现有绑定基础上追加
    """
    existing_links = (
        (await session.execute(
            select(UserRoleLink).where(UserRoleLink.user_id == user_id)
        )).scalars().all()
    )
    existing_ids = {link.role_id for link in existing_links}

    target_ids = set(role_ids)
    if not replace:
        target_ids |= existing_ids

    # 删除目标集合之外的旧绑定
    for link in existing_links:
        if link.role_id not in target_ids:
            await session.delete(link)

    # 只插入当前不存在的绑定，避免唯一键冲突
    for role_id in dict.fromkeys(role_ids):
        if role_id not in existing_ids:
            session.add(UserRoleLink(user_id=user_id, role_id=role_id))


async def bind_default_role(session: AsyncSession, user: User, role_code: str = "MEMBER") -> None:
    """为新建用户绑定默认内置角色（注册/管理员建号后调用）。

    INSERT 式幂等：已存在相同绑定时不重复插入。

    Args:
        session: 数据库会话（调用方负责 commit）
        user: 目标用户
        role_code: 默认绑定角色编码，注册场景固定 MEMBER；
            管理员建号时由调用方按提交的角色列表决定，此处仅兜底
    """
    if not role_code:
        return

    role_id = (
        await session.execute(
            select(Role.id).where(Role.code == role_code, Role.is_system.is_(True))
        )
    ).scalar_one_or_none()
    if role_id is None:
        return

    exists = (
        await session.execute(
            select(UserRoleLink.id).where(
                UserRoleLink.user_id == user.id,
                UserRoleLink.role_id == role_id,
            )
        )
    ).scalar_one_or_none()
    if exists is None:
        session.add(UserRoleLink(user_id=user.id, role_id=role_id))


async def user_has_admin_role(session: AsyncSession, user_id: int) -> bool:
    """判断指定用户是否绑定了启用的 ADMIN 角色（供服务层按 user_id 判定超管）。

    Args:
        session: 数据库会话
        user_id: 用户ID

    Returns:
        True 表示该用户是超管。
    """
    role_id = (
        await session.execute(
            select(Role.id).where(
                Role.code == "ADMIN",
                Role.status == RoleStatus.ENABLED,
            )
        )
    ).scalar_one_or_none()
    if role_id is None:
        return False

    exists = (
        await session.execute(
            select(UserRoleLink.id).where(
                UserRoleLink.user_id == user_id,
                UserRoleLink.role_id == role_id,
            )
        )
    ).scalar_one_or_none()
    return exists is not None


__all__ = [
    "get_user_permission_codes",
    "load_user_admin_context",
    "has_permission",
    "get_user_roles",
    "bind_user_roles",
    "bind_default_role",
    "user_has_admin_role",
]
