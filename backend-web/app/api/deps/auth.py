"""
FastAPI依赖注入模块

功能：
1. 提供数据库会话依赖
2. 提供各种服务类的依赖注入
3. 提供用户认证依赖（当前用户、活跃用户、管理员用户）
4. JWT令牌验证
"""
from __future__ import annotations

from collections.abc import AsyncGenerator

from fastapi import Depends, HTTPException, Request, status
from fastapi.security import OAuth2PasswordBearer
from jose import JWTError
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import get_settings
from app.core.security import decode_token
from common.db.session import async_session_maker
from common.models import User, UserRole, UserStatus
from common.schemas.auth import TokenPayload
from common.utils.crypto.security import token_version_matches

settings = get_settings()

oauth2_scheme = OAuth2PasswordBearer(tokenUrl=f"/api/v1/auth/token")


async def get_db_session() -> AsyncGenerator[AsyncSession, None]:
    """获取数据库会话"""
    async with async_session_maker() as session:
        yield session


async def get_current_user(
    token: str = Depends(oauth2_scheme),
    session: AsyncSession = Depends(get_db_session),
) -> User:
    """获取当前用户（并回填 RBAC 超管身份与角色编码）"""
    credentials_exception = HTTPException(
        status_code=status.HTTP_401_UNAUTHORIZED,
        detail="Could not validate credentials",
        headers={"WWW-Authenticate": "Bearer"},
    )
    try:
        payload = TokenPayload(**decode_token(token))
    except (JWTError, ValueError):
        raise credentials_exception
    if payload.sub is None:
        raise credentials_exception
    # 刷新令牌不能当作访问令牌使用
    if payload.type == "refresh":
        raise credentials_exception

    # 查询用户
    from sqlalchemy import select
    result = await session.execute(select(User).where(User.id == int(payload.sub)))
    user = result.scalar_one_or_none()

    if not user:
        raise credentials_exception

    # 令牌版本校验：登出/改密/重置密码后旧令牌立即失效；缺少 ver 声明的旧令牌一律无效
    if not token_version_matches(payload.ver, getattr(user, "token_version", 0) or 0):
        raise credentials_exception

    # RBAC：一次性解析角色绑定并回填超管身份，避免 200+ 处调用点重复查库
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


def require_permission(permission_code: str, *, op: str | None = None):
    """模块级/操作级权限依赖工厂（RBAC）。

    用法：
        Depends(deps.require_permission("items"))          # 模块级，任意操作
        Depends(deps.require_permission("items", op="delete"))  # 操作级，显式指定
        Depends(deps.require_permission("items", op="auto"))    # 按 HTTP 方法自动推导

    判定规则：
    - ADMIN 硬编码拥有全部权限点，短路放行
    - 拥有模块级权限即覆盖其全部操作级（向后兼容历史授权）
    - 未绑定任何角色的历史用户按预设权限集兜底

    Args:
        permission_code: 模块级权限点编码（common/services/rbac/permissions.py）
        op: 操作类型（view/create/update/delete）；传 "auto" 时按请求方法推导；
            None 表示仅校验模块级

    Returns:
        FastAPI 依赖函数，校验通过时返回当前用户。
    """

    async def _permission_checker(
        request: Request,
        current_user: User = Depends(get_current_active_user),
        session: AsyncSession = Depends(get_db_session),
    ) -> User:
        from common.services.rbac.permissions import METHOD_TO_OP, build_operation_code
        from common.services.rbac.service import has_permission

        target_code = permission_code
        if op is not None:
            resolved_op = METHOD_TO_OP.get(request.method.upper(), "view") if op == "auto" else op
            target_code = build_operation_code(permission_code, resolved_op)

        if not await has_permission(session, current_user, target_code):
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail=f"无权限执行该操作（缺少 {target_code} 权限），请联系管理员分配",
            )
        return current_user

    return _permission_checker


def require_role(*role_codes: str, require_all: bool = False):
    """角色依赖工厂（RBAC）。

    与 require_permission 的区别：这里判定的是「绑定了哪些角色」，
    适合「仅运营可操作」「超管或运营都可」这类按角色而非按功能点控制的场景。

    用法：
        Depends(deps.require_role("ADMIN"))                  # 仅超管
        Depends(deps.require_role("ADMIN", "OPERATOR"))      # 任一即可
        Depends(deps.require_role("ADMIN", "OPERATOR", require_all=True))  # 必须全部

    判定规则：
    - ADMIN 角色短路放行（与 require_permission 保持一致）
    - 角色状态必须为 ENABLED（load_user_admin_context 已过滤）
    - 未绑定任何角色的历史用户直接 403

    Args:
        *role_codes: 允许的角色编码，如 "ADMIN"、"OPERATOR"
        require_all: True 表示必须同时绑定全部角色，默认满足其一即可

    Returns:
        FastAPI 依赖函数，校验通过时返回当前用户。
    """
    allowed = tuple(code.strip().upper() for code in role_codes if code and code.strip())

    async def _role_checker(
        current_user: User = Depends(get_current_active_user),
    ) -> User:
        # ADMIN 硬编码放行，避免管理员因角色表异常被锁死
        if current_user.is_admin:
            return current_user

        if not allowed:
            raise HTTPException(
                status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
                detail="角色依赖未配置允许的角色编码",
            )

        user_roles = {code.upper() for code in current_user.role_codes}
        passed = (
            all(code in user_roles for code in allowed)
            if require_all
            else any(code in user_roles for code in allowed)
        )
        if not passed:
            required_text = "、".join(allowed)
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail=f"无权限访问（需要 {'全部' if require_all else '任一'} 角色：{required_text}）",
            )
        return current_user

    return _role_checker


