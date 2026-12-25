"""
RBAC 权限模型

功能：
1. 定义角色表结构（xy_roles）
2. 定义权限点表结构（xy_permissions，模块级权限）
3. 定义角色-权限关联（xy_role_permissions）与用户-角色关联（xy_user_roles）

设计说明：
- 无外键约束，关联一致性由代码控制（与全库惯例一致）
- 超管身份与功能权限统一由 xy_user_roles -> xy_roles/xy_role_permissions 解析；
  xy_users.role 列已废弃并在启动迁移中删除（见 common/db/rbac_schema.py）
"""
from __future__ import annotations

import enum

from sqlalchemy import BigInteger, Enum, Index, String, UniqueConstraint
from sqlalchemy.orm import Mapped, mapped_column

from common.db.base_class import Base, TimestampMixin


class RoleStatus(str, enum.Enum):
    ENABLED = "ENABLED"
    DISABLED = "DISABLED"


class Role(TimestampMixin, Base):
    """角色表"""
    __tablename__ = "xy_roles"
    __table_args__ = (
        Index("idx_role_status", "status"),
    )

    id: Mapped[int] = mapped_column(BigInteger, primary_key=True, autoincrement=True, comment="角色ID")
    code: Mapped[str] = mapped_column(String(64), unique=True, index=True, comment="角色编码（内置为 ADMIN/OPERATOR/MEMBER/VIEWER）")
    name: Mapped[str] = mapped_column(String(64), comment="角色名称")
    description: Mapped[str | None] = mapped_column(String(255), nullable=True, comment="角色描述")
    is_system: Mapped[bool] = mapped_column(
        default=False, server_default="0", comment="是否内置角色：1-内置（不可删除，权限可调整）"
    )
    status: Mapped[RoleStatus] = mapped_column(
        Enum(RoleStatus),
        default=RoleStatus.ENABLED,
        server_default=RoleStatus.ENABLED.value,
        comment="角色状态",
    )


class Permission(TimestampMixin, Base):
    """权限点表（菜单 + 操作，code 与前端导航 key 对齐）

    type 字段区分节点类型（参照若依 menu_type）：
    - DIRECTORY：目录（分组，无独立页面）
    - MENU：菜单（对应一个页面路由）
    - BUTTON：按钮（操作级权限，无路由）
    """
    __tablename__ = "xy_permissions"

    id: Mapped[int] = mapped_column(BigInteger, primary_key=True, autoincrement=True, comment="权限点ID")
    code: Mapped[str] = mapped_column(String(64), unique=True, index=True, comment="权限点编码（与前端导航 key 一致）")
    name: Mapped[str] = mapped_column(String(64), comment="权限点名称")
    sort: Mapped[int] = mapped_column(default=0, server_default="0", comment="排序序号")
    is_viewable: Mapped[bool] = mapped_column(
        default=False, server_default="0", comment="是否只读查看类权限点（供只读角色默认勾选）"
    )
    enabled: Mapped[bool] = mapped_column(default=True, server_default="1", comment="是否启用：1-启用，0-停用")
    # ===== 菜单相关字段（供前端动态渲染侧边栏）=====
    type: Mapped[str] = mapped_column(
        String(16), default="menu", server_default="menu", comment="节点类型：directory/menu/button"
    )
    parent_code: Mapped[str | None] = mapped_column(
        String(64), nullable=True, comment="父级 code（空表示顶级）"
    )
    path: Mapped[str | None] = mapped_column(String(255), nullable=True, comment="前端路由路径")
    icon: Mapped[str | None] = mapped_column(String(64), nullable=True, comment="图标名（前端映射到 lucide 图标）")
    visible: Mapped[bool] = mapped_column(
        default=True, server_default="1", comment="是否在侧边栏显示：1-显示，0-隐藏（仅作权限点）"
    )
    admin_only: Mapped[bool] = mapped_column(
        default=False, server_default="0", comment="是否仅超管可见"
    )
    keep_alive: Mapped[bool] = mapped_column(
        default=False, server_default="0", comment="是否缓存页面（KeepAlive）：1-切换页面不卸载，0-不缓存"
    )


class RolePermission(TimestampMixin, Base):
    """角色-权限关联表"""
    __tablename__ = "xy_role_permissions"
    __table_args__ = (
        UniqueConstraint("role_id", "permission_id", name="uk_role_permission"),
        Index("idx_rp_role", "role_id"),
        Index("idx_rp_permission", "permission_id"),
    )

    id: Mapped[int] = mapped_column(BigInteger, primary_key=True, autoincrement=True, comment="主键ID")
    role_id: Mapped[int] = mapped_column(BigInteger, comment="角色ID")
    permission_id: Mapped[int] = mapped_column(BigInteger, comment="权限点ID")


class UserRoleLink(TimestampMixin, Base):
    """用户-角色关联表"""
    __tablename__ = "xy_user_roles"
    __table_args__ = (
        UniqueConstraint("user_id", "role_id", name="uk_user_role"),
        Index("idx_ur_user", "user_id"),
        Index("idx_ur_role", "role_id"),
    )

    id: Mapped[int] = mapped_column(BigInteger, primary_key=True, autoincrement=True, comment="主键ID")
    user_id: Mapped[int] = mapped_column(BigInteger, comment="用户ID")
    role_id: Mapped[int] = mapped_column(BigInteger, comment="角色ID")
