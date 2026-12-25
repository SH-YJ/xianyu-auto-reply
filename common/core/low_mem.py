"""
运行时低内存自适应

小内存服务器（物理内存 <= LOW_MEM_THRESHOLD_MB，默认 3584MB）上，进程启动时自动收紧：
- 数据库连接池常驻上限与溢出上限、空闲连接回收时间（防止定时任务把池撑满后 30 分钟不释放）
- Redis 最大连接数
- 浏览器/滑块全局并发（同时最多 1 个 Chromium，避免多浏览器叠加触发 OOM）
- 周期性 malloc_trim(0)，把 Python 多线程释放后的堆内存真正归还给 Linux（压 RSS 常驻值）

开关（环境变量，优先级最高）：
- LOW_MEM=0 / false / off：关闭低内存自适应，完全按环境变量配置运行
- LOW_MEM=1 / true / on：强制开启（即使机器内存较大）
- 未设置：按容器可见内存（/sys/fs/cgroup memory.max / memory.limit_in_bytes，其次 /proc/meminfo）自动判断
"""
from __future__ import annotations

import asyncio
import ctypes
import os
from pathlib import Path
from typing import Any

LOW_MEM_THRESHOLD_MB = 4096

_LOW_MEM_CACHE: bool | None = None

# 低内存模式下各连接池钳制上限（用户显式配得更小则尊重用户的更小值）
LOW_MEM_DB_POOL_CAP = 10
LOW_MEM_DB_OVERFLOW_CAP = 10
LOW_MEM_DB_RECYCLE_CAP_SECONDS = 120
LOW_MEM_REDIS_POOL_CAP = 50


def _read_cgroup_memory_limit_mb() -> int | None:
    """读取容器 cgroup 内存上限（若未设置或极大值则返回 None）。"""
    candidates = (
        "/sys/fs/cgroup/memory.max",                  # cgroup v2
        "/sys/fs/cgroup/memory/memory.limit_in_bytes",  # cgroup v1
    )
    for path in candidates:
        try:
            raw = Path(path).read_text(encoding="utf-8").strip()
            if not raw or raw == "max":
                continue
            val = int(raw)
            # 未限制时 cgroup 常填一个接近 2^64 的极大值；只信 16GB 以内的有效上限
            if 64 * 1024 * 1024 <= val <= 16 * 1024 * 1024 * 1024:
                return val // (1024 * 1024)
        except Exception:
            continue
    return None


def _read_host_memory_mb() -> int | None:
    """读取宿主机物理内存总量（MB）。优先 /proc/meminfo，其次 cgroup 内存上限。"""
    try:
        for line in Path("/proc/meminfo").read_text(encoding="utf-8").splitlines():
            if line.startswith("MemTotal:"):
                kb = int(line.split()[1])
                return kb // 1024
    except Exception:
        pass
    cgroup_mb = _read_cgroup_memory_limit_mb()
    if cgroup_mb is not None:
        return cgroup_mb
    try:
        if hasattr(os, "sysconf") and "SC_PHYS_PAGES" in os.sysconf_names:
            pages = os.sysconf("SC_PHYS_PAGES")
            page_size = os.sysconf("SC_PAGE_SIZE")
            return (pages * page_size) // (1024 * 1024)
    except Exception:
        pass
    return None


def is_low_memory() -> bool:
    """判断当前是否启用低内存运行模式（结果进程内缓存一次）。"""
    global _LOW_MEM_CACHE
    if _LOW_MEM_CACHE is not None:
        return _LOW_MEM_CACHE

    flag = (os.getenv("LOW_MEM") or "auto").strip().lower()
    if flag in ("0", "false", "no", "off"):
        _LOW_MEM_CACHE = False
        return False
    if flag in ("1", "true", "yes", "on"):
        _LOW_MEM_CACHE = True
        return True

    # cgroup 显式限制了容器内存时优先按容器限制判断
    cgroup_mb = _read_cgroup_memory_limit_mb()
    threshold = LOW_MEM_THRESHOLD_MB
    try:
        custom = int(os.getenv("LOW_MEM_THRESHOLD_MB") or threshold)
        if custom > 0:
            threshold = custom
    except ValueError:
        pass

    total_mb = _read_host_memory_mb()
    _LOW_MEM_CACHE = (total_mb is not None and total_mb <= threshold) or (
        cgroup_mb is not None and cgroup_mb <= threshold
    )
    return _LOW_MEM_CACHE


def apply_low_mem_to_settings(settings: Any) -> Any:
    """对已加载的 settings 对象原地应用低内存钳制（用户配得更小则保留更小值）。"""
    if not is_low_memory():
        return settings

    changes: list[str] = []
    caps = (
        ("db_pool_size", LOW_MEM_DB_POOL_CAP),
        ("db_max_overflow", LOW_MEM_DB_OVERFLOW_CAP),
        ("redis_pool_size", LOW_MEM_REDIS_POOL_CAP),
        ("max_captcha_concurrent", 1),
    )
    for attr, cap in caps:
        if hasattr(settings, attr):
            try:
                cur = getattr(settings, attr)
                if cur is not None and int(cur) > cap:
                    setattr(settings, attr, cap)
                    changes.append(f"{attr}={cur}->{cap}")
            except Exception:
                pass

    # 空闲连接快速归还：低内存机器上 pool_recycle 过长会让空闲连接在池里常驻几十分钟
    if hasattr(settings, "db_pool_recycle"):
        try:
            cur_recycle = int(getattr(settings, "db_pool_recycle"))
            if cur_recycle > LOW_MEM_DB_RECYCLE_CAP_SECONDS:
                setattr(settings, "db_pool_recycle", LOW_MEM_DB_RECYCLE_CAP_SECONDS)
                changes.append(
                    f"db_pool_recycle={cur_recycle}->{LOW_MEM_DB_RECYCLE_CAP_SECONDS}"
                )
        except Exception:
            pass

    if changes:
        try:
            from loguru import logger
            logger.info(
                f"【低内存自适应】已启用（LOW_MEM=0 可关闭）：连接池/并发/回收时间收紧 ({', '.join(changes)})"
            )
        except Exception:
            pass
    return settings


def malloc_trim_once() -> bool:
    """调用 glibc malloc_trim(0) 将空闲堆内存归还 OS（非 Linux/不支持时静默跳过）。"""
    try:
        libc = ctypes.CDLL("libc.so.6")
        return bool(libc.malloc_trim(0))
    except Exception:
        return False


async def run_malloc_trim_loop(interval_seconds: int = 120) -> None:
    """后台定期 gc.collect + malloc_trim(0) 的后台任务协程（仅低内存模式启动）。

    仅调 malloc_trim 无法回收 Python 循环引用对象（如 aiohttp/asyncio 闭包），
    先 gc.collect 再 trim 才能把释放出来的内存页真正还给 Linux。
    """
    if not is_low_memory():
        return
    import gc

    while True:
        try:
            await asyncio.sleep(interval_seconds)
            await asyncio.to_thread(gc.collect)
            await asyncio.to_thread(malloc_trim_once)
        except asyncio.CancelledError:
            raise
        except Exception:
            continue
