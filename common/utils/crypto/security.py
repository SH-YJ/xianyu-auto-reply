"""
安全工具模块

功能：
1. 密码哈希和验证（支持bcrypt和pbkdf2_sha256）
2. JWT令牌生成和解析
3. 访问令牌创建
4. 密码强度策略与 JWT 弱密钥检查
"""
from __future__ import annotations

import hashlib
import hmac
import secrets
import string
import unicodedata
from datetime import datetime, timedelta, timezone
from typing import Any, Dict, Union

import bcrypt
from jose import JWTError, jwt
from loguru import logger
from passlib.context import CryptContext

from common.core.config import get_settings

pwd_context = CryptContext(schemes=["pbkdf2_sha256"], deprecated="auto")

# 秘钥生成可用字符集：大小写字母 + 数字
_SECRET_KEY_ALPHABET = string.ascii_letters + string.digits


def generate_secret_key(length: int = 32) -> str:
    """生成随机分销/提货秘钥（大小写字母+数字）

    使用 secrets 保证密码学随机性，全局唯一性由数据库 UNIQUE 约束 + 生成端重试保证。

    Args:
        length: 秘钥长度，默认 32 位

    Returns:
        随机秘钥字符串
    """
    return ''.join(secrets.choice(_SECRET_KEY_ALPHABET) for _ in range(length))


# 已知的弱/占位 JWT 密钥（公开可见的示例值，任何人都能据此伪造令牌）。
# 命中其一、或为空、或长度过短，均视为不安全：数据库托管的密钥命中时会被自动替换为随机值，
# 签发/验签入口在 production 环境会直接拒绝使用（见 _resolve_jwt_signing_secret）。
WEAK_JWT_SECRETS: frozenset[str] = frozenset({
    "change-me",
    "change-me-in-production-please",
    "your-secret-key",
    "your-secret-key-change-me-to-a-random-string",
    "changeme",
    "secret",
})

# 低于该长度的密钥视为过弱
_MIN_JWT_SECRET_LENGTH = 16

# 视为生产环境的 ENVIRONMENT 取值（不区分大小写）
_PRODUCTION_ENVIRONMENTS = frozenset({"production", "prod"})

_weak_jwt_secret_logged = False


def is_weak_jwt_secret(secret: str | None) -> bool:
    """判断 JWT 密钥是否为弱/默认值。

    Args:
        secret: 待校验的密钥字符串

    Returns:
        True 表示密钥为空、过短或命中已知占位值（不安全）；False 表示为可接受的强密钥。
    """
    if not secret or len(secret) < _MIN_JWT_SECRET_LENGTH:
        return True
    return secret in WEAK_JWT_SECRETS


def is_production_environment(settings: Any) -> bool:
    """根据配置实例的 environment 字段判断是否为生产环境（不区分大小写）。"""
    environment = str(getattr(settings, "environment", "") or "").strip().lower()
    return environment in _PRODUCTION_ENVIRONMENTS


def _resolve_jwt_signing_secret(settings: Any) -> str:
    """返回签发/验签使用的密钥，并在入口处执行弱密钥检查。

    - ENVIRONMENT=production：密钥为空或为弱/占位值时直接抛 RuntimeError，拒绝签发/验签；
    - 其他环境：记录一次 error 后放行，便于本地开发。

    Args:
        settings: 提供 jwt_secret_key 的配置实例。
    """
    global _weak_jwt_secret_logged

    secret = getattr(settings, "jwt_secret_key", "") or ""
    if is_weak_jwt_secret(secret):
        message = (
            "JWT 签名密钥为空或为已知弱/占位值，不能用于签发/验签："
            "backend-web 的密钥由数据库自动托管，出现此错误说明启动时的密钥初始化未完成；"
            "其他服务请通过配置提供足够长的随机密钥"
        )
        if is_production_environment(settings):
            raise RuntimeError(message)
        if not _weak_jwt_secret_logged:
            _weak_jwt_secret_logged = True
            logger.error(f"{message}（当前非生产环境，已记录并放行）")
    return secret


def generate_jwt_secret() -> str:
    """生成一个强随机 JWT 密钥（64位十六进制，等价于 32 字节熵）。"""
    return secrets.token_hex(32)


def token_version_matches(token_ver: Any, current_version: Any) -> bool:
    """比对令牌版本：缺少 ver 声明的令牌一律视为无效。

    升级前签发的令牌没有 ver 声明，不能按版本 0 放行，否则登出/改密后仍可继续使用；
    受影响的用户需要重新登录一次。

    Args:
        token_ver: 令牌载荷中的 ver 声明。
        current_version: 用户当前的 token_version。

    Returns:
        令牌版本与用户当前版本一致时返回 True。
    """
    if token_ver is None or isinstance(token_ver, bool):
        return False
    try:
        return int(token_ver) == int(current_version or 0)
    except (TypeError, ValueError, OverflowError):
        return False


# 用户不存在时用于等耗时校验的哑哈希：固定的合法 pbkdf2_sha256 串（29000 轮，与默认轮数一致）。
# 登录接口对不存在的账号也执行一次校验，使响应耗时与「密码错误」接近，避免通过计时枚举账号。
DUMMY_PASSWORD_HASH = "$pbkdf2-sha256$29000$SqMVKKPMRDqv0w395RXbow$ojqQrd2stPiiXsOaYK0DkS3aHrt3Es3xgrUYzoUChH4"


def verify_password(plain_password: str, hashed_password: str) -> bool:
    """验证密码"""
    if hashed_password.startswith("$2") and len(hashed_password) >= 4:
        try:
            return bcrypt.checkpw(plain_password.encode("utf-8"), hashed_password.encode("utf-8"))
        except ValueError:
            return False
    return pwd_context.verify(plain_password, hashed_password)


def verify_password_any(plain_password: str, hashed_password: str) -> bool:
    """验证密码，兼容旧版 64 位十六进制 SHA256 哈希与 passlib/bcrypt 哈希。

    旧库中历史用户密码为 SHA256(plain) 的十六进制串，登录成功后会升级为
    passlib 哈希；本函数只做校验，不修改数据。
    """
    plain = plain_password or ""
    stored = (hashed_password or "").strip()
    if not plain or not stored:
        return False
    if len(stored) == 64 and all(c in "0123456789abcdefABCDEF" for c in stored):
        digest = hashlib.sha256(plain.encode("utf-8")).hexdigest()
        return hmac.compare_digest(digest, stored.lower())
    try:
        return verify_password(plain, stored)
    except Exception:  # noqa: BLE001 - 哈希格式异常统一视为验证失败
        return False


def get_password_hash(password: str) -> str:
    """生成密码哈希"""
    return pwd_context.hash(password)


# 常见弱口令集合（小写比较）
_COMMON_WEAK_PASSWORDS: frozenset[str] = frozenset({
    "12345678",
    "123456789",
    "1234567890",
    "password",
    "password123",
    "password1234",
    "admin123",
    "admin1234",
    "admin888",
    "qwerty123",
    "qwerty12345",
    "11111111",
    "00000000",
    "66666666",
    "88888888",
    "abc12345",
    "abc123456",
    "123456abc",
    "a12345678",
    "iloveyou",
    "letmein123",
    "welcome123",
    "1q2w3e4r",
    "q1w2e3r4",
    # 中文数字顺序弱口令（NFKC 不会把汉字数字还原成 ASCII 数字，需显式列出）
    "一二三四五六七八",
    "一二三四五六七八九",
    "一二三四五六七八九十",
})

_PASSWORD_MIN_LENGTH = 8
_PASSWORD_MAX_LENGTH = 128


def _normalize_for_policy(value: str) -> str:
    """策略判断用的归一化副本：NFKC + 去首尾空白（全角等兼容字符还原为标准形式）。

    仅用于密码强度/弱口令判断。哈希与存储必须使用原始密码，否则存量用户将无法登录。
    """
    return unicodedata.normalize("NFKC", value).strip()


def validate_password_strength(password: str, *, username: str = "", email: str = "") -> str | None:
    """校验密码强度与可预测性。

    长度按原始密码计算；弱口令黑名单、全数字、与用户名/邮箱相同等判断在
    「NFKC 归一化 + 去首尾空白」的副本上进行，用于拦截全角字符变体、Unicode 数字和首尾空格。
    本函数不修改传入的密码。

    Args:
        password: 待校验的明文密码
        username: 同账号用户名（用于拒绝与用户名相同的密码）
        email: 同账号邮箱（用于拒绝与邮箱前缀相同的密码）

    Returns:
        通过返回 None；不通过返回中文错误提示。
    """
    if not isinstance(password, str) or len(password) < _PASSWORD_MIN_LENGTH:
        return f"密码长度不能少于{_PASSWORD_MIN_LENGTH}位"
    if len(password) > _PASSWORD_MAX_LENGTH:
        return f"密码长度不能超过{_PASSWORD_MAX_LENGTH}位"

    normalized = _normalize_for_policy(password)
    if not normalized:
        return "密码不能全部为空白字符"

    lowered = normalized.lower()
    if lowered in _COMMON_WEAK_PASSWORDS:
        return "密码过于简单，请使用更复杂的密码"
    if username and lowered == _normalize_for_policy(username).lower():
        return "密码不能与用户名相同"
    if email and "@" in email:
        local_part = _normalize_for_policy(email.split("@", 1)[0]).lower()
        if local_part and lowered == local_part:
            return "密码不能与邮箱前缀相同"
    if normalized.isdigit():
        return "密码不能全部为数字"
    if len(set(normalized)) == 1:
        return "密码不能全部为相同字符"
    return None


def create_access_token(
    subject: Union[str, Dict[str, Any]],
    expires_delta: timedelta | None = None,
    settings: Any = None,
) -> str:
    """创建访问令牌

    Args:
        subject: 令牌主体（字符串或包含 sub 的字典）
        expires_delta: 过期时长，默认取配置的 access_token_expire_minutes
        settings: 配置实例。默认用 common 配置；backend-web 等服务应传入各自的
            配置实例（其 jwt_secret_key 在启动时已由数据库托管写回），以保证签名密钥一致。
    """
    settings = settings or get_settings()
    if isinstance(subject, str):
        to_encode: Dict[str, Any] = {"sub": subject}
    else:
        to_encode = subject.copy()
        to_encode.setdefault("sub", subject.get("sub"))

    # 强制标记令牌类型，防止 refresh token 被当作 access token 使用
    to_encode["type"] = "access"
    expires_delta = expires_delta or timedelta(minutes=settings.access_token_expire_minutes)
    expire = datetime.now(tz=timezone.utc) + expires_delta
    to_encode.update({"exp": expire})
    return jwt.encode(
        to_encode, _resolve_jwt_signing_secret(settings), algorithm=settings.jwt_algorithm
    )


def create_refresh_token(
    subject: Union[str, Dict[str, Any]],
    expires_delta: timedelta | None = None,
    settings: Any = None,
) -> str:
    """创建刷新令牌

    Args:
        subject: 令牌主体（字符串或包含 sub 的字典）
        expires_delta: 过期时长，默认取配置的 refresh_token_expire_minutes
        settings: 配置实例。默认用 common 配置；backend-web 等服务应传入各自的配置实例。
    """
    settings = settings or get_settings()
    if isinstance(subject, str):
        to_encode: Dict[str, Any] = {"sub": subject, "type": "refresh"}
    else:
        to_encode = subject.copy()
        to_encode.setdefault("sub", subject.get("sub"))
        to_encode["type"] = "refresh"

    expires_delta = expires_delta or timedelta(minutes=settings.refresh_token_expire_minutes)
    expire = datetime.now(tz=timezone.utc) + expires_delta
    to_encode.update({"exp": expire})
    return jwt.encode(
        to_encode, _resolve_jwt_signing_secret(settings), algorithm=settings.jwt_algorithm
    )


def decode_token(token: str, settings: Any = None, *, verify_exp: bool = True) -> Dict[str, Any]:
    """解析令牌

    Args:
        token: 待解析的 JWT 字符串
        settings: 配置实例。默认用 common 配置；backend-web 等服务应传入各自的配置实例。
        verify_exp: 是否校验过期时间。登出场景传 False 以允许已过期令牌仍能撤销，
            但仍会校验签名。
    """
    settings = settings or get_settings()
    options = None if verify_exp else {"verify_exp": False}
    try:
        payload = jwt.decode(
            token,
            _resolve_jwt_signing_secret(settings),
            algorithms=[settings.jwt_algorithm],
            options=options,
        )
    except JWTError as exc:
        raise ValueError("Invalid token") from exc
    return payload
