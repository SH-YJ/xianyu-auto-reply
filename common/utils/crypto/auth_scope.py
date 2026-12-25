"""
用户数据作用域与超管判定工具

功能：
1. 统一判断当前用户是否为超管
2. 统一解析当前用户的数据作用域（owner_id），减少路由层重复代码

超管判定口径：
- 依据 xy_user_roles 是否绑定 code=ADMIN 的启用角色（标准 RBAC），
  不再读取已废弃的 xy_users.role 列。
- 查询层（backend-web/app/api/deps.py 的 get_current_user）在加载用户时
  调用 User.set_admin_context 回填，因此本模块的判定是纯内存操作，
  不会在 200+ 处调用点重复查库。

用法示例：
    from common.utils.crypto.auth_scope import resolve_owner_scope

    owner_id, is_admin = resolve_owner_scope(current_user)
    # 超管：owner_id = None，查询全量数据
    # 其他用户：owner_id = current_user.id，仅查询本人数据
"""
from __future__ import annotations

from common.models.user import User


def is_admin_user(user: User) -> bool:
    """判断当前用户是否为超管。

    Args:
        user: 当前登录用户对象（超管身份由查询层回填）

    Returns:
        True 表示是超管；False 表示普通用户。
    """
    return bool(getattr(user, "is_admin", False))


def resolve_owner_scope(user: User) -> tuple[int | None, bool]:
    """根据当前用户是否为超管解析数据访问作用域。

    - 超管：不限制 owner，返回 (None, True)，可以查询所有用户数据
    - 其他用户：仅允许访问自身数据，返回 (user.id, False)

    Args:
        user: 当前登录用户对象

    Returns:
        (owner_id, is_admin) 元组
    """
    admin = is_admin_user(user)
    return (None if admin else user.id, admin)


__all__ = [
    "is_admin_user",
    "resolve_owner_scope",
]
