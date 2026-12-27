"""
账号代理解析工具

功能：
1. 根据账号代理配置（xy_accounts.proxy_*）拼代理 URL、构造 aiohttp 代理 connector
2. 携带某个闲鱼账号 Cookie/Token 访问淘宝/闲鱼接口的出站请求，按该账号配置的代理出网，
   与 WebSocket 长连接保持同一出口 IP，避免同一账号出现「HTTP 来源 IP」与「长连接来源 IP」
   不一致而触发风控

代理 URL 拼接与 connector 构造规则抽取自 WebSocket 服务 XianyuAsync._get_proxy_url /
_build_session_connector（原方法改为委托到这里），全部服务共用同一份解析逻辑：
- 代理类型支持 http / https / socks4 / socks5，认证信息取 proxy_user / proxy_pass；
- http、https 类型均按普通 HTTP 代理处理（与长连接连接代理的方式一致）；
- socks 代理依赖 aiohttp-socks：未安装时记录错误并回退直连（与 WebSocket 服务现有行为一致）。

注意：这里只负责「账号级代理」。目标域名是固定的淘宝/闲鱼接口，不属于用户可控 URL，
因此不走 common/utils/net/safe_http.py 的 pinned 客户端。
"""
from __future__ import annotations

import logging
import time
from contextlib import asynccontextmanager
from dataclasses import dataclass
from typing import Any, AsyncIterator, Dict, Mapping, Optional, Tuple
from urllib.parse import quote, unquote, urlsplit

import aiohttp
from loguru import logger
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from common.models.xy_account import XYAccount


# 系统代理总开关（xy_system_settings）。与 WebSocket 长连接的判定保持一致：
# 总开关关闭时账号级代理也不生效（强制直连），让管理员可以一键切回直连。
SYSTEM_PROXY_ENABLED_KEY = "proxy.enabled"
SYSTEM_PROXY_API_URL_KEY = "proxy.api_url"

# 账号代理配置的进程内缓存 TTL（秒）：mtop 等高频调用每次请求都会解析代理，
# 缓存避免反复占用数据库连接；只缓存读取成功的结果，代理配置修改最迟 TTL 后生效。
_PROXY_CONFIG_CACHE_TTL_SECONDS = 30.0
_proxy_config_cache: Dict[Tuple[str, Optional[int]], Tuple[float, Dict[str, Any]]] = {}

_SOCKS_PROXY_TYPES = ("socks4", "socks5")
_HTTP_PROXY_TYPES = ("http", "https")


@dataclass(frozen=True)
class AiohttpProxyRoute:
    """aiohttp 出站请求的代理路由

    Attributes:
        request_proxy: 传给请求方法 proxy= 参数的 HTTP 代理 URL（aiohttp 原生支持，无需额外依赖）；
            socks 代理由 connector 承担、直连时均为 None。
        connector: socks 代理时**每次访问都会新建一个** aiohttp_socks.ProxyConnector；
            直连或 HTTP 代理时为 None，调用方沿用原有 connector。
            aiohttp.ClientSession 退出时会关闭自带的 connector，因此同一路由不能让多个会话共用一个
            connector 实例；每新建一个会话读取一次本属性即可（不要在同一条语句里读取两次）。
    """

    request_proxy: Optional[str] = None
    socks_proxy_config: Optional[Dict[str, Any]] = None
    account_id: str = ""

    @property
    def connector(self) -> Optional[aiohttp.BaseConnector]:
        if not self.socks_proxy_config:
            return None
        # 逐请求新建，日志用 DEBUG，避免高频调用时刷屏
        return build_proxy_connector(
            self.socks_proxy_config, account_id=self.account_id, log_level=logging.DEBUG
        )


def default_proxy_config() -> Dict[str, Any]:
    """未配置代理时的账号代理配置"""
    return {
        "proxy_type": "none",
        "proxy_host": "",
        "proxy_port": 0,
        "proxy_user": "",
        "proxy_pass": "",
    }


def build_proxy_url(proxy_config: Optional[Mapping[str, Any]]) -> Optional[str]:
    """根据账号代理配置拼代理 URL（HTTP 出站 + WebSocket 共用）

    Returns:
        形如 'http://host:port'、'socks5://user:pass@host:port' 的代理 URL；
        未配置代理时返回 None（调用方应走直连）。
    """
    if not proxy_config:
        return None

    proxy_type = proxy_config.get("proxy_type", "none")
    if not proxy_type or proxy_type == "none":
        return None

    host = proxy_config.get("proxy_host")
    port = proxy_config.get("proxy_port")
    user = proxy_config.get("proxy_user")
    password = proxy_config.get("proxy_pass")

    if not host or not port:
        return None

    if user and password:
        # 凭据做 URL 编码（safe=''），用户名/密码含 @ : / # 等字符时产出仍可被解析；
        # 与 _build_proxy_route 的 HTTP 路径保持一致
        credentials = f"{quote(str(user), safe='')}:{quote(str(password), safe='')}@"
        return f"{proxy_type}://{credentials}{host}:{port}"
    return f"{proxy_type}://{host}:{port}"


def build_proxy_connector(
    proxy_config: Optional[Mapping[str, Any]],
    *,
    account_id: str = "",
    log_level: int = logging.INFO,
) -> Optional[aiohttp.BaseConnector]:
    """按账号代理配置构造 aiohttp 代理 connector（aiohttp_socks.ProxyConnector）

    SOCKS5 / SOCKS4 / HTTP / HTTPS 代理统一使用 ProxyConnector，经过该 connector 的请求自动走代理。
    需在事件循环内调用（ProxyConnector 构造依赖运行中的事件循环）。

    Args:
        proxy_config: 账号代理配置（proxy_type / proxy_host / proxy_port / proxy_user / proxy_pass）
        account_id: 账号标识，仅用于日志
        log_level: 构造成功日志的级别（logging 整数常量；长连接会话级用 INFO，逐请求新建用 DEBUG）

    Returns:
        代理 connector；未配置代理、依赖缺失、类型未知或构造失败时返回 None（调用方应直连）
    """
    if not proxy_config:
        return None

    proxy_type = proxy_config.get("proxy_type", "none")
    if not proxy_type or proxy_type == "none":
        return None

    host = proxy_config.get("proxy_host")
    port = proxy_config.get("proxy_port")
    if not host or not port:
        return None

    try:
        from aiohttp_socks import ProxyConnector, ProxyType
    except ImportError:
        logger.error(f"【{account_id}】aiohttp-socks 未安装，HTTP 代理无法生效，回退直连")
        return None

    if proxy_type in _SOCKS_PROXY_TYPES:
        socks_type = ProxyType.SOCKS5 if proxy_type == "socks5" else ProxyType.SOCKS4
    elif proxy_type in _HTTP_PROXY_TYPES:
        socks_type = ProxyType.HTTP
    else:
        logger.warning(f"【{account_id}】未知代理类型: {proxy_type}，回退直连")
        return None

    try:
        connector = ProxyConnector(
            proxy_type=socks_type,
            host=host,
            port=port,
            username=proxy_config.get("proxy_user") or None,
            password=proxy_config.get("proxy_pass") or None,
            rdns=True,
        )
    except Exception as e:
        logger.error(f"【{account_id}】构造代理 connector 失败: {e}，回退直连")
        return None

    # 成功日志放在 try 之外：日志调用自身的异常绝不能导致已建好的代理被丢弃而回退直连
    if log_level <= logging.DEBUG:
        logger.debug(f"【{account_id}】HTTP Session 走代理: {proxy_type}://{host}:{port}")
    else:
        logger.info(f"【{account_id}】HTTP Session 走代理: {proxy_type}://{host}:{port}")
    return connector


def _build_proxy_route(
    proxy_type: Optional[str],
    host: Any,
    port: Any,
    user: Any,
    password: Any,
    *,
    account_id: str,
) -> AiohttpProxyRoute:
    """把拆解后的代理要素解析为 aiohttp 代理路由"""
    if not proxy_type or proxy_type == "none":
        return AiohttpProxyRoute()

    if not host or not port:
        return AiohttpProxyRoute()

    if proxy_type in _SOCKS_PROXY_TYPES:
        # socks 代理需要专属 connector：这里只记录配置，由 AiohttpProxyRoute.connector 每次建会话时新建
        return AiohttpProxyRoute(
            socks_proxy_config={
                "proxy_type": proxy_type,
                "proxy_host": host,
                "proxy_port": port,
                "proxy_user": user,
                "proxy_pass": password,
            },
            account_id=account_id,
        )

    if proxy_type in _HTTP_PROXY_TYPES:
        if user and password:
            credentials = (
                f"{quote(str(user), safe='')}:{quote(str(password), safe='')}@"
            )
        else:
            credentials = ""
        logger.debug(f"【{account_id}】HTTP 出站请求走账号代理: http://{host}:{port}")
        return AiohttpProxyRoute(
            request_proxy=f"http://{credentials}{host}:{port}", account_id=account_id
        )

    logger.warning(f"【{account_id}】未知代理类型: {proxy_type}，回退直连")
    return AiohttpProxyRoute()


def resolve_aiohttp_proxy_route(
    proxy_config: Optional[Mapping[str, Any]],
    *,
    account_id: str = "",
) -> AiohttpProxyRoute:
    """把账号代理配置解析为 aiohttp 出站请求可用的代理路由

    - 未配置代理：直连；
    - http / https：走请求级 proxy= 参数（aiohttp 原生支持，调用方可继续复用共享连接池），
      https 类型同样按普通 HTTP 代理处理，与长连接连接代理的方式一致；
    - socks4 / socks5：使用专属 ProxyConnector（需 aiohttp-socks，未安装时回退直连）。

    调用方式::

        route = resolve_aiohttp_proxy_route(proxy_config, account_id=account_id)
        async with aiohttp.ClientSession(connector=route.connector) as session:
            async with session.post(url, ..., proxy=route.request_proxy) as response:
                ...
    """
    if not proxy_config:
        return AiohttpProxyRoute(account_id=account_id)

    return _build_proxy_route(
        proxy_config.get("proxy_type", "none"),
        proxy_config.get("proxy_host"),
        proxy_config.get("proxy_port"),
        proxy_config.get("proxy_user"),
        proxy_config.get("proxy_pass"),
        account_id=account_id,
    )


def resolve_aiohttp_proxy_route_from_url(
    proxy_url: Optional[str],
    *,
    account_id: str = "",
) -> AiohttpProxyRoute:
    """把调用方显式传入的代理 URL 解析为 aiohttp 出站请求可用的代理路由

    支持与 build_proxy_url 相同的形态：``http://host:port``、``socks5://user:pass@host:port``；
    也兼容代理 API 返回的裸 ``host:port``（按 HTTP 代理处理）。解析失败时记录警告并直连。

    Args:
        proxy_url: 代理 URL；为空表示直连
        account_id: 账号标识，仅用于日志
    """
    if not proxy_url:
        return AiohttpProxyRoute(account_id=account_id)

    raw_url = str(proxy_url).strip()
    if "://" not in raw_url:
        raw_url = f"http://{raw_url}"
    try:
        parsed = urlsplit(raw_url)
        port = parsed.port
    except ValueError as exc:
        logger.warning(f"【{account_id}】代理地址无法解析，回退直连: {exc}")
        return AiohttpProxyRoute(account_id=account_id)

    return _build_proxy_route(
        (parsed.scheme or "http").lower(),
        parsed.hostname,
        port,
        unquote(parsed.username) if parsed.username else None,
        unquote(parsed.password) if parsed.password else None,
        account_id=account_id,
    )


@asynccontextmanager
async def account_proxy_aiohttp_session(
    proxy_route: AiohttpProxyRoute,
    **owned_session_kwargs: Any,
) -> AsyncIterator[aiohttp.ClientSession]:
    """按代理路由提供 aiohttp 会话（供原本复用进程级共享会话的调用方使用）

    - socks 代理：使用带专属 ProxyConnector 的独立会话（随用随关，connector 不能被共享会话复用），
        ``owned_session_kwargs`` 原样传给该独立会话；
    - 直连 / HTTP 代理：复用进程级共享会话（HTTP 代理通过请求级 proxy 参数生效，
        ``owned_session_kwargs`` 对共享会话不生效）。

    无论哪种情况，调用方都需要在请求上传入 ``proxy_route.request_proxy``。
    """
    connector = proxy_route.connector  # 只读取一次：每次读取都会为 socks 代理新建 connector
    if connector is not None:
        async with aiohttp.ClientSession(connector=connector, **owned_session_kwargs) as session:
            yield session
        return
    from common.utils.net.shared_http import shared_aiohttp_session

    async with shared_aiohttp_session() as session:
        yield session


async def _load_system_proxy_enabled(db_session: AsyncSession) -> Optional[bool]:
    """读取系统代理总开关（xy_system_settings.proxy.enabled）

    Returns:
        True/False 表示开关状态；读取失败返回 None（保留账号级代理，避免偶发故障导致代理被误关闭）。
    """
    try:
        from common.models.system_setting import SystemSetting

        result = await db_session.execute(
            select(SystemSetting.value).where(SystemSetting.key == SYSTEM_PROXY_ENABLED_KEY)
        )
        value = result.scalar_one_or_none()
        return str(value or "false").strip().lower() in ("true", "1", "yes", "on")
    except Exception as exc:
        logger.warning(f"读取系统代理总开关失败，保留账号级代理: {exc}")
        return None


# 系统代理 API 结果的进程内缓存 TTL（秒）：与账号代理配置缓存对齐，
# 只缓存读取成功的结果（含「开关关闭/未配置 → 不走系统代理」），API 失败不缓存。
_SYSTEM_PROXY_CACHE_TTL_SECONDS = 30.0
# 缓存值：'disabled' 表示系统代理开关关闭/未配置，其余为 'http://host:port' 代理 URL
_SYSTEM_PROXY_DISABLED = "disabled"
_system_proxy_cache: Dict[Tuple[str, str], Tuple[float, str]] = {}


async def _load_system_proxy_config(db_session: AsyncSession) -> Optional[Tuple[bool, str]]:
    """读取系统代理设置（proxy.enabled 开关 + proxy.api_url 代理API地址）

    Returns:
        (是否启用, 代理API地址)；读取失败返回 None（调用方保持直连，与现有语义一致）。
    """
    try:
        from common.models.system_setting import SystemSetting

        result = await db_session.execute(
            select(SystemSetting.key, SystemSetting.value).where(
                SystemSetting.key.in_((SYSTEM_PROXY_ENABLED_KEY, SYSTEM_PROXY_API_URL_KEY))
            )
        )
        values = {key: str(value or "").strip() for key, value in result.all()}
        enabled = values.get(SYSTEM_PROXY_ENABLED_KEY, "").lower() in ("true", "1", "yes", "on")
        api_url = values.get(SYSTEM_PROXY_API_URL_KEY, "")
        return enabled, api_url
    except Exception as exc:
        logger.warning(f"读取系统代理设置失败，出站请求走直连: {exc}")
        return None


async def _get_system_proxy_url(
    db_session: AsyncSession,
    *,
    account_id: str,
    use_cache: bool,
) -> Optional[str]:
    """按系统代理设置（proxy.enabled + proxy.api_url）取一个 HTTP 代理 URL

    与 WebSocket 长连接（xianyu_async）的取用方式一致：开关开启且配置了代理API时，
    调用 API 拿一个 host:port 结果按 HTTP 代理使用；API 结果带短 TTL 缓存，
    避免高频调用轰炸供应商。读取失败/API 失败返回 None（直连）。

    Args:
        db_session: 复用调用方的数据库会话读取系统设置
        account_id: 账号标识（缓存键与日志用）
        use_cache: 是否使用进程内短 TTL 缓存
    Returns:
        'http://host:port' 代理 URL；开关关闭/未配置/读取失败时返回 None
    """
    cache_key = (account_id, "")
    if use_cache:
        cached = _system_proxy_cache.get(cache_key)
        if cached is not None and cached[0] > time.monotonic():
            value = cached[1]
            return None if value == _SYSTEM_PROXY_DISABLED else value

    system_proxy = await _load_system_proxy_config(db_session)
    if system_proxy is None:
        # 读取失败：不缓存，保持直连（与 get_system_proxy 的「失败即直连」语义一致）
        return None
    enabled, api_url = system_proxy
    if not enabled or not api_url:
        if use_cache:
            _system_proxy_cache[cache_key] = (
                time.monotonic() + _SYSTEM_PROXY_CACHE_TTL_SECONDS,
                _SYSTEM_PROXY_DISABLED,
            )
        return None

    from common.services.integrations.xianyu_mtop import fetch_proxy_from_api

    proxy_url = await fetch_proxy_from_api(api_url, account_id=account_id)
    if proxy_url and use_cache:
        _system_proxy_cache[cache_key] = (
            time.monotonic() + _SYSTEM_PROXY_CACHE_TTL_SECONDS,
            proxy_url,
        )
    return proxy_url


def _system_proxy_fallback_config(proxy_url: str) -> Dict[str, Any]:
    """把系统代理 API 返回的 http://host:port 转成账号代理配置字典"""
    from urllib.parse import urlsplit

    try:
        parsed = urlsplit(proxy_url)
        port = parsed.port
        host = parsed.hostname
    except ValueError:
        return default_proxy_config()
    if not host or not port:
        return default_proxy_config()
    return {
        "proxy_type": "http",
        "proxy_host": host,
        "proxy_port": port,
        "proxy_user": "",
        "proxy_pass": "",
    }


async def get_account_proxy_config(
    account_id: Optional[str],
    *,
    owner_id: Optional[int] = None,
    session: Optional[AsyncSession] = None,
    use_cache: bool = True,
) -> Dict[str, Any]:
    """读取账号生效的代理配置（账号级代理 + 系统代理总开关 + 系统代理API回退）

    与 WebSocket 长连接的判定一致：总开关关闭时账号级代理不生效（直连）；
    总开关开启或读取失败时按账号配置返回。账号未配置代理时的优先级也与长连接一致：
    系统代理API（proxy.enabled=true 且 proxy.api_url 已配置）> 直连；
    系统代理读取失败沿用「直连 + warning」语义。
    proxy.enabled=false 仍强制直连（保持现有二次校验逻辑）。

    Args:
        account_id: 账号ID（account_id字段）
        owner_id: 所属用户ID，传入后优先命中该用户名下的账号行
        session: 可选的数据库会话，为 None 时自动创建
        use_cache: 是否使用进程内短 TTL 缓存（高频调用方保持默认即可）

    Returns:
        代理配置字典（proxy_type / proxy_host / proxy_port / proxy_user / proxy_pass）；
        账号不存在或读取失败时返回默认配置（直连）
    """
    direct = default_proxy_config()
    if not account_id:
        return direct

    cache_key = (str(account_id), owner_id)
    if use_cache and session is None:
        cached = _proxy_config_cache.get(cache_key)
        if cached is not None and cached[0] > time.monotonic():
            return dict(cached[1])

    async def _query(db_session: AsyncSession) -> Dict[str, Any]:
        stmt = select(
            XYAccount.proxy_type,
            XYAccount.proxy_host,
            XYAccount.proxy_port,
            XYAccount.proxy_user,
            XYAccount.proxy_pass,
        ).where(XYAccount.account_id == account_id)
        if owner_id is not None:
            stmt = stmt.order_by(XYAccount.owner_id != owner_id, XYAccount.id.desc())
        else:
            stmt = stmt.order_by(XYAccount.id.desc())
        row = (await db_session.execute(stmt.limit(1))).first()
        if not row:
            return direct

        proxy_config = {
            "proxy_type": row.proxy_type or "none",
            "proxy_host": row.proxy_host or "",
            "proxy_port": row.proxy_port or 0,
            "proxy_user": row.proxy_user or "",
            "proxy_pass": row.proxy_pass or "",
        }
        system_proxy_enabled = await _load_system_proxy_enabled(db_session)
        if (
            system_proxy_enabled is False
            and proxy_config["proxy_type"] != "none"
        ):
            logger.info(
                f"【{account_id}】系统代理总开关已关闭，账号级代理"
                f"（{proxy_config['proxy_type']}://{proxy_config['proxy_host']}:"
                f"{proxy_config['proxy_port']}）暂不启用，出站请求走直连"
            )
            return direct
        if proxy_config["proxy_type"] == "none":
            # 账号未配置代理：与长连接一致回退系统代理API（开关开启且配置了API时），
            # 让 scheduler/backend-web 的 mtop 等出站请求与 WebSocket 长连接同一出口 IP。
            # 读取失败或API失败时 _get_system_proxy_url 返回 None，保持直连。
            if system_proxy_enabled is False:
                return direct
            system_proxy_url = await _get_system_proxy_url(
                db_session, account_id=str(account_id), use_cache=use_cache and session is None
            )
            if system_proxy_url:
                return _system_proxy_fallback_config(system_proxy_url)
            return direct
        return proxy_config

    try:
        if session is not None:
            return await _query(session)
        from common.db.session import async_session_maker

        async with async_session_maker() as db_session:
            proxy_config = await _query(db_session)
        _proxy_config_cache[cache_key] = (
            time.monotonic() + _PROXY_CONFIG_CACHE_TTL_SECONDS,
            proxy_config,
        )
        return proxy_config
    except Exception as exc:
        logger.warning(f"【{account_id}】读取账号代理配置失败，出站请求走直连: {exc}")
        return direct


async def get_account_proxy_route(
    account_id: Optional[str],
    *,
    owner_id: Optional[int] = None,
    session: Optional[AsyncSession] = None,
) -> AiohttpProxyRoute:
    """按账号读取代理配置并解析为 aiohttp 代理路由；未配置代理时为直连路由"""
    proxy_config = await get_account_proxy_config(
        account_id, owner_id=owner_id, session=session
    )
    return resolve_aiohttp_proxy_route(proxy_config, account_id=account_id or "")
