"""分销秘钥确定性查询哈希工具。

背景：
- ``User.secret_key`` 使用 ``EncryptedString`` 透明加密存储；Fernet 每次加密使用随机 IV，
  同一明文产生的密文不同，导致数据库层等值查询（``WHERE secret_key = ...``）和唯一约束失效。
- 该列存储的是 32 位密码学随机字符（高熵），使用确定性 SHA-256 加固定域分隔前缀即可
  支持等值查询与唯一索引，且无暴力枚举风险。

注意：本模块只负责计算查询哈希，不参与加密/解密；需与 ``secret_crypto`` 配合使用。
"""
from __future__ import annotations

import hashlib

# 固定域分隔前缀，避免与系统中其他场景的 SHA-256 输入产生语义混淆
_HASH_DOMAIN_PREFIX = "xianyu:user-secret-key:v1:"


def secret_key_lookup_hash(secret_key: str) -> str:
    """计算分销秘钥的确定性查询哈希（去除首尾空白后 SHA-256，64 位小写十六进制）。

    调用方应自行保证传入非空秘钥；空值查询不应用于匹配用户。
    """
    normalized = (secret_key or "").strip()
    return hashlib.sha256((_HASH_DOMAIN_PREFIX + normalized).encode("utf-8")).hexdigest()
