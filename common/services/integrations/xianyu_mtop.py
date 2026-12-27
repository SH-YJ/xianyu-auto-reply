"""
闲鱼 mtop 接口统一调用模块

功能：
1. 统一封装闲鱼网页版 mtop 接口（h5api.m.goofish.com）的签名、请求与错误处理
2. 令牌过期（FAIL_SYS_TOKEN_EXOIRED/EXPIRED）：从响应 Set-Cookie 取新 _m_h5_tk 重签重试，
   成功后把刷新的 Cookie 写回数据库
3. Session 过期（FAIL_SYS_SESSION_EXPIRED）：标记冷却 + 触发后台密码登录，并返回需切换账号
4. 触发验证/被挤爆（FAIL_SYS_USER_VALIDATE / RGV587 / 挤爆 / punish 等风控）：返回需切换账号

供采集（搜索）、卖家ID补全（详情）、自动下单等定时任务的 mtop 客户端复用，
统一令牌刷新与账号切换逻辑，避免各处重复实现。

说明：私信走 WebSocket 长连接，由 WebSocket 服务自身的 Cookie/Token 管理处理，不经过本模块。
"""
from __future__ import annotations

import asyncio
import json
import re
import time
from typing import Any, Dict, Optional

import aiohttp
from loguru import logger

from common.utils.account.cookie_refresh import (
    apply_cookie_updates_to_account,
    extract_cookies_from_response,
    is_session_expired_error,
    mark_account_session_expired,
    merge_cookies,
    trigger_password_login_async,
)
from common.utils.account.proxy import (
    get_account_proxy_route,
    resolve_aiohttp_proxy_route_from_url,
)
from common.utils.net.safe_http import (
    ensure_not_redirected,
    pinned_aiohttp_session,
    read_aiohttp_text_limited,
    resolve_public_target,
)
from common.utils.xianyu.xianyu_utils import generate_sign, trans_cookies

# 代理 API 单次请求超时（秒）
_PROXY_API_TIMEOUT_SECONDS = 10
# 代理 API 响应体上限：正常返回仅为一行 IP:PORT，与 websocket 侧同类实现保持一致（64KB）
_PROXY_API_MAX_RESPONSE_BYTES = 64 * 1024

# 令牌过期/缺失标志（命中则用 Set-Cookie 刷新 _m_h5_tk 后重试）
# 注意：闲鱼历史拼写为 EXOIRED，同时兼容标准拼写 EXPIRED 与 EMPTY（首次无令牌）
_TOKEN_EXPIRED_MARKERS = (
    "FAIL_SYS_TOKEN_EXOIRED",
    "FAIL_SYS_TOKEN_EXPIRED",
    "FAIL_SYS_TOKEN_EMPTY",
    "令牌过期",
    "令牌为空",
)

# 触发验证/被挤爆/机器检测等风控标志（命中则应切换账号重试）
# 对外公开：发布账号能力检测需要判断「失败是否属于风控」，直接复用本元组避免两处维护出现漂移
VALIDATE_MARKERS = (
    "FAIL_SYS_USER_VALIDATE",
    "RGV587",
    "FAIL_SYS_ILLEGAL_ACCESS",
    "FAIL_BIZ_WUA_IS_MACHINE",  # WUA机器检测（下单"无法购买哦"），换账号重试
    "WUA_IS_MACHINE",
    "哎哟喂",
    "挤爆",
    "punish",
    "captcha",
    "validate",
)

# 单次调用内最大尝试次数（令牌刷新/网络异常重试）
_MAX_ATTEMPTS = 3


def redact_proxy_url(text: str) -> str:
    """脱敏文本中可能出现的带凭据代理 URL（user:pass@host），避免密码进入日志

    aiohttp 等客户端的连接异常消息可能携带完整代理 URL（含 user:pass@ 凭据），
    统一在入日志前把 '://user:pass@' 替换为 '://***@'。
    """
    if not text:
        return text
    return re.sub(r"(://)([^/@\s:]+):([^/@\s]+)@", r"\1***:***@", str(text))


def extract_punish_url(res_json: Optional[Dict[str, Any]]) -> str:
    """从 mtop 返回中提取风控验证（punish）链接。

    触发验证类风控时，闲鱼在 data.url 下发 punish?x5secdata=... 验证链接，
    调用方可凭该链接走远程过风控服务求解，拿到 x5sec 后重试。

    Args:
        res_json: mtop 接口原始返回 JSON
    Returns:
        punish 验证链接；无则返回空字符串
    """
    if not isinstance(res_json, dict):
        return ""
    data_node = res_json.get("data")
    if not isinstance(data_node, dict):
        return ""
    return str(data_node.get("url") or "").strip()


async def fetch_proxy_from_api(api_url: str, account_id: str = "") -> Optional[str]:
    """调用代理 API 获取一个 HTTP 代理，返回 'http://host:port'，失败返回 None（直连）。

    参照系统设置中的代理使用方式：GET api_url，响应为纯文本 IP:PORT（多行时取第一非空行），
    严格解析 host:port 后拼成 http 代理 URL。失败（非200/空/格式异常/超时）统一返回 None。
    """
    if not api_url:
        return None
    try:
        # 代理 API 地址可能由普通用户在监控任务中填写：解析并固定到公网 IP（防 SSRF / DNS 重绑定）
        target = await resolve_public_target(api_url, "代理API地址")
        timeout = aiohttp.ClientTimeout(total=_PROXY_API_TIMEOUT_SECONDS)
        async with pinned_aiohttp_session(target, timeout=timeout) as session:
            async with session.get(api_url, allow_redirects=False) as resp:
                # 不跟随重定向：跳转目标未经过公网地址校验
                ensure_not_redirected(
                    resp.status, resp.headers, "代理API地址", request_url=api_url
                )
                if resp.status != 200:
                    logger.warning(f"【{account_id}】代理API返回状态码 {resp.status}，本次直连")
                    return None
                text = (await read_aiohttp_text_limited(resp, _PROXY_API_MAX_RESPONSE_BYTES) or "").strip()
        if not text:
            logger.warning(f"【{account_id}】代理API返回内容为空，本次直连")
            return None
        # 取第一非空行（兼容多行返回的代理供应商）
        first_line = next((line.strip() for line in text.splitlines() if line.strip()), "")
        if not first_line:
            return None
        # 严格解析 host:port，避免误返回 HTML/JSON 被错误使用
        matched = re.match(r"^([^\s:]+):(\d{1,5})$", first_line)
        if not matched:
            logger.warning(f"【{account_id}】代理API返回格式无法解析: {first_line!r}，本次直连")
            return None
        host = matched.group(1)
        port = int(matched.group(2))
        if not (1 <= port <= 65535):
            logger.warning(f"【{account_id}】代理端口非法: {port}，本次直连")
            return None
        logger.info(f"【{account_id}】代理API获取成功: http://{host}:{port}")
        return f"http://{host}:{port}"
    except asyncio.TimeoutError:
        logger.warning(f"【{account_id}】代理API调用超时（{_PROXY_API_TIMEOUT_SECONDS}s），本次直连")
        return None
    except ValueError as exc:
        # 地址非法 / 指向内网、返回重定向或响应体超限
        logger.warning(f"【{account_id}】代理API地址校验或响应异常，本次直连: {exc}")
        return None
    except Exception as exc:  # noqa: BLE001
        logger.warning(f"【{account_id}】代理API调用异常: {exc}，本次直连")
        return None


async def get_system_proxy(account_id: str = "") -> Optional[str]:
    """读取系统代理设置；启用且配置了代理API时返回一个 HTTP 代理，否则直连。

    对应系统设置键：proxy.enabled / proxy.api_url。
    """
    try:
        from sqlalchemy import select

        from common.db.session import async_session_maker
        from common.models.system_setting import SystemSetting

        async with async_session_maker() as session:
            rows = (
                await session.execute(
                    select(SystemSetting).where(
                        SystemSetting.key.in_(("proxy.enabled", "proxy.api_url"))
                    )
                )
            ).scalars().all()
        values = {row.key: (row.value or "").strip() for row in rows}
        enabled = values.get("proxy.enabled", "").lower() in ("true", "1", "yes", "on")
        api_url = values.get("proxy.api_url", "")
        if not enabled or not api_url:
            return None
        return await fetch_proxy_from_api(api_url, account_id=account_id)
    except Exception as exc:  # noqa: BLE001
        logger.warning(f"【{account_id}】读取系统代理设置失败，本次直连: {exc}")
        return None


async def mtop_call(
    account_id: str,
    cookies_str: str,
    api: str,
    version: str,
    data: dict,
    *,
    owner_id: Optional[int] = None,
    extra_params: Optional[Dict[str, str]] = None,
    proxy: Optional[str] = None,
    app_key: str = "34839810",
    origin: str = "https://www.goofish.com",
    referer: str = "https://www.goofish.com/",
    extra_headers: Optional[Dict[str, str]] = None,
    form_field: str = "data",
    request_method: str = "POST",
) -> Dict[str, Any]:
    """调用闲鱼 mtop 接口，统一处理令牌过期/Session过期/风控。

    Args:
        proxy: 调用方显式指定的代理地址URL（http://host:port 或 socks5://user:pass@host:port）。
            不传时使用账号配置的代理（与长连接同一出口 IP），账号未配置代理时直连。
        request_method: mtop 请求方法，默认 POST；视频初始化等抓包为 GET 的接口可指定 GET。

    Returns:
        {
          success: bool,
          account_invalid: bool,   # True 表示需切换账号（Session过期/验证/挤爆）
          res: dict|None,          # 接口原始返回 JSON
          error: str,
          cookies_str: str,        # 可能因令牌刷新而更新，调用方应回写实例并用于后续请求
          punish_url: str,         # 仅风控验证类失败时有值：punish 验证链接（可走远程过风控）
        }
    """
    current_cookies = cookies_str
    # 本次调用期间从 Set-Cookie 获得的 Cookie 字段增量：写库时只合并这些字段（行锁保护），
    # 不再用「内存整串」覆盖数据库，避免与其它路径的并发写回互相覆盖丢字段
    refreshed_cookie_fields: Dict[str, str] = {}
    last_error = ""
    url = f"https://h5api.m.goofish.com/h5/{api}/{version}/"

    for attempt in range(_MAX_ATTEMPTS):
        try:
            cookies = trans_cookies(current_cookies)
        except Exception as exc:  # noqa: BLE001
            return {
                "success": False, "account_invalid": True, "res": None,
                "error": f"Cookie解析失败: {exc}", "cookies_str": current_cookies,
            }

        token = cookies.get("_m_h5_tk", "").split("_")[0] if cookies.get("_m_h5_tk") else ""
        # mtop 抓包使用当前毫秒时间戳参与签名，不能先截断到秒。
        t = str(int(time.time() * 1000))
        data_val = json.dumps(data, separators=(",", ":"), ensure_ascii=False)
        sign = generate_sign(t, token, data_val, app_key=app_key)

        params = {
            "jsv": "2.7.2",
            "appKey": app_key,
            "t": t,
            "sign": sign,
            "v": version,
            "type": "originaljson",
            "accountSite": "xianyu",
            "dataType": "json",
            "timeout": "20000",
            "api": api,
            "sessionOption": "AutoLoginOnly",
            "spm_cnt": "a21ybx.item.0.0",
        }
        if extra_params:
            params.update(extra_params)

        headers = {
            "Accept": "application/json",
            "Content-Type": "application/x-www-form-urlencoded",
            "Origin": origin,
            "Referer": referer,
            "User-Agent": (
                "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
                "(KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36"
            ),
            "Cookie": current_cookies,
        }
        if extra_headers:
            headers.update(extra_headers)

        try:
            timeout = aiohttp.ClientTimeout(total=30)
            # 代理优先级：调用方显式指定的代理（系统代理 / 任务代理）> 账号配置的代理 > 直连。
            # 未显式指定时按账号配置走代理，使携带账号 Cookie 的请求与长连接保持同一出口 IP；
            # socks 代理由会话 connector 承担，HTTP 代理走请求级 proxy 参数
            if proxy:
                proxy_route = resolve_aiohttp_proxy_route_from_url(proxy, account_id=account_id)
            else:
                proxy_route = await get_account_proxy_route(account_id, owner_id=owner_id)
            async with aiohttp.ClientSession(connector=proxy_route.connector, timeout=timeout) as session:
                method = request_method.upper()
                if method == "GET":
                    request = session.get(
                        url,
                        params={**params, form_field: data_val},
                        headers=headers,
                        proxy=proxy_route.request_proxy,
                    )
                elif method == "POST":
                    request = session.post(
                        url,
                        params=params,
                        data={form_field: data_val},
                        headers=headers,
                        proxy=proxy_route.request_proxy,
                    )
                else:
                    return {
                        "success": False, "account_invalid": False, "res": None,
                        "error": f"不支持的 mtop 请求方法: {request_method}", "cookies_str": current_cookies,
                    }
                async with request as resp:
                    res_json = await resp.json(content_type=None)
                    set_cookies = extract_cookies_from_response(resp)
        except Exception as exc:  # noqa: BLE001
            # 异常消息可能携带含 user:pass@ 凭据的代理 URL，入日志前先脱敏
            last_error = f"请求异常: {redact_proxy_url(str(exc))}"
            logger.warning(f"【{account_id}】{api} {last_error}")
            await asyncio.sleep(0.5)
            continue

        ret = res_json.get("ret") or [""]
        ret_msg = ret[0] if ret else ""

        if "SUCCESS::" in ret_msg:
            # 期间从 Set-Cookie 刷新过令牌：把本次获得的字段增量在行锁保护下合并写回数据库，
            # 并以数据库合并结果作为返回的 Cookie（与数据库保持一致）
            if refreshed_cookie_fields:
                current_cookies, saved = await apply_cookie_updates_to_account(
                    account_id, current_cookies, refreshed_cookie_fields, owner_id=owner_id
                )
                if saved:
                    logger.info(f"【{account_id}】{api} 令牌已刷新，{len(refreshed_cookie_fields)} 个Cookie字段已合并写回数据库")
                else:
                    logger.warning(f"【{account_id}】{api} 刷新的Cookie字段合并写回数据库失败，本次仅在内存中生效")
            return {"success": True, "account_invalid": False, "res": res_json, "error": "", "cookies_str": current_cookies}

        # 令牌过期/缺失：从 Set-Cookie 取新 _m_h5_tk 重签重试
        if any(marker in ret_msg for marker in _TOKEN_EXPIRED_MARKERS):
            if set_cookies:
                # 内存合并仅供下一次重试签名使用；数据库写入只提交本次获得的字段增量
                current_cookies = merge_cookies(current_cookies, set_cookies)
                refreshed_cookie_fields.update(set_cookies)
                logger.info(f"【{account_id}】{api} 令牌过期，已从 Set-Cookie 刷新 {len(set_cookies)} 个字段，重试")
            else:
                logger.warning(f"【{account_id}】{api} 令牌过期但响应无 Set-Cookie，重试")
            last_error = ret_msg
            await asyncio.sleep(0.3)
            continue

        # Session 过期：冷却 + 触发后台密码登录 + 切换账号
        if is_session_expired_error(ret):
            mark_account_session_expired(account_id)
            trigger_password_login_async(account_id)
            return {
                "success": False, "account_invalid": True, "account_invalid_reason": "session_expired",
                "res": res_json,
                "error": ret_msg or "Session过期", "cookies_str": current_cookies,
            }

        # 触发验证/被挤爆等风控：切换账号（同时回传 punish 验证链接，供远程过风控使用）
        if any(marker in ret_msg for marker in VALIDATE_MARKERS):
            return {
                "success": False, "account_invalid": True, "account_invalid_reason": "validate",
                "res": res_json,
                "error": ret_msg or "触发验证/风控", "cookies_str": current_cookies,
                "punish_url": extract_punish_url(res_json),
            }

        # 其他业务失败（商品下架/不可买等），不影响账号
        return {
            "success": False, "account_invalid": False, "res": res_json,
            "error": ret_msg or "调用失败", "cookies_str": current_cookies,
        }

    # 尝试次数耗尽。请求异常表示最后一次请求可能已经到达平台，调用方不能
    # 把它当成可安全重试的明确失败，发布链路需要进入人工对账状态。
    request_status_unknown = bool(last_error)
    return {
        "success": False,
        "account_invalid": False,
        "res": None,
        "error": last_error or "调用失败，重试次数过多",
        "cookies_str": current_cookies,
        "_request_status_unknown": request_status_unknown,
    }


__all__ = ["mtop_call", "fetch_proxy_from_api", "get_system_proxy", "extract_punish_url", "VALIDATE_MARKERS"]
