from __future__ import annotations

from datetime import datetime
from typing import Annotated, Optional

from pydantic import BaseModel, ConfigDict, EmailStr, Field, StringConstraints, ValidationInfo, field_validator

from common.models.user import UserStatus
from common.schemas.common import TimestampSchema
from common.utils.crypto.security import validate_password_strength


class UserBase(BaseModel):
    username: str = Field(max_length=64)
    email: EmailStr
    phone: Optional[str] = Field(default=None, max_length=32)


class UserCreate(UserBase):
    # 用户名去首尾空白后再校验长度：避免全空白用户名绕过「密码不得等于用户名」检查
    username: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=64)]
    password: str = Field(min_length=8, max_length=128)
    verification_code: Optional[str] = Field(default=None, max_length=6, description="邮箱验证码")

    @field_validator("password")
    @classmethod
    def _validate_password_strength(cls, value: str, info: ValidationInfo) -> str:
        error = validate_password_strength(
            value,
            username=str(info.data.get("username") or ""),
            email=str(info.data.get("email") or ""),
        )
        if error:
            raise ValueError(error)
        return value


class AdminUserCreate(UserBase):
    username: str = Field(min_length=1, max_length=64)
    password: str = Field(min_length=8, max_length=128)
    status: UserStatus = UserStatus.ACTIVE
    account_limit: Optional[int] = Field(default=None, ge=1)
    # RBAC 角色ID列表（唯一权限入口）；不传则默认绑定 MEMBER 内置角色
    role_ids: Optional[list[int]] = None
    # 到期日（精确到秒，北京时间 naive）。不传 / null 表示永不过期。
    expire_at: Optional[datetime] = None

    @field_validator("password")
    @classmethod
    def _validate_password_strength(cls, value: str, info: ValidationInfo) -> str:
        error = validate_password_strength(
            value,
            username=str(info.data.get("username") or ""),
            email=str(info.data.get("email") or ""),
        )
        if error:
            raise ValueError(error)
        return value


class UserUpdate(BaseModel):
    # 用户自助更新模型：禁止包含 role / status 等提权敏感字段。
    # 角色、状态等只能由管理员通过 AdminUserUpdate 修改。
    email: Optional[EmailStr] = None
    phone: Optional[str] = Field(default=None, max_length=32)


class AdminUserUpdate(BaseModel):
    username: Optional[str] = Field(default=None, min_length=1, max_length=64)
    email: Optional[EmailStr] = None
    phone: Optional[str] = Field(default=None, max_length=32)
    password: Optional[str] = Field(default=None, min_length=8, max_length=128)
    status: Optional[UserStatus] = None
    account_limit: Optional[int] = Field(default=None, ge=1)
    # RBAC 角色ID列表；不传该字段则不修改绑定（exclude_unset 语义）
    role_ids: Optional[list[int]] = None
    # 到期日（精确到秒，北京时间 naive）。显式传 null 表示清空到期日（永不过期）。
    # 不传该字段则不修改原值（依赖 model_dump(exclude_unset=True)）。
    expire_at: Optional[datetime] = None

    @field_validator("password")
    @classmethod
    def _validate_password_strength(cls, value: Optional[str], info: ValidationInfo) -> Optional[str]:
        if value is None:
            return value
        error = validate_password_strength(
            value,
            username=str(info.data.get("username") or ""),
            email=str(info.data.get("email") or ""),
        )
        if error:
            raise ValueError(error)
        return value


class UserPublic(TimestampSchema, UserBase):
    id: int
    # RBAC 角色编码列表（替代原单值 role 字段）
    role_codes: list[str] = Field(default_factory=list)
    status: UserStatus
    account_limit: Optional[int] = None
    external_id: Optional[str] = None
    last_login_at: Optional[datetime] = None
    expire_at: Optional[datetime] = None

    model_config = ConfigDict(from_attributes=True)
