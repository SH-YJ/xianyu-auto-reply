"""把用户可控 URL 固定到已校验公网 IP 的 HTTP 客户端工具。

背景：
    仅做一次 DNS 校验、再由真实 HTTP 客户端重新解析域名时，攻击者可通过 DNS
    重绑定在「校验」与「连接」之间把域名改指向内网地址（TOCTOU）。本模块将
    URL 解析成 ``PublicHttpTarget`` 后，让 aiohttp / httpx 直接连接已校验 IP，
    同时保留原始 Host 头与 TLS SNI / 证书主机名校验。

使用说明：
    - 异步调用点：``target = await resolve_public_target(url, label)``，随后用
      ``pinned_aiohttp_session(target, ...)`` 或 ``pinned_httpx_client(target, ...)``。
    - 同步调用点：``target = resolve_public_target_sync(url, label)``，随后用
      ``pinned_httpx_sync_client(target, ...)``。
    - 请求仍需使用原始 URL，Host 头、SNI 与证书校验由本模块保持不变。
    - 仅面向外部用户可控 URL；固定官方域名与内部服务调用无需使用本模块。
    - 不自动跟随重定向：调用点收到 3xx 时用 ``ensure_not_redirected`` 给出明确提示。
    - 响应体必须受限读取：aiohttp 用 ``read_aiohttp_*_limited``，httpx 用
      ``read_httpx_limited(_sync)``；由 SDK 自行发请求的场景（如 OpenAI SDK）
      用 ``pinned_httpx_client(..., max_response_bytes=...)``。
    - 内网 AI 端点（Ollama、局域网模型网关等）：部署运维可通过环境变量
      ``SAFE_HTTP_ALLOWED_CIDRS``（逗号分隔网段，如 ``10.0.0.0/8,172.16.0.0/12``）
      显式放行；未设置时一律要求公网地址。该开关没有任何普通用户可写的入口。
"""
from __future__ import annotations

import asyncio
import ipaddress
import os
import re
import socket
from collections.abc import Iterable, Mapping
from contextlib import asynccontextmanager, contextmanager
from dataclasses import dataclass
from typing import Any, AsyncIterator, Iterator
from urllib.parse import urlsplit

import aiohttp
from aiohttp.abc import AbstractResolver
from loguru import logger

# httpx 是可选依赖：scheduler 等只走 aiohttp 路径的服务未安装 httpx。
# 顶层不能强制导入，否则仅引用本模块的 aiohttp 调用方会启动失败。
try:  # pragma: no cover - 取决于运行环境是否安装 httpx
    import httpx
except ImportError:  # pragma: no cover
    httpx = None  # type: ignore[assignment]

# idna 包（httpx / yarl 的依赖）提供与 yarl、httpx 一致的 UTS-46 主机名映射；
# 缺失时回退到内置 idna 编解码（IDNA-2003）。
try:  # pragma: no cover - 取决于运行环境是否安装 idna
    import idna as _idna
except ImportError:  # pragma: no cover
    _idna = None  # type: ignore[assignment]


# 文本 / JSON 类响应体上限：聊天补全、模型列表、Webhook、代理 API 等正常响应远小于 1MB。
TEXT_RESPONSE_MAX_BYTES = 1024 * 1024
# 图片类响应体上限：图片生成接口会把多张图的 base64（体积约为原图的 4/3）放进同一个
# JSON，远大于文本接口，因此单独使用较大的上限。
IMAGE_RESPONSE_MAX_BYTES = 32 * 1024 * 1024

# 仅部署运维可设置：逗号分隔的 CIDR，落在这些网段内的地址视为允许（其余校验不变）。
SAFE_HTTP_ALLOWED_CIDRS_ENV = "SAFE_HTTP_ALLOWED_CIDRS"

_REDIRECT_STATUS_CODES = frozenset({301, 302, 303, 307, 308})

# 显式拒绝网段（不依赖 ipaddress 的 is_global）。
# Python 3.12 中 IPv4-mapped IPv6 的 is_global / is_private 会委托给内嵌 IPv4，而 IPv4 的
# 私有网段表不含 100.64.0.0/10 等范围，导致 ::ffff:100.100.100.200（阿里云元数据地址）、
# NAT64、6to4 等绕过公网校验。以下网段在任何 Python 版本下都必须拒绝。
_IPV4_DENIED_NETWORKS: tuple[ipaddress.IPv4Network, ...] = tuple(
    ipaddress.ip_network(cidr)
    for cidr in (
        "0.0.0.0/8",  # 本网络
        "10.0.0.0/8",  # 私有
        "100.64.0.0/10",  # 共享地址空间（含阿里云元数据 100.100.100.200）
        "127.0.0.0/8",  # 回环
        "169.254.0.0/16",  # 链路本地（含云元数据 169.254.169.254）
        "172.16.0.0/12",  # 私有
        "192.0.0.0/24",  # IETF 协议分配
        "192.0.2.0/24",  # 文档示例
        "192.168.0.0/16",  # 私有
        "198.18.0.0/15",  # 基准测试
        "198.51.100.0/24",  # 文档示例
        "203.0.113.0/24",  # 文档示例
        "224.0.0.0/4",  # 组播
        "240.0.0.0/4",  # 保留（含 255.255.255.255 广播）
    )
)
_IPV6_DENIED_NETWORKS: tuple[ipaddress.IPv6Network, ...] = tuple(
    ipaddress.ip_network(cidr)
    for cidr in (
        "::/128",  # 未指定
        "::1/128",  # 回环
        "::/96",  # IPv4-compatible（已废弃，::100.100.100.200 等即属于此范围）
        "64:ff9b::/96",  # NAT64
        "64:ff9b:1::/48",  # 本地用途 NAT64
        "100::/64",  # 丢弃前缀
        "2001::/32",  # Teredo
        "2001:db8::/32",  # 文档示例
        "2002::/16",  # 6to4
        "3ffe::/16",  # 旧 6bone
        "fec0::/10",  # site-local（已废弃）
        "fc00::/7",  # 唯一本地地址
        "fe80::/10",  # 链路本地
        "ff00::/8",  # 组播
    )
)

# ipaddress 不认、但系统解析器可能按数字映射成 IPv4 的写法（127.1、0x7f.1、2130706433、0177.0.0.1）
_NUMERIC_HOST_LABEL_RE = re.compile(r"(?:0[xX][0-9a-fA-F]+|[0-9]+)")
# 写入日志 / 错误提示的主机名只保留域名与 IP 允许的字符（Location 响应头不可信）
_UNSAFE_HOST_CHAR_RE = re.compile(r"[^A-Za-z0-9.\-:\[\]%_]")

_allowed_cidrs_cache: tuple[str, tuple[ipaddress.IPv4Network | ipaddress.IPv6Network, ...]] | None = None


class UnsafeRedirectError(ValueError):
    """目标返回重定向响应；出于安全考虑不自动跟随。"""

    def __init__(self, message: str, *, status_code: int = 0) -> None:
        super().__init__(message)
        self.status_code = status_code


class ResponseTooLargeError(ValueError):
    """响应体超过允许读取的最大字节数。"""


@dataclass(frozen=True)
class PublicHttpTarget:
    """已解析并校验为允许访问地址的 HTTP 目标。"""

    url: str
    scheme: str
    hostname: str
    port: int
    host_header: str
    addresses: tuple[str, ...]
    path_query: str

    @property
    def address(self) -> str:
        """首选连接地址（原始解析结果中的第一个已校验 IP）。"""
        return self.addresses[0]


def _ascii_host(host: str) -> str:
    """把主机名转为可放入 HTTP 头与 TLS SNI 的 ASCII 形式。

    与 yarl / httpx 保持一致使用 UTS-46，避免校验侧与请求侧对同一主机名得到不同的
    编码结果（例如 faß.de）。
    """
    value = str(host or "")
    if not value or value.isascii():
        return value
    if _idna is not None:
        try:
            return _idna.encode(value, uts46=True).decode("ascii")
        except UnicodeError:
            pass  # 与 yarl 一致：回退到内置 idna 编解码
    try:
        return value.encode("idna").decode("ascii")
    except Exception:  # noqa: BLE001 - 非法 IDNA 保留原值，交由后续校验拒绝
        return value


def _canonical_host(host: str) -> str:
    """主机名比较用的规范化形式（忽略大小写、末尾点与 IPv6 方括号；IP 字面量用 compressed 写法）。"""
    value = str(host or "").strip().rstrip(".").lower()
    if value.startswith("[") and value.endswith("]"):
        value = value[1:-1]
    try:
        return ipaddress.ip_address(value).compressed
    except ValueError:
        return _ascii_host(value)


def _host_matches(candidate: str, expected: str) -> bool:
    """判断请求主机是否与目标主机一致（兼容 IDNA 与大小写差异）。"""
    return bool(candidate) and _canonical_host(candidate) == _canonical_host(expected)


def _build_host_header(hostname: str, scheme: str, port: int) -> str:
    """按 HTTP 约定生成 Host 头值（非默认端口才附带端口）。"""
    host = _ascii_host(hostname)
    if ":" in host and not host.startswith("["):
        host = f"[{host}]"
    default_port = 443 if scheme == "https" else 80
    return host if port == default_port else f"{host}:{port}"


def _parse_public_http_url(
    url: str,
    label: str,
) -> tuple[str, str, str, int, str, str]:
    """解析并校验 URL 基本格式，返回后续解析需要的字段。"""
    raw = str(url or "").strip()
    if any(ord(char) < 32 or ord(char) == 127 for char in raw):
        raise ValueError(f"{label}格式无效，必须以 http:// 或 https:// 开头")
    try:
        parsed = urlsplit(raw)
    except ValueError as exc:
        raise ValueError(f"{label}格式无效，必须以 http:// 或 https:// 开头") from exc

    scheme = parsed.scheme.lower()
    if scheme not in ("http", "https") or not parsed.netloc or not parsed.hostname:
        raise ValueError(f"{label}格式无效，必须以 http:// 或 https:// 开头")
    if parsed.username is not None or parsed.password is not None:
        raise ValueError(f"{label}不允许包含用户名或密码")

    if any(char.isspace() for char in parsed.hostname):
        raise ValueError(f"{label}格式无效，必须以 http:// 或 https:// 开头")
    # 统一用与 yarl / httpx 相同的 UTS-46 ASCII 形式做解析与比较
    hostname = _ascii_host(parsed.hostname)

    try:
        port = parsed.port
    except ValueError as exc:
        raise ValueError(f"{label}端口无效") from exc
    if port is None:
        port = 443 if scheme == "https" else 80
    if not 1 <= port <= 65535:
        raise ValueError(f"{label}端口无效")

    path_query = parsed.path or "/"
    if parsed.query:
        path_query = f"{path_query}?{parsed.query}"
    host_header = _build_host_header(hostname, scheme, port)
    return raw, scheme, hostname, port, host_header, path_query


def _parse_literal_ip(hostname: str, label: str) -> ipaddress.IPv4Address | ipaddress.IPv6Address | None:
    """主机是 IP 字面量时返回解析后的地址，否则返回 None。

    ``127.1``、``0x7f.1``、``2130706433`` 这类模糊数字写法 ``ipaddress`` 不认，但系统
    解析器会按数字映射到某个 IPv4 地址，且与 aiohttp / yarl 的处理不一致，直接拒绝。
    """
    candidate = hostname.rstrip(".")
    try:
        return ipaddress.ip_address(candidate)
    except ValueError:
        pass
    if candidate and all(_NUMERIC_HOST_LABEL_RE.fullmatch(part) for part in candidate.split(".")):
        raise ValueError(f"{label}格式无效，IP 地址必须使用规范写法")
    return None


def _allowed_networks() -> tuple[ipaddress.IPv4Network | ipaddress.IPv6Network, ...]:
    """读取 SAFE_HTTP_ALLOWED_CIDRS 并解析为网段，结果按原始环境变量值在进程内缓存。

    仅部署运维可通过环境变量设置。任一网段无法解析时整组忽略并告警（fail-closed，
    按未配置处理，仍只允许公网地址）。
    """
    global _allowed_cidrs_cache
    raw = os.environ.get(SAFE_HTTP_ALLOWED_CIDRS_ENV, "")
    if _allowed_cidrs_cache is not None and _allowed_cidrs_cache[0] == raw:
        return _allowed_cidrs_cache[1]

    networks: list[ipaddress.IPv4Network | ipaddress.IPv6Network] = []
    if raw.strip():
        try:
            for item in raw.split(","):
                item = item.strip()
                if item:
                    networks.append(ipaddress.ip_network(item, strict=False))
        except ValueError:
            logger.warning(
                f"{SAFE_HTTP_ALLOWED_CIDRS_ENV} 含无法解析的网段，整组忽略（仍只允许公网地址）"
            )
            networks = []
    result = tuple(networks)
    _allowed_cidrs_cache = (raw, result)
    return result


def _is_forbidden_address(
    ip: ipaddress.IPv4Address | ipaddress.IPv6Address,
    allowed_networks: tuple[ipaddress.IPv4Network | ipaddress.IPv6Network, ...],
) -> bool:
    """显式规则优先，``is_global`` 只作兜底；IPv4-mapped IPv6 按内嵌 IPv4 的规则校验。"""
    # 组播与未指定地址不是可连接的单播目标，即使被显式放行也拒绝
    if ip.is_unspecified or ip.is_multicast:
        return True
    # 部署运维显式放行的网段（内网 AI 端点等）
    if any(ip in network for network in allowed_networks):
        return False
    mapped = getattr(ip, "ipv4_mapped", None)
    if mapped is not None:
        ip = mapped
    denied_networks = _IPV4_DENIED_NETWORKS if ip.version == 4 else _IPV6_DENIED_NETWORKS
    if any(ip in network for network in denied_networks):
        return True
    return not ip.is_global


def _validated_addresses(raw_addresses: Iterable[Any], label: str) -> tuple[str, ...]:
    """逐地址校验并规范化、去重；任何不允许的地址都会整体拒绝。

    地址统一存为 ``ipaddress.ip_address(x).compressed``，避免同一地址因写法不同
    （大小写、前导零、IPv6 零压缩、IPv4-mapped 点分写法）在比对时被误判。
    """
    allowed_networks = _allowed_networks()
    addresses: list[str] = []
    for raw in raw_addresses:
        try:
            ip = (
                raw
                if isinstance(raw, (ipaddress.IPv4Address, ipaddress.IPv6Address))
                else ipaddress.ip_address(str(raw))
            )
        except ValueError as exc:
            raise ValueError(f"{label}解析结果非法: {raw}") from exc
        if _is_forbidden_address(ip, allowed_networks):
            raise ValueError(f"{label}不允许指向内网或保留地址")
        normalized = ip.compressed
        if normalized not in addresses:
            addresses.append(normalized)
    if not addresses:
        raise ValueError(f"{label}域名无法解析")
    return tuple(addresses)


def _validate_address_infos(infos: Any, label: str) -> tuple[str, ...]:
    """从 ``getaddrinfo`` 结果中取出全部地址后统一校验。"""
    addresses: list[str] = []
    for info in infos or ():
        try:
            addresses.append(str(info[4][0]))
        except (IndexError, TypeError) as exc:
            raise ValueError(f"{label}解析结果非法") from exc
    return _validated_addresses(addresses, label)


def _build_target(
    parsed: tuple[str, str, str, int, str, str],
    addresses: tuple[str, ...],
) -> PublicHttpTarget:
    raw, scheme, hostname, port, host_header, path_query = parsed
    return PublicHttpTarget(
        url=raw,
        scheme=scheme,
        hostname=hostname,
        port=port,
        host_header=host_header,
        addresses=addresses,
        path_query=path_query,
    )


async def resolve_public_target(url: str, label: str = "接口地址") -> PublicHttpTarget:
    """异步解析并校验 URL，返回固定 IP 连接所需的 ``PublicHttpTarget``。

    Args:
        url: 待请求的 HTTP/HTTPS URL。
        label: 错误提示中的接口/地址名称，保持与现有中文文案一致。
    Returns:
        已校验地址的目标对象。
    Raises:
        ValueError: 格式非法、包含认证信息、端口无效、域名无法解析或指向内网/保留地址。
    """
    parsed = _parse_public_http_url(url, label)
    literal = _parse_literal_ip(parsed[2], label)
    if literal is not None:
        # IP 字面量直接按字面校验，不经过系统解析器
        return _build_target(parsed, _validated_addresses((literal,), label))
    try:
        infos = await asyncio.get_running_loop().getaddrinfo(
            parsed[2],
            parsed[3],
            type=socket.SOCK_STREAM,
        )
    except Exception as exc:  # noqa: BLE001 - 解析失败统一转为中文业务错误
        raise ValueError(f"{label}域名无法解析") from exc
    return _build_target(parsed, _validate_address_infos(infos, label))


def resolve_public_target_sync(url: str, label: str = "接口地址") -> PublicHttpTarget:
    """同步版 ``resolve_public_target``，供同步 HTTP 调用点使用。"""
    parsed = _parse_public_http_url(url, label)
    literal = _parse_literal_ip(parsed[2], label)
    if literal is not None:
        return _build_target(parsed, _validated_addresses((literal,), label))
    try:
        infos = socket.getaddrinfo(parsed[2], parsed[3], type=socket.SOCK_STREAM)
    except Exception as exc:  # noqa: BLE001 - 解析失败统一转为中文业务错误
        raise ValueError(f"{label}域名无法解析") from exc
    return _build_target(parsed, _validate_address_infos(infos, label))


def _require_httpx() -> Any:
    """确认 httpx 可用，缺失时给出明确安装提示。"""
    if httpx is None:
        raise RuntimeError(
            "使用 httpx 固定 IP 客户端需要安装 httpx（pip install httpx）"
        )
    return httpx


class PinnedResolver(AbstractResolver):
    """只返回目标固定 IP 的 aiohttp DNS 解析器。"""

    def __init__(self, target: PublicHttpTarget) -> None:
        self._target = target
        self._allowed_host = _canonical_host(target.hostname)
        self._addresses = tuple(
            (address, socket.AF_INET6 if ipaddress.ip_address(address).version == 6 else socket.AF_INET)
            for address in target.addresses
        )

    async def resolve(
        self,
        host: str,
        port: int = 0,
        family: int = socket.AF_INET,
    ) -> list[dict[str, Any]]:
        """解析目标主机到已校验 IP；其他主机或端口一律拒绝。"""
        if _canonical_host(host) != self._allowed_host:
            raise OSError(f"PinnedResolver 拒绝解析未授权主机: {host}")
        if port and int(port) != self._target.port:
            raise OSError(
                f"PinnedResolver 拒绝访问未授权端口: {host}:{port} "
                f"(仅允许 {self._target.port})"
            )

        resolved_port = int(port) if port else self._target.port
        requested_family = family if family not in (None, 0) else None
        results: list[dict[str, Any]] = []
        for address, address_family in self._addresses:
            if requested_family is not None and requested_family != address_family:
                continue
            results.append(
                {
                    "hostname": host,
                    "host": address,
                    "port": resolved_port,
                    "family": address_family,
                    "proto": socket.IPPROTO_TCP,
                    "flags": 0,
                }
            )
        if not results:
            raise OSError(f"PinnedResolver 没有匹配的地址族: {host}")
        return results

    async def close(self) -> None:
        """无持久资源需要释放。"""
        return None


class PinnedTCPConnector(aiohttp.TCPConnector):
    """只允许连接目标主机固定 IP 与固定端口的 TCPConnector。

    aiohttp 对 IP 字面量 URL 会跳过 resolver 直接连接（重定向到
    ``http://127.0.0.1/...`` 正是通过该路径绕过 resolver）。这里覆盖
    ``_resolve_host``，对“目标域名”和“已校验 IP 字面量”之外的任何主机/
    端口都直接拒绝，确保即使调用方遗漏 ``allow_redirects=False`` 也无法
    被重定向到内网、云元数据或同域其它端口。
    """

    def __init__(self, target: PublicHttpTarget, **kwargs: Any) -> None:
        if not isinstance(target, PublicHttpTarget):
            raise TypeError("PinnedTCPConnector 需要 PublicHttpTarget")
        super().__init__(resolver=PinnedResolver(target), **kwargs)
        self._target = target
        self._allowed_host = _canonical_host(target.hostname)

    def _blocked_address_error(self, host: str, port: int) -> OSError:
        return OSError(
            f"PinnedTCPConnector 拒绝访问未授权地址: {host}:{port}"
        )

    async def _resolve_host(
        self,
        host: str,
        port: int,
        traces: Any = None,
    ) -> list[dict[str, Any]]:
        if int(port) != self._target.port:
            raise self._blocked_address_error(host, port)

        canonical_host = _canonical_host(host)
        if canonical_host == self._allowed_host:
            addresses = self._target.addresses
        else:
            # 重定向/跳转可能直接使用 IP 字面量（此时 aiohttp 原实现不调用 resolver）
            try:
                literal_ip = ipaddress.ip_address(str(host).strip("[]"))
            except ValueError as exc:
                raise self._blocked_address_error(host, port) from exc
            literal = literal_ip.compressed
            if literal not in self._target.addresses:
                raise self._blocked_address_error(host, port)
            addresses = (literal,)

        resolved_port = int(port)
        results: list[dict[str, Any]] = []
        for address in addresses:
            address_family = (
                socket.AF_INET6
                if ipaddress.ip_address(address).version == 6
                else socket.AF_INET
            )
            results.append(
                {
                    "hostname": host,
                    "host": address,
                    "port": resolved_port,
                    "family": address_family,
                    "proto": socket.IPPROTO_TCP,
                    "flags": 0,
                }
            )
        if not results:
            raise self._blocked_address_error(host, port)
        return results


@asynccontextmanager
async def pinned_aiohttp_session(
    target: PublicHttpTarget,
    *,
    timeout: Any = None,
    **session_kwargs: Any,
) -> AsyncIterator[aiohttp.ClientSession]:
    """创建绑定固定 IP 解析器的 aiohttp 会话（退出时自动关闭）。"""
    if not isinstance(target, PublicHttpTarget):
        raise TypeError("pinned_aiohttp_session 需要 PublicHttpTarget")
    for forbidden in ("connector", "connector_owner", "proxy", "proxy_auth"):
        if forbidden in session_kwargs:
            raise ValueError(f"pinned_aiohttp_session 不支持自定义参数: {forbidden}")
    if session_kwargs.get("trust_env"):
        raise ValueError("pinned_aiohttp_session 不支持 trust_env（可能绕过固定解析器）")

    connector = PinnedTCPConnector(target)
    kwargs = dict(session_kwargs)
    if timeout is not None:
        kwargs["timeout"] = timeout
    try:
        session = aiohttp.ClientSession(connector=connector, **kwargs)
    except BaseException:
        await connector.close()
        raise
    async with session:
        yield session


def redirect_error_message(
    status_code: int,
    headers: Mapping[str, str],
    label: str = "接口地址",
    *,
    request_url: str = "",
) -> str | None:
    """响应为重定向时返回给用户看的中文提示，否则返回 None。

    提示中只包含跳转目标的主机名（``Location`` 为相对路径时即原请求主机），
    ``Location`` 响应头来自远端、不可信，不原样写入日志或提示。
    """
    if status_code not in _REDIRECT_STATUS_CODES:
        return None
    location = str(headers.get("location") or headers.get("Location") or "").strip()
    target_host = ""
    if location:
        try:
            target_host = urlsplit(location).hostname or ""
        except ValueError:
            target_host = ""
    if not target_host and request_url:
        try:
            target_host = urlsplit(request_url).hostname or ""
        except ValueError:
            target_host = ""
    display_host = _UNSAFE_HOST_CHAR_RE.sub("", target_host)[:253] or "(无法识别的主机)"
    return (
        f"{label}返回重定向到 {display_host}（HTTP {status_code}），"
        "出于安全考虑不自动跟随，请直接配置最终地址"
    )


def ensure_not_redirected(
    status_code: int,
    headers: Mapping[str, str],
    label: str = "接口地址",
    *,
    request_url: str = "",
) -> None:
    """收到 301/302/303/307/308 时抛出带中文提示的 ``UnsafeRedirectError``。"""
    message = redirect_error_message(status_code, headers, label, request_url=request_url)
    if message is not None:
        raise UnsafeRedirectError(message, status_code=status_code)


def redact_url(url: Any) -> str:
    """去掉 URL 的查询串、片段与用户信息，只保留协议、主机、端口与路径（供日志使用）。"""
    try:
        parts = urlsplit(str(url or ""))
        host = parts.hostname or ""
        if ":" in host:
            host = f"[{host}]"
        netloc = f"{host}:{parts.port}" if parts.port else host
        scheme = f"{parts.scheme}://" if parts.scheme else ("//" if parts.netloc else "")
        return f"{scheme}{netloc}{parts.path}"
    except ValueError:
        return "(无效地址)"


def describe_http_exception(exc: BaseException) -> str:
    """生成可写入日志的异常描述。

    HTTP 客户端异常（带 ``request`` 属性，如 httpx.HTTPError、OpenAI SDK 的 APIError）
    的消息里带有完整请求地址（含查询串），部分中转网关把密钥放在查询串上；
    因此这类异常只记录异常类型、状态码与脱敏后的地址，其余异常记录类型与原始消息。
    """
    request_url = getattr(getattr(exc, "request", None), "url", None)
    if request_url is None:
        return f"{type(exc).__name__}: {exc}"
    parts = [type(exc).__name__]
    status_code = getattr(getattr(exc, "response", None), "status_code", None)
    if status_code is not None:
        parts.append(f"HTTP {status_code}")
    parts.append(f"url={redact_url(request_url)}")
    return ", ".join(parts)


def _pin_httpx_request(
    target: PublicHttpTarget,
    request: Any,
    address: str | None = None,
) -> Any:
    """把 httpx 请求改写为固定 IP 连接，同时保留 Host 与 TLS SNI。

    要求请求使用目标原始主机、协议与端口；其他来源一律拒绝，避免同一客户端被
    用于访问未校验地址。请求会被原地修改（URL、Host、extensions.sni_hostname）。
    """
    httpx_module = _require_httpx()
    url = request.url
    scheme = (url.scheme or "").lower()
    effective_port = url.port if url.port is not None else (443 if scheme == "https" else 80)
    if (
        scheme != target.scheme
        or not _host_matches(url.host or "", target.hostname)
        or effective_port != target.port
    ):
        raise httpx_module.ConnectError(
            f"PinnedTransport 拒绝访问未授权地址: {redact_url(url)}",
            request=request,
        )

    ip_address = address or target.addresses[0]
    request.url = url.copy_with(host=ip_address)

    existing_host = request.headers.get("host")
    # httpx 构造请求时默认会写入原始 URL 的 Host 头；仅当未自定义 Host 时改写为
    # 目标规范 Host（默认端口省略，非默认端口保留），自定义 Host 原样保留。
    if existing_host is None or existing_host.strip().lower() == target.host_header.lower():
        request.headers["Host"] = target.host_header

    # httpcore 1.x 使用该扩展作为 TLS server_hostname（SNI 与证书主机名校验）。
    request.extensions["sni_hostname"] = _ascii_host(target.hostname)
    return request


if httpx is not None:

    class PinnedAsyncTransport(httpx.AsyncHTTPTransport):
        """httpx 异步固定 IP 传输层（首个地址连接失败时按解析顺序切换）。"""

        def __init__(self, target: PublicHttpTarget, **kwargs: Any) -> None:
            if not isinstance(target, PublicHttpTarget):
                raise TypeError("PinnedAsyncTransport 需要 PublicHttpTarget")
            self.target = target
            # 与 pinned_aiohttp_session 显式拒绝 trust_env 的语义对齐：
            # 环境变量代理 / SSL_CERT_* 不允许影响固定 IP 连接
            kwargs.setdefault("trust_env", False)
            super().__init__(**kwargs)

        async def handle_async_request(self, request: Any) -> Any:
            original_url = request.url
            last_exc: Exception | None = None
            for index, address in enumerate(self.target.addresses):
                request.url = original_url
                # 目标校验与具体地址无关：未授权时立即失败，不再逐个地址重试
                _pin_httpx_request(self.target, request, address)
                try:
                    return await super().handle_async_request(request)
                except (httpx.ConnectError, httpx.ConnectTimeout) as exc:
                    last_exc = exc
                    if index == len(self.target.addresses) - 1:
                        raise
            raise last_exc or RuntimeError("PinnedAsyncTransport 无可用地址")

    class PinnedSyncTransport(httpx.HTTPTransport):
        """httpx 同步固定 IP 传输层（首个地址连接失败时按解析顺序切换）。"""

        def __init__(self, target: PublicHttpTarget, **kwargs: Any) -> None:
            if not isinstance(target, PublicHttpTarget):
                raise TypeError("PinnedSyncTransport 需要 PublicHttpTarget")
            self.target = target
            # 与 pinned_aiohttp_session 显式拒绝 trust_env 的语义对齐：
            # 环境变量代理 / SSL_CERT_* 不允许影响固定 IP 连接
            kwargs.setdefault("trust_env", False)
            super().__init__(**kwargs)

        def handle_request(self, request: Any) -> Any:
            original_url = request.url
            last_exc: Exception | None = None
            for index, address in enumerate(self.target.addresses):
                request.url = original_url
                # 目标校验与具体地址无关：未授权时立即失败，不再逐个地址重试
                _pin_httpx_request(self.target, request, address)
                try:
                    return super().handle_request(request)
                except (httpx.ConnectError, httpx.ConnectTimeout) as exc:
                    last_exc = exc
                    if index == len(self.target.addresses) - 1:
                        raise
            raise last_exc or RuntimeError("PinnedSyncTransport 无可用地址")

    class _LimitedAsyncClient(httpx.AsyncClient):
        """非流式请求自动受限读取的 httpx.AsyncClient。

        供 OpenAI SDK 这类内部自行调用 ``client.send()`` 的库使用：``send`` 改为先以
        流式方式拿到响应，再按 ``max_response_bytes`` 读取（按解压后字节计数，超限抛
        ValueError），返回的响应与普通请求一致，可直接 ``json()``。调用方显式要求
        流式（``stream=True``）时原样透出，由调用方自行限制。
        """

        def __init__(self, *, max_response_bytes: int, label: str, **kwargs: Any) -> None:
            super().__init__(**kwargs)
            self._max_response_bytes = max_response_bytes
            self._response_label = label

        async def send(self, request: Any, *args: Any, **kwargs: Any) -> Any:
            stream = args[0] if args else kwargs.get("stream", False)
            if stream:
                return await super().send(request, *args, **kwargs)
            remaining_args = args[1:]
            kwargs.pop("stream", None)
            response = await super().send(request, *remaining_args, stream=True, **kwargs)
            try:
                await _read_httpx_response(
                    response, self._max_response_bytes, self._response_label, str(request.url)
                )
            except BaseException:
                await response.aclose()
                raise
            return response

else:

    class PinnedAsyncTransport:  # type: ignore[no-redef]
        """httpx 未安装时的占位类型。"""

        def __init__(self, *args: Any, **kwargs: Any) -> None:
            _require_httpx()

    class PinnedSyncTransport:  # type: ignore[no-redef]
        """httpx 未安装时的占位类型。"""

        def __init__(self, *args: Any, **kwargs: Any) -> None:
            _require_httpx()


@asynccontextmanager
async def pinned_httpx_client(
    target: PublicHttpTarget,
    *,
    timeout: Any = None,
    follow_redirects: bool = False,
    max_response_bytes: int | None = None,
    label: str = "接口地址",
    **kwargs: Any,
) -> AsyncIterator[Any]:
    """创建绑定固定 IP 传输层的 httpx.AsyncClient（退出时自动关闭）。

    Args:
        max_response_bytes: 给出时，经此客户端发出的非流式请求的响应体超过该字节数即抛
            ``ResponseTooLargeError``；供内部自行发请求的 SDK 使用。
        label: 重定向 / 超限提示中的接口名称。
    """
    httpx_module = _require_httpx()
    if not isinstance(target, PublicHttpTarget):
        raise TypeError("pinned_httpx_client 需要 PublicHttpTarget")
    if follow_redirects:
        raise ValueError("pinned_httpx_client 不支持 follow_redirects=True（重定向会造成固定 IP 失效）")
    for forbidden in ("transport", "mounts", "proxy", "proxies"):
        if forbidden in kwargs:
            raise ValueError(f"pinned_httpx_client 不支持自定义参数: {forbidden}")
    client_kwargs = dict(kwargs)
    if timeout is not None:
        client_kwargs["timeout"] = timeout
    transport = PinnedAsyncTransport(target)
    if max_response_bytes is not None:
        client = _LimitedAsyncClient(
            max_response_bytes=max_response_bytes,
            label=label,
            transport=transport,
            follow_redirects=follow_redirects,
            **client_kwargs,
        )
    else:
        client = httpx_module.AsyncClient(
            transport=transport,
            follow_redirects=follow_redirects,
            **client_kwargs,
        )
    async with client:
        yield client


@contextmanager
def pinned_httpx_sync_client(
    target: PublicHttpTarget,
    *,
    timeout: Any = None,
    follow_redirects: bool = False,
    **kwargs: Any,
) -> Iterator[Any]:
    """创建绑定固定 IP 传输层的 httpx.Client（退出时自动关闭）。"""
    httpx_module = _require_httpx()
    if not isinstance(target, PublicHttpTarget):
        raise TypeError("pinned_httpx_sync_client 需要 PublicHttpTarget")
    if follow_redirects:
        raise ValueError("pinned_httpx_sync_client 不支持 follow_redirects=True（重定向会造成固定 IP 失效）")
    for forbidden in ("transport", "mounts", "proxy", "proxies"):
        if forbidden in kwargs:
            raise ValueError(f"pinned_httpx_sync_client 不支持自定义参数: {forbidden}")
    client_kwargs = dict(kwargs)
    if timeout is not None:
        client_kwargs["timeout"] = timeout
    transport = PinnedSyncTransport(target)
    with httpx_module.Client(
        transport=transport,
        follow_redirects=follow_redirects,
        **client_kwargs,
    ) as client:
        yield client


async def read_aiohttp_limited(
    response: aiohttp.ClientResponse,
    max_bytes: int,
    *,
    chunk_size: int = 65536,
) -> bytes:
    """流式读取 aiohttp 响应体并限制最大字节数，超限立即中止。"""
    if max_bytes <= 0:
        raise ValueError("响应大小限制必须大于 0")
    chunks: list[bytes] = []
    total = 0
    async for chunk in response.content.iter_chunked(chunk_size):
        total += len(chunk)
        if total > max_bytes:
            raise ResponseTooLargeError(f"响应内容超过大小限制（{max_bytes} 字节）")
        chunks.append(chunk)
    return b"".join(chunks)


async def read_aiohttp_text_limited(
    response: aiohttp.ClientResponse,
    max_bytes: int,
    *,
    encoding: str = "utf-8",
) -> str:
    """流式读取 aiohttp 文本响应并限制最大字节数。"""
    raw = await read_aiohttp_limited(response, max_bytes)
    return raw.decode(encoding, errors="replace")


def _too_large_message(max_bytes: int, label: str) -> str:
    return f"{label}响应内容超过大小限制（{max_bytes} 字节）"


def _reject_declared_oversize(headers: Mapping[str, str], max_bytes: int, label: str) -> None:
    """响应头已声明超过上限的 Content-Length 时，不下载响应体直接拒绝。"""
    declared = str(headers.get("content-length") or "").strip()
    if declared.isdigit() and int(declared) > max_bytes:
        raise ResponseTooLargeError(_too_large_message(max_bytes, label))


async def _read_httpx_response(response: Any, max_bytes: int, label: str, request_url: str) -> None:
    """受限读取 httpx 流式响应（按解压后的字节计数）并写回 ``response``。"""
    if max_bytes <= 0:
        raise ValueError("响应大小限制必须大于 0")
    ensure_not_redirected(response.status_code, response.headers, label, request_url=request_url)
    _reject_declared_oversize(response.headers, max_bytes, label)
    chunks: list[bytes] = []
    total = 0
    async for chunk in response.aiter_bytes():
        total += len(chunk)
        if total > max_bytes:
            raise ResponseTooLargeError(_too_large_message(max_bytes, label))
        chunks.append(chunk)
    # httpx 的 Response.aread() 同样是把内容写入 _content 后再对外提供 text / json，
    # 这里沿用同一做法，使流式读到的响应可以当作普通响应继续使用。
    response._content = b"".join(chunks)


def _read_httpx_response_sync(response: Any, max_bytes: int, label: str, request_url: str) -> None:
    """``_read_httpx_response`` 的同步版本。"""
    if max_bytes <= 0:
        raise ValueError("响应大小限制必须大于 0")
    ensure_not_redirected(response.status_code, response.headers, label, request_url=request_url)
    _reject_declared_oversize(response.headers, max_bytes, label)
    chunks: list[bytes] = []
    total = 0
    for chunk in response.iter_bytes():
        total += len(chunk)
        if total > max_bytes:
            raise ResponseTooLargeError(_too_large_message(max_bytes, label))
        chunks.append(chunk)
    response._content = b"".join(chunks)


async def read_httpx_limited(
    client: Any,
    method: str,
    url: str,
    *,
    max_bytes: int,
    label: str = "接口地址",
    **request_kwargs: Any,
) -> Any:
    """以流式方式发送 httpx 请求并把响应体受限读入内存，超限抛 ``ResponseTooLargeError``。

    不跟随重定向（收到 3xx 抛 ``UnsafeRedirectError``）。返回的响应已关闭底层连接，
    但 ``json()`` / ``text`` / ``raise_for_status()`` 可像普通响应一样使用。
    """
    _require_httpx()
    request_kwargs["follow_redirects"] = False
    async with client.stream(method, url, **request_kwargs) as response:
        await _read_httpx_response(response, max_bytes, label, url)
    return response


def read_httpx_limited_sync(
    client: Any,
    method: str,
    url: str,
    *,
    max_bytes: int,
    label: str = "接口地址",
    **request_kwargs: Any,
) -> Any:
    """``read_httpx_limited`` 的同步版本。"""
    _require_httpx()
    request_kwargs["follow_redirects"] = False
    with client.stream(method, url, **request_kwargs) as response:
        _read_httpx_response_sync(response, max_bytes, label, url)
    return response


__all__ = [
    "IMAGE_RESPONSE_MAX_BYTES",
    "PinnedAsyncTransport",
    "PinnedResolver",
    "PinnedSyncTransport",
    "PinnedTCPConnector",
    "PublicHttpTarget",
    "ResponseTooLargeError",
    "SAFE_HTTP_ALLOWED_CIDRS_ENV",
    "TEXT_RESPONSE_MAX_BYTES",
    "UnsafeRedirectError",
    "describe_http_exception",
    "ensure_not_redirected",
    "pinned_aiohttp_session",
    "pinned_httpx_client",
    "pinned_httpx_sync_client",
    "read_aiohttp_limited",
    "read_aiohttp_text_limited",
    "read_httpx_limited",
    "read_httpx_limited_sync",
    "redact_url",
    "redirect_error_message",
    "resolve_public_target",
    "resolve_public_target_sync",
]
