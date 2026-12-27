"""
推广返佣系统 - 认证服务

功能：
1. 用户名密码认证
2. 登录失败次数限制（最大10次，锁定30分钟；失败计数在行锁下原子更新）
3. 登录时间记录
4. 访问令牌/刷新令牌生成
"""
from __future__ import annotations

import asyncio
import hmac
from datetime import datetime, timedelta
from hashlib import sha256
from typing import Optional, Tuple

from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core import security
from app.core.config import get_settings
from common.models.user import User
from common.utils.crypto.security import DUMMY_PASSWORD_HASH, verify_password_any
from common.utils.temporal.time_utils import BEIJING_TZ, get_beijing_now

# 登录失败限制配置
MAX_LOGIN_FAIL_COUNT = 10
LOGIN_LOCK_MINUTES = 30
LOGIN_FAIL_MESSAGE = "用户名或密码错误"
LOGIN_LOCKED_MESSAGE = "登录失败次数过多，请稍后再试"

# 账号不存在时用于等耗时校验的占位输入（保证同样执行一次哈希计算）
_TIMING_DUMMY_INPUT = "timing-equalization-dummy"


def _locked_until_beijing(value: Optional[datetime]) -> Optional[datetime]:
    """把库中的锁定截止时间统一成带北京时区的时间（DATETIME 读出为 naive）。"""
    if value is None or value.tzinfo is not None:
        return value
    return value.replace(tzinfo=BEIJING_TZ)


class AuthService:
    """推广返佣系统认证服务"""

    def __init__(self, session: AsyncSession):
        self.session = session
        self.settings = get_settings()

    def _check_login_locked(self, user: User) -> Tuple[bool, Optional[str]]:
        """
        检查用户是否被锁定
        返回: (是否锁定, 锁定提示信息)
        """
        locked_until = _locked_until_beijing(user.login_locked_until)
        if locked_until is not None and locked_until > get_beijing_now():
            # 不暴露剩余锁定时间/剩余尝试次数，避免辅助枚举
            return True, LOGIN_LOCKED_MESSAGE
        return False, None

    async def _handle_login_fail(self, user: User) -> str:
        """
        记录一次登录失败
        返回: 统一错误提示信息（不暴露剩余尝试次数）

        并发的失败请求在行锁上串行化，读取最新计数后再写回，避免互相覆盖（丢更新）；
        上一轮锁定到期后先把计数清零、清掉锁定时间，再从 1 重新计数。
        """
        now = get_beijing_now()
        locked_row = (
            await self.session.execute(
                select(User.login_fail_count, User.login_locked_until)
                .where(User.id == user.id)
                .with_for_update()
            )
        ).first()
        if locked_row is None:
            return LOGIN_FAIL_MESSAGE

        fail_count = int(locked_row.login_fail_count or 0)
        locked_until = _locked_until_beijing(locked_row.login_locked_until)
        is_locked_now = locked_until is not None and locked_until > now

        if is_locked_now:
            # 请求在锁定生效前已通过锁定检查、此刻才落库：只累计次数，不延长锁定时间
            fail_count += 1
        elif locked_until is not None:
            # 上一轮锁定已到期：清零计数与锁定时间，本次失败从 1 重新计数
            fail_count = 1
            locked_until = None
        else:
            fail_count += 1

        if not is_locked_now:
            if fail_count >= MAX_LOGIN_FAIL_COUNT:
                locked_until = now + timedelta(minutes=LOGIN_LOCK_MINUTES)
            else:
                locked_until = None

        # 同步会话内对象状态，提交时一并写回
        user.login_fail_count = fail_count
        user.login_locked_until = locked_until
        await self.session.commit()

        if locked_until is not None and locked_until > now:
            return LOGIN_LOCKED_MESSAGE
        return LOGIN_FAIL_MESSAGE

    async def _reset_login_fail(self, user: User) -> None:
        """登录成功后重置失败次数"""
        if user.login_fail_count > 0 or user.login_locked_until:
            user.login_fail_count = 0
            user.login_locked_until = None
            await self.session.flush()

    async def authenticate_by_username(self, username: str, password: str) -> Tuple[Optional[User], Optional[str]]:
        """
        通过用户名认证
        返回: (用户对象, 错误信息)
        """
        if not username:
            return None, "请输入用户名"
        stmt = select(User).where(func.lower(User.username) == username.lower())
        user = (await self.session.execute(stmt)).scalar_one_or_none()

        if not user:
            # 账号不存在时也执行一次等耗时的哈希校验，避免通过响应耗时枚举账号
            await asyncio.to_thread(
                verify_password_any, password or _TIMING_DUMMY_INPUT, DUMMY_PASSWORD_HASH
            )
            return None, LOGIN_FAIL_MESSAGE

        # 检查是否被锁定
        is_locked, lock_msg = self._check_login_locked(user)
        if is_locked:
            return None, lock_msg

        # 验证密码
        if not await self._verify_user_password(user, password):
            error_msg = await self._handle_login_fail(user)
            return None, error_msg

        # 登录成功，重置失败次数
        await self._reset_login_fail(user)
        return user, None

    async def _verify_user_password(self, user: User, password: Optional[str]) -> bool:
        """验证用户密码（pbkdf2/bcrypt 为 CPU 密集计算，放到线程池执行）"""
        if not password:
            return False
        stored_hash = (user.password_hash or "").strip()
        if len(stored_hash) == 64 and all(c in "0123456789abcdefABCDEF" for c in stored_hash):
            computed_hash = sha256(password.encode("utf-8")).hexdigest()
            return hmac.compare_digest(computed_hash, stored_hash.lower())
        return await asyncio.to_thread(security.verify_password, password, stored_hash)

    async def mark_login(self, user: User) -> None:
        """记录登录时间"""
        user.last_login_at = get_beijing_now()
        await self.session.flush()
        await self.session.commit()

    def create_access_token(self, user: User) -> str:
        """创建访问令牌"""
        payload = {
            "sub": str(user.id),
            "username": user.username,
            "ver": int(getattr(user, "token_version", 0) or 0),
        }
        return security.create_access_token(
            payload,
            expires_delta=timedelta(minutes=self.settings.access_token_expire_minutes),
        )

    def create_refresh_token(self, user: User) -> str:
        """创建刷新令牌"""
        payload = {
            "sub": str(user.id),
            "username": user.username,
            "ver": int(getattr(user, "token_version", 0) or 0),
        }
        return security.create_refresh_token(
            payload,
            expires_delta=timedelta(minutes=self.settings.refresh_token_expire_minutes),
        )
