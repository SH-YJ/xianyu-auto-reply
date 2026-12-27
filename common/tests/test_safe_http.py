"""common.utils.net.safe_http 单元测试。

运行方式（在仓库根目录执行，任一服务的 venv 均可，scheduler 的 venv 未安装 httpx 时会跳过 httpx 相关用例）：
    backend-web/.venv/Scripts/python.exe -m unittest common.tests.test_safe_http -v
    backend-web/.venv/Scripts/python.exe -m unittest discover -s common/tests -p "test_*.py" -v

仓库没有安装 pytest，沿用既有测试（meituan/tests）的 unittest 写法；
全部用例不依赖真实网络：IP 字面量不经过系统解析器，域名解析通过 mock getaddrinfo 提供。
"""
from __future__ import annotations

import asyncio
import gzip
import os
import socket
import sys
import unittest
from unittest import mock

# 让测试可以直接以脚本方式运行，也能被 unittest discover 发现
REPO_ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
if REPO_ROOT not in sys.path:
    sys.path.insert(0, REPO_ROOT)

from common.utils.net import safe_http  # noqa: E402

try:  # pragma: no cover - 取决于运行环境
    import httpx
except ImportError:  # pragma: no cover
    httpx = None

try:  # pragma: no cover - 仅 websocket 服务的 venv 安装了 openai
    from openai import AsyncOpenAI
except Exception:  # pragma: no cover
    AsyncOpenAI = None

PUBLIC_IPV4 = "93.184.216.34"
PUBLIC_IPV6 = "2606:2800:220:1:248:1893:25c8:1946"


def _addr_info(address: str, port: int = 443) -> tuple:
    """构造一条 getaddrinfo 风式的结果。"""
    if ":" in address:
        return (socket.AF_INET6, socket.SOCK_STREAM, socket.IPPROTO_TCP, "", (address, port, 0, 0))
    return (socket.AF_INET, socket.SOCK_STREAM, socket.IPPROTO_TCP, "", (address, port))


def _make_target(**overrides) -> safe_http.PublicHttpTarget:
    """直接构造一个已通过校验的目标，供连接器 / 传输层的纯逻辑测试使用。"""
    fields = {
        "url": "https://api.example.com/v1/models",
        "scheme": "https",
        "hostname": "api.example.com",
        "port": 443,
        "host_header": "api.example.com",
        "addresses": (PUBLIC_IPV4,),
        "path_query": "/v1/models",
    }
    fields.update(overrides)
    return safe_http.PublicHttpTarget(**fields)


class _FakeStream:
    """aiohttp 响应体的最小桩：只实现 iter_chunked。"""

    def __init__(self, chunks: list[bytes]) -> None:
        self._chunks = chunks

    async def iter_chunked(self, chunk_size: int):
        for chunk in self._chunks:
            yield chunk


class _FakeAiohttpResponse:
    """aiohttp 响应的最小桩：只提供受限读取与重定向判断需要的属性。"""

    def __init__(self, chunks: list[bytes], status: int = 200, headers: dict | None = None) -> None:
        self.content = _FakeStream(chunks)
        self.status = status
        self.headers = headers or {}


class RejectAddressTests(unittest.IsolatedAsyncioTestCase):
    """必须拒绝的地址：异步、同步两个入口规则一致。"""

    REJECTED_HOSTS = (
        # IPv4-mapped IPv6 / 过渡地址：is_global 会放行，必须靠显式网段表拒绝
        "[::ffff:100.100.100.200]",
        "[::ffff:127.0.0.1]",
        "[::ffff:10.0.0.1]",
        "[::100.100.100.200]",
        "[64:ff9b::7f00:1]",
        "[2002:7f00:1::]",
        "[fec0::1]",
        "[fd00::1]",
        "[fe80::1]",
        "[::1]",
        # 内网 / 回环 / 链路本地 / 云元数据 / 组播 / 广播
        "127.0.0.1",
        "0.0.0.0",
        "10.0.0.1",
        "172.16.0.1",
        "192.168.1.1",
        "169.254.169.254",
        "100.100.100.200",
        "100.64.0.1",
        "224.0.0.1",
        "255.255.255.255",
    )

    async def _assert_rejected_both(self, url: str, expected_fragment: str) -> None:
        with self.subTest(url=url):
            with self.assertRaises(ValueError) as ctx:
                safe_http.resolve_public_target_sync(url, "接口地址")
            self.assertIn(expected_fragment, str(ctx.exception))
            with self.assertRaises(ValueError) as ctx:
                await safe_http.resolve_public_target(url, "接口地址")
            self.assertIn(expected_fragment, str(ctx.exception))

    async def test_mapped_and_transition_ipv6_are_rejected(self) -> None:
        for host in self.REJECTED_HOSTS:
            await self._assert_rejected_both(f"http://{host}/", "不允许指向内网或保留地址")

    async def test_mapped_ipv6_metadata_and_private_urls_are_rejected(self) -> None:
        """M1 回归：resolve_public_target 必须拒绝 IPv4-mapped IPv6 写法的内网/元数据地址。"""
        # 阿里云元数据地址（IPv4 网段表 100.64.0.0/10 覆盖，is_global 对 mapped 地址会误放行）
        await self._assert_rejected_both("http://[::ffff:100.100.100.200]/", "不允许指向内网或保留地址")
        # RFC1918 私有地址的 mapped 写法
        await self._assert_rejected_both("http://[::ffff:10.0.0.1]/", "不允许指向内网或保留地址")

    async def test_ambiguous_numeric_hosts_are_rejected(self) -> None:
        # 系统解析器会把它们映射成回环地址，但 ipaddress 不认：直接按格式无效拒绝
        for host in ("2130706433", "0x7f.1", "127.1", "0177.0.0.1", "017700000001", "1.2.3.4.5"):
            await self._assert_rejected_both(f"http://{host}/", "格式无效")
        # 全角点号等 UTS-46 变体先被规范化为 127.0.0.1，再按地址规则拒绝
        await self._assert_rejected_both("http://127。0。0。1/", "不允许指向内网或保留地址")

    async def test_userinfo_scheme_and_control_characters_are_rejected(self) -> None:
        await self._assert_rejected_both("http://user:pass@8.8.8.8/", "不允许包含用户名或密码")
        for url in ("ftp://8.8.8.8/", "file:///etc/passwd", "gopher://8.8.8.8/", "8.8.8.8", "http:///path"):
            await self._assert_rejected_both(url, "格式无效")
        await self._assert_rejected_both("http://8.8.8.8/\r\nX-Injected: 1", "格式无效")
        await self._assert_rejected_both("http://8.8.8.8:99999/", "端口无效")
        await self._assert_rejected_both("http://8.8.8.8:0/", "端口无效")


class AcceptAddressTests(unittest.IsolatedAsyncioTestCase):
    """允许的地址：公网 IP 字面量与自定义端口。"""

    async def test_public_literals_and_custom_ports_are_accepted(self) -> None:
        target = await safe_http.resolve_public_target("http://8.8.8.8/", "接口地址")
        self.assertEqual(target.addresses, ("8.8.8.8",))
        self.assertEqual(target.port, 80)
        self.assertEqual(target.host_header, "8.8.8.8")

        target = await safe_http.resolve_public_target("https://[2606:4700:4700::1111]/v1", "接口地址")
        self.assertEqual(target.addresses, ("2606:4700:4700::1111",))
        self.assertEqual(target.port, 443)
        self.assertEqual(target.host_header, "[2606:4700:4700::1111]")

        target = await safe_http.resolve_public_target("http://1.1.1.1:65535/x?y=1", "接口地址")
        self.assertEqual(target.addresses, ("1.1.1.1",))
        self.assertEqual(target.port, 65535)
        self.assertEqual(target.host_header, "1.1.1.1:65535")
        self.assertEqual(target.path_query, "/x?y=1")

        target = safe_http.resolve_public_target_sync("http://8.8.8.8:8080/", "接口地址")
        self.assertEqual(target.port, 8080)
        self.assertEqual(target.addresses, ("8.8.8.8",))

    async def test_literal_addresses_are_normalized(self) -> None:
        # 同一地址的不同写法（大小写、零压缩、IPv4-mapped 点分写法）必须得到相同的存储形式
        target = await safe_http.resolve_public_target("http://[::FFFF:0808:0808]/", "接口地址")
        self.assertEqual(target.addresses, ("::ffff:808:808",))
        target = await safe_http.resolve_public_target("http://[2606:4700:4700::0001]/", "接口地址")
        self.assertEqual(target.addresses, ("2606:4700:4700::1",))

    async def test_ip_literals_do_not_touch_the_system_resolver(self) -> None:
        def unexpected(*args, **kwargs):  # pragma: no cover - 被调用即失败
            raise AssertionError("IP 字面量不应经过系统解析器")

        with mock.patch.object(socket, "getaddrinfo", side_effect=unexpected):
            target = await safe_http.resolve_public_target("http://8.8.8.8/", "接口地址")
            self.assertEqual(target.addresses, ("8.8.8.8",))
            target = safe_http.resolve_public_target_sync("http://8.8.8.8/", "接口地址")
            self.assertEqual(target.addresses, ("8.8.8.8",))


class DomainResolutionTests(unittest.IsolatedAsyncioTestCase):
    """域名解析结果：任一地址不允许则整体拒绝，全部公网才通过。"""

    async def test_mixed_public_and_private_addresses_rejects_the_whole_domain(self) -> None:
        infos = [_addr_info(PUBLIC_IPV4, 8443), _addr_info("10.0.0.5", 8443)]
        with mock.patch.object(socket, "getaddrinfo", return_value=infos):
            with self.assertRaises(ValueError) as ctx:
                await safe_http.resolve_public_target("https://api.example.com:8443/v1", "AI接口地址")
        self.assertIn("AI接口地址不允许指向内网或保留地址", str(ctx.exception))

        with mock.patch.object(socket, "getaddrinfo", return_value=infos):
            with self.assertRaises(ValueError):
                safe_http.resolve_public_target_sync("https://api.example.com:8443/v1", "AI接口地址")

    async def test_all_public_addresses_pass_and_are_normalized(self) -> None:
        infos = [
            _addr_info(PUBLIC_IPV4, 8443),
            _addr_info("0:0:0:0:0:ffff:808:808", 8443),
            _addr_info(PUBLIC_IPV4, 8443),  # 重复地址应去重
        ]
        with mock.patch.object(socket, "getaddrinfo", return_value=infos) as resolver:
            target = await safe_http.resolve_public_target("https://api.example.com:8443/v1", "AI接口地址")
        self.assertEqual(resolver.call_args.args[:2], ("api.example.com", 8443))
        self.assertEqual(target.addresses, (PUBLIC_IPV4, "::ffff:808:808"))
        self.assertEqual(target.port, 8443)
        self.assertEqual(target.host_header, "api.example.com:8443")
        self.assertEqual(target.path_query, "/v1")

    async def test_unresolvable_empty_and_malformed_results_are_rejected(self) -> None:
        with mock.patch.object(socket, "getaddrinfo", side_effect=socket.gaierror(11001, "getaddrinfo failed")):
            with self.assertRaises(ValueError) as ctx:
                await safe_http.resolve_public_target("https://nx.example.com/", "AI接口地址")
        self.assertIn("域名无法解析", str(ctx.exception))

        with mock.patch.object(socket, "getaddrinfo", return_value=[]):
            with self.assertRaises(ValueError) as ctx:
                await safe_http.resolve_public_target("https://api.example.com/", "AI接口地址")
        self.assertIn("域名无法解析", str(ctx.exception))

        with mock.patch.object(socket, "getaddrinfo", return_value=[("malformed",)]):
            with self.assertRaises(ValueError) as ctx:
                await safe_http.resolve_public_target("https://api.example.com/", "AI接口地址")
        self.assertIn("解析结果非法", str(ctx.exception))


class AllowedCidrsTests(unittest.IsolatedAsyncioTestCase):
    """SAFE_HTTP_ALLOWED_CIDRS：仅部署运维可设置的显式放行开关。"""

    def setUp(self) -> None:
        # 每个用例从未配置开始；patch.dict 在用例结束时自动还原环境变量
        self._env = mock.patch.dict(os.environ, {safe_http.SAFE_HTTP_ALLOWED_CIDRS_ENV: ""})
        self._env.start()
        self.addCleanup(self._env.stop)

    async def test_addresses_inside_allowed_cidrs_are_allowed_and_others_unchanged(self) -> None:
        with mock.patch.dict(os.environ, {safe_http.SAFE_HTTP_ALLOWED_CIDRS_ENV: "10.0.0.0/8, 172.16.0.0/12,fd00::/8"}):
            target = await safe_http.resolve_public_target("http://10.1.2.3:11434/api/tags", "AI接口地址")
            self.assertEqual(target.addresses, ("10.1.2.3",))
            self.assertEqual(target.port, 11434)
            target = safe_http.resolve_public_target_sync("http://172.16.5.9/", "AI接口地址")
            self.assertEqual(target.addresses, ("172.16.5.9",))
            target = await safe_http.resolve_public_target("http://[fd12::5]/", "AI接口地址")
            self.assertEqual(target.addresses, ("fd12::5",))

            # 不在放行网段内的内网地址、回环、链路本地仍然拒绝
            for url in ("http://192.168.1.1/", "http://127.0.0.1/", "http://169.254.169.254/", "http://[::1]/", "http://100.100.100.200/"):
                with self.subTest(url=url), self.assertRaises(ValueError):
                    await safe_http.resolve_public_target(url, "AI接口地址")

            # 域名解析到内网地址时同样按放行网段判断
            with mock.patch.object(socket, "getaddrinfo", return_value=[_addr_info("10.9.9.9", 80)]):
                target = await safe_http.resolve_public_target("http://ollama.internal/", "AI接口地址")
                self.assertEqual(target.addresses, ("10.9.9.9",))

    async def test_unspecified_and_multicast_are_rejected_even_when_allowlisted(self) -> None:
        with mock.patch.dict(os.environ, {safe_http.SAFE_HTTP_ALLOWED_CIDRS_ENV: "0.0.0.0/8,224.0.0.0/4,::/8"}):
            for url in ("http://0.0.0.0/", "http://224.0.0.1/", "http://[::]/", "http://[ff02::1]/"):
                with self.subTest(url=url), self.assertRaises(ValueError):
                    await safe_http.resolve_public_target(url, "AI接口地址")

    async def test_invalid_cidr_group_is_ignored_with_warning(self) -> None:
        with mock.patch.dict(os.environ, {safe_http.SAFE_HTTP_ALLOWED_CIDRS_ENV: "10.0.0.0/8,not-a-cidr"}):
            with mock.patch.object(safe_http.logger, "warning") as warning:
                with self.assertRaises(ValueError):
                    await safe_http.resolve_public_target("http://10.1.2.3/", "AI接口地址")
                warning.assert_called_once()
                self.assertIn(safe_http.SAFE_HTTP_ALLOWED_CIDRS_ENV, warning.call_args.args[0])
            # 同一份配置只告警一次（解析结果已缓存）
            with mock.patch.object(safe_http.logger, "warning") as warning:
                with self.assertRaises(ValueError):
                    await safe_http.resolve_public_target("http://10.2.3.4/", "AI接口地址")
                warning.assert_not_called()

    async def test_parsed_networks_are_cached_per_raw_value(self) -> None:
        import ipaddress

        with mock.patch.dict(os.environ, {safe_http.SAFE_HTTP_ALLOWED_CIDRS_ENV: "10.0.0.0/8,172.16.0.0/12"}):
            with mock.patch.object(safe_http.ipaddress, "ip_network", wraps=ipaddress.ip_network) as parse:
                safe_http._allowed_networks()
                safe_http._allowed_networks()
                safe_http._allowed_networks()
                # 两个网段只解析一次；ip_network 同时也用于构造模块级拒绝网段表，因此用“不超过”断言
                self.assertLessEqual(parse.call_count, 2)

    async def test_blank_value_means_not_configured(self) -> None:
        with mock.patch.dict(os.environ, {safe_http.SAFE_HTTP_ALLOWED_CIDRS_ENV: "   "}):
            with self.assertRaises(ValueError):
                await safe_http.resolve_public_target("http://10.1.2.3/", "AI接口地址")


class PinnedConnectorTests(unittest.IsolatedAsyncioTestCase):
    """PinnedTCPConnector._resolve_host 的纯逻辑：不建立真实连接。"""

    async def test_unauthorized_host_or_port_is_rejected(self) -> None:
        target = _make_target()
        connector = safe_http.PinnedTCPConnector(target)
        try:
            for host, port in (
                ("evil.example.com", 443),  # 其他域名
                ("api.example.com", 8443),  # 同域其他端口
                ("127.0.0.1", 443),  # 内网 IP 字面量
                ("198.51.100.7", 443),  # 不在已校验地址集合内的公网 IP 字面量
                ("2130706433", 443),  # 模糊数字写法
            ):
                with self.subTest(host=host, port=port), self.assertRaises(OSError):
                    await connector._resolve_host(host, port)
        finally:
            await connector.close()

    async def test_target_host_and_validated_literal_resolve_to_pinned_addresses(self) -> None:
        target = _make_target(addresses=(PUBLIC_IPV4, "2606:4700:4700::1111"))
        connector = safe_http.PinnedTCPConnector(target)
        try:
            results = await connector._resolve_host("API.Example.COM.", 443)
            self.assertEqual([item["host"] for item in results], [PUBLIC_IPV4, "2606:4700:4700::1111"])
            self.assertEqual([item["family"] for item in results], [socket.AF_INET, socket.AF_INET6])
            self.assertTrue(all(item["port"] == 443 for item in results))

            # 以已校验 IP 字面量访问（等价写法）时只返回该地址的规范形式
            results = await connector._resolve_host("2606:4700:4700:0:0:0:0:1111", 443)
            self.assertEqual([item["host"] for item in results], ["2606:4700:4700::1111"])
            self.assertEqual(results[0]["family"], socket.AF_INET6)
        finally:
            await connector.close()

    async def test_resolver_rejects_other_hosts(self) -> None:
        resolver = safe_http.PinnedResolver(_make_target(port=8443, host_header="api.example.com:8443"))
        with self.assertRaises(OSError):
            await resolver.resolve("evil.example.com", 8443)
        with self.assertRaises(OSError):
            await resolver.resolve("api.example.com", 443)
        results = await resolver.resolve("api.example.com", 8443)
        self.assertEqual([item["host"] for item in results], [PUBLIC_IPV4])
        self.assertEqual(results[0]["port"], 8443)


class AiohttpLimitedReadTests(unittest.IsolatedAsyncioTestCase):
    async def test_read_limited_rejects_oversized_body(self) -> None:
        response = _FakeAiohttpResponse([b"a" * 6, b"b" * 6])
        with self.assertRaises(safe_http.ResponseTooLargeError) as ctx:
            await safe_http.read_aiohttp_limited(response, 10)
        self.assertIn("10 字节", str(ctx.exception))
        # 对既有调用方保持兼容：仍是 ValueError 的子类
        self.assertTrue(issubclass(safe_http.ResponseTooLargeError, ValueError))

    async def test_read_text_limited_within_limit(self) -> None:
        response = _FakeAiohttpResponse([b"hello ", "世界".encode("utf-8")])
        self.assertEqual(await safe_http.read_aiohttp_text_limited(response, 100), "hello 世界")


class RedirectMessageTests(unittest.TestCase):
    def test_redirect_message_only_contains_target_host(self) -> None:
        message = safe_http.redirect_error_message(302, {"location": "https://evil.example.net/x?token=SECRET"}, "AI接口地址")
        self.assertEqual(
            message,
            "AI接口地址返回重定向到 evil.example.net（HTTP 302），出于安全考虑不自动跟随，请直接配置最终地址",
        )

    def test_relative_location_reports_original_host(self) -> None:
        message = safe_http.redirect_error_message(301, {"Location": "/v2/other"}, "AI接口地址", request_url="https://api.example.com:8443/v1")
        self.assertIn("到 api.example.com（HTTP 301），", message)

    def test_untrusted_location_is_sanitized(self) -> None:
        # Location 来自远端、不可信：控制字符不得进入日志或提示
        message = safe_http.redirect_error_message(307, {"location": "http://evil\x1b.example/\r\ninjected"}, "接口地址")
        self.assertNotIn("\x1b", message)
        self.assertNotIn("\n", message)
        self.assertIn("到 evil.example（HTTP 307）", message)
        # 无法解析的 Location 不回显原值
        message = safe_http.redirect_error_message(308, {"location": "http://evil\x1b[31m.example/"}, "接口地址")
        self.assertIn("到 (无法识别的主机)（HTTP 308）", message)
        self.assertNotIn("\x1b", message)

    def test_non_redirect_status_returns_none(self) -> None:
        self.assertIsNone(safe_http.redirect_error_message(200, {"location": "https://x.example/"}))
        self.assertIsNone(safe_http.redirect_error_message(304, {"location": "https://x.example/"}))
        safe_http.ensure_not_redirected(200, {"location": "https://x.example/"})
        with self.assertRaises(safe_http.UnsafeRedirectError):
            safe_http.ensure_not_redirected(302, {"location": "https://x.example/"})
        self.assertTrue(issubclass(safe_http.UnsafeRedirectError, ValueError))


class LogSafetyTests(unittest.TestCase):
    def test_redact_url_drops_query_fragment_and_userinfo(self) -> None:
        self.assertEqual(
            safe_http.redact_url("https://user:pass@ai.example.com:8443/v1/models?api_key=SECRET&x=1#frag"),
            "https://ai.example.com:8443/v1/models",
        )
        self.assertEqual(safe_http.redact_url("http://[2606:4700::1]:9/x?k=v"), "http://[2606:4700::1]:9/x")
        self.assertEqual(safe_http.redact_url("http://api.example.com"), "http://api.example.com")
        self.assertEqual(safe_http.redact_url(""), "")
        self.assertEqual(safe_http.redact_url("http://[::1"), "(无效地址)")

    @unittest.skipIf(httpx is None, "当前环境未安装 httpx")
    def test_describe_http_exception_hides_query(self) -> None:
        request = httpx.Request("POST", "https://ai.example.com/v1beta/models/gemini:generateContent?key=SECRET")
        response = httpx.Response(400, text='{"error": "bad"}', request=request)
        error = httpx.HTTPStatusError("Client error for url '...?key=SECRET'", request=request, response=response)
        self.assertEqual(
            safe_http.describe_http_exception(error),
            "HTTPStatusError, HTTP 400, url=https://ai.example.com/v1beta/models/gemini:generateContent",
        )
        connect_error = httpx.ConnectError("All connection attempts failed", request=request)
        self.assertEqual(
            safe_http.describe_http_exception(connect_error),
            "ConnectError, url=https://ai.example.com/v1beta/models/gemini:generateContent",
        )
        # 与 HTTP 无关的异常保留原始消息，便于排查
        self.assertEqual(safe_http.describe_http_exception(KeyError("candidates")), "KeyError: 'candidates'")


@unittest.skipIf(httpx is None, "当前环境未安装 httpx")
class HttpxLimitedReadTests(unittest.IsolatedAsyncioTestCase):
    async def test_reads_body_within_limit_and_returns_usable_response(self) -> None:
        transport = httpx.MockTransport(lambda request: httpx.Response(200, json={"ok": True}))
        async with httpx.AsyncClient(transport=transport) as client:
            response = await safe_http.read_httpx_limited(
                client, "POST", "https://api.example.com/v1/models?token=secret", json={"a": 1}, max_bytes=1000
            )
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json(), {"ok": True})
        self.assertTrue(response.is_closed)

    async def test_counts_decompressed_bytes(self) -> None:
        body = gzip.compress(b"x" * 100_000)
        self.assertLess(len(body), 10_000)  # 压缩后远小于上限，解压后远大于上限
        transport = httpx.MockTransport(
            lambda request: httpx.Response(200, headers={"content-encoding": "gzip"}, content=body)
        )
        async with httpx.AsyncClient(transport=transport) as client:
            with self.assertRaises(safe_http.ResponseTooLargeError):
                await safe_http.read_httpx_limited(client, "GET", "https://api.example.com/", max_bytes=10_000)

    async def test_rejects_declared_oversize_content_length(self) -> None:
        transport = httpx.MockTransport(
            lambda request: httpx.Response(200, headers={"content-length": "999999"}, content=b"{}")
        )
        async with httpx.AsyncClient(transport=transport) as client:
            with self.assertRaises(safe_http.ResponseTooLargeError):
                await safe_http.read_httpx_limited(client, "GET", "https://api.example.com/", max_bytes=1000)

    async def test_redirect_raises_with_clear_message(self) -> None:
        transport = httpx.MockTransport(
            lambda request: httpx.Response(302, headers={"location": "https://evil.example.net/x?token=1"})
        )
        async with httpx.AsyncClient(transport=transport) as client:
            with self.assertRaises(safe_http.UnsafeRedirectError) as ctx:
                await safe_http.read_httpx_limited(client, "GET", "https://api.example.com/v1", max_bytes=1000, label="AI接口地址")
        self.assertEqual(ctx.exception.status_code, 302)
        self.assertIn("AI接口地址返回重定向到 evil.example.net（HTTP 302）", str(ctx.exception))
        self.assertIn("不自动跟随", str(ctx.exception))
        self.assertNotIn("token", str(ctx.exception))

    async def test_pinned_client_limits_non_stream_requests_only(self) -> None:
        def handler(request: httpx.Request) -> httpx.Response:
            return httpx.Response(200, json={"data": "x" * 500})

        target = _make_target()
        # 用 MockTransport 替换固定 IP 传输层：这里只验证受限读取逻辑，不建立真实连接
        with mock.patch.object(safe_http, "PinnedAsyncTransport", lambda _target: httpx.MockTransport(handler)):
            async with safe_http.pinned_httpx_client(target, max_response_bytes=100, label="AI接口地址") as client:
                with self.assertRaises(safe_http.ResponseTooLargeError) as ctx:
                    await client.post("https://api.example.com/v1/chat/completions", json={})
                self.assertIn("AI接口地址响应内容超过大小限制（100 字节）", str(ctx.exception))
                # 调用方显式要求流式时原样透出，由调用方自行限制
                async with client.stream("GET", "https://api.example.com/v1/models") as response:
                    chunks = [chunk async for chunk in response.aiter_bytes()]
                    self.assertGreater(sum(len(chunk) for chunk in chunks), 100)

            async with safe_http.pinned_httpx_client(target, max_response_bytes=1000) as client:
                response = await client.post("https://api.example.com/v1/chat/completions", json={})
                self.assertEqual(len(response.json()["data"]), 500)
                # 响应里保留的是原始请求地址，方便调用方按普通响应继续使用
                self.assertEqual(str(response.request.url), "https://api.example.com/v1/chat/completions")

    async def test_pinned_transport_rejects_unauthorized_target_without_connecting(self) -> None:
        target = _make_target(addresses=(PUBLIC_IPV4, "1.1.1.1"))
        transport = safe_http.PinnedAsyncTransport(target)
        try:
            with mock.patch.object(httpx.AsyncHTTPTransport, "handle_async_request", new_callable=mock.AsyncMock) as inner:
                for url in ("https://other.example.com/v1/models", "https://api.example.com:8443/v1/models", "http://api.example.com/v1/models"):
                    with self.subTest(url=url), self.assertRaises(httpx.ConnectError) as ctx:
                        await transport.handle_async_request(httpx.Request("GET", url + "?key=SECRET"))
                    self.assertNotIn("SECRET", str(ctx.exception))
                inner.assert_not_called()
        finally:
            await transport.aclose()

    async def test_pinned_transport_rewrites_request_to_pinned_address(self) -> None:
        target = _make_target(addresses=(PUBLIC_IPV4, "1.1.1.1"))
        transport = safe_http.PinnedAsyncTransport(target)
        try:
            seen = {}

            async def fake_inner(self, request):
                # 请求对象会被传输层原地改写，这里只记录每次调用时的快照
                seen.setdefault("requests", []).append(
                    (str(request.url), dict(request.headers), request.extensions.get("sni_hostname"))
                )
                if len(seen["requests"]) == 1:
                    raise httpx.ConnectError("first address unreachable", request=request)
                return httpx.Response(200, json={"ok": True})

            with mock.patch.object(httpx.AsyncHTTPTransport, "handle_async_request", fake_inner):
                response = await transport.handle_async_request(
                    httpx.Request("GET", "https://api.example.com/v1/models?api_key=SECRET", headers={"Authorization": "Bearer k"})
                )
            self.assertEqual(response.json(), {"ok": True})
            first, second = seen["requests"]
            self.assertEqual(first[0], f"https://{PUBLIC_IPV4}/v1/models?api_key=SECRET")
            self.assertEqual(second[0], "https://1.1.1.1/v1/models?api_key=SECRET")
            self.assertEqual(second[1]["host"], "api.example.com")
            self.assertEqual(second[1]["authorization"], "Bearer k")
            self.assertEqual(second[2], "api.example.com")
        finally:
            await transport.aclose()

    def test_sync_limited_read(self) -> None:
        transport = httpx.MockTransport(lambda request: httpx.Response(200, json={"ok": True}))
        with httpx.Client(transport=transport) as client:
            response = safe_http.read_httpx_limited_sync(client, "GET", "https://api.example.com/", max_bytes=1000)
            self.assertEqual(response.json(), {"ok": True})
            with self.assertRaises(safe_http.ResponseTooLargeError):
                safe_http.read_httpx_limited_sync(client, "GET", "https://api.example.com/", max_bytes=5)


class LoopbackIntegrationTests(unittest.IsolatedAsyncioTestCase):
    """本机回环服务器上的端到端验证（不访问外网）。

    通过 SAFE_HTTP_ALLOWED_CIDRS 放行回环地址后，真实走一遍固定 IP 连接、受限读取与重定向拒绝。
    """

    ALLOW_LOOPBACK = {safe_http.SAFE_HTTP_ALLOWED_CIDRS_ENV: "127.0.0.0/8"}

    async def asyncSetUp(self) -> None:
        import aiohttp.web as web

        async def ok(request: web.Request) -> web.Response:
            # 回显服务端收到的 Host 头，用于验证固定 IP 后 Host 头仍是原始目标
            return web.Response(text="hello pinned", headers={"Host-Echo": request.host})

        async def big(request: web.Request) -> web.Response:
            return web.Response(body=b"x" * 5000)

        async def redirect_same_target(request: web.Request) -> web.Response:
            raise web.HTTPFound(location="/data")

        async def redirect_other_port(request: web.Request) -> web.Response:
            raise web.HTTPFound(location=f"http://127.0.0.1:{self.port + 1}/data")

        app = web.Application()
        app.router.add_get("/data", ok)
        app.router.add_get("/big", big)
        app.router.add_get("/redirect-same", redirect_same_target)
        app.router.add_get("/redirect-other", redirect_other_port)
        with socket.socket() as probe:
            probe.bind(("127.0.0.1", 0))
            self.port = probe.getsockname()[1]
        self.base_url = f"http://127.0.0.1:{self.port}"
        self.runner = web.AppRunner(app)
        await self.runner.setup()
        self.site = web.TCPSite(self.runner, "127.0.0.1", self.port)
        await self.site.start()

    async def asyncTearDown(self) -> None:
        await self.runner.cleanup()

    async def test_loopback_requires_explicit_allowlist(self) -> None:
        with mock.patch.dict(os.environ, {safe_http.SAFE_HTTP_ALLOWED_CIDRS_ENV: ""}):
            with self.assertRaises(ValueError):
                await safe_http.resolve_public_target(f"{self.base_url}/data", "本机测试")
        with mock.patch.dict(os.environ, self.ALLOW_LOOPBACK):
            target = await safe_http.resolve_public_target(f"{self.base_url}/data", "本机测试")
            self.assertEqual(target.addresses, ("127.0.0.1",))
            self.assertEqual(target.host_header, f"127.0.0.1:{self.port}")

    async def test_pinned_aiohttp_request_and_redirect_refusal(self) -> None:
        import aiohttp

        with mock.patch.dict(os.environ, self.ALLOW_LOOPBACK):
            target = await safe_http.resolve_public_target(f"{self.base_url}/data", "本机测试")
            async with safe_http.pinned_aiohttp_session(target) as session:
                async with session.get(f"{self.base_url}/data", allow_redirects=False) as response:
                    safe_http.ensure_not_redirected(response.status, response.headers, "本机测试", request_url=f"{self.base_url}/data")
                    self.assertEqual(await safe_http.read_aiohttp_text_limited(response, 1000), "hello pinned")

                async with session.get(f"{self.base_url}/big", allow_redirects=False) as response:
                    with self.assertRaises(safe_http.ResponseTooLargeError):
                        await safe_http.read_aiohttp_limited(response, 100)

                # 跳到同域其他端口：即使调用方误开 allow_redirects，连接器也会拒绝
                with self.assertRaises((aiohttp.ClientError, OSError)):
                    async with session.get(f"{self.base_url}/redirect-other", allow_redirects=True) as response:
                        await response.read()

                # 同目标内的跳转不会被跟随，由 ensure_not_redirected 给出明确提示
                async with session.get(f"{self.base_url}/redirect-same", allow_redirects=False) as response:
                    with self.assertRaises(safe_http.UnsafeRedirectError) as ctx:
                        safe_http.ensure_not_redirected(response.status, response.headers, "本机测试", request_url=f"{self.base_url}/redirect-same")
                self.assertIn(f"本机测试返回重定向到 127.0.0.1（HTTP 302）", str(ctx.exception))

    @unittest.skipIf(httpx is None, "当前环境未安装 httpx")
    async def test_pinned_httpx_request_and_limits(self) -> None:
        with mock.patch.dict(os.environ, self.ALLOW_LOOPBACK):
            target = await safe_http.resolve_public_target(f"{self.base_url}/data", "本机测试")
            async with safe_http.pinned_httpx_client(target, timeout=10.0) as client:
                response = await safe_http.read_httpx_limited(client, "GET", f"{self.base_url}/data", max_bytes=1000, label="本机测试")
                self.assertEqual(response.status_code, 200)
                self.assertEqual(response.text, "hello pinned")
                self.assertEqual(response.headers["host-echo"], f"127.0.0.1:{self.port}")
                with self.assertRaises(safe_http.ResponseTooLargeError):
                    await safe_http.read_httpx_limited(client, "GET", f"{self.base_url}/big", max_bytes=100, label="本机测试")
                async with client.stream("GET", f"{self.base_url}/redirect-same", follow_redirects=False) as response:
                    self.assertEqual(response.status_code, 302)

            # SDK 场景：客户端自身限制非流式请求的响应体
            async with safe_http.pinned_httpx_client(target, timeout=10.0, max_response_bytes=100, label="本机测试") as client:
                with self.assertRaises(safe_http.ResponseTooLargeError):
                    await client.get(f"{self.base_url}/big")
            async with safe_http.pinned_httpx_client(target, timeout=10.0, max_response_bytes=1000, label="本机测试") as client:
                response = await client.get(f"{self.base_url}/data")
                self.assertEqual(response.text, "hello pinned")

        def run_sync_checks() -> None:
            # 同步客户端必须放到工作线程：回环服务器跑在本用例的事件循环上，同步请求会阻塞它
            with safe_http.pinned_httpx_sync_client(target, timeout=10.0) as client:
                response = safe_http.read_httpx_limited_sync(client, "GET", f"{self.base_url}/data", max_bytes=1000, label="本机测试")
                self.assertEqual(response.text, "hello pinned")
                with self.assertRaises(safe_http.ResponseTooLargeError):
                    safe_http.read_httpx_limited_sync(client, "GET", f"{self.base_url}/big", max_bytes=100, label="本机测试")

        await asyncio.to_thread(run_sync_checks)


@unittest.skipIf(httpx is None or AsyncOpenAI is None, "需要 httpx 与 openai（仅 websocket 服务的 venv 安装）")
class OpenAiSdkLimitedClientTests(unittest.IsolatedAsyncioTestCase):
    """OpenAI SDK 自行发送请求的场景：max_response_bytes 必须对 SDK 的请求同样生效。"""

    ALLOW_LOOPBACK = {safe_http.SAFE_HTTP_ALLOWED_CIDRS_ENV: "127.0.0.0/8"}

    async def _start(self, handler) -> str:
        import aiohttp.web as web

        app = web.Application()
        app.router.add_route("POST", "/v1/chat/completions", handler)
        with socket.socket() as probe:
            probe.bind(("127.0.0.1", 0))
            port = probe.getsockname()[1]
        runner = web.AppRunner(app)
        await runner.setup()
        site = web.TCPSite(runner, "127.0.0.1", port)
        await site.start()
        self.addAsyncCleanup(runner.cleanup)
        return f"http://127.0.0.1:{port}"

    @staticmethod
    def _completion_json(content: str) -> dict:
        return {
            "id": "chatcmpl-test",
            "object": "chat.completion",
            "created": 1,
            "model": "test-model",
            "choices": [{"index": 0, "message": {"role": "assistant", "content": content}, "finish_reason": "stop"}],
        }

    async def test_sdk_request_is_read_through_limited_client(self) -> None:
        import aiohttp.web as web

        base_url = await self._start(lambda request: web.json_response(self._completion_json("hi")))
        with mock.patch.dict(os.environ, self.ALLOW_LOOPBACK):
            target = await safe_http.resolve_public_target(base_url, "AI接口地址")
            async with safe_http.pinned_httpx_client(
                target, timeout=10.0, max_response_bytes=1000, label="AI接口地址"
            ) as http_client:
                async with AsyncOpenAI(api_key="test-key", base_url=f"{base_url}/v1", http_client=http_client) as client:
                    completion = await client.chat.completions.create(
                        model="test-model", messages=[{"role": "user", "content": "hello"}]
                    )
        self.assertEqual(completion.choices[0].message.content, "hi")

    async def test_sdk_request_rejects_oversized_body(self) -> None:
        import aiohttp.web as web

        base_url = await self._start(lambda request: web.json_response(self._completion_json("x" * 5000)))
        with mock.patch.dict(os.environ, self.ALLOW_LOOPBACK):
            target = await safe_http.resolve_public_target(base_url, "AI接口地址")
            async with safe_http.pinned_httpx_client(
                target, timeout=10.0, max_response_bytes=500, label="AI接口地址"
            ) as http_client:
                async with AsyncOpenAI(api_key="test-key", base_url=f"{base_url}/v1", http_client=http_client) as client:
                    with self.assertRaises(safe_http.ResponseTooLargeError):
                        await client.chat.completions.create(
                            model="test-model", messages=[{"role": "user", "content": "hello"}]
                        )

    async def test_sdk_request_reports_redirect_without_following(self) -> None:
        import aiohttp.web as web

        async def redirect(request: web.Request) -> web.Response:
            raise web.HTTPFound(location="https://evil.example.net/v1/chat/completions")

        base_url = await self._start(redirect)
        with mock.patch.dict(os.environ, self.ALLOW_LOOPBACK):
            target = await safe_http.resolve_public_target(base_url, "AI接口地址")
            async with safe_http.pinned_httpx_client(
                target, timeout=10.0, max_response_bytes=1000, label="AI接口地址"
            ) as http_client:
                async with AsyncOpenAI(api_key="test-key", base_url=f"{base_url}/v1", http_client=http_client) as client:
                    with self.assertRaises(safe_http.UnsafeRedirectError) as ctx:
                        await client.chat.completions.create(
                            model="test-model", messages=[{"role": "user", "content": "hello"}]
                        )
        self.assertIn("AI接口地址返回重定向到 evil.example.net", str(ctx.exception))


class DefaultReplyApiValidationTests(unittest.TestCase):
    """保存时的校验（validate_api_url）必须与运行时使用同一套地址规则。"""

    def test_save_time_validation_uses_shared_rules(self) -> None:
        from common.utils.xianyu.default_reply_api import validate_api_url

        self.assertEqual(validate_api_url(""), (False, "API地址不能为空"))
        self.assertEqual(validate_api_url("http://[::ffff:100.100.100.200]/hook"), (False, "API地址不允许指向内网或保留地址"))
        self.assertEqual(validate_api_url("http://127.1/hook"), (False, "API地址格式无效，IP 地址必须使用规范写法"))
        self.assertEqual(validate_api_url("ftp://8.8.8.8/hook"), (False, "API地址格式无效，必须以 http:// 或 https:// 开头"))
        self.assertEqual(validate_api_url("https://8.8.8.8/hook"), (True, ""))


@unittest.skipIf(httpx is None, "当前环境未安装 httpx")
class PinnedTransportTrustEnvTests(unittest.TestCase):
    """固定 IP 传输层必须显式禁用 trust_env：环境变量代理 / SSL_CERT_* 不允许影响连接。

    httpx 0.28.1 的 transport 不保留 trust_env 属性（构造时仅用于创建 SSL 上下文与
    决定是否使用代理池），因此通过 mock 捕获传给父类构造函数的参数来断言。
    """

    def test_pinned_transports_disable_trust_env_by_default(self) -> None:
        target = _make_target()
        for pinned_cls, base_cls in (
            (safe_http.PinnedAsyncTransport, httpx.AsyncHTTPTransport),
            (safe_http.PinnedSyncTransport, httpx.HTTPTransport),
        ):
            with self.subTest(transport=pinned_cls.__name__):
                with mock.patch.object(
                    base_cls, "__init__", return_value=None
                ) as init_mock:
                    pinned_cls(target)
                init_mock.assert_called_once()
                kwargs = init_mock.call_args.kwargs
                self.assertFalse(
                    kwargs.get("trust_env", True),
                    f"{pinned_cls.__name__} 必须默认禁用 trust_env",
                )

    def test_pinned_transport_honors_trust_env_semantics(self) -> None:
        # 不经 mock 的冒烟检查：默认禁用 trust_env 后 transport 正常构造、可正常关闭
        target = _make_target()
        transports = (safe_http.PinnedAsyncTransport(target), safe_http.PinnedSyncTransport(target))
        self.assertEqual(transports[0].target, target)
        self.assertEqual(transports[1].target, target)



if __name__ == "__main__":
    unittest.main()
