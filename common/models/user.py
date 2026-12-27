"""
用户模型

功能：
1. 定义用户表结构（xy_users）
2. 用户状态枚举（ACTIVE/INACTIVE/SUSPENDED/DELETED）
3. 用户角色枚举（ADMIN/OPERATOR/MEMBER）
4. 关联关系：账号、卡券
"""
from __future__ import annotations

import enum
from datetime import datetime

from sqlalchemy import BigInteger, DateTime, Enum, Index, Integer, String
from sqlalchemy.orm import Mapped, mapped_column, relationship, validates

from common.db.base_class import Base, TimestampMixin
from common.utils.crypto.secret_crypto import EncryptedString
from common.utils.crypto.secret_lookup import secret_key_lookup_hash


class UserStatus(str, enum.Enum):
    ACTIVE = "ACTIVE"
    INACTIVE = "INACTIVE"
    SUSPENDED = "SUSPENDED"
    DELETED = "DELETED"


class UserRole(str, enum.Enum):
    """内置角色编码（与 xy_roles.code 对应）。

    注意：用户的实际角色绑定存于 xy_user_roles 表，本枚举仅用于
    内置角色编码常量与权限点兜底映射，不再是用户表上的持久化字段。
    """

    ADMIN = "ADMIN"
    OPERATOR = "OPERATOR"
    MEMBER = "MEMBER"
    VIEWER = "VIEWER"


class User(TimestampMixin, Base):
    """用户表"""
    __tablename__ = "xy_users"
    __table_args__ = (
        Index("idx_user_created", "created_at"),
    )

    id: Mapped[int] = mapped_column(BigInteger, primary_key=True, autoincrement=True, comment="用户ID")
    external_id: Mapped[str | None] = mapped_column(String(64), index=True, comment="外部ID")
    username: Mapped[str] = mapped_column(String(64), unique=True, index=True, comment="用户名")
    email: Mapped[str] = mapped_column(String(255), unique=True, index=True, comment="邮箱")
    phone: Mapped[str | None] = mapped_column(String(32), comment="手机号")
    password_hash: Mapped[str] = mapped_column(String(255), comment="密码哈希")
    status: Mapped[UserStatus] = mapped_column(
        Enum(UserStatus),
        default=UserStatus.ACTIVE,
        server_default=UserStatus.ACTIVE.value,
        comment="用户状态",
    )
    account_limit: Mapped[int | None] = mapped_column(nullable=True, comment="可添加账号数量")
    last_login_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), comment="最后登录时间")
    login_fail_count: Mapped[int] = mapped_column(default=0, server_default="0", comment="登录失败次数")
    login_locked_until: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), comment="登录锁定截止时间")
    dock_code: Mapped[str | None] = mapped_column(String(32), unique=True, nullable=True, comment='对接码，用于分销商识别')
    # 分销秘钥：32位随机字符，全局唯一，支持更换；用于分销接口的身份校验。
    # 加密存储（EncryptedString），密文长度约200字符，列宽经迁移扩到 VARCHAR(400)
    secret_key: Mapped[str | None] = mapped_column(EncryptedString(400), unique=True, nullable=True, comment='分销秘钥，32位随机字符，全局唯一')
    # 加密存储后密文因随机 IV 不唯一，等值查询与唯一约束改由确定性哈希列承担：
    # 明文经 secret_key_lookup_hash 计算，写入 secret_key 时由 @validates 自动同步维护。
    secret_key_hash: Mapped[str | None] = mapped_column(
        String(64),
        nullable=True,
        unique=True,
        index=True,
        comment='分销秘钥确定性查询哈希',
    )
    # 账号到期日（精确到时分秒）：NULL 表示永不过期；到期后 WebSocket 不再连接并自动禁用账号
    expire_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True, comment='账号到期日（精确到秒，NULL=永不过期）')
    token_version: Mapped[int] = mapped_column(Integer, nullable=False, default=0, server_default="0", comment="令牌版本号，登出/改密后递增使旧令牌失效")

    # 关系定义 - 无外键约束，通过代码控制数据一致性
    accounts: Mapped[list["XYAccount"]] = relationship(
        "XYAccount",
        primaryjoin="User.id == XYAccount.owner_id",
        foreign_keys="XYAccount.owner_id",
        back_populates="owner",
        viewonly=True,
    )
    cards: Mapped[list["Card"]] = relationship(
        "Card",
        primaryjoin="User.id == Card.user_id",
        foreign_keys="Card.user_id",
        back_populates="user",
        viewonly=True,
    )

    @validates("secret_key")
    def _sync_secret_key_hash(self, _key: str, value: str | None) -> str | None:
        """secret_key 赋值时同步维护确定性查询哈希（空值置 NULL）。

        注意：仅赋值 secret_key_hash 不触发本校验器，不会递归；对象从数据库加载
        不走属性赋值事件，已落库的哈希不会被改写。
        """
        if isinstance(value, str) and value.strip():
            self.secret_key_hash = secret_key_lookup_hash(value)
        else:
            self.secret_key_hash = None
        return value

    # 超管身份：非持久化属性，由查询层（deps.get_current_user 等）依据
    # xy_user_roles 是否绑定 ADMIN 角色填充；未填充时按非超管处理。
    is_admin: bool = False

    @property
    def role_codes(self) -> list[str]:
        """已绑定的角色编码列表（由查询层按需填充，默认空）。"""
        return getattr(self, "_role_codes", [])

    def set_admin_context(self, *, is_admin: bool, role_codes: list[str] | None = None) -> None:
        """由查询层回填超管身份与角色编码（避免各处重复查库）。"""
        self.is_admin = bool(is_admin)
        self._role_codes = list(role_codes or [])

