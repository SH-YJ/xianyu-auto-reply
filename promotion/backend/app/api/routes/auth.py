"""
推广返佣系统 - 认证API路由

功能：
1. 用户登录（用户名+密码，按 IP 限流）
2. 令牌验证
3. 令牌刷新
"""
from __future__ import annotations

from fastapi import APIRouter, Depends, HTTPException, Request, status
from loguru import logger
from sqlalchemy.ext.asyncio import AsyncSession

from app.api import deps
from app.core.security import decode_token
from common.models.user import User, UserStatus
from common.schemas.auth import TokenPayload
from common.services.system.redis_rate_limit_service import check_sliding_window_limit
from common.utils.crypto.security import token_version_matches
from common.utils.net.http_utils import get_client_ip

router = APIRouter(tags=["认证"])

# 登录按 IP 滑动窗口限流（30 次/分钟）。与 backend-web 登录共用同一命名空间：
# 两个入口撞的是同一份用户凭证，合并计数才能约束跨入口的撞库
LOGIN_IP_RATE_LIMIT_WINDOW_SECONDS = 60
LOGIN_IP_RATE_LIMIT_MAX_REQUESTS = 30
_LOGIN_LOCKED_MESSAGE = "登录失败次数过多，请稍后再试"
# 限流服务（Redis）不可用时的通用提示，不暴露基础设施细节
_SERVICE_UNAVAILABLE_MESSAGE = "服务暂时不可用，请稍后再试"


@router.post("/login")
async def login_user(
    request: Request,
    payload: dict,
    session: AsyncSession = Depends(deps.get_db_session),
):
    """
    用户登录

    支持用户名+密码登录，集成极验滑动验证码校验
    """
    from app.services.auth_service import AuthService
    auth_service = AuthService(session)

    username = payload.get("username")
    password = payload.get("password")

    if not username or not password:
        return {"success": False, "message": "请输入用户名和密码"}

    # 限流服务（Redis）异常时 fail-closed 拒绝请求，与 backend-web 登录、验证码接口策略一致
    try:
        rate_limit = await check_sliding_window_limit(
            "auth:login:ip",
            get_client_ip(request) or "unknown",
            window_seconds=LOGIN_IP_RATE_LIMIT_WINDOW_SECONDS,
            max_requests=LOGIN_IP_RATE_LIMIT_MAX_REQUESTS,
        )
    except Exception as exc:  # noqa: BLE001 - 限流服务异常时拒绝请求，不向上暴露异常细节
        logger.error(f"推广登录 IP 限流检查失败，拒绝请求: {exc}")
        return {"success": False, "message": _SERVICE_UNAVAILABLE_MESSAGE}
    if not rate_limit.allowed:
        return {"success": False, "message": _LOGIN_LOCKED_MESSAGE}

    # 检查是否启用了登录滑动验证码
    from sqlalchemy import select as sa_select
    from common.models.system_setting import SystemSetting
    try:
        captcha_result = await session.execute(
            sa_select(SystemSetting.value).where(SystemSetting.key == "login_captcha_enabled")
        )
        captcha_enabled_str = captcha_result.scalar_one_or_none()
        # 默认开启
        captcha_enabled = captcha_enabled_str in (None, "true", "1")
    except Exception:
        captcha_enabled = True

    # 如果启用了验证码，校验极验滑动验证
    if captcha_enabled:
        from app.api.routes.geetest import check_geetest_verified

        geetest_challenge = payload.get("geetest_challenge")
        if not geetest_challenge:
            return {"success": False, "message": "请完成滑动验证"}

        geetest_ok, geetest_msg = check_geetest_verified(geetest_challenge)
        if not geetest_ok:
            return {"success": False, "message": geetest_msg}

    user, error_message = await auth_service.authenticate_by_username(username, password)

    if not user:
        return {"success": False, "message": error_message or "登录失败"}

    if user.status != UserStatus.ACTIVE:
        return {"success": False, "message": "用户名或密码错误"}

    from common.services.rbac.service import load_user_admin_context
    from common.utils.temporal.time_utils import get_beijing_now_naive

    await load_user_admin_context(session, user)
    if user.expire_at is not None and not user.is_admin:
        if user.expire_at < get_beijing_now_naive():
            return {"success": False, "message": "账号已到期，请续费后再使用"}

    await auth_service.mark_login(user)
    return {
        "success": True,
        "message": "登录成功",
        "token": auth_service.create_access_token(user),
        "refresh_token": auth_service.create_refresh_token(user),
        "user_id": user.id,
        "username": user.username,
        "is_admin": user.is_admin,
        "account_limit": user.account_limit,
    }


@router.get("/verify")
async def verify_token(
    current_user: User = Depends(deps.get_current_active_user),
):
    """验证令牌有效性"""
    return {
        "authenticated": True,
        "user_id": current_user.id,
        "username": current_user.username,
        "is_admin": current_user.is_admin,
        "account_limit": current_user.account_limit,
    }


@router.post("/refresh")
async def refresh_token(
    token: str = Depends(deps.oauth2_scheme),
    session: AsyncSession = Depends(deps.get_db_session),
):
    """刷新令牌"""
    try:
        payload = TokenPayload(**decode_token(token))
    except (Exception, ValueError):
        return {"success": False, "message": "令牌无效"}

    if payload.sub is None or payload.type != "refresh":
        return {"success": False, "message": "令牌无效"}

    from sqlalchemy import select
    result = await session.execute(select(User).where(User.id == int(payload.sub)))
    user = result.scalar_one_or_none()

    if not user or user.status != UserStatus.ACTIVE:
        return {"success": False, "message": "用户不存在或已禁用"}

    # 令牌版本校验：登出/改密后旧刷新令牌立即失效；缺少 ver 声明的旧令牌一律无效
    if not token_version_matches(payload.ver, getattr(user, "token_version", 0) or 0):
        return {"success": False, "message": "刷新令牌已失效"}

    from common.services.rbac.service import load_user_admin_context
    from common.utils.temporal.time_utils import get_beijing_now_naive

    await load_user_admin_context(session, user)
    if user.expire_at is not None and not user.is_admin:
        if user.expire_at < get_beijing_now_naive():
            return {"success": False, "message": "账号已到期，请续费后再使用"}

    from app.services.auth_service import AuthService
    auth_service = AuthService(session)

    return {
        "success": True,
        "token": auth_service.create_access_token(user),
        "refresh_token": auth_service.create_refresh_token(user),
        "user_id": user.id,
        "username": user.username,
        "is_admin": user.is_admin,
        "account_limit": user.account_limit,
    }
