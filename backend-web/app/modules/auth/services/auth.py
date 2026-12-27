"""
认证服务

功能：
1. 用户名/邮箱密码认证
2. 密码验证（支持SHA256和passlib格式）
3. 登录时间记录
4. 访问令牌生成
5. 登录失败次数限制（最大10次，锁定30分钟；失败计数在行锁下原子更新）
"""
from __future__ import annotations

import asyncio
from datetime import datetime, timedelta
from typing import Optional, Tuple

from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core import security
from app.core.config import get_settings
from common.models.user import User
from common.utils.crypto.security import DUMMY_PASSWORD_HASH, verify_password_any
from common.utils.temporal.time_utils import BEIJING_TZ, get_beijing_now

# 登录失败限制配置
MAX_LOGIN_FAIL_COUNT = 10  # 最大失败次数
LOGIN_LOCK_MINUTES = 30  # 锁定时长（分钟）
LOGIN_FAIL_MESSAGE = "用户名或密码错误"
LOGIN_LOCKED_MESSAGE = "登录失败次数过多，请稍后再试"

# 账号不存在时用于等耗时校验的占位输入（保证同样执行一次哈希计算）
_TIMING_DUMMY_INPUT = "timing-equalization-dummy"


async def verify_password_async(plain_password: Optional[str], hashed_password: str) -> bool:
    """在线程池中校验密码（兼容旧版 SHA256 哈希）。

    pbkdf2/bcrypt 是 CPU 密集计算，在异步路由/服务里同步调用会阻塞事件循环，
    统一经 asyncio.to_thread 执行。hashed_password 传入 DUMMY_PASSWORD_HASH 时只消耗等量算力。
    """
    return await asyncio.to_thread(verify_password_any, plain_password or "", hashed_password or "")


async def burn_dummy_password_verify(plain_password: Optional[str]) -> None:
    """执行一次无意义的哈希校验：账号不存在时调用，使响应耗时与「密码错误」接近。"""
    await verify_password_async(plain_password or _TIMING_DUMMY_INPUT, DUMMY_PASSWORD_HASH)


def _locked_until_beijing(value: Optional[datetime]) -> Optional[datetime]:
    """把库中的锁定截止时间统一成带北京时区的时间（DATETIME 读出为 naive）。"""
    if value is None or value.tzinfo is not None:
        return value
    return value.replace(tzinfo=BEIJING_TZ)


def clear_login_lock(user: User) -> None:
    """清除账号的登录锁定状态与失败计数。

    改密/重置密码成功后调用（此时账号已通过身份或邮箱验证），随调用方事务一起提交。
    """
    user.login_fail_count = 0
    user.login_locked_until = None


class AuthService:
    """Encapsulates authentication related domain logic."""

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
            # 不暴露剩余锁定时间，避免辅助枚举/爆破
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
                # 达到最大失败次数，锁定账号（使用北京时间）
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
            await burn_dummy_password_verify(password)
            return None, LOGIN_FAIL_MESSAGE

        # 检查是否被锁定
        is_locked, lock_msg = self._check_login_locked(user)
        if is_locked:
            return None, lock_msg

        # 验证密码
        if not await self.verify_user_password(user, password):
            error_msg = await self._handle_login_fail(user)
            return None, error_msg

        # 旧版 SHA256 哈希在登录成功后升级为 passlib 哈希
        await self._upgrade_legacy_password(user, password)
        # 登录成功，重置失败次数
        await self._reset_login_fail(user)
        return user, None

    async def authenticate_by_email(self, email: str, password: str) -> Tuple[Optional[User], Optional[str]]:
        """
        通过邮箱认证
        返回: (用户对象, 错误信息)
        """
        if not email:
            return None, "请输入邮箱"
        stmt = select(User).where(func.lower(User.email) == email.lower())
        user = (await self.session.execute(stmt)).scalar_one_or_none()

        if not user:
            # 账号不存在时也执行一次等耗时的哈希校验，避免通过响应耗时枚举账号
            await burn_dummy_password_verify(password)
            return None, LOGIN_FAIL_MESSAGE
        
        # 检查是否被锁定
        is_locked, lock_msg = self._check_login_locked(user)
        if is_locked:
            return None, lock_msg
        
        # 验证密码
        if not await self.verify_user_password(user, password):
            error_msg = await self._handle_login_fail(user)
            return None, error_msg
        
        # 旧版 SHA256 哈希在登录成功后升级为 passlib 哈希
        await self._upgrade_legacy_password(user, password)
        # 登录成功，重置失败次数
        await self._reset_login_fail(user)
        return user, None

    async def verify_user_password(self, user: User, password: Optional[str]) -> bool:
        """校验用户密码（在线程池中执行，避免阻塞事件循环）"""
        return await verify_password_async(password, user.password_hash or "")

    async def _upgrade_legacy_password(self, user: User, password: Optional[str]) -> None:
        """登录成功后把旧版 64 位十六进制 SHA256 密码哈希升级为 passlib 哈希。"""
        if not password:
            return
        stored_hash = (user.password_hash or "").strip()
        if len(stored_hash) == 64 and all(c in "0123456789abcdefABCDEF" for c in stored_hash):
            user.password_hash = await asyncio.to_thread(security.get_password_hash, password)
            await self.session.flush()

    async def mark_login(self, user: User) -> None:
        user.last_login_at = get_beijing_now()
        await self.session.flush()
        await self.session.commit()

    def create_access_token(self, user: User) -> str:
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
