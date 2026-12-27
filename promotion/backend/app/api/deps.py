"""
推广返佣系统 - FastAPI依赖注入模块

功能：
1. 提供数据库会话依赖
2. 提供用户认证依赖（当前用户、活跃用户、管理员用户）
3. 提供服务类依赖注入
"""
from __future__ import annotations

from collections.abc import AsyncGenerator

from fastapi import Depends, HTTPException, status
from fastapi.security import OAuth2PasswordBearer
from jose import JWTError
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import get_settings
from app.core.security import decode_token
from common.db.session import async_session_maker
from common.models import User, UserStatus
from common.schemas.auth import TokenPayload
from common.utils.crypto.security import token_version_matches

settings = get_settings()

oauth2_scheme = OAuth2PasswordBearer(tokenUrl="/api/v1/auth/token")


async def get_db_session() -> AsyncGenerator[AsyncSession, None]:
    """获取数据库会话"""
    async with async_session_maker() as session:
        yield session


async def get_current_user(
    token: str = Depends(oauth2_scheme),
    session: AsyncSession = Depends(get_db_session),
) -> User:
    """获取当前用户"""
    credentials_exception = HTTPException(
        status_code=status.HTTP_401_UNAUTHORIZED,
        detail="Could not validate credentials",
        headers={"WWW-Authenticate": "Bearer"},
    )
    try:
        payload = TokenPayload(**decode_token(token))
    except (JWTError, ValueError):
        raise credentials_exception
    if payload.sub is None or payload.type == "refresh":
        raise credentials_exception

    from sqlalchemy import select
    result = await session.execute(select(User).where(User.id == int(payload.sub)))
    user = result.scalar_one_or_none()

    if not user:
        raise credentials_exception

    # 令牌版本校验：登出/改密后旧令牌立即失效；缺少 ver 声明的旧令牌一律无效
    if not token_version_matches(payload.ver, getattr(user, "token_version", 0) or 0):
        raise credentials_exception

    # RBAC：回填超管身份（依据 xy_user_roles 绑定，不再读已废弃的 xy_users.role）
    from common.services.rbac.service import load_user_admin_context

    await load_user_admin_context(session, user)
    return user


async def get_current_active_user(current_user: User = Depends(get_current_user)) -> User:
    """获取当前活跃用户（校验启用状态与账号到期时间）。

    expire_at 为 NULL 表示永不过期；超管不受到期限制，避免把自己锁在系统外。
    """
    if current_user.status != UserStatus.ACTIVE:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Inactive user")

    # 账号到期校验：到期后禁止访问业务接口（超管豁免）
    if current_user.expire_at is not None and not current_user.is_admin:
        from common.utils.temporal.time_utils import get_beijing_now_naive

        # expire_at 为 naive datetime（数据库 DateTime 字段），统一按北京时间比较
        if current_user.expire_at < get_beijing_now_naive():
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="账号已到期，请续费后再使用",
            )
    return current_user


async def get_current_admin_user(current_user: User = Depends(get_current_active_user)) -> User:
    """获取当前管理员用户"""
    if not current_user.is_admin:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Admin privileges required")
    return current_user


def get_auth_service(session: AsyncSession = Depends(get_db_session)):
    """获取认证服务"""
    from app.services.auth_service import AuthService
    return AuthService(session)
