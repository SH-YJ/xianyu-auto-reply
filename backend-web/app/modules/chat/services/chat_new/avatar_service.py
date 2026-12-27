"""
用户头像查询服务

功能：
1. 调用 mtop.taobao.idlemessage.pc.user.query 查询闲鱼用户头像
2. 使用 Redis 缓存头像URL，过期时间24小时
3. 支持令牌过期自动重试，并保存返回的cookies到数据库

参照项目中定时补发货（freeshipping_service）和登录续期（login_renew_task）的 mtop 调用模式
"""
from __future__ import annotations

import json
import time
from typing import Optional

import aiohttp
from loguru import logger
from sqlalchemy.ext.asyncio import AsyncSession

from common.db.redis_client import get_redis_client
from common.utils.account.cookie_refresh import apply_cookie_updates_to_account
from common.utils.account.proxy import get_account_proxy_route
from common.utils.xianyu.xianyu_utils import generate_sign, trans_cookies

# Redis缓存键前缀
AVATAR_CACHE_PREFIX = "chat:avatar:"
# 缓存过期时间（24小时）
AVATAR_CACHE_TTL = 86400


def avatar_cache_key(account_id: str, cid: str) -> str:
    """头像缓存键：必须带上账号ID，避免多账号之间互相污染"""
    return f"{AVATAR_CACHE_PREFIX}{account_id}:{cid}"

# mtop API 配置
USER_QUERY_API = "mtop.taobao.idlemessage.pc.user.query"
USER_QUERY_URL = f"https://h5api.m.goofish.com/h5/{USER_QUERY_API}/4.0/"

# 最大令牌过期重试次数
MAX_TOKEN_RETRY = 1


async def get_user_info(
    account_id: str,
    cid: str,
    cookies_str: str,
    db: AsyncSession,
    user_id: str = "",
) -> Optional[dict]:
    """
    获取闲鱼对方用户信息（头像 + 昵称）

    优先从 Redis 缓存获取，缓存未命中时调用 mtop API 查询

    Args:
        account_id: 账号ID（用于日志和cookie更新）
        cid: 会话ID（作为 user.query 的 sessionId 参数）
        cookies_str: 账号的Cookie字符串
        db: 数据库会话（用于更新cookie）
        user_id: 期望查询的用户ID，缓存里的用户ID不一致时视为脏数据重新查询

    Returns:
        {"avatar": "头像URL", "nick": "昵称"} 或 None
    """
    # 1. 检查 Redis 缓存
    cache_key = avatar_cache_key(account_id, cid)
    try:
        redis = await get_redis_client()
        cached = await redis.get(cache_key)
        if cached:
            try:
                data = json.loads(cached)
                # 兼容旧格式（纯 URL 字符串）→ nick 为空，需重新查询
                if isinstance(data, str):
                    data = {"avatar": data, "nick": ""}
                cached_user_id = str(data.get("userId") or "")
                # 缓存中的用户与期望用户不一致，说明是脏数据，重新查询
                user_mismatch = bool(user_id and cached_user_id and cached_user_id != user_id)
                # 如果 avatar 和 nick 都有值，直接返回缓存
                if data.get("avatar") and data.get("nick") and not user_mismatch:
                    return data
                # nick 或 avatar 缺失，继续往下重新查 API
            except (json.JSONDecodeError, TypeError):
                # 旧格式为纯 URL 字符串，需重新查询
                pass
    except Exception as e:
        logger.warning(f"【{account_id}】Redis读取用户信息缓存失败: {e}")

    # 2. 调用 mtop API 查询
    user_info = await _fetch_user_info_from_api(
        account_id=account_id,
        cid=cid,
        cookies_str=cookies_str,
        db=db,
        retry_count=0,
    )

    # 3. 写入 Redis 缓存
    if user_info:
        try:
            redis = await get_redis_client()
            cache_payload = dict(user_info)
            if user_id:
                cache_payload["userId"] = user_id
            await redis.set(
                avatar_cache_key(account_id, cid),
                json.dumps(cache_payload, ensure_ascii=False),
                ex=AVATAR_CACHE_TTL,
            )
        except Exception as e:
            logger.warning(f"【{account_id}】Redis写入用户信息缓存失败: {e}")

    return user_info


async def get_owner_user_info(
    account_id: str,
    cid: str,
    cookies_str: str,
    db: AsyncSession,
) -> Optional[dict]:
    """Query the seller profile for a conversation without using buyer cache."""
    return await _fetch_user_info_from_api(
        account_id=account_id,
        cid=cid,
        cookies_str=cookies_str,
        db=db,
        retry_count=0,
        is_owner=True,
    )


async def _fetch_user_info_from_api(
    account_id: str,
    cid: str,
    cookies_str: str,
    db: AsyncSession,
    retry_count: int = 0,
    is_owner: bool = False,
) -> Optional[dict]:
    """
    调用 mtop.taobao.idlemessage.pc.user.query 获取对方用户信息

    Args:
        account_id: 账号ID
        cid: 会话ID（用于 sessionId 参数）
        cookies_str: Cookie字符串
        db: 数据库会话
        retry_count: 令牌过期重试次数

    Returns:
        {"avatar": "头像URL", "nick": "昵称"} 或 None
    """
    try:
        cookies = trans_cookies(cookies_str)
        timestamp = str(int(time.time() * 1000))

        # 构造请求数据（sessionId 为会话ID，不是用户ID）
        data_val = json.dumps({
            "type": 0,
            "sessionType": 1,
            "sessionId": str(cid),
            "isOwner": is_owner,
        }, separators=(",", ":"))

        # 从cookie获取token并生成签名
        token = cookies.get("_m_h5_tk", "").split("_")[0] if cookies.get("_m_h5_tk") else ""
        sign = generate_sign(timestamp, token, data_val)

        params = {
            "jsv": "2.7.2",
            "appKey": "34839810",
            "t": timestamp,
            "sign": sign,
            "v": "4.0",
            "type": "originaljson",
            "accountSite": "xianyu",
            "dataType": "json",
            "timeout": "20000",
            "api": USER_QUERY_API,
            "sessionOption": "AutoLoginOnly",
            "spm_cnt": "a21ybx.im.0.0",
            "spm_pre": "a21ybx.home.sidebar.2.4c053da6MpVe1m",
            "log_id": "4c053da6MpVe1m",
        }

        headers = {
            "accept": "application/json",
            "accept-language": "zh-CN,zh;q=0.9,en;q=0.8",
            "cache-control": "no-cache",
            "content-type": "application/x-www-form-urlencoded",
            "pragma": "no-cache",
            "priority": "u=1, i",
            "sec-ch-ua": '"Chromium";v="146", "Not-A.Brand";v="24", "Google Chrome";v="146"',
            "sec-ch-ua-mobile": "?0",
            "sec-ch-ua-platform": '"Windows"',
            "sec-fetch-dest": "empty",
            "sec-fetch-mode": "cors",
            "sec-fetch-site": "same-site",
            "user-agent": (
                "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
                "AppleWebKit/537.36 (KHTML, like Gecko) "
                "Chrome/146.0.0.0 Safari/537.36"
            ),
            "referer": "https://www.goofish.com/",
            "cookie": cookies_str.replace("\n", "").replace("\r", ""),
        }

        # 账号配置了代理时走代理，与长连接保持同一出口 IP
        proxy_route = await get_account_proxy_route(account_id)
        async with aiohttp.ClientSession(connector=proxy_route.connector) as http_session:
            async with http_session.post(
                USER_QUERY_URL,
                params=params,
                data={"data": data_val},
                headers=headers,
                proxy=proxy_route.request_proxy,
                timeout=aiohttp.ClientTimeout(total=20),
            ) as response:
                res_json = await response.json()

                # 响应 Set-Cookie 中的新字段在数据库行锁保护下合并写回（不用整串覆盖），
                # 后续重试使用合并后的 Cookie
                response_cookies = _extract_response_cookies(response)
                if response_cookies:
                    cookies_str, _cookie_saved = await apply_cookie_updates_to_account(
                        account_id, cookies_str, response_cookies
                    )

                ret = res_json.get("ret", [])
                ret_str = ret[0] if ret else ""

                # 成功
                if "SUCCESS" in ret_str:
                    user_data = res_json.get("data", {}).get("userInfo", {})
                    logo = user_data.get("logo", "")
                    nick = user_data.get("nick", "")
                    if logo or nick:
                        logger.info(
                            f"【{account_id}】获取会话 {cid} 对方信息成功: "
                            f"nick={nick}"
                        )
                        return {"avatar": logo, "nick": nick}
                    return None

                # 令牌过期 - 用更新后的cookie重试
                if ("TOKEN_EXOIRED" in ret_str or "TOKEN_EXPIRED" in ret_str) and retry_count < MAX_TOKEN_RETRY:
                    logger.info(f"【{account_id}】查询用户信息令牌过期，准备重试({retry_count + 1})")
                    return await _fetch_user_info_from_api(
                        account_id=account_id,
                        cid=cid,
                        cookies_str=cookies_str,
                        db=db,
                        retry_count=retry_count + 1,
                        is_owner=is_owner,
                    )

                # Session过期等其他错误
                logger.warning(f"【{account_id}】查询用户信息失败: {ret_str}")
                return None

    except aiohttp.ClientError as e:
        logger.warning(f"【{account_id}】查询用户信息网络失败: {e}")
        return None
    except Exception as e:
        logger.warning(f"【{account_id}】查询用户信息异常: {e}")
        return None


def _extract_response_cookies(response) -> dict[str, str]:
    """
    提取响应 set-cookie 头中的 Cookie 字段

    与原逻辑一致：忽略取值为空的 Cookie。

    Args:
        response: HTTP响应对象

    Returns:
        Cookie 字段字典，无更新返回空字典
    """
    try:
        set_cookies = response.headers.getall("Set-Cookie", [])
        if not set_cookies:
            return {}

        new_cookies: dict[str, str] = {}
        for cookie_str in set_cookies:
            if "=" in cookie_str:
                cookie_part = cookie_str.split(";")[0]
                if "=" in cookie_part:
                    key, value = cookie_part.split("=", 1)
                    key = key.strip()
                    value = value.strip()
                    if key and value:
                        new_cookies[key] = value
        return new_cookies
    except Exception as e:
        logger.warning(f"处理头像响应Cookie失败: {e}")
        return {}
