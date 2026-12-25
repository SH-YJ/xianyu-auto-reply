"""
敏感字段加密存储工具

保护范围：闲鱼 cookie、登录密码、代理密码、分销秘钥等直接凭证。

设计：
1. 主密钥来自环境变量 SECRET_ENCRYPTION_KEY（cryptography.fernet 生成的 urlsafe base64 串）
2. 未配置主密钥：明文直存直读（与历史行为一致，系统照常运行）
3. 配置主密钥：写入自动加密（enc:v1: 前缀），读取自动解密；历史明文读取时原样返回
4. 密文格式 enc:v1:<fernet-token>；前缀同时作为「已加密」标记，迁移幂等

配套：
- EncryptedText / EncryptedString：SQLAlchemy TypeDecorator，模型列声明即可透明加解密
- MASKED_VALUE / is_masked：接口回显掩码（前端原样传回时写入口按「不修改」处理）
- should_keep_value：写入口「掩码/空串 = 保留原值」的统一判定
"""
from __future__ import annotations

import os

from loguru import logger
from sqlalchemy import String, Text
from sqlalchemy.types import TypeDecorator

# 环境变量名与密文前缀
SECRET_ENCRYPTION_ENV = "SECRET_ENCRYPTION_KEY"
ENCRYPTION_PREFIX = "enc:v1:"

# 接口回显掩码：确定性字符串，前端未修改时原样传回，写入口据此保留原值
MASKED_VALUE = "••••••••（已配置，回显已脱敏）"

_warned_no_key = False


def _load_fernet():
    """加载主密钥对应的 Fernet 实例；未配置/无效返回 None（明文模式）

    密钥来源按优先级：
    1. 真实环境变量 SECRET_ENCRYPTION_KEY（docker -e / setx / shell）
    2. 服务目录下 .env（pydantic-settings env_file，本地启动的主通道）
    """
    raw = os.getenv(SECRET_ENCRYPTION_ENV, "").strip()
    if not raw:
        # 环境变量没有时走配置系统（.env 里的值只在 pydantic 字段上，不在 os.environ）
        try:
            from common.core.config import get_settings

            raw = (get_settings().secret_encryption_key or "").strip()
        except Exception:
            raw = ""
    if not raw:
        return None
    try:
        from cryptography.fernet import Fernet

        return Fernet(raw.encode())
    except Exception as e:
        logger.error(f"{SECRET_ENCRYPTION_ENV} 不是有效的 Fernet 密钥，敏感字段退回明文存储: {e}")
        return None


def is_encrypted(value: object) -> bool:
    """判断字符串是否为已加密密文"""
    return isinstance(value, str) and value.startswith(ENCRYPTION_PREFIX)


def is_masked(value: object) -> bool:
    """判断字符串是否为接口回显的掩码值"""
    return isinstance(value, str) and value == MASKED_VALUE


def should_keep_value(value: object) -> bool:
    """写入口统一判定（三态语义）：

    - 掩码值 / None（未提供）= 保留原值不修改（前端回显掩码原样传回时）
    - 空串 = 清空该字段（用户主动删除，如实写入）
    - 其他非空值 = 覆盖
    """
    return value is None or (isinstance(value, str) and is_masked(value))


def encrypt_secret(value: object) -> object:
    """加密写入值：空值原样、密文原样、明文加前缀后加密；未配置主密钥时明文直存"""
    global _warned_no_key
    if not isinstance(value, str) or value == "" or is_encrypted(value):
        return value
    fernet = _load_fernet()
    if fernet is None:
        if not _warned_no_key:
            logger.warning(
                f"未配置 {SECRET_ENCRYPTION_ENV}，敏感字段（cookie/登录密码等）将以明文存储；"
                "请生成密钥并配置环境变量后重启以启用加密"
            )
            _warned_no_key = True
        return value
    return ENCRYPTION_PREFIX + fernet.encrypt(value.encode()).decode()


def decrypt_secret(value: object) -> object:
    """解密读取值：无前缀的历史明文原样返回；解密失败返回原值并告警"""
    if not is_encrypted(value):
        return value
    fernet = _load_fernet()
    if fernet is None:
        logger.error(f"检测到加密数据但未配置 {SECRET_ENCRYPTION_ENV}，无法解密（返回原值）")
        return value
    try:
        return fernet.decrypt(value[len(ENCRYPTION_PREFIX):].encode()).decode()
    except Exception as e:
        logger.error(f"敏感字段解密失败（密钥不匹配或数据损坏），返回原值: {e}")
        return value


def mask_secret(value: object) -> object:
    """接口回显掩码：有值返回固定掩码串，空值返回空串"""
    if isinstance(value, str) and value:
        return MASKED_VALUE
    return value if value is None else ""


class EncryptedText(TypeDecorator):
    """透明加解密的 Text 列：写入自动加密、读取自动解密"""

    impl = Text
    cache_ok = True

    def process_bind_param(self, value, dialect):
        return encrypt_secret(value)

    def process_result_value(self, value, dialect):
        return decrypt_secret(value)


class EncryptedString(TypeDecorator):
    """透明加解密的定长 String 列（用于带唯一索引的短凭证，如分销秘钥）"""

    impl = String
    cache_ok = True

    def __init__(self, length: int, **kwargs):
        # TypeDecorator.__init__ 会把参数转发给 impl 类构造：
        # 传长度而非 String 实例，否则生成 String(length=String(n)) 嵌套
        super().__init__(length, **kwargs)

    def process_bind_param(self, value, dialect):
        return encrypt_secret(value)

    def process_result_value(self, value, dialect):
        return decrypt_secret(value)
