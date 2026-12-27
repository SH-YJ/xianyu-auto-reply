"""
账号属性统一检测服务。

功能：
1. 账号「是否开通鱼小铺」等发布能力属性的统一落库与读取：
   xy_accounts.account_type / account_type_detected_at / account_capability(JSON)；
2. 登录成功后后台检测一次（AccountService 三个登录汇合点调用 schedule_account_capability_detect），
   账号管理页支持单个/批量手动刷新（refresh_account_capability）；
3. 商品抓取、改价、编辑、重新上架、发布、手续费等分流点经 resolve_publish_capability
   读取本地属性精确分流；本地未检测时才回退实时探测，探测成功且可信才落库，
   保证存量账号平滑兼容（未落库前行为与原先完全一致）。

设计要点：
- 只有 success 且 detection_reliable 的检测结果才落库，不可信（风控/系统级失败回落）
  不覆盖存量值，与发布链路 ensure_publish_capability_reliable 的加严语义一致；
- backend-web 与 websocket 进程共享 MySQL，进程内只做读取缓存与并发去重，
  双进程同时探测无害且幂等（各自落同一份可信结论）；
- 返回结构与 PublishAccountCapabilityService.detect() 同构，调用方无需区分数据来源。
"""
from __future__ import annotations

import asyncio
import time
from datetime import datetime, timezone
from types import SimpleNamespace
from typing import Any

from loguru import logger
from sqlalchemy import select

from common.models.xy_account import XYAccount
from common.utils.account.cookie_refresh import diff_cookie_strings, merge_and_save_account_cookies
from common.utils.temporal.time_utils import safe_isoformat

ACCOUNT_TYPE_FISH_SHOP = "fish_shop"
ACCOUNT_TYPE_PERSONAL = "personal"

# 进程内读取缓存 TTL：批量发布/发布页等逐账号高频调用时避免重复查库。
# 注意所有写入落库的路径都会同步刷新缓存，TTL 只影响「读旧值」的窗口。
_READ_CACHE_TTL_SECONDS = 60
_read_cache: dict[str, tuple[float, dict[str, Any] | None]] = {}
# 账号级探测锁：同一进程内对同一账号的并发探测去重（拿不到先等，等完重读缓存）
_detect_locks: dict[str, asyncio.Lock] = {}
_background_detect_tasks: set[asyncio.Task] = set()


def _stored_payload(account_type: str, capability_json: dict[str, Any] | None, detected_at: Any) -> dict[str, Any]:
    """把库里的三个属性列组装成与 detect() 同构的返回片段。"""
    capability_json = capability_json if isinstance(capability_json, dict) else {}
    is_fish_shop = account_type == ACCOUNT_TYPE_FISH_SHOP
    support_sku = capability_json.get("support_sku_or_inventory")
    if not isinstance(support_sku, bool):
        # 兜底对齐 detect() 的语义：support_sku 非布尔时按是否鱼小铺推断
        support_sku = is_fish_shop
    return {
        "is_fish_shop": is_fish_shop,
        "support_sku_or_inventory": support_sku,
        "commission_config": capability_json.get("commission_config") or {},
        "detected_at": safe_isoformat(detected_at),
        "source": "stored",
    }


def _stored_result(cookies_str: str | None, payload: dict[str, Any]) -> dict[str, Any]:
    """本地命中的完整返回：视作可信结论，发布链路的 ensure 加严器可直接通过。"""
    return {
        "success": True,
        "message": "账号发布能力命中本地检测结果",
        "account_invalid": False,
        "cookies_str": cookies_str,
        "detection_reliable": True,
        "detection_unreliable_reason": "",
        **payload,
    }


async def get_stored_capability(account_id: str) -> dict[str, Any] | None:
    """读取账号已落库的属性；未检测/库异常返回 None。

    Args:
        account_id: 闲鱼账号标识（全局唯一）。
    Returns:
        与 detect() 同构的属性片段（is_fish_shop/support_sku_or_inventory/
        commission_config/detected_at/source）；未检测过时为 None。
    """
    now = time.monotonic()
    cached = _read_cache.get(account_id)
    if cached and cached[0] > now:
        return cached[1]

    payload: dict[str, Any] | None = None
    try:
        from common.db.session import async_session_maker

        async with async_session_maker() as session:
            row = (
                await session.execute(
                    select(
                        XYAccount.account_type,
                        XYAccount.account_capability,
                        XYAccount.account_type_detected_at,
                    ).where(XYAccount.account_id == account_id)
                )
            ).first()
        if row and row.account_type:
            payload = _stored_payload(row.account_type, row.account_capability, row.account_type_detected_at)
    except Exception as exc:
        # 读库失败不缓存，回落实时探测路径，保持调用方可用
        logger.warning(f"账号[{account_id}]读取本地账号属性失败，将回退实时检测: {exc}")
        return None

    _read_cache[account_id] = (now + _READ_CACHE_TTL_SECONDS, payload)
    return payload


async def _save_capability(
    account_id: str,
    result: dict[str, Any],
    latest_cookie: str | None,
) -> str | None:
    """把一次可信检测结果写入 xy_accounts，并回写检测中刷新的 Cookie。

    Args:
        account_id: 账号标识。
        result: detect() 的成功且可信结果。
        latest_cookie: 检测过程中可能刷新出的最新 Cookie；与库内不同才更新。
    Returns:
        检测时间的 ISO 字符串；账号不存在等异常时返回 None（不向上抛）。
    """
    from common.db.session import async_session_maker

    detected_at = datetime.now(tz=timezone.utc)
    is_fish_shop = bool(result.get("is_fish_shop"))
    capability_json = {
        "is_fish_shop": is_fish_shop,
        "support_sku_or_inventory": bool(result.get("support_sku_or_inventory")),
        "commission_config": result.get("commission_config") or {},
    }
    try:
        async with async_session_maker() as session:
            account = (
                await session.execute(select(XYAccount).where(XYAccount.account_id == account_id))
            ).scalars().first()
            if not account:
                logger.warning(f"账号[{account_id}]属性检测结果落库失败: 账号不存在")
                return None
            # 注意：三个属性列必须在 merge_and_save_account_cookies 之后赋值。
            # merge 内部的 with_for_update().execution_options(populate_existing=True)
            # 会用数据库行值覆盖本会话同对象的未提交修改并清空脏标记，
            # 先赋值再 merge 会把检测结果静默丢弃（SQLAlchemy 2.1.8 加载器行为）。
            latest = (latest_cookie or "").strip()
            if latest and latest != (account.cookie or ""):
                # 只合并本次变化的 Cookie 字段（行锁保护），随本函数末尾的提交一并落库，
                # 避免用检测期间读到的整份 Cookie 覆盖其它路径并发写入的新字段
                changed_cookies, deleted_cookie_keys = diff_cookie_strings(
                    account.cookie or "", latest
                )
                await merge_and_save_account_cookies(
                    session,
                    account_id,
                    changed_cookies,
                    delete_keys=deleted_cookie_keys,
                    commit=False,
                )
            # merge 之后赋值：populate_existing 已执行完毕，这三个属性随末尾的
            # session.commit() 正常落库（expire_on_commit=False，提交后仍可读取）
            account.account_type = ACCOUNT_TYPE_FISH_SHOP if is_fish_shop else ACCOUNT_TYPE_PERSONAL
            account.account_type_detected_at = detected_at
            account.account_capability = capability_json
            await session.commit()
    except Exception as exc:
        logger.warning(f"账号[{account_id}]属性检测结果落库失败: {exc}")
        return None

    payload = _stored_payload(account.account_type, capability_json, detected_at)
    payload["source"] = "stored"
    _read_cache[account_id] = (time.monotonic() + _READ_CACHE_TTL_SECONDS, payload)
    return safe_isoformat(detected_at)


async def _detect_and_store(
    account: Any,
    *,
    cookie: str | None = None,
    proxy: str | None = None,
) -> dict[str, Any]:
    """实时探测一次并按可信结果落库；返回与 detect() 同构的结果。

    account 支持任意带 account_id/cookie/owner_id 属性的对象（ORM 实例或最小视图）。

    并发去重：同进程对同一账号的并发探测共用一把锁，等锁期间若已有结果落库
    则直接读缓存返回，不再重复探测。
    """
    from common.services.publish.xianyu_publish_service import detect_publish_account_capability

    account_id = account.account_id
    lock = _detect_locks.setdefault(account_id, asyncio.Lock())
    async with lock:
        stored = await get_stored_capability(account_id)
        if stored:
            return _stored_result(cookie or account.cookie, stored)
        try:
            result = await detect_publish_account_capability(
                cookie=cookie or account.cookie,
                account_id=account_id,
                owner_id=account.owner_id,
                proxy=proxy,
            )
        except Exception as exc:
            logger.warning(f"账号[{account_id}]发布能力实时探测异常: {exc}")
            return {
                "success": False,
                "message": f"账号发布能力检测失败：{exc}",
                "account_invalid": False,
                "cookies_str": account.cookie,
            }
        cookies_str = result.get("cookies_str") or (cookie or account.cookie)
        result["cookies_str"] = cookies_str
        if result.get("success") and result.get("detection_reliable", True):
            detected_at = await _save_capability(account_id, result, cookies_str)
            if detected_at:
                result["detected_at"] = detected_at
                result["source"] = "live"
        return result


async def resolve_publish_capability(
    account: XYAccount,
    *,
    cookie: str | None = None,
    allow_detect: bool = True,
) -> dict[str, Any]:
    """发布分流的统一读出口：优先本地属性，本地未检测时回退实时探测并落库。

    Args:
        account: 账号对象（account_id/cookie/owner_id）。
        cookie: 本次调用使用的 Cookie（默认取 account.cookie，仅影响实时探测的入参与返回）。
        allow_detect: 本地未检测时是否允许实时探测；False 时未检测一律按失败返回。
    Returns:
        与 PublishAccountCapabilityService.detect() 同构的结果，另带
        source('stored'/'live'/无) 与 detected_at，调用方按原逻辑消费。
    """
    stored = await get_stored_capability(account.account_id)
    if stored:
        return _stored_result(cookie or account.cookie, stored)
    if not allow_detect:
        return {
            "success": False,
            "message": "账号尚未检测过类型，请先在账号管理页检测账号属性",
            "account_invalid": False,
            "cookies_str": cookie or account.cookie,
        }
    return await _detect_and_store(account, cookie=cookie)


async def resolve_publish_capability_by_id(
    *,
    account_id: str,
    cookie: str,
    owner_id: int | None,
    proxy: str | None = None,
) -> dict[str, Any]:
    """按纯标识调用的同款出口：供没有 ORM 账号对象的调用方（重新上架等后台任务）使用。

    Args:
        account_id: 闲鱼账号标识。
        cookie: 账号 Cookie（同时作为本地命中时的 cookies_str 返回）。
        owner_id: 账号所属用户 ID，用于令牌刷新后的 Cookie 回写。
        proxy: 可选的 HTTP 代理（后台任务的风控出口，仅实时探测时生效）。
    Returns:
        与 resolve_publish_capability 同构的结果。
    """
    stored = await get_stored_capability(account_id)
    if stored:
        return _stored_result(cookie, stored)
    account_view = SimpleNamespace(account_id=account_id, cookie=cookie, owner_id=owner_id)
    return await _detect_and_store(account_view, cookie=cookie, proxy=proxy)


async def refresh_account_capability(
    account: XYAccount,
    *,
    source: str = "manual",
) -> dict[str, Any]:
    """强制重新检测账号属性并落库（账号管理页单个/批量按钮与登录后检测共用）。

    与 resolve 的区别：无论本地是否已有结论都重新探测；检测失败/不可信时
    不动存量值，返回摘要供接口层提示。

    Args:
        account: 账号对象（account_id/cookie/owner_id）。
        source: 触发来源（manual/batch/qr_login/password_login/create_account），仅用于日志。
    Returns:
        {success, account_invalid, account_type, detected_at, message}；
        account_type 为检测后的类型，未更新时为库内存量值（可能为空串）。
    """
    from common.services.publish.xianyu_publish_service import detect_publish_account_capability

    account_id = account.account_id
    lock = _detect_locks.setdefault(account_id, asyncio.Lock())
    async with lock:
        stored_before = await get_stored_capability(account_id)
        current_type = (
            ACCOUNT_TYPE_FISH_SHOP
            if (stored_before or {}).get("is_fish_shop")
            else (ACCOUNT_TYPE_PERSONAL if stored_before else "")
        )
        try:
            result = await detect_publish_account_capability(
                cookie=account.cookie,
                account_id=account_id,
                owner_id=account.owner_id,
            )
        except Exception as exc:
            logger.warning(f"账号[{account_id}]手动属性检测异常（来源={source}）: {exc}")
            return {
                "success": False,
                "account_invalid": False,
                "account_type": current_type,
                "detected_at": None,
                "message": f"账号属性检测失败：{exc}",
            }

        cookies_str = result.get("cookies_str") or account.cookie
        if result.get("success") and result.get("detection_reliable", True):
            detected_at = await _save_capability(account_id, result, cookies_str)
            new_type = ACCOUNT_TYPE_FISH_SHOP if result.get("is_fish_shop") else ACCOUNT_TYPE_PERSONAL
            return {
                "success": True,
                "account_invalid": False,
                "account_type": new_type,
                "detected_at": detected_at,
                "message": "鱼小铺账号" if result.get("is_fish_shop") else "普通账号",
            }
        if not result.get("success"):
            return {
                "success": False,
                "account_invalid": bool(result.get("account_invalid")),
                "account_type": current_type,
                "detected_at": None,
                "message": result.get("message") or "账号属性检测失败",
            }
        # 检测成功但判定不可信（风控/系统级失败回落），不覆盖存量值
        reason = str(result.get("detection_unreliable_reason") or "鱼小铺后台发布配置暂时取不到")
        return {
            "success": False,
            "account_invalid": False,
            "account_type": current_type,
            "detected_at": None,
            "message": f"检测结果不可信（{reason}），未更新本地属性，请稍后重试",
        }


async def _run_scheduled_detect(account_id: str, source: str) -> None:
    """后台执行登录后属性检测（独立会话，异常只记日志不向外抛）。"""
    from common.db.session import async_session_maker

    try:
        async with async_session_maker() as session:
            account = (
                await session.execute(select(XYAccount).where(XYAccount.account_id == account_id))
            ).scalars().first()
            if not account or not (account.cookie or "").strip():
                logger.info(f"登录后账号属性检测跳过: 账号 {account_id} 不存在或Cookie为空")
                return
            summary = await refresh_account_capability(account, source=source)
            logger.info(f"登录后账号属性检测完成: 来源={source}, 账号={account_id}, 结果={summary}")
    except Exception as exc:
        logger.warning(f"登录后账号属性检测失败: 来源={source}, 账号={account_id}, error={exc}")


def schedule_account_capability_detect(account_id: str, *, source: str) -> None:
    """登录成功后异步触发一次账号属性检测。

    不阻塞登录响应：只创建后台 Task；检测使用独立数据库会话，与全量订单同步
    （schedule_full_order_sync）并列触发，互不影响。
    """
    try:
        loop = asyncio.get_running_loop()
    except RuntimeError:
        logger.warning(f"登录后账号属性检测未触发: 当前无运行中的事件循环 (账号 {account_id})")
        return
    task = loop.create_task(_run_scheduled_detect(account_id, source))
    _background_detect_tasks.add(task)
    task.add_done_callback(_background_detect_tasks.discard)


__all__ = [
    "ACCOUNT_TYPE_FISH_SHOP",
    "ACCOUNT_TYPE_PERSONAL",
    "get_stored_capability",
    "resolve_publish_capability",
    "resolve_publish_capability_by_id",
    "refresh_account_capability",
    "schedule_account_capability_detect",
]
