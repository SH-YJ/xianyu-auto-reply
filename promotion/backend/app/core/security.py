"""
推广返佣系统 - 安全模块

功能：
1. 密码哈希和验证（支持bcrypt和pbkdf2_sha256）
2. JWT令牌生成和解析
3. 访问令牌/刷新令牌创建
4. JWT 密钥强度校验（空、弱/占位值或长度不足时直接报错）
"""
from __future__ import annotations

from datetime import datetime, timedelta, timezone
from typing import Any, Dict, Union

import bcrypt
from jose import JWTError, jwt
from passlib.context import CryptContext

from app.core.config import get_settings
from common.utils.crypto.security import is_weak_jwt_secret

pwd_context = CryptContext(schemes=["pbkdf2_sha256"], deprecated="auto")

# HS256 签名密钥的最小长度（字节），与 HMAC-SHA256 的摘要位数对齐
JWT_SECRET_MIN_BYTES = 32

_JWT_SECRET_ERROR_MESSAGE = (
    "JWT_SECRET_KEY 未配置或强度不足（为空、命中已知占位值、或短于 32 字节），推广服务拒绝启动。"
    "请执行 python -c \"import secrets; print(secrets.token_urlsafe(48))\" 生成随机密钥，"
    "写入环境变量 JWT_SECRET_KEY 或服务目录下的 .env 后重启"
)


def ensure_jwt_secret_configured() -> str:
    """校验并返回 JWT 密钥，不合格时直接报错。

    空密钥、已知弱/占位值或长度不足 32 字节的密钥都不能用于签发/校验令牌：
    那样任何人都能伪造任意用户身份。启动时由 lifespan 调用，配置不合格会直接阻止服务启动。
    """
    secret = (get_settings().jwt_secret_key or "").strip()
    if (
        not secret
        or is_weak_jwt_secret(secret)
        or len(secret.encode("utf-8")) < JWT_SECRET_MIN_BYTES
    ):
        raise RuntimeError(_JWT_SECRET_ERROR_MESSAGE)
    return secret


def verify_password(plain_password: str, hashed_password: str) -> bool:
    """验证密码"""
    if hashed_password.startswith("$2") and len(hashed_password) >= 4:
        try:
            return bcrypt.checkpw(plain_password.encode("utf-8"), hashed_password.encode("utf-8"))
        except ValueError:
            return False
    return pwd_context.verify(plain_password, hashed_password)


def get_password_hash(password: str) -> str:
    """获取密码哈希"""
    return pwd_context.hash(password)


def create_access_token(
    subject: Union[str, Dict[str, Any]],
    expires_delta: timedelta | None = None,
) -> str:
    """创建访问令牌"""
    settings = get_settings()
    if isinstance(subject, str):
        to_encode: Dict[str, Any] = {"sub": subject}
    else:
        to_encode = subject.copy()
        to_encode.setdefault("sub", subject.get("sub"))
    to_encode["type"] = "access"

    expires_delta = expires_delta or timedelta(minutes=settings.access_token_expire_minutes)
    expire = datetime.now(tz=timezone.utc) + expires_delta
    to_encode.update({"exp": expire})
    return jwt.encode(to_encode, ensure_jwt_secret_configured(), algorithm=settings.jwt_algorithm)


def create_refresh_token(
    subject: Union[str, Dict[str, Any]],
    expires_delta: timedelta | None = None,
) -> str:
    """创建刷新令牌"""
    settings = get_settings()
    if isinstance(subject, str):
        to_encode: Dict[str, Any] = {"sub": subject, "type": "refresh"}
    else:
        to_encode = subject.copy()
        to_encode.setdefault("sub", subject.get("sub"))
        to_encode["type"] = "refresh"

    expires_delta = expires_delta or timedelta(minutes=settings.refresh_token_expire_minutes)
    expire = datetime.now(tz=timezone.utc) + expires_delta
    to_encode.update({"exp": expire})
    return jwt.encode(to_encode, ensure_jwt_secret_configured(), algorithm=settings.jwt_algorithm)


def decode_token(token: str) -> Dict[str, Any]:
    """解码令牌"""
    settings = get_settings()
    try:
        payload = jwt.decode(token, ensure_jwt_secret_configured(), algorithms=[settings.jwt_algorithm])
    except JWTError as exc:
        raise ValueError("Invalid token") from exc
    return payload
