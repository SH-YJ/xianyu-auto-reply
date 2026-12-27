"""
配置持久化模块

功能：
1. 保存用户填写的MySQL和Redis连接信息到本地文件
2. 下次启动时自动加载已保存的配置
3. 配置文件优先使用 Windows DPAPI 加密存储（dpapi:v1: 前缀，绑定当前 Windows 用户）；
   非 Windows 平台或 DPAPI 不可用时回退为 Base64 编码（非加密，仅避免明文直读）
"""
import base64
import json
import logging
import os
import sys
from pathlib import Path

logger = logging.getLogger(__name__)

# 配置文件名
_CONFIG_FILE = "connection.dat"

# DPAPI 密文版本前缀与附加熵（避免与其他程序加密数据混用）
_DPAPI_PREFIX = "dpapi:v1:"
_DPAPI_ENTROPY = b"XianyuAutoReply:connection:v1"

# 回退提示只记录一次，避免每次保存都刷屏
_dpapi_fallback_warned = False


def _get_config_path() -> Path:
    """
    获取配置文件路径
    
    Returns:
        配置文件的完整路径
    """
    from launcher.frozen_detect import get_project_root
    base_dir = get_project_root()
    data_dir = base_dir / "data"
    data_dir.mkdir(parents=True, exist_ok=True)
    return data_dir / _CONFIG_FILE


def _dpapi_protect(text: str) -> str | None:
    """
    使用 Windows DPAPI 加密文本（仅当前 Windows 用户可解密）

    Args:
        text: 待加密文本（非空）
    Returns:
        形如 dpapi:v1:<base64> 的密文；非 Windows 或加密失败返回 None
    """
    if sys.platform != "win32" or not text:
        return None
    try:
        import ctypes
        from ctypes import wintypes

        class _DataBlob(ctypes.Structure):
            _fields_ = [
                ("cbData", wintypes.DWORD),
                ("pbData", ctypes.POINTER(ctypes.c_char)),
            ]

        crypt32 = ctypes.WinDLL("crypt32", use_last_error=True)
        kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
        crypt32.CryptProtectData.argtypes = [
            ctypes.POINTER(_DataBlob),
            wintypes.LPCWSTR,
            ctypes.POINTER(_DataBlob),
            ctypes.c_void_p,
            ctypes.c_void_p,
            wintypes.DWORD,
            ctypes.POINTER(_DataBlob),
        ]
        crypt32.CryptProtectData.restype = wintypes.BOOL
        kernel32.LocalFree.argtypes = [ctypes.c_void_p]
        kernel32.LocalFree.restype = ctypes.c_void_p

        plain = text.encode("utf-8")
        plain_buf = ctypes.create_string_buffer(plain, len(plain))
        plain_blob = _DataBlob(
            len(plain), ctypes.cast(plain_buf, ctypes.POINTER(ctypes.c_char))
        )
        entropy_buf = ctypes.create_string_buffer(_DPAPI_ENTROPY, len(_DPAPI_ENTROPY))
        entropy_blob = _DataBlob(
            len(_DPAPI_ENTROPY),
            ctypes.cast(entropy_buf, ctypes.POINTER(ctypes.c_char)),
        )
        out_blob = _DataBlob()
        ok = crypt32.CryptProtectData(
            ctypes.byref(plain_blob),
            "XianyuAutoReply connection config",
            ctypes.byref(entropy_blob),
            None,
            None,
            0,
            ctypes.byref(out_blob),
        )
        if not ok:
            return None
        try:
            protected = ctypes.string_at(out_blob.pbData, out_blob.cbData)
        finally:
            kernel32.LocalFree(ctypes.cast(out_blob.pbData, ctypes.c_void_p))
        return _DPAPI_PREFIX + base64.b64encode(protected).decode("ascii")
    except Exception:
        return None


def _dpapi_unprotect(encoded: str) -> str | None:
    """
    使用 Windows DPAPI 解密 dpapi:v1: 密文

    Args:
        encoded: 形如 dpapi:v1:<base64> 的密文
    Returns:
        解密后的原文；非 Windows、格式错误或解密失败返回 None
    """
    if sys.platform != "win32" or not encoded.startswith(_DPAPI_PREFIX):
        return None
    try:
        import ctypes
        from ctypes import wintypes

        class _DataBlob(ctypes.Structure):
            _fields_ = [
                ("cbData", wintypes.DWORD),
                ("pbData", ctypes.POINTER(ctypes.c_char)),
            ]

        protected = base64.b64decode(encoded[len(_DPAPI_PREFIX):])
        if not protected:
            return None

        crypt32 = ctypes.WinDLL("crypt32", use_last_error=True)
        kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
        crypt32.CryptUnprotectData.argtypes = [
            ctypes.POINTER(_DataBlob),
            ctypes.c_void_p,
            ctypes.POINTER(_DataBlob),
            ctypes.c_void_p,
            ctypes.c_void_p,
            wintypes.DWORD,
            ctypes.POINTER(_DataBlob),
        ]
        crypt32.CryptUnprotectData.restype = wintypes.BOOL
        kernel32.LocalFree.argtypes = [ctypes.c_void_p]
        kernel32.LocalFree.restype = ctypes.c_void_p

        protected_buf = ctypes.create_string_buffer(protected, len(protected))
        protected_blob = _DataBlob(
            len(protected),
            ctypes.cast(protected_buf, ctypes.POINTER(ctypes.c_char)),
        )
        entropy_buf = ctypes.create_string_buffer(_DPAPI_ENTROPY, len(_DPAPI_ENTROPY))
        entropy_blob = _DataBlob(
            len(_DPAPI_ENTROPY),
            ctypes.cast(entropy_buf, ctypes.POINTER(ctypes.c_char)),
        )
        out_blob = _DataBlob()
        ok = crypt32.CryptUnprotectData(
            ctypes.byref(protected_blob),
            None,
            ctypes.byref(entropy_blob),
            None,
            None,
            0,
            ctypes.byref(out_blob),
        )
        if not ok:
            return None
        try:
            plain = ctypes.string_at(out_blob.pbData, out_blob.cbData)
        finally:
            kernel32.LocalFree(ctypes.cast(out_blob.pbData, ctypes.c_void_p))
        return plain.decode("utf-8")
    except Exception:
        return None


def _warn_dpapi_fallback(reason: str) -> None:
    """DPAPI 不可用时记录一次回退警告"""
    global _dpapi_fallback_warned
    if _dpapi_fallback_warned:
        return
    _dpapi_fallback_warned = True
    logger.warning(
        "连接配置 DPAPI 加密不可用（%s），已回退为 Base64 编码（非加密）", reason
    )


def _simple_encode(text: str) -> str:
    """
    编码敏感字段（Windows 下使用 DPAPI 加密，不可用时回退 Base64）

    Args:
        text: 原始文本
    Returns:
        dpapi:v1:<base64> 密文；DPAPI 不可用时返回旧版 Base64 字符串
    """
    if not text:
        return ""
    protected = _dpapi_protect(text)
    if protected is not None:
        return protected
    _warn_dpapi_fallback("非 Windows 平台" if sys.platform != "win32" else "DPAPI 加密失败")
    return base64.b64encode(text.encode("utf-8")).decode("utf-8")


def _simple_decode(encoded: str) -> str:
    """
    解码敏感字段（自动识别 dpapi:v1: 密文与旧版 Base64 数据）

    Args:
        encoded: dpapi:v1: 密文或旧版 Base64 字符串
    Returns:
        解码后的原始文本；空值、密文解密失败或格式错误返回空串
    """
    if not encoded:
        return ""
    if encoded.startswith(_DPAPI_PREFIX):
        plain = _dpapi_unprotect(encoded)
        if plain is None:
            logger.warning("连接配置 DPAPI 解密失败（可能来自其他 Windows 用户/机器），已忽略该字段")
            return ""
        return plain
    try:
        return base64.b64decode(encoded.encode("utf-8")).decode("utf-8")
    except Exception:
        logger.warning("连接配置 Base64 解码失败，已忽略该字段")
        return ""


def save_connection_config(config: dict) -> bool:
    """
    保存连接配置到文件
    
    对敏感字段（密码）使用 Windows DPAPI 加密（不可用时回退 Base64）后保存。
    
    Args:
        config: 连接配置字典，包含mysql和redis的连接信息
    Returns:
        True保存成功，False保存失败
    """
    try:
        save_data = {
            "mysql_host": config.get("mysql_host", ""),
            "mysql_port": str(config.get("mysql_port", "3306")),
            "mysql_user": config.get("mysql_user", ""),
            "mysql_password": _simple_encode(config.get("mysql_password", "")),
            "mysql_database": config.get("mysql_database", ""),
            "redis_host": config.get("redis_host", ""),
            "redis_port": str(config.get("redis_port", "6379")),
            "redis_password": _simple_encode(config.get("redis_password", "")),
            "redis_db": str(config.get("redis_db", "0")),
        }
        config_path = _get_config_path()
        config_path.write_text(json.dumps(save_data, indent=2), encoding="utf-8")
        # 含数据库/Redis 密码（Base64 回退时为可逆编码），收紧为仅当前用户可读；
        # Windows 上 chmod 不生效，失败不影响保存结果
        try:
            os.chmod(config_path, 0o600)
        except OSError:
            pass
        return True
    except Exception:
        return False


def load_connection_config() -> dict | None:
    """
    从文件加载连接配置
    
    Returns:
        配置字典，如果文件不存在或读取失败返回None
    """
    config_path = _get_config_path()
    if not config_path.exists():
        return None
    
    try:
        data = json.loads(config_path.read_text(encoding="utf-8"))
        return {
            "mysql_host": data.get("mysql_host", ""),
            "mysql_port": data.get("mysql_port", "3306"),
            "mysql_user": data.get("mysql_user", ""),
            "mysql_password": _simple_decode(data.get("mysql_password", "")),
            "mysql_database": data.get("mysql_database", ""),
            "redis_host": data.get("redis_host", ""),
            "redis_port": data.get("redis_port", "6379"),
            "redis_password": _simple_decode(data.get("redis_password", "")),
            "redis_db": data.get("redis_db", "0"),
        }
    except Exception:
        return None
