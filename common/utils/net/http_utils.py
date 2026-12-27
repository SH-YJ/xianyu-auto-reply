"""
HTTP 请求工具

功能：
1. get_client_ip：从请求中提取客户端真实 IP（仅在直连对端为可信反向代理时信任代理头）
"""
from __future__ import annotations

import ipaddress

from fastapi import Request


def get_client_ip(request: Request) -> str:
    """获取客户端真实 IP 地址。

    安全策略：仅当直连对端 ``request.client.host`` 是回环或私有地址
    （视为本机/内网反向代理）时才信任代理头；直连对端为公网地址或无法解析时
    忽略代理头，直接返回直连对端地址，防止客户端伪造代理头绕过限流/审计。

    可信代理场景下优先级：
    1. X-Real-IP（由 Nginx 以 $remote_addr 设置）
    2. X-Forwarded-For 最右侧非空值（防止客户端伪造左侧前缀）
    3. 直连 socket 地址

    Args:
        request: FastAPI 请求对象
    Returns:
        客户端 IP 字符串；无法获取时返回 "-"
    """
    if not request.client or not request.client.host:
        return "-"
    direct_host = request.client.host
    try:
        peer_ip = ipaddress.ip_address(direct_host)
    except ValueError:
        return direct_host
    if not (peer_ip.is_loopback or peer_ip.is_private):
        return direct_host

    def _trusted_proxy_value(candidate: str) -> str | None:
        """代理头里的 IP 必须是合法 IP 且长度受控，防止注入伪造值绕过限流/审计。"""
        value = (candidate or "").strip()
        if not value or len(value) > 64:
            return None
        try:
            ipaddress.ip_address(value)
        except ValueError:
            return None
        return value

    real_ip = _trusted_proxy_value(request.headers.get("X-Real-IP") or "")
    if real_ip:
        return real_ip

    forwarded = request.headers.get("X-Forwarded-For") or ""
    for part in reversed(forwarded.split(",")):
        candidate = _trusted_proxy_value(part)
        if candidate:
            return candidate

    return direct_host
