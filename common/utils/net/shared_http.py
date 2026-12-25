"""
进程级共享 HTTP 会话（按事件循环隔离）

背景：通知推送、AI 调用、数据罗盘等外部 HTTP 请求原先每次调用都新建
aiohttp.ClientSession / httpx.AsyncClient，每条消息都要重新 DNS+TCP+TLS 握手，
连接无法 keep-alive 复用（见 docs/项目优化审查报告-2026-11-28.md P1-3）。
本模块提供按事件循环缓存的共享会话，调用方像用普通会话一样发请求，
但不再自行创建/关闭。

线程/循环安全：
- aiohttp 会话与 httpx 客户端都绑定创建时的事件循环，跨循环使用会报错；
  本项目进程内可能存在多个事件循环（各服务主循环、兼容层后台循环），
  因此按循环各建一个，WeakKeyDictionary 挂在循环对象上随循环回收。
- 共享会话不持久化 Cookie（DummyCookieJar）：同一会话服务所有账号/渠道，
  跨请求保留 Cookie 会串号；需要会话内 Cookie 状态的调用方仍自行建会话。
- 调用方不得关闭共享会话；优雅停机时由 close_shared_http_sessions() 统一关闭。
"""
from __future__ import annotations

import asyncio
from contextlib import asynccontextmanager
from typing import AsyncIterator
from weakref import WeakKeyDictionary

import aiohttp
from loguru import logger

# httpx 惰性导入：本模块被 scheduler 等只走 aiohttp 路径的服务引用，
# 而它们的依赖清单里没有 httpx，顶层 import 会导致启动即 ModuleNotFoundError。
# 只有真正调用共享 httpx 客户端时才需要安装 httpx。

_DEFAULT_TIMEOUT_SECONDS = 30.0

_aiohttp_sessions: WeakKeyDictionary = WeakKeyDictionary()
_httpx_clients: WeakKeyDictionary = WeakKeyDictionary()


async def _get_aiohttp_session() -> aiohttp.ClientSession:
    """获取当前事件循环的共享 aiohttp 会话，不存在或已关闭则重建。"""
    loop = asyncio.get_running_loop()
    session = _aiohttp_sessions.get(loop)
    if session is None or session.closed:
        connector = aiohttp.TCPConnector(
            limit=100,          # 最大连接数
            limit_per_host=30,  # 每个主机最大连接数
            ttl_dns_cache=300,  # DNS 缓存时间
        )
        session = aiohttp.ClientSession(
            connector=connector,
            cookie_jar=aiohttp.DummyCookieJar(),
        )
        _aiohttp_sessions[loop] = session
    return session


@asynccontextmanager
async def shared_aiohttp_session() -> AsyncIterator[aiohttp.ClientSession]:
    """以 contextmanager 形式提供共享 aiohttp 会话，退出时不关闭。

    与 `async with aiohttp.ClientSession() as session:` 一比一替换：
    超时、headers、allow_redirects 等请求级参数照旧通过 session.post(...) 传入。
    """
    yield await _get_aiohttp_session()


def _get_httpx_client() -> "httpx.AsyncClient":
    """获取当前事件循环的共享 httpx 客户端，不存在或已关闭则重建。

    默认超时 30s，与原各调用点的 AsyncClient(timeout=30) 一致；
    个别请求需要不同超时时在请求级传 timeout= 覆盖。
    """
    try:
        import httpx
    except ImportError as e:
        raise RuntimeError(
            "使用共享 httpx 客户端需要安装 httpx（pip install httpx）；"
            "只用 aiohttp 路径的服务无需此依赖"
        ) from e
    loop = asyncio.get_running_loop()
    client = _httpx_clients.get(loop)
    if client is None or client.is_closed:
        client = httpx.AsyncClient(timeout=_DEFAULT_TIMEOUT_SECONDS)
        _httpx_clients[loop] = client
    return client


@asynccontextmanager
async def shared_httpx_client() -> AsyncIterator[httpx.AsyncClient]:
    """以 contextmanager 形式提供共享 httpx 客户端，退出时不关闭。"""
    yield _get_httpx_client()


async def close_shared_http_sessions() -> None:
    """关闭当前事件循环的共享会话（各服务优雅停机时调用）。"""
    loop = asyncio.get_running_loop()
    session = _aiohttp_sessions.pop(loop, None)
    if session is not None and not session.closed:
        try:
            await session.close()
        except Exception as e:
            logger.warning(f"关闭共享 aiohttp 会话失败: {e}")
    client = _httpx_clients.pop(loop, None)
    if client is not None and not client.is_closed:
        try:
            await client.aclose()
        except Exception as e:
            logger.warning(f"关闭共享 httpx 客户端失败: {e}")
