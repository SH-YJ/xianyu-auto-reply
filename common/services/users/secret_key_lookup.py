"""按分销秘钥查询用户（兼容加密存储的确定性哈希查询）。"""
from __future__ import annotations

from sqlalchemy import select, text
from sqlalchemy.ext.asyncio import AsyncSession

from common.models.user import User
from common.utils.crypto.secret_lookup import secret_key_lookup_hash


async def get_user_by_secret_key(session: AsyncSession, secret_key: str) -> User | None:
    """按分销秘钥定位用户。

    优先使用确定性查询哈希列 ``secret_key_hash`` 做等值查询（加密存储下仍然有效）；
    未命中时回退旧 ``secret_key`` 等值查询，兼容尚未回填哈希的存量数据。
    空秘钥直接返回 ``None``，避免空值参与匹配。
    """
    normalized = (secret_key or "").strip()
    if not normalized:
        return None

    user = (
        await session.execute(
            select(User)
            .where(User.secret_key_hash == secret_key_lookup_hash(normalized))
            .limit(1)
        )
    ).scalar_one_or_none()
    if user is not None:
        return user

    # 兼容迁移前/未回填哈希的历史明文数据：必须用原生 SQL 直接比较数据库列值，
    # 不能走 User.secret_key == normalized（EncryptedString 会把参数重新加密成随机
    # IV 密文，永远无法匹配历史明文记录）。
    try:
        legacy_id = (
            await session.execute(
                text("SELECT id FROM xy_users WHERE secret_key = :key LIMIT 1"),
                {"key": normalized},
            )
        ).scalar_one_or_none()
    except Exception as exc:  # noqa: BLE001 - 兼容回退失败不影响主流程
        logger = __import__("loguru").logger
        logger.warning(f"分销秘钥历史明文回退查询失败: {exc}")
        return None
    if legacy_id is None:
        return None
    user = await session.get(User, int(legacy_id))
    if user is None or (user.secret_key or "").strip() != normalized:
        return None
    return user
