"""AI/外部服务 URL 的公网地址校验（防 SSRF）。"""
from __future__ import annotations

from common.utils.net.safe_http import resolve_public_target


async def ensure_public_http_url(url: str, label: str = "接口地址") -> None:
    """校验 URL 为公网 http/https 地址（保留原调用方兼容接口）。

    仅做校验，不返回解析结果；运行时发请求请使用 ``resolve_public_target``
    配合固定 IP 的 HTTP 客户端，避免校验后再解析造成 DNS 重绑定。
    """
    await resolve_public_target(url, label)
