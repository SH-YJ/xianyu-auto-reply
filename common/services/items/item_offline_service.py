"""
闲鱼商品下架 API 服务

功能：
1. 调用 mtop.taobao.idle.item.downshelf 接口下架闲鱼在售商品
   （普通个人卖家可用，PC 商品详情页「下架」按钮触发的就是该接口；
    下架 ≠ 删除：商品仍在卖家后台，可重新上架）
2. 支持多商品：逐个调用（平台该接口一次只能传一个 itemId），汇总结果
3. 支持令牌过期自动重试（使用响应 Set-Cookie 更新本地 Cookie）
4. 使用账号对应的 Cookie 进行鉴权

说明：
- 请求构造（签名、appKey、header 等）与其它 mtop 接口保持一致；
- body 为 data={"itemId":"xxx"}（v2.0，单商品）。
"""
from __future__ import annotations

import json
import time

import aiohttp
from loguru import logger

from common.utils.account.cookie_refresh import (
    apply_cookie_updates_to_account,
    extract_cookies_from_response,
)
from common.utils.account.proxy import AiohttpProxyRoute, get_account_proxy_route
from common.utils.xianyu.xianyu_utils import generate_sign, trans_cookies

# mtop API 配置（普通卖家能用，鱼小铺的 batch.offline 对个人卖家会返回无权限）
DOWNSHELF_API = "mtop.taobao.idle.item.downshelf"
DOWNSHELF_URL = f"https://h5api.m.goofish.com/h5/{DOWNSHELF_API}/2.0/"

# 最大令牌过期重试次数
MAX_TOKEN_RETRY = 1

# 请求超时（秒）
REQUEST_TIMEOUT = 20


async def batch_offline_items_from_xianyu(
    account_id: str,
    cookies_str: str,
    item_ids: list[str],
    retry_count: int = 0,
) -> dict:
    """调用闲鱼 mtop 接口下架商品（支持多商品，逐个调用）

    Args:
        account_id: 闲鱼账号ID（用于日志和Cookie更新）
        cookies_str: 账号的Cookie字符串
        item_ids: 要下架的闲鱼商品ID列表
        retry_count: 令牌过期内部重试计数（兼容旧调用，实际按单品重试）

    Returns:
        {
          "success": bool,            # 整体是否成功（至少一个成功视为True）
          "message": str,             # 中文结果说明
          "suc_count": int,           # 成功条数
          "fail_count": int,          # 失败条数
          "results": [{"item_id": str, "success": bool, "message": str}, ...],
          "cookies_str": str,         # 更新后的cookies
        }
    """
    # 过滤空ID并去重保序
    cleaned_ids: list[str] = []
    seen: set[str] = set()
    for raw in item_ids or []:
        key = str(raw or "").strip()
        if key and key not in seen:
            seen.add(key)
            cleaned_ids.append(key)
    if not cleaned_ids:
        return {
            "success": False,
            "message": "没有有效的商品ID",
            "suc_count": 0,
            "fail_count": 0,
            "results": [],
            "cookies_str": cookies_str,
        }

    results: list[dict] = []
    current_cookies = cookies_str
    # 账号配置了代理时走代理，与长连接保持同一出口 IP
    proxy_route = await get_account_proxy_route(account_id)
    try:
        async with aiohttp.ClientSession(connector=proxy_route.connector) as http_session:
            for item_id in cleaned_ids:
                ok, msg, current_cookies = await _downshelf_one(
                    http_session,
                    account_id,
                    current_cookies,
                    item_id,
                    proxy_route=proxy_route,
                )
                results.append({"item_id": item_id, "success": ok, "message": msg})
    except aiohttp.ClientError as e:
        logger.warning(f"【{account_id}】商品下架网络失败: {e}")
        return {
            "success": False,
            "message": f"网络错误: {e}",
            "suc_count": 0,
            "fail_count": len(cleaned_ids),
            "results": [{"item_id": i, "success": False} for i in cleaned_ids],
            "cookies_str": current_cookies,
        }
    except Exception as e:  # noqa: BLE001
        logger.error(f"【{account_id}】商品下架异常: {e}")
        return {
            "success": False,
            "message": str(e),
            "suc_count": 0,
            "fail_count": len(cleaned_ids),
            "results": [{"item_id": i, "success": False} for i in cleaned_ids],
            "cookies_str": current_cookies,
        }

    suc_count = sum(1 for r in results if r["success"])
    fail_count = len(results) - suc_count
    if suc_count > 0 and fail_count == 0:
        message = f"下架成功 {suc_count} 个"
    elif suc_count > 0:
        message = f"下架成功 {suc_count} 个，失败 {fail_count} 个"
    else:
        # 全部失败时把第一个商品的平台提示带出去，便于前端展示原因
        message = results[0].get("message") or "下架失败"
    logger.info(f"【{account_id}】商品下架完成：成功{suc_count}，失败{fail_count}")
    return {
        "success": suc_count > 0,
        "message": message,
        "suc_count": suc_count,
        "fail_count": fail_count,
        "results": results,
        "cookies_str": current_cookies,
    }


async def _downshelf_one(
    http_session: aiohttp.ClientSession,
    account_id: str,
    cookies_str: str,
    item_id: str,
    retry_count: int = 0,
    proxy_route: AiohttpProxyRoute = AiohttpProxyRoute(),
) -> tuple[bool, str, str]:
    """下架单个商品

    Args:
        proxy_route: 账号代理路由（socks 代理由会话 connector 承担，HTTP 代理走请求级 proxy 参数）

    Returns:
        (是否成功, 失败原因/成功提示, 更新后的cookies)
    """
    cookies = trans_cookies(cookies_str)
    timestamp = str(int(time.time() * 1000))
    data_val = json.dumps({"itemId": str(item_id)}, separators=(",", ":"))
    token = cookies.get("_m_h5_tk", "").split("_")[0] if cookies.get("_m_h5_tk") else ""
    sign = generate_sign(timestamp, token, data_val)

    params = {
        "jsv": "2.7.2",
        "appKey": "34839810",
        "t": timestamp,
        "sign": sign,
        "v": "2.0",
        "type": "originaljson",
        "accountSite": "xianyu",
        "dataType": "json",
        "timeout": "20000",
        "needLoginPC": "true",
        "showErrorToast": "true",
        "api": DOWNSHELF_API,
        "sessionOption": "AutoLoginOnly",
        "spm_cnt": "a21ybx.item.0.0",
    }

    headers = {
        "accept": "application/json",
        "accept-language": "en,zh-CN;q=0.9,zh;q=0.8",
        "cache-control": "no-cache",
        "content-type": "application/x-www-form-urlencoded",
        "origin": "https://www.goofish.com",
        "pragma": "no-cache",
        "priority": "u=1, i",
        "sec-ch-ua": '"Google Chrome";v="146", "Not=A?Brand";v="8", "Chromium";v="146"',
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
        "referer": f"https://www.goofish.com/item?id={item_id}",
        "cookie": cookies_str.replace("\n", "").replace("\r", ""),
    }

    async with http_session.post(
        DOWNSHELF_URL,
        params=params,
        data={"data": data_val},
        headers=headers,
        proxy=proxy_route.request_proxy,
        timeout=aiohttp.ClientTimeout(total=REQUEST_TIMEOUT),
    ) as response:
        res_json = await response.json(content_type=None)

        # 响应 Set-Cookie 中的新字段在行锁保护下合并写回数据库，并返回合并结果供重试使用
        new_cookies = extract_cookies_from_response(response)
        if new_cookies:
            cookies_str, saved = await apply_cookie_updates_to_account(
                account_id, cookies_str, new_cookies
            )
            logger.info(
                f"【{account_id}】下架接口已从Set-Cookie合并 {len(new_cookies)} 个Cookie字段，"
                f"{'已更新到数据库' if saved else '但写入数据库失败'}"
            )

        ret = res_json.get("ret", [])
        ret_str = ret[0] if ret else ""

        if "SUCCESS" in ret_str:
            data = res_json.get("data", {}) or {}
            if data.get("success") is False:
                msg = data.get("msg") or data.get("message") or "下架失败"
                return False, str(msg), cookies_str
            logger.info(f"【{account_id}】商品 {item_id} 下架成功")
            return True, "下架成功", cookies_str

        # 令牌/登录态过期 - 用更新后的cookie重试
        if _is_token_expired(ret) and retry_count < MAX_TOKEN_RETRY:
            logger.info(f"【{account_id}】商品 {item_id} 下架令牌过期，准备重试")
            return await _downshelf_one(
                http_session,
                account_id,
                cookies_str,
                item_id,
                retry_count + 1,
                proxy_route=proxy_route,
            )

        logger.warning(f"【{account_id}】商品 {item_id} 下架失败: {ret_str}")
        return False, ret_str or "下架失败", cookies_str


def _is_token_expired(ret: list) -> bool:
    """判断mtop返回是否为令牌过期错误

    覆盖 FAIL_SYS_TOKEN_EXOIRED（API实际返回的拼写错误）
    和 FAIL_SYS_TOKEN_EXPIRED（正确拼写）两种变体
    """
    if not ret:
        return False
    ret_str = str(ret)
    return (
        "FAIL_SYS_TOKEN_EXOIRED" in ret_str
        or "FAIL_SYS_TOKEN_EXPIRED" in ret_str
        or "令牌过期" in ret_str
    )
