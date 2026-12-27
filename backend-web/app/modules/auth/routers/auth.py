"""
认证API路由

功能：
1. 用户登录（用户名/邮箱+密码）
2. 令牌验证
3. 用户注册
4. 用户登出
"""
import asyncio

from fastapi import APIRouter, Depends, HTTPException, Request, status
from loguru import logger
from pydantic import BaseModel
from sqlalchemy.ext.asyncio import AsyncSession

from app.api import deps
from app.modules.accounts.routers.captcha import check_email_code
from app.core.security import decode_token, get_password_hash
from common.models.user import User, UserStatus
from common.schemas.auth import LoginRequest, LoginResponse, VerifyResponse
from common.schemas.common import ApiResponse
from common.schemas.user import UserCreate, UserPublic
from app.modules.auth.services.auth import AuthService, clear_login_lock
from app.modules.system.services.system_setting import SystemSettingService
from app.modules.auth.services.user import UserService
from common.services.rbac.service import (
    get_keep_alive_paths,
    get_user_permission_codes,
    load_user_admin_context,
)
from app.modules.auth.services.user_login_log import (
    LOGIN_METHOD_EMAIL_CODE,
    LOGIN_METHOD_EMAIL_PASSWORD,
    LOGIN_METHOD_USERNAME_PASSWORD,
    UserLoginLogService,
)
from common.utils.net.http_utils import get_client_ip
from common.utils.crypto.security import token_version_matches, validate_password_strength
from common.services.system.redis_rate_limit_service import check_sliding_window_limit

router = APIRouter(tags=["auth"])

# 系统设置里的开关统一存成字符串（"true"/"false"/"1"/"0"），
# 缺省（None 或空串）一律按关闭处理，与前端 ToggleSetting 的默认值保持一致
_TRUE_SETTING_VALUES = {"true", "1", "yes", "on"}

# 账号不存在/密码错误统一返回的通用文案集合，避免登录接口泄露账号是否存在
_GENERIC_LOGIN_MESSAGES = {"用户名或密码错误", "邮箱或密码错误"}
_LOGIN_LOCKED_MESSAGE = "登录失败次数过多，请稍后再试"
# 限流服务（Redis）不可用时的通用提示，不暴露基础设施细节
_SERVICE_UNAVAILABLE_MESSAGE = "服务暂时不可用，请稍后再试"


def _is_setting_enabled(value: object) -> bool:
    """把系统设置中的字符串布尔值解析成 bool"""
    if value is None:
        return False
    if isinstance(value, bool):
        return value
    return str(value).strip().lower() in _TRUE_SETTING_VALUES


class ResetPasswordRequest(BaseModel):
    """重置密码请求"""
    email: str
    verification_code: str
    new_password: str


@router.post("/login", response_model=LoginResponse)
async def login_user(
    payload: LoginRequest,
    request: Request,
    auth_service: AuthService = Depends(deps.get_auth_service),
    session: AsyncSession = Depends(deps.get_db_session),
    login_log_service: UserLoginLogService = Depends(deps.get_user_login_log_service),
) -> LoginResponse:
    user: User | None = None
    error_message: str | None = None

    client_ip = get_client_ip(request)

    # 解析登录方式与登录账号（用于写入用户登录日志）
    if payload.username and payload.password:
        login_method = LOGIN_METHOD_USERNAME_PASSWORD
    elif payload.email and payload.password:
        login_method = LOGIN_METHOD_EMAIL_PASSWORD
    elif payload.email and payload.verification_code:
        login_method = LOGIN_METHOD_EMAIL_CODE
    else:
        login_method = LOGIN_METHOD_USERNAME_PASSWORD
    login_account = payload.username or payload.email

    async def fail_login(message: str) -> LoginResponse:
        """记录失败登录日志（成功/失败都必须落库）并返回统一失败响应。"""
        await login_log_service.record(
            login_method=login_method,
            success=False,
            owner_id=None,
            login_account=login_account,
            client_ip=client_ip,
            result_message=message,
        )
        return LoginResponse(success=False, message=message)

    # 检查是否启用了登录滑动验证码
    from app.modules.system.services.system_setting import SystemSettingService
    setting_service = SystemSettingService(session)
    all_settings = await setting_service.list_settings()
    captcha_enabled_str = all_settings.get("login_captcha_enabled")
    captcha_enabled = captcha_enabled_str in (None, "true", "1")  # 默认开启

    # IP 维度滑动窗口限流（防单 IP 高频撞库）。限流服务（Redis）异常时 fail-closed 拒绝登录，
    # 与验证码发送、公开状态接口的策略保持一致；被限流的请求不写登录日志，
    # 避免高频刷接口时把登录日志表刷满。
    try:
        rate_limit = await check_sliding_window_limit(
            "auth:login:ip",
            client_ip or "unknown",
            window_seconds=60,
            max_requests=30,
        )
    except Exception as exc:  # noqa: BLE001 - 限流服务异常时拒绝请求，不向上暴露异常细节
        logger.error(f"登录 IP 限流检查失败，拒绝本次登录请求: {exc}")
        return LoginResponse(success=False, message=_SERVICE_UNAVAILABLE_MESSAGE)
    if not rate_limit.allowed:
        return LoginResponse(success=False, message=_LOGIN_LOCKED_MESSAGE)

    # 账号密码登录和邮箱密码登录需要验证滑动验证码
    if payload.username and payload.password:
        # 账号密码登录 - 需要滑动验证（如果开启）
        if captcha_enabled:
            from app.modules.accounts.routers.geetest import check_geetest_verified

            if not payload.geetest_challenge:
                return await fail_login("请完成滑动验证")

            geetest_ok, geetest_msg = check_geetest_verified(payload.geetest_challenge)
            if not geetest_ok:
                return await fail_login(geetest_msg)

        user, error_message = await auth_service.authenticate_by_username(payload.username, payload.password)
    elif payload.email and payload.password:
        # 邮箱密码登录 - 需要滑动验证（如果开启）
        if captcha_enabled:
            from app.modules.accounts.routers.geetest import check_geetest_verified

            if not payload.geetest_challenge:
                return await fail_login("请完成滑动验证")

            geetest_ok, geetest_msg = check_geetest_verified(payload.geetest_challenge)
            if not geetest_ok:
                return await fail_login(geetest_msg)

        user, error_message = await auth_service.authenticate_by_email(payload.email, payload.password)
    elif payload.email and payload.verification_code:
        # 邮箱验证码登录
        # 验证验证码
        code_valid, code_msg = check_email_code(payload.email, payload.verification_code, "login")
        if not code_valid:
            return await fail_login(code_msg)

        # 根据邮箱查找用户
        user_service = UserService(session)
        user = await user_service.get_by_email(payload.email)
        if not user:
            return await fail_login("验证码错误或邮箱不可用")
    else:
        return await fail_login("请提供有效的登录信息")

    if not user:
        # 账号不存在与密码错误统一为通用文案；仅保留锁定/限流与前置校验提示
        if not error_message or error_message in _GENERIC_LOGIN_MESSAGES:
            error_message = "用户名或密码错误"
        return await fail_login(error_message)

    if user.status != UserStatus.ACTIVE:
        # 不泄露账号禁用状态，与凭证错误保持同一文案
        return await fail_login("用户名或密码错误")

    # RBAC：回填超管身份（依据角色绑定），供 is_admin 返回与权限解析使用
    await load_user_admin_context(session, user)

    await auth_service.mark_login(user)
    # 记录成功登录日志
    await login_log_service.record(
        login_method=login_method,
        success=True,
        owner_id=user.id,
        login_account=user.username or login_account,
        client_ip=client_ip,
        result_message="登录成功",
    )
    # RBAC：解析用户模块级权限点，供前端菜单显隐与路由守卫使用
    permissions = sorted(await get_user_permission_codes(session, user))
    return LoginResponse(
        success=True,
        message="登录成功",
        token=auth_service.create_access_token(user),
        refresh_token=auth_service.create_refresh_token(user),
        user_id=user.id,
        username=user.username,
        is_admin=user.is_admin,
        account_limit=user.account_limit,
        permissions=permissions,
        role_codes=list(user.role_codes),
    )


@router.get("/verify", response_model=VerifyResponse)
async def verify_token(
    request: Request,
    session: AsyncSession = Depends(deps.get_db_session),
) -> VerifyResponse:
    auth_header = request.headers.get("Authorization")
    if not auth_header or not auth_header.startswith("Bearer "):
        return VerifyResponse(authenticated=False)

    token = auth_header.split(" ", 1)[1]
    try:
        payload = decode_token(token)
    except ValueError:
        return VerifyResponse(authenticated=False)

    # 刷新令牌不能当作访问令牌验证通过
    if payload.get("type") == "refresh":
        return VerifyResponse(authenticated=False)

    sub = payload.get("sub")
    if not sub:
        return VerifyResponse(authenticated=False)

    user = await session.get(User, int(sub))
    if not user or user.status != UserStatus.ACTIVE:
        return VerifyResponse(authenticated=False)

    # 令牌版本校验：登出/改密后旧令牌立即失效；缺少 ver 声明的旧令牌一律无效
    if not token_version_matches(payload.get("ver"), user.token_version):
        return VerifyResponse(authenticated=False)

    # RBAC：回填超管身份，随 verify 返回权限点，前端路由守卫每次挂载刷新权限
    await load_user_admin_context(session, user)
    permissions = sorted(await get_user_permission_codes(session, user))
    # 页面缓存由管理员在「权限管理」里按菜单配置，默认不开启
    keep_alive_paths = await get_keep_alive_paths(session)
    return VerifyResponse(
        authenticated=True,
        user_id=user.id,
        username=user.username,
        is_admin=user.is_admin,
        account_limit=user.account_limit,
        permissions=permissions,
        role_codes=list(user.role_codes),
        keep_alive_paths=keep_alive_paths,
    )


@router.post("/logout", response_model=ApiResponse)
async def logout_user(
    request: Request,
    session: AsyncSession = Depends(deps.get_db_session),
) -> ApiResponse:
    """退出登录：递增令牌版本号，使当前用户已签发的令牌立即失效。

    不强制依赖鉴权，避免过期令牌无法登出；任何异常都不阻断登出响应。
    """
    auth_header = request.headers.get("Authorization")
    if not auth_header or not auth_header.startswith("Bearer "):
        return ApiResponse(success=True, message="已退出登录")

    token = auth_header.split(" ", 1)[1]
    try:
        # 允许过期令牌：已过期的访问令牌也要能登出撤销（仍会校验签名）
        payload = decode_token(token, verify_exp=False)
        sub = payload.get("sub")
        if sub:
            user = await session.get(User, int(sub))
            # 仅当令牌版本与用户当前版本一致（且带 ver 声明）时才递增，避免旧令牌反复登出造成无效写库
            if user and token_version_matches(payload.get("ver"), user.token_version):
                user.token_version = int(user.token_version or 0) + 1
                await session.commit()
    except Exception as e:  # noqa: BLE001 - 登出必须尽力而为，不向客户端报错
        from loguru import logger

        logger.warning(f"退出登录时使令牌失效失败: {e}")
        try:
            await session.rollback()
        except Exception:  # noqa: BLE001
            pass
    return ApiResponse(success=True, message="已退出登录")


@router.post("/refresh", response_model=LoginResponse)
async def refresh_token(
    request: Request,
    session: AsyncSession = Depends(deps.get_db_session),
    auth_service: AuthService = Depends(deps.get_auth_service),
) -> LoginResponse:
    """刷新访问令牌"""
    auth_header = request.headers.get("Authorization")
    if not auth_header or not auth_header.startswith("Bearer "):
        return LoginResponse(success=False, message="未提供刷新令牌")

    refresh_token = auth_header.split(" ", 1)[1]
    try:
        payload = decode_token(refresh_token)
    except ValueError:
        return LoginResponse(success=False, message="刷新令牌无效")

    # 验证是否为refresh token
    if payload.get("type") != "refresh":
        return LoginResponse(success=False, message="令牌类型错误")

    sub = payload.get("sub")
    if not sub:
        return LoginResponse(success=False, message="刷新令牌无效")

    user = await session.get(User, int(sub))
    if not user or user.status != UserStatus.ACTIVE:
        return LoginResponse(success=False, message="用户不存在或已被禁用")

    # 令牌版本校验：登出/改密后旧刷新令牌立即失效；缺少 ver 声明的旧令牌一律无效
    if not token_version_matches(payload.get("ver"), user.token_version):
        return LoginResponse(success=False, message="刷新令牌已失效")

    # RBAC：回填超管身份后再签发/返回
    await load_user_admin_context(session, user)

    # 生成新的access token和refresh token
    return LoginResponse(
        success=True,
        message="令牌刷新成功",
        token=auth_service.create_access_token(user),
        refresh_token=auth_service.create_refresh_token(user),
        user_id=user.id,
        username=user.username,
        is_admin=user.is_admin,
        account_limit=user.account_limit,
        permissions=sorted(await get_user_permission_codes(session, user)),
        role_codes=list(user.role_codes),
    )


@router.get("/check-default-password", response_model=ApiResponse)
async def check_default_password(
    current_user: User = Depends(deps.require_role("ADMIN")),
    auth_service: AuthService = Depends(deps.get_auth_service),
) -> ApiResponse:
    """
    检查管理员密码是否为默认值（admin123）
    仅管理员可调用，返回 data.is_default 表示是否为默认密码
    """
    is_default = await auth_service.verify_user_password(current_user, "admin123")
    return ApiResponse(
        success=True,
        message="检查完成",
        data={"is_default": is_default},
    )


@router.post("/register", response_model=ApiResponse, status_code=status.HTTP_201_CREATED)
async def register_user(
    payload: UserCreate,
    user_service: UserService = Depends(deps.get_user_service),
    setting_service: SystemSettingService = Depends(deps.get_system_setting_service),
) -> ApiResponse:
    # 「允许用户注册」开关此前只在前端生效（隐藏注册入口），
    # 接口本身始终开放，直接 POST 依然能建号，这里补上服务端校验
    settings = await setting_service.list_settings()
    if not _is_setting_enabled(settings.get("registration_enabled")):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="系统未开放注册，请联系管理员",
        )

    # 验证邮箱验证码
    if payload.email and payload.verification_code:
        code_valid, code_msg = check_email_code(payload.email, payload.verification_code, "register")
        if not code_valid:
            raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=code_msg)
    elif payload.email:
        # 有邮箱但没有验证码
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="请输入邮箱验证码")
    
    # 检查用户名是否已存在
    existing = await user_service.get_by_username(payload.username)
    if existing:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail="用户名已被注册")
    
    # 检查邮箱是否已存在
    if payload.email:
        existing_email = await user_service.get_by_email(payload.email)
        if existing_email:
            raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail="邮箱已被注册")
    
    await user_service.create(payload)
    return ApiResponse(success=True, message="注册成功")


@router.post("/reset-password", response_model=ApiResponse)
async def reset_password(
    payload: ResetPasswordRequest,
    session: AsyncSession = Depends(deps.get_db_session),
) -> ApiResponse:
    """重置密码（通过邮箱验证码）

    业务错误统一以 HTTP 200 + success=False 返回，由前端展示具体消息。
    """
    # 先查用户并校验新密码强度，通过后才消费验证码：
    # 密码不合规时不会白白作废用户已收到的验证码
    user_service = UserService(session)
    user = await user_service.get_by_email(payload.email)
    password_error = validate_password_strength(
        payload.new_password,
        username=(user.username if user else ""),
        email=payload.email,
    )
    if password_error:
        return ApiResponse(success=False, message=password_error)

    # 验证邮箱验证码（校验成功后会消费该验证码）。邮箱未注册时同样先走验证码校验，
    # 响应与「验证码错误」保持一致，不泄露账号是否存在
    code_valid, code_msg = check_email_code(payload.email, payload.verification_code, "reset_password")
    if not code_valid:
        return ApiResponse(success=False, message=code_msg)
    if not user:
        return ApiResponse(success=False, message="验证码错误或已失效")

    # 更新密码（直接操作 ORM 对象后 commit），使已签发的旧令牌立即失效，
    # 并清除登录锁定状态与失败计数（身份已通过邮箱验证）
    user.password_hash = await asyncio.to_thread(get_password_hash, payload.new_password)
    user.token_version = int(user.token_version or 0) + 1
    clear_login_lock(user)
    await session.commit()

    return ApiResponse(success=True, message="密码重置成功")
