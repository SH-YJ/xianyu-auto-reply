"""
敏感字段加密存储工具

保护范围：闲鱼 cookie、登录密码、代理密码、分销秘钥等直接凭证。

设计：
1. 主密钥来自环境变量 SECRET_ENCRYPTION_KEY（cryptography.fernet 生成的 urlsafe base64 串）
2. 未配置主密钥：明文直存直读（与历史行为一致，系统照常运行）
3. 配置主密钥：写入自动加密（enc:v1: 前缀），读取自动解密；历史明文读取时原样返回
4. 密文格式 enc:v1:<fernet-token>；前缀同时作为「已加密」标记，迁移幂等
5. fail-closed：密钥已配置但不可用时不退回明文存储，由启动自检（common/db/init_database.py）
   抛出 EncryptionKeyError 阻止启动；启动探测还会校验库中已有密文能否用当前密钥解密

配套：
- EncryptedText / EncryptedString：SQLAlchemy TypeDecorator，模型列声明即可透明加解密
- MASKED_VALUE / is_masked：接口回显掩码（前端原样传回时写入口按「不修改」处理）
- should_keep_value：写入口「掩码/空串 = 保留原值」的统一判定
"""
from __future__ import annotations

import os
import threading

from loguru import logger
from sqlalchemy import String, Text
from sqlalchemy.types import TypeDecorator

# 环境变量名与密文前缀
SECRET_ENCRYPTION_ENV = "SECRET_ENCRYPTION_KEY"
ENCRYPTION_PREFIX = "enc:v1:"

# 接口回显掩码：确定性字符串，前端未修改时原样传回，写入口据此保留原值
MASKED_VALUE = "••••••••（已配置，回显已脱敏）"

_warned_no_key = False

# 主密钥相关的 error 日志每个进程只打一次（逐条加解密都会调用 _load_fernet，避免刷屏）
_key_error_log_lock = threading.Lock()
_logged_key_errors: set[str] = set()


class EncryptionKeyError(RuntimeError):
    """主密钥不可用：已配置但格式无效，或库中已有密文无法用当前密钥解密。"""


def _invalid_key_message() -> str:
    """密钥已配置但格式无效时的处置提示（不含密钥内容）。"""
    return (
        f"{SECRET_ENCRYPTION_ENV} 已配置但不是合法的 Fernet 密钥（32 字节的 urlsafe base64 串）。"
        "为避免敏感字段退回明文存储，系统拒绝继续。"
        "若库中尚无 enc:v1: 密文，可执行 "
        "python -c \"from cryptography.fernet import Fernet; print(Fernet.generate_key().decode())\" "
        "生成新密钥后替换配置；若库中已有 enc:v1: 密文，必须恢复生成这些密文时使用的原密钥，切勿重新生成。"
    )


def _log_key_error_once(message: str) -> None:
    """同一主密钥错误每个进程只记录一次。"""
    with _key_error_log_lock:
        if message in _logged_key_errors:
            return
        _logged_key_errors.add(message)
    logger.error(message)


def _resolve_encryption_key_raw() -> str:
    """读取主密钥原文：环境变量优先，其次配置系统（.env）。"""
    raw = os.getenv(SECRET_ENCRYPTION_ENV, "").strip()
    if not raw:
        # 环境变量没有时走配置系统（.env 里的值只在 pydantic 字段上，不在 os.environ）
        try:
            from common.core.config import get_settings

            raw = (get_settings().secret_encryption_key or "").strip()
        except Exception:
            raw = ""
    return raw


def check_encryption_key() -> tuple[bool, str | None]:
    """检查主密钥配置状态。

    Returns:
        (是否配置非空密钥, 配置错误提示)。
        未配置: (False, None)；有效: (True, None)；配置了但格式无效: (True, 提示)。
    """
    raw = _resolve_encryption_key_raw()
    if not raw:
        return False, None
    try:
        from cryptography.fernet import Fernet

        Fernet(raw.encode())
        return True, None
    except Exception:
        # 不回显异常原文，避免密钥片段进入日志
        return True, _invalid_key_message()


def _load_fernet():
    """加载主密钥对应的 Fernet 实例；未配置返回 None（明文模式），已配置但无效同样返回 None。

    密钥来源按优先级：
    1. 真实环境变量 SECRET_ENCRYPTION_KEY（docker -e / setx / shell）
    2. 服务目录下 .env（pydantic-settings env_file，本地启动的主通道）

    运行期加解密与启动探测都通过本函数取实例，保证两者使用完全相同的密钥与算法。
    """
    raw = _resolve_encryption_key_raw()
    if not raw:
        return None
    try:
        from cryptography.fernet import Fernet

        return Fernet(raw.encode())
    except Exception as exc:
        # 只记录异常类型：异常原文可能带有密钥片段
        _log_key_error_once(
            f"{SECRET_ENCRYPTION_ENV} 不是有效的 Fernet 密钥，敏感字段加密/解密不可用"
            f"（异常类型: {type(exc).__name__}）"
        )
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
    """加密写入值：空值原样、密文原样、明文加前缀后加密。

    - 未配置主密钥：明文直存（历史行为，告警一次）
    - 已配置但密钥不可用：抛出 EncryptionKeyError，拒绝把敏感字段静默降级为明文落库
    """
    global _warned_no_key
    if not isinstance(value, str) or value == "" or is_encrypted(value):
        return value
    fernet = _load_fernet()
    if fernet is None:
        if _resolve_encryption_key_raw():
            raise EncryptionKeyError(_invalid_key_message())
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


def can_decrypt_ciphertext(value: object) -> bool:
    """判断一条库中取值能否用当前主密钥解密（供启动探测使用）。

    非密文（历史明文/空值）视为可读；密文使用与运行期完全相同的 Fernet 实例解密，
    密钥缺失或解密失败均返回 False。
    """
    if isinstance(value, (bytes, bytearray)):
        try:
            value = value.decode("utf-8")
        except UnicodeDecodeError:
            return False
    if not is_encrypted(value):
        return True
    fernet = _load_fernet()
    if fernet is None:
        return False
    try:
        fernet.decrypt(str(value)[len(ENCRYPTION_PREFIX):].encode())
        return True
    except Exception:
        return False


def find_encrypted_columns() -> list[tuple[str, str]]:
    """从 ORM 元数据动态找出所有 EncryptedText / EncryptedString 列。

    Returns:
        [(表名, 列名)]。新增加密列时无需修改调用方。
    """
    # 延迟导入：模型模块本身导入了本模块的列类型，模块顶层导入会循环
    from common.db.base_class import Base
    import common.models  # noqa: F401 - 确保全部模型已注册到元数据

    targets: list[tuple[str, str]] = []
    for table in Base.metadata.tables.values():
        for column in table.columns:
            if isinstance(column.type, (EncryptedText, EncryptedString)):
                targets.append((table.name, column.name))
    return targets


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
