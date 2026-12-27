"""
Cookie刷新工具模块

功能：
1. 检测闲鱼API返回的令牌过期错误（FAIL_SYS_TOKEN_EXOIRED）
2. 检测Session过期错误（FAIL_SYS_SESSION_EXPIRED）
3. 从响应头的Set-Cookie中提取新Cookie
4. 合并新旧Cookie
5. 更新数据库中的Cookie
   - 响应 Set-Cookie / 接口下发的新字段：统一走 merge_and_save_account_cookies（行锁保护下的字段级合并）
   - 整套新Cookie（登录、全量续期）：update_account_cookies_in_db（行锁保护下的整串替换）
6. Session过期时触发后台异步密码登录（不阻塞当前任务）

参照自动发货模块（BaseShippingService._handle_response_cookies）实现
"""
from __future__ import annotations

import asyncio
import threading
from typing import Any, Dict, Iterable, Mapping, Optional, Tuple

import aiohttp
from loguru import logger
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm.attributes import set_committed_value

from common.models.xy_account import XYAccount
from common.utils.crypto.internal_auth import (
    build_internal_auth_headers,
    is_internal_api_url,
)
from common.utils.xianyu.xianyu_utils import trans_cookies


COOKIE_REFRESH_SNAPSHOT_KEY = "cookies_refresh_snapshot"


def _normalize_json_like_value(value: Any) -> Any:
    if isinstance(value, dict):
        return {
            str(key): _normalize_json_like_value(item)
            for key, item in sorted(value.items(), key=lambda item: str(item[0]))
        }
    if isinstance(value, (list, tuple)):
        return [_normalize_json_like_value(item) for item in value]
    if isinstance(value, float) and value.is_integer():
        return int(value)
    if isinstance(value, (str, int, bool)) or value is None:
        return value
    return str(value)


def normalize_browser_cookie_snapshot(cookies: list[dict[str, Any]] | None) -> list[dict[str, Any]]:
    normalized_cookies: list[dict[str, Any]] = []
    for cookie in cookies or []:
        if not isinstance(cookie, dict):
            continue
        normalized_cookie = {
            str(key): _normalize_json_like_value(item)
            for key, item in cookie.items()
            if key is not None
        }
        name = str(normalized_cookie.get("name") or "").strip()
        if not name:
            continue
        normalized_cookie["name"] = name
        normalized_cookie["value"] = str(normalized_cookie.get("value") or "")
        normalized_cookie["domain"] = str(normalized_cookie.get("domain") or "")
        normalized_cookie["path"] = str(normalized_cookie.get("path") or "/")
        normalized_cookies.append(normalized_cookie)
    return sorted(
        normalized_cookies,
        key=lambda item: (
            str(item.get("domain") or ""),
            str(item.get("path") or "/"),
            str(item.get("name") or ""),
            str(item.get("value") or ""),
        ),
    )


def get_cookie_refresh_snapshot(metadata_json: dict[str, Any] | None) -> list[dict[str, Any]]:
    if not isinstance(metadata_json, dict):
        return []
    snapshot = metadata_json.get(COOKIE_REFRESH_SNAPSHOT_KEY)
    if not isinstance(snapshot, list):
        return []
    return normalize_browser_cookie_snapshot(snapshot)


def set_cookie_refresh_snapshot(
    metadata_json: dict[str, Any] | None,
    cookies: list[dict[str, Any]] | None,
) -> dict[str, Any]:
    metadata = dict(metadata_json or {})
    metadata[COOKIE_REFRESH_SNAPSHOT_KEY] = normalize_browser_cookie_snapshot(cookies)
    return metadata


def clear_cookie_refresh_snapshot(metadata_json: dict[str, Any] | None) -> dict[str, Any] | None:
    if not isinstance(metadata_json, dict) or COOKIE_REFRESH_SNAPSHOT_KEY not in metadata_json:
        return metadata_json
    metadata = dict(metadata_json)
    metadata.pop(COOKIE_REFRESH_SNAPSHOT_KEY, None)
    return metadata or None


def build_playwright_cookie_payloads_from_snapshot(
    cookies: list[dict[str, Any]] | None,
) -> list[dict[str, Any]]:
    payloads: list[dict[str, Any]] = []
    for cookie in normalize_browser_cookie_snapshot(cookies):
        name = str(cookie.get("name") or "").strip()
        if not name:
            continue
        payload: dict[str, Any] = {
            "name": name,
            "value": str(cookie.get("value") or ""),
        }
        domain = str(cookie.get("domain") or "").strip()
        if domain:
            payload["domain"] = domain
            payload["path"] = str(cookie.get("path") or "/")
        else:
            continue
        expires = cookie.get("expires")
        if isinstance(expires, (int, float)) and expires > 0:
            payload["expires"] = expires
        http_only = cookie.get("httpOnly")
        if isinstance(http_only, bool):
            payload["httpOnly"] = http_only
        secure = cookie.get("secure")
        if isinstance(secure, bool):
            payload["secure"] = secure
        same_site = cookie.get("sameSite")
        if same_site:
            payload["sameSite"] = str(same_site)
        payloads.append(payload)
    return payloads


def build_cookie_string_from_browser_cookies(cookies: list[dict[str, Any]] | None) -> str:
    cookie_map: dict[str, str] = {}
    for cookie in normalize_browser_cookie_snapshot(cookies):
        name = str(cookie.get("name") or "").strip()
        if not name:
            continue
        cookie_map[name] = str(cookie.get("value") or "")
    return "; ".join(f"{name}={value}" for name, value in cookie_map.items())


def is_token_expired_error(ret_list: list) -> bool:
    """判断API返回是否为令牌过期/令牌为空错误

    令牌过期（FAIL_SYS_TOKEN_EXOIRED）与令牌为空（FAIL_SYS_TOKEN_EMPTY）
    在闲鱼接口中均会在响应头返回新的 Set-Cookie（含新的 _m_h5_tk），
    处理方式一致：提取新 Cookie 后刷新并重试，不需要重新登录。

    Args:
        ret_list: API响应中的ret列表

    Returns:
        True表示令牌过期或令牌为空
    """
    if not ret_list:
        return False
    ret_str = str(ret_list)
    return (
        'FAIL_SYS_TOKEN_EXOIRED' in ret_str
        or 'FAIL_SYS_TOKEN_EXPIRED' in ret_str
        or 'FAIL_SYS_TOKEN_EMPTY' in ret_str
        or '令牌过期' in ret_str
        or '令牌为空' in ret_str
    )


def is_session_expired_error(ret_list: list) -> bool:
    """判断API返回是否为Session过期错误
    
    Args:
        ret_list: API响应中的ret列表
        
    Returns:
        True表示Session过期
    """
    if not ret_list:
        return False
    ret_str = str(ret_list)
    return 'FAIL_SYS_SESSION_EXPIRED' in ret_str or 'Session过期' in ret_str


def extract_cookies_from_response(response: aiohttp.ClientResponse) -> Dict[str, str]:
    """从HTTP响应头中提取Set-Cookie

    Args:
        response: aiohttp响应对象

    Returns:
        提取到的Cookie字典（可能为空）
    """
    new_cookies = {}
    try:
        for cookie_header in response.headers.getall('set-cookie', []):
            if '=' in cookie_header:
                name_value = cookie_header.split(';')[0]
                name, value = name_value.split('=', 1)
                new_cookies[name.strip()] = value.strip()
    except Exception as e:
        logger.warning(f"提取Set-Cookie失败: {e}")
    return new_cookies


def merge_cookies(old_cookies_str: str, new_cookies: Dict[str, str]) -> str:
    """合并新旧Cookie

    Args:
        old_cookies_str: 原始Cookie字符串
        new_cookies: 从响应中提取的新Cookie字典

    Returns:
        合并后的Cookie字符串
    """
    merged = parse_cookie_string(old_cookies_str)
    merged.update(new_cookies)
    return '; '.join(f'{k}={v}' for k, v in merged.items())


def normalize_cookie_string(cookie_string: str) -> str:
    """规范化Cookie字符串，兼容分号后无空格的情况。"""
    return '; '.join(part.strip() for part in cookie_string.split(';') if part.strip())


def parse_cookie_string(cookie_string: str) -> Dict[str, str]:
    """将Cookie字符串解析为字典。"""
    normalized_cookie_string = normalize_cookie_string(cookie_string)
    if not normalized_cookie_string:
        return {}
    return trans_cookies(normalized_cookie_string)


async def get_account_by_identity(
    account_id: str,
    owner_id: Optional[int] = None,
    session: Optional[AsyncSession] = None,
) -> Optional[XYAccount]:
    async def _query(db_session: AsyncSession) -> Optional[XYAccount]:
        if owner_id is not None:
            owner_stmt = (
                select(XYAccount)
                .where(XYAccount.owner_id == owner_id, XYAccount.account_id == account_id)
                .order_by(XYAccount.id.desc())
                .limit(1)
            )
            owner_result = await db_session.execute(owner_stmt)
            owner_account = owner_result.scalars().first()
            if owner_account:
                return owner_account

        stmt = select(XYAccount).where(XYAccount.account_id == account_id).order_by(XYAccount.id.desc()).limit(2)
        result = await db_session.execute(stmt)
        accounts = result.scalars().all()
        if len(accounts) > 1:
            logger.warning(f"【{account_id}】检测到重复账号ID，已按最新记录处理Cookie数据库操作")
        return accounts[0] if accounts else None

    if session:
        return await _query(session)

    from common.db.session import async_session_maker

    async with async_session_maker() as db_session:
        return await _query(db_session)


class AccountCookieNotFoundError(LookupError):
    """按 account_id 未在数据库中找到账号，Cookie 无法合并写回。"""


def cookie_dict_to_string(cookies: Mapping[str, str]) -> str:
    """Cookie 字典转 Cookie 字符串（与 merge_cookies 的输出格式一致）"""
    return "; ".join(f"{name}={value}" for name, value in cookies.items())


def _merge_cookie_fields(
    current_cookies_str: Optional[str],
    new_cookies: Optional[Mapping[str, Optional[str]]],
    delete_keys: Iterable[str],
) -> Dict[str, str]:
    """在当前 Cookie 的基础上应用字段级增量（纯函数，不涉及数据库）。

    - delete_keys 指定的字段删除；
    - new_cookies 中值为 None 或空串的字段删除（服务端下发过期 Cookie 即为此形态），其余覆盖；
    - 未被本次修改的字段保持 current_cookies_str 中的值。
    """
    merged = parse_cookie_string(current_cookies_str or "")
    for key in delete_keys or ():
        merged.pop(str(key).strip(), None)
    for name, value in (new_cookies or {}).items():
        clean_name = str(name).strip()
        if not clean_name:
            continue
        if value is None or str(value) == "":
            merged.pop(clean_name, None)
        else:
            merged[clean_name] = str(value)
    return merged


def diff_cookie_strings(
    old_cookies_str: Optional[str],
    new_cookies_str: Optional[str],
) -> Tuple[Dict[str, str], Tuple[str, ...]]:
    """比较新旧 Cookie 字符串，推导字段级增量

    供只能拿到「请求后完整 Cookie 串」的调用方使用：新串中新增或取值变化的字段作为覆盖项，
    旧串存在而新串缺失的字段作为删除项。未变化的字段不会进入增量，
    因此不会用调用方内存中的旧值覆盖数据库里其它路径刚写入的新值。

    Args:
        old_cookies_str: 请求前的 Cookie 字符串
        new_cookies_str: 请求后的 Cookie 字符串

    Returns:
        (需覆盖的字段映射, 需删除的字段名元组)
    """
    old_cookies = parse_cookie_string(old_cookies_str or "")
    new_cookies = parse_cookie_string(new_cookies_str or "")
    changed = {
        name: value
        for name, value in new_cookies.items()
        if old_cookies.get(name) != value
    }
    deleted = tuple(name for name in old_cookies if name not in new_cookies)
    return changed, deleted


async def _lock_account_for_update(
    db_session: AsyncSession,
    account_id: str,
    *,
    owner_id: Optional[int] = None,
    account_pk: Optional[int] = None,
) -> Optional[XYAccount]:
    """在当前事务内 SELECT ... FOR UPDATE 锁定账号行，并读取数据库中的最新值

    命中顺序与 get_account_by_identity 一致：优先 owner_id + account_id，其次 account_id 最新一条；
    传入 account_pk 时追加主键条件。populate_existing=True 保证即使调用方会话的 identity map
    中已有该账号对象，也会用加锁读到的最新行值覆盖，避免基于过期的内存值做合并。

    Returns:
        账号对象（已在 db_session 中加锁）；未找到返回 None
    """
    stmt = select(XYAccount).where(XYAccount.account_id == account_id)
    if account_pk is not None:
        stmt = stmt.where(XYAccount.id == account_pk)
    if owner_id is not None:
        stmt = stmt.order_by(XYAccount.owner_id != owner_id, XYAccount.id.desc())
    else:
        stmt = stmt.order_by(XYAccount.id.desc())
    stmt = (
        stmt.limit(1)
        .with_for_update()
        .execution_options(populate_existing=True)
    )
    result = await db_session.execute(stmt)
    return result.scalars().first()


def _sync_account_cookie_in_memory(account: Any, cookie_value: str, metadata_json: Any = None) -> None:
    """把最新的 Cookie 同步到调用方内存中的账号对象

    ORM 实例只同步值、不标记为脏：调用方会话后续提交时不会把这份内存快照整体覆盖回数据库；
    非 ORM 对象（如仅用于承载字段的轻量对象）直接赋值。
    """
    if hasattr(account, "_sa_instance_state"):
        set_committed_value(account, "cookie", cookie_value)
        if metadata_json is not None:
            set_committed_value(account, "metadata_json", metadata_json)
        return
    account.cookie = cookie_value


async def merge_and_save_account_cookies(
    db_session: Optional[AsyncSession],
    account_id: str,
    new_cookies: Optional[Mapping[str, Optional[str]]],
    *,
    delete_keys: Iterable[str] = (),
    owner_id: Optional[int] = None,
    account_pk: Optional[int] = None,
    commit: bool = True,
    account: Optional[XYAccount] = None,
) -> Dict[str, str]:
    """把本次获得的 Cookie 字段增量合并写回数据库（全项目唯一的 Cookie 合并回写入口）

    收到闲鱼响应的 Set-Cookie、滑块/续期/Token 接口下发的新 Cookie 字段后，统一调用本函数，
    不要在调用方「读取整份 Cookie → 修改 → 整体覆盖写回」。合并始终在数据库行锁
    （SELECT ... FOR UPDATE）保护下进行：并发的多条路径按字段叠加，互不覆盖丢字段；
    未被本次修改的字段保留数据库中的最新值。

    Args:
        db_session: 数据库会话。传 None 时内部自建会话并自行提交；
            传入调用方会话时在该会话的事务内加锁合并，由 commit 参数决定是否提交。
        account_id: 账号ID（account_id字段）
        new_cookies: 本次获得的 Cookie 字段。值为 None 或空串表示删除该字段，其余覆盖。
        delete_keys: 需要删除的 Cookie 字段名
        owner_id: 所属用户ID，传入后优先命中 owner_id + account_id 的账号行
        account_pk: 账号主键，传入后追加主键条件精确定位
        commit: 是否提交事务。调用方已持有同一会话的事务时传 False，
            仅执行加锁合并并 flush，由调用方统一提交或回滚
        account: 调用方内存中的同账号 ORM 对象（可选）。成功后同步为合并结果且不标记为脏，
            避免调用方会话后续提交时把内存快照整体覆盖回数据库

    Returns:
        合并后的完整 Cookie 字典（内存与数据库一致）

    Raises:
        AccountCookieNotFoundError: 数据库中未找到账号
        Exception: 数据库读写或提交失败时原样抛出，由调用方决定如何处理
    """
    if db_session is None:
        from common.db.session import async_session_maker

        async with async_session_maker() as owned_session:
            return await merge_and_save_account_cookies(
                owned_session,
                account_id,
                new_cookies,
                delete_keys=delete_keys,
                owner_id=owner_id,
                account_pk=account_pk,
                commit=True,
                account=account,
            )

    locked_account = await _lock_account_for_update(
        db_session, account_id, owner_id=owner_id, account_pk=account_pk
    )
    if locked_account is None:
        raise AccountCookieNotFoundError(
            f"【{account_id}】数据库中未找到账号，无法合并写回Cookie"
        )

    merged_cookies = _merge_cookie_fields(locked_account.cookie, new_cookies, delete_keys)
    merged_cookies_str = cookie_dict_to_string(merged_cookies)
    locked_account.cookie = merged_cookies_str
    locked_account.metadata_json = clear_cookie_refresh_snapshot(locked_account.metadata_json)
    db_session.add(locked_account)
    await db_session.flush()
    if commit:
        await db_session.commit()

    if account is not None and account is not locked_account:
        # 只同步内存值、不标记为脏：调用方会话后续提交时不会把这份快照整体覆盖回数据库
        _sync_account_cookie_in_memory(account, merged_cookies_str, locked_account.metadata_json)
    return merged_cookies


async def apply_cookie_updates_to_account(
    account_id: str,
    current_cookies_str: str,
    new_cookies: Mapping[str, str],
    *,
    delete_keys: Iterable[str] = (),
    owner_id: Optional[int] = None,
) -> Tuple[str, bool]:
    """Set-Cookie 摄入路径统一使用的「字段级合并 + 写库」封装

    - 写库成功：返回行锁保护下合并出的完整 Cookie 字符串，调用方据此同步内存，保证内存与数据库一致；
    - 写库失败（账号不存在或数据库异常）：记录日志，并返回「内存 Cookie 串 + 本次增量」的合并结果，
      保证调用方随后的令牌过期重试仍能使用新令牌。失败不会被隐藏，通过第二个返回值告知调用方。

    Args:
        account_id: 账号ID
        current_cookies_str: 调用方内存中的当前 Cookie 字符串（仅在写库失败时作为兜底）
        new_cookies: 本次从响应中提取的 Cookie 字段
        delete_keys: 需要删除的 Cookie 字段名
        owner_id: 所属用户ID

    Returns:
        (合并后的 Cookie 字符串, 是否已写入数据库)
    """
    if not account_id:
        # 未提供账号标识时无法写库，只在内存中合并
        fallback = _merge_cookie_fields(current_cookies_str, new_cookies, delete_keys)
        return cookie_dict_to_string(fallback), False
    try:
        merged = await merge_and_save_account_cookies(
            None,
            account_id,
            new_cookies,
            delete_keys=delete_keys,
            owner_id=owner_id,
        )
        return cookie_dict_to_string(merged), True
    except AccountCookieNotFoundError as exc:
        logger.warning(str(exc))
    except Exception as exc:
        logger.error(
            f"【{account_id}】合并Cookie字段写回数据库失败: {type(exc).__name__}: {exc}"
        )
    fallback = _merge_cookie_fields(current_cookies_str, new_cookies, delete_keys)
    return cookie_dict_to_string(fallback), False


async def save_account_cookies_delta(
    account: XYAccount,
    new_cookies_str: Optional[str],
    *,
    owner_id: Optional[int] = None,
) -> bool:
    """把请求后得到的「完整 Cookie 串」相对账号对象当前 Cookie 的变化，以字段级增量合并写回数据库

    适用于只能拿到完整 Cookie 串的调用方（mtop、发布等客户端回传 cookies_str 的场景）：
    1. 与账号对象内存中的 Cookie 比较，推导出本次新增、变化的字段（不推导删除，
       避免调用方基线落后于数据库时误删其它路径刚写入的字段；删除请显式走 delete_keys）；
    2. 没有变化时不产生任何数据库写入；
    3. 增量经 merge_and_save_account_cookies 在行锁保护下合并，未修改的字段保留数据库最新值；
    4. 内存中的账号对象同步为合并结果且不标记为脏，调用方会话后续提交不会整体覆盖数据库。

    Args:
        account: 调用方内存中的账号 ORM 对象
        new_cookies_str: 请求后得到的完整 Cookie 字符串
        owner_id: 所属用户ID，不传时取 account.owner_id

    Returns:
        数据库已与内存一致（无变化或写库成功）返回 True；写库失败返回 False，
        此时内存仍同步为新值，仅本次会话内生效
    """
    if account is None or not new_cookies_str:
        return True
    if owner_id is None:
        owner_id = account.owner_id

    # 只推导新增/变化的字段：字段删除必须由调用方通过 merge_and_save_account_cookies 的
    # delete_keys 显式指定，避免因调用方的基线落后于数据库而把其它路径刚写入的字段误删
    new_cookies, _deleted_keys = diff_cookie_strings(account.cookie or "", new_cookies_str)
    if not new_cookies:
        return True

    try:
        await merge_and_save_account_cookies(
            None,
            account.account_id,
            new_cookies,
            owner_id=owner_id,
            account=account,
        )
        return True
    except AccountCookieNotFoundError as exc:
        logger.warning(str(exc))
    except Exception as exc:
        logger.error(
            f"【{account.account_id}】合并Cookie字段写回数据库失败: {type(exc).__name__}: {exc}"
        )
    # 写库失败：内存仍同步到最新，供同一流程内的后续请求复用（本次不落库）
    _sync_account_cookie_in_memory(account, new_cookies_str)
    return False


async def update_account_cookies_in_db(
    account_id: str,
    new_cookies_str: str,
    owner_id: Optional[int] = None,
    session: Optional[AsyncSession] = None,
) -> bool:
    """用一份全新的 Cookie 字符串整体替换数据库中账号的 Cookie

    仅用于「整串替换」语义的场景（密码登录、扫码登录、浏览器全量续期等产生的一整套新 Cookie）。
    从响应 Set-Cookie 等途径获得部分新字段时，必须改用 merge_and_save_account_cookies /
    apply_cookie_updates_to_account 做字段级合并，不要先在内存里合并再整体覆盖。

    替换同样在数据库行锁保护下进行，避免与并发的字段级合并互相覆盖。

    Args:
        account_id: 账号ID（account_id字段）
        new_cookies_str: 新的完整Cookie字符串
        owner_id: 所属用户ID，传入后优先按 owner_id + account_id 精确命中
        session: 可选的数据库会话，为None时自动创建
        
    Returns:
        是否更新成功
    """
    async def _overwrite(db_session: AsyncSession) -> bool:
        account = await _lock_account_for_update(db_session, account_id, owner_id=owner_id)
        if not account:
            logger.warning(f"【{account_id}】数据库中未找到账号，无法更新Cookie")
            return False
        account.cookie = new_cookies_str
        account.metadata_json = clear_cookie_refresh_snapshot(account.metadata_json)
        db_session.add(account)
        await db_session.commit()
        return True

    try:
        if session:
            updated = await _overwrite(session)
        else:
            from common.db.session import async_session_maker
            async with async_session_maker() as db_session:
                updated = await _overwrite(db_session)

        if not updated:
            return False
        logger.info(f"【{account_id}】令牌过期后已更新Cookie到数据库")
        return True
    except Exception as e:
        logger.error(f"【{account_id}】更新Cookie到数据库失败: {e}")
        return False


def handle_token_expired_response(
    response: aiohttp.ClientResponse,
    old_cookies_str: str,
) -> Tuple[bool, str]:
    """处理令牌过期的响应：提取新Cookie并合并

    Args:
        response: HTTP响应对象
        old_cookies_str: 原始Cookie字符串

    Returns:
        (是否有新Cookie, 合并后的新Cookie字符串)
    """
    new_cookies = extract_cookies_from_response(response)
    if not new_cookies:
        logger.warning("令牌过期但响应中没有Set-Cookie，无法刷新")
        return False, old_cookies_str
    
    merged_str = merge_cookies(old_cookies_str, new_cookies)
    logger.info(f"令牌过期，已从Set-Cookie合并 {len(new_cookies)} 个Cookie字段")
    return True, merged_str


# ==================== Session过期账号冷却 ====================

# Session过期后，该账号所有定时任务冷却5分钟，避免重复请求已过期的Session
_session_expired_cooldown: Dict[str, float] = {}
_SESSION_EXPIRED_COOLDOWN_SECONDS = 300  # 5分钟冷却


def mark_account_session_expired(account_id: str) -> None:
    """标记账号Session已过期，进入冷却期
    
    Args:
        account_id: 账号ID
    """
    import time
    _session_expired_cooldown[account_id] = time.time()
    logger.warning(
        f"【{account_id}】Session过期，账号进入 "
        f"{_SESSION_EXPIRED_COOLDOWN_SECONDS // 60} 分钟冷却期"
    )


def is_account_session_cooled(account_id: str) -> bool:
    """检查账号是否处于Session过期冷却期内
    
    Args:
        account_id: 账号ID
        
    Returns:
        True表示仍在冷却期内，应跳过该账号
    """
    import time
    expired_time = _session_expired_cooldown.get(account_id, 0)
    if expired_time <= 0:
        return False
    
    elapsed = time.time() - expired_time
    if elapsed < _SESSION_EXPIRED_COOLDOWN_SECONDS:
        remaining = _SESSION_EXPIRED_COOLDOWN_SECONDS - elapsed
        logger.info(
            f"【{account_id}】账号处于Session过期冷却期内"
            f"（还需等待 {remaining:.0f} 秒），跳过"
        )
        return True
    
    # 冷却期已过，清除记录
    _session_expired_cooldown.pop(account_id, None)
    return False


# ==================== Session过期后台密码登录 ====================

# 密码登录冷却记录：防止短时间内重复触发
_password_login_cooldown: Dict[str, float] = {}
_PASSWORD_LOGIN_COOLDOWN_SECONDS = 300  # 5分钟冷却

# 账密错误冷却记录：防止反复尝试错误密码
_password_error_cooldown: Dict[str, float] = {}
_PASSWORD_ERROR_COOLDOWN_SECONDS = 5 * 60 * 60  # 5小时冷却


def trigger_password_login_async(account_id: str) -> None:
    """触发后台异步密码登录（不阻塞当前任务）
    
    检测到Session过期时调用，通过HTTP调用websocket服务的密码登录API，
    不关心登录结果，不重试当前任务。
    
    Args:
        account_id: 账号ID
    """
    import time
    current_time = time.time()
    
    # 检查密码登录冷却期
    last_login_time = _password_login_cooldown.get(account_id, 0)
    if last_login_time > 0 and (current_time - last_login_time) < _PASSWORD_LOGIN_COOLDOWN_SECONDS:
        remaining = _PASSWORD_LOGIN_COOLDOWN_SECONDS - (current_time - last_login_time)
        logger.warning(
            f"【{account_id}】Session过期触发密码登录，"
            f"但仍在冷却期内（还需等待 {remaining:.0f} 秒），跳过"
        )
        return
    
    # 检查账密错误冷却期
    error_time = _password_error_cooldown.get(account_id, 0)
    if error_time > 0 and (current_time - error_time) < _PASSWORD_ERROR_COOLDOWN_SECONDS:
        remaining_hours = (_PASSWORD_ERROR_COOLDOWN_SECONDS - (current_time - error_time)) / 3600
        logger.warning(
            f"【{account_id}】Session过期触发密码登录，"
            f"但处于账密错误冷却期（还需等待 {remaining_hours:.1f} 小时），跳过"
        )
        return
    
    # 记录触发时间
    _password_login_cooldown[account_id] = current_time
    
    logger.info(f"【{account_id}】Session过期，已触发后台异步密码登录（通过WebSocket服务API）")
    
    # 新起一个线程在后台调用WebSocket服务的密码登录API
    thread = threading.Thread(
        target=_do_password_login_via_api,
        args=(account_id,),
        name=f"password_login_{account_id}",
        daemon=True
    )
    thread.start()


def _do_password_login_via_api(account_id: str) -> None:
    """通过HTTP调用WebSocket服务的密码登录API（在独立线程中运行）
    
    流程：
    1. 调用 websocket 服务的 /internal/accounts/{account_id}/password-login-refresh 接口
    2. 该接口会执行密码登录并更新Cookie到数据库
    
    Args:
        account_id: 账号ID
    """
    import time
    import requests
    
    try:
        logger.info(f"【{account_id}】[后台密码登录] 开始通过API调用WebSocket服务...")
        
        # 获取WebSocket服务地址
        from common.core.config import get_settings
        settings = get_settings()
        websocket_url = settings.websocket_service_url
        
        # 调用密码登录刷新API
        api_url = f"{websocket_url}/internal/accounts/{account_id}/password-login-refresh"

        if not is_internal_api_url(api_url, (websocket_url,)):
            logger.error(f"【{account_id}】[后台密码登录] WebSocket服务地址不合法")
            return
        
        try:
            response = requests.post(
                api_url,
                json={"trigger_reason": "Session过期"},
                headers=build_internal_auth_headers(settings.internal_api_token),
                timeout=10  # API立即返回，无需长时间等待
            )
            
            result = response.json()
            
            if result.get('success'):
                logger.info(f"【{account_id}】[后台密码登录] 任务已提交: {result.get('message')}")
            else:
                error_msg = result.get('message', '未知错误')
                logger.warning(f"【{account_id}】[后台密码登录] API调用失败: {error_msg}")
                    
        except requests.exceptions.Timeout:
            logger.error(f"【{account_id}】[后台密码登录] API调用超时")
        except requests.exceptions.ConnectionError:
            logger.error(f"【{account_id}】[后台密码登录] 无法连接到WebSocket服务: {websocket_url}")
        except Exception as req_e:
            logger.error(f"【{account_id}】[后台密码登录] API请求异常: {req_e}")
    
    except Exception as e:
        error_msg = str(e)
        logger.error(f"【{account_id}】[后台密码登录] 执行异常: {error_msg}")
        import traceback
        logger.error(f"【{account_id}】[后台密码登录] 详细堆栈:\n{traceback.format_exc()}")
