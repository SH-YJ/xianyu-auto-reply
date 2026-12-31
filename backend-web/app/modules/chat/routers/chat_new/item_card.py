"""
在线聊天(新) - 发送商品卡片 API 路由

功能：
1. 仅传入商品ID时，优先从本地商品库读取标题/价格/主图
2. 本地缺少字段时，先查详情缓存，再限流后兜底调用闲鱼商品详情接口补齐
3. 通过 IM 协议发送商品卡片消息给买家

与 chat_new.py 共用同一 prefix="/chat-new"，按功能拆分为独立 router 以控制单文件体积。
"""
from __future__ import annotations

import json
import re
from typing import Any
from urllib.parse import quote

from fastapi import APIRouter, Depends
from loguru import logger
from pydantic import BaseModel, Field
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.deps import get_db_session, require_permission
from app.modules.chat.routers.chat_new._shared import (
    _get_owned_chat_account,
    account_not_connected_response,
)
from app.modules.chat.services.chat_new import get_im_session_manager
from app.modules.chat.services.chat_new.im_client import (
    _ITEM_ID_MAX_LENGTH,
    ImSendRejected,
    normalize_item_card_image_url,
    normalize_item_card_price,
)
from common.db.redis_client import get_redis_client
from common.models import User, XYAccount, XYCatalogItem
from common.schemas.common import ApiResponse
from common.services.integrations.xianyu_mtop import redact_proxy_url
from common.services.publish.xianyu_detail_client import XianyuItemDetailClient
from common.services.system.redis_rate_limit_service import check_sliding_window_limit
from common.utils.xianyu.group_buy_ticket import extract_item_image_url
from common.utils.xianyu.xianyu_official_accounts import ensure_xianyu_message_recipient

router = APIRouter(prefix="/chat-new")

# 标识格式：会话/用户 ID 与商品 ID（商品 ID 长度与 xy_catalog_items.item_id 保持一致）
_CHAT_ID_RE = re.compile(r"^[A-Za-z0-9_.:@-]{1,128}$")
_ITEM_ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,64}$")
_CONTROL_CHARS_RE = re.compile(r"[\x00-\x1f\x7f]")
# 内部 LWP 路由路径不作为日志明文暴露
_LWP_PATH_RE = re.compile(r"/r/[A-Za-z0-9_]+(?:/[A-Za-z0-9_]+)*")

_CHAT_ID_MAX_LENGTH = 128
_TO_USER_ID_MAX_LENGTH = 80

# 商品详情兜底接口限流（按 用户+账号 维度滑动窗口）
_DETAIL_RATE_LIMIT_NAMESPACE = "chat-new:send-item-card:detail"
_DETAIL_RATE_LIMIT_WINDOW_SECONDS = 60
_DETAIL_RATE_LIMIT_MAX_REQUESTS = 10
# 商品详情短缓存（Redis）
_DETAIL_CACHE_KEY_PREFIX = "chat-new:item-detail:"
_DETAIL_CACHE_TTL_SECONDS = 300

# 详情图列表元素可能使用的图片地址字段
_IMAGE_URL_KEYS = ("url", "picUrl", "imageUrl", "pic_url", "image_url")
# 详情价格可能使用的字段（兼容一口价/区间价/原价）
_PRICE_KEYS = ("soldPrice", "price", "reservePrice")
# 详情主图列表字段
_IMAGE_LIST_KEYS = ("imageInfos", "picList", "images")
# 详情主图单字符串字段
_SINGLE_IMAGE_KEYS = ("picUrl", "imageUrl", "image_url", "url")


class SendItemCardRequest(BaseModel):
    """发送商品卡片请求体"""

    cid: str = Field(..., min_length=1, max_length=_CHAT_ID_MAX_LENGTH)
    toUserId: str = Field(..., min_length=1, max_length=_TO_USER_ID_MAX_LENGTH)
    itemId: str = Field(..., min_length=1, max_length=_ITEM_ID_MAX_LENGTH)


def _safe_log_value(value: Any, max_len: int = 100) -> str:
    """日志里的用户输入：去除控制字符/换行并截断"""
    text = "" if value is None else str(value)
    text = _CONTROL_CHARS_RE.sub("", text)
    return text[:max_len]


def _safe_log_text(text: Any, cookie: str, max_len: int = 500) -> str:
    """日志脱敏：代理凭据、Cookie 及编码形式、控制字符与内部 LWP 路径，并截断"""
    safe = redact_proxy_url(str(text or ""))
    cookie_text = str(cookie or "")
    candidates: set[str] = set()
    if cookie_text.strip():
        candidates.add(cookie_text.strip())
        for segment in cookie_text.split(";"):
            part = segment.strip()
            if not part:
                continue
            candidates.add(part)
            if "=" in part:
                value = part.split("=", 1)[1].strip()
                if value:
                    candidates.add(value)
                    candidates.add(quote(value, safe=""))
    # 长候选优先替换，避免片段替换后破坏完整 Cookie 匹配
    for candidate in sorted(
        (item for item in candidates if len(item) >= 3), key=len, reverse=True
    ):
        safe = safe.replace(candidate, "***")
    safe = _LWP_PATH_RE.sub("/r/***", safe)
    safe = _CONTROL_CHARS_RE.sub("", safe)
    return safe[:max_len]


def _redact_cookie(text: str, cookie: str) -> str:
    """兼容旧调用：统一转调 _safe_log_text 做脱敏与截断"""
    return _safe_log_text(text, cookie)


def _normalize_price_or_empty(value: Any) -> str:
    """规范化价格，非法或空值返回空串（交由后续兜底补齐/校验）"""
    try:
        return normalize_item_card_price(value)
    except ValueError:
        return ""


def _normalize_image_or_empty(value: Any) -> str:
    """规范化主图地址，非法或空值返回空串（交由后续兜底补齐/校验）"""
    try:
        return normalize_item_card_image_url(value)
    except ValueError:
        return ""


def _extract_detail_title(detail: dict) -> str:
    """从商品详情中提取标题（itemDO.title 优先，缺失时回退顶层 title）"""
    item_do = detail.get("itemDO")
    if isinstance(item_do, dict):
        title = str(item_do.get("title") or "").strip()
        if title:
            return title
    return str(detail.get("title") or "").strip()


def _extract_detail_price(detail: dict) -> str:
    """从商品详情中提取价格（兼容 soldPrice / price / reservePrice，跳过非法类型）"""
    item_do = detail.get("itemDO")
    sources = [item_do, detail]
    for source in sources:
        if not isinstance(source, dict):
            continue
        for key in _PRICE_KEYS:
            value = source.get(key)
            if value is None or isinstance(value, bool):
                continue
            if not isinstance(value, (str, int, float)):
                continue
            text = str(value).strip()
            if text:
                return text
    return ""


def _extract_detail_image(detail: dict) -> str:
    """从商品详情中提取首个合法主图地址（兼容列表字段与单字符串字段）"""
    item_do = detail.get("itemDO")
    candidates: list[Any] = []
    for source in [item_do, detail]:
        if not isinstance(source, dict):
            continue
        for list_key in _IMAGE_LIST_KEYS:
            entries = source.get(list_key)
            if not isinstance(entries, list):
                continue
            for entry in entries:
                if isinstance(entry, str):
                    candidates.append(entry)
                elif isinstance(entry, dict):
                    for url_key in _IMAGE_URL_KEYS:
                        value = entry.get(url_key)
                        if value is not None:
                            candidates.append(value)
        for single_key in _SINGLE_IMAGE_KEYS:
            value = source.get(single_key)
            if value is not None:
                candidates.append(value)
    # 跳过不合法地址，取第一个可通过校验的图片 URL
    for candidate in candidates:
        try:
            return normalize_item_card_image_url(candidate)
        except ValueError:
            continue
    return ""


async def _get_detail_cache(item_id: str) -> dict[str, Any]:
    """读取商品详情短缓存；Redis 不可用时忽略并返回空字典"""
    try:
        redis_client = await get_redis_client()
        raw = await redis_client.get(f"{_DETAIL_CACHE_KEY_PREFIX}{item_id}")
    except Exception as e:
        logger.warning(
            f"【item-detail-cache】读取商品详情缓存失败: {_safe_log_text(str(e), '')}"
        )
        return {}
    if not raw:
        return {}
    if isinstance(raw, bytes):
        try:
            raw = raw.decode("utf-8")
        except Exception:
            return {}
    try:
        data = json.loads(raw) if isinstance(raw, str) else raw
    except (json.JSONDecodeError, TypeError):
        return {}
    if not isinstance(data, dict):
        return {}
    return {
        "title": data.get("title"),
        "price": data.get("price"),
        "image_url": data.get("image_url"),
    }


async def _set_detail_cache(item_id: str, data: dict[str, Any]) -> None:
    """写入商品详情短缓存；Redis 不可用时忽略，不影响正常发送"""
    if not any(data.get(key) for key in ("title", "price", "image_url")):
        return
    payload = {
        "title": data.get("title") or "",
        "price": data.get("price") or "",
        "image_url": data.get("image_url") or "",
    }
    try:
        redis_client = await get_redis_client()
        await redis_client.set(
            f"{_DETAIL_CACHE_KEY_PREFIX}{item_id}",
            json.dumps(payload, ensure_ascii=False),
            ex=_DETAIL_CACHE_TTL_SECONDS,
        )
    except Exception as e:
        logger.warning(
            f"【item-detail-cache】写入商品详情缓存失败: {_safe_log_text(str(e), '')}"
        )


async def _resolve_item_card_info(
    db: AsyncSession, account: XYAccount, item_id: str, user_id: int
) -> tuple[str, str, str, str | None]:
    """解析商品卡片展示信息

    Returns:
        (title, price, image_url, error_message)
        error_message 非空表示查询过程失败，应直接返回给前端；
        为 None 时字段仍可能缺失，由调用方统一校验提示。
    """
    title, price, image_url = "", "", ""
    db_failed = False

    try:
        # 历史数据可能同一账号+商品存在多条记录，按 id 倒序取字段最完整的一条
        rows = (
            await db.execute(
                select(XYCatalogItem)
                .where(
                    XYCatalogItem.account_pk == account.id,
                    XYCatalogItem.item_id == item_id,
                )
                .order_by(XYCatalogItem.id.desc())
            )
        ).scalars().all()
    except Exception as e:
        db_failed = True
        logger.warning(
            f"【{_safe_log_value(account.account_id)}】查询本地商品信息失败: "
            f"{_safe_log_text(str(e), account.cookie)}"
        )
        rows = []

    best_score = -1
    for row in rows:
        candidate_title = str(row.title or "").strip()
        candidate_price = _normalize_price_or_empty(row.price)
        candidate_image = _normalize_image_or_empty(
            extract_item_image_url(row.metadata_json)
        )
        score = sum(
            1
            for value in (candidate_title, candidate_price, candidate_image)
            if value
        )
        # 查询结果已按 id 倒序，只有严格更完整才替换，并列时保留 id 最大（最新）记录
        if score > best_score:
            best_score = score
            title, price, image_url = candidate_title, candidate_price, candidate_image

    # 本地字段齐全时无需调用平台接口
    if title and price and image_url:
        return title, price, image_url, None

    if not (account.cookie or "").strip():
        if db_failed:
            return "", "", "", "查询本地商品信息失败，请稍后重试"
        return "", "", "", "账号Cookie为空，无法查询商品信息，请重新登录后再试"

    # 详情缓存命中先用缓存补齐缺失字段，补齐后不再触发限流与平台调用
    cache_data = await _get_detail_cache(item_id)
    if cache_data:
        cache_title = str(cache_data.get("title") or "").strip()
        cache_price = _normalize_price_or_empty(cache_data.get("price"))
        cache_image = _normalize_image_or_empty(cache_data.get("image_url"))
        if not title:
            title = cache_title
        if not price:
            price = cache_price
        if not image_url:
            image_url = cache_image
        if title and price and image_url:
            return title, price, image_url, None

    # 确实需要调用详情接口时才限流；Redis 不可用时 fail-closed
    try:
        rate_limit = await check_sliding_window_limit(
            _DETAIL_RATE_LIMIT_NAMESPACE,
            f"{user_id}:{account.account_id}",
            window_seconds=_DETAIL_RATE_LIMIT_WINDOW_SECONDS,
            max_requests=_DETAIL_RATE_LIMIT_MAX_REQUESTS,
        )
    except Exception as e:
        logger.warning(
            f"【{_safe_log_value(account.account_id)}】商品详情限流检查失败，拒绝请求: "
            f"{_safe_log_text(str(e), account.cookie)}"
        )
        return "", "", "", "服务暂时不可用，请稍后再试"
    if not getattr(rate_limit, "allowed", False):
        logger.warning(
            f"【{_safe_log_value(account.account_id)}】商品详情查询请求过于频繁，拒绝请求"
        )
        return "", "", "", "请求过于频繁，请稍后再试"

    detail_client = XianyuItemDetailClient(
        account.account_id, account.cookie, owner_id=account.owner_id
    )
    try:
        result = await detail_client.get_detail(item_id)
    except Exception as e:
        logger.warning(
            f"【{_safe_log_value(account.account_id)}】查询商品详情异常: "
            f"{_safe_log_text(f'{type(e).__name__}: {e}', account.cookie)}"
        )
        return "", "", "", "查询商品信息失败，请稍后重试"

    if not isinstance(result, dict) or not result.get("success"):
        error_text = result.get("error", "") if isinstance(result, dict) else ""
        logger.warning(
            f"【{_safe_log_value(account.account_id)}】查询商品详情失败: "
            f"{_safe_log_text(str(error_text), account.cookie)}"
        )
        if isinstance(result, dict) and result.get("account_invalid"):
            return "", "", "", "账号状态异常，请重新登录后再试"
        if isinstance(result, dict) and result.get("item_invalid"):
            return "", "", "", "商品不存在或已下架"
        return "", "", "", "查询商品信息失败，请稍后重试"

    detail = result.get("detail")
    if not isinstance(detail, dict):
        detail = {}
    detail_title = _extract_detail_title(detail)
    detail_price = _normalize_price_or_empty(_extract_detail_price(detail))
    detail_image = _extract_detail_image(detail)

    # 详情成功且至少提取到字段才写入短缓存
    if detail_title or detail_price or detail_image:
        await _set_detail_cache(
            item_id,
            {"title": detail_title, "price": detail_price, "image_url": detail_image},
        )

    # 缺的字段才用详情补齐，本地已有字段优先保留
    if not title:
        title = detail_title
    if not price:
        price = detail_price
    if not image_url:
        image_url = detail_image
    return title, price, image_url, None


@router.post("/send-item-card/{account_id}")
async def send_item_card(
    account_id: str,
    req: SendItemCardRequest,
    current_user: User = Depends(require_permission("online-chat-new", op="auto")),
    db: AsyncSession = Depends(get_db_session),
):
    """
    发送商品卡片消息

    Args:
        account_id: 账号ID
        req: 包含 cid（会话ID）、toUserId（对方用户ID）、itemId（商品ID）
    """
    # 1. 校验归属
    account = await _get_owned_chat_account(account_id, current_user, db)
    if not account:
        logger.warning(
            f"【{_safe_log_value(account_id)}】发送商品卡片失败: 账号不存在或无权操作 "
            f"user_id={_safe_log_value(current_user.id)}"
        )
        return ApiResponse(success=False, message="账号不存在或无权操作")

    # 2. 校验连接状态
    manager = get_im_session_manager()
    client = manager.clients.get(account_id)
    if not client or not client.is_connected:
        return account_not_connected_response()

    # 3. 参数校验（先做格式与官方机器人校验，再查库/调用详情接口）
    cid = (req.cid or "").strip()
    to_user_id = (req.toUserId or "").strip()
    item_id = (req.itemId or "").strip()
    if not cid:
        logger.warning(f"【{_safe_log_value(account_id)}】发送商品卡片参数无效: 会话ID不能为空")
        return ApiResponse(success=False, message="会话ID不能为空")
    if not to_user_id:
        logger.warning(f"【{_safe_log_value(account_id)}】发送商品卡片参数无效: 接收方用户ID不能为空")
        return ApiResponse(success=False, message="接收方用户ID不能为空")
    if not item_id:
        logger.warning(f"【{_safe_log_value(account_id)}】发送商品卡片参数无效: 商品ID不能为空")
        return ApiResponse(success=False, message="商品ID不能为空")
    if len(cid) > _CHAT_ID_MAX_LENGTH or not _CHAT_ID_RE.fullmatch(cid):
        logger.warning(
            f"【{_safe_log_value(account_id)}】发送商品卡片参数无效: "
            f"cid={_safe_log_value(cid)}"
        )
        return ApiResponse(success=False, message="会话ID格式无效")
    if (
        len(to_user_id) > _TO_USER_ID_MAX_LENGTH
        or not _CHAT_ID_RE.fullmatch(to_user_id)
    ):
        logger.warning(
            f"【{_safe_log_value(account_id)}】发送商品卡片参数无效: "
            f"to_user_id={_safe_log_value(to_user_id)}"
        )
        return ApiResponse(success=False, message="接收方用户ID格式无效")
    if len(item_id) > _ITEM_ID_MAX_LENGTH or not _ITEM_ID_RE.fullmatch(item_id):
        logger.warning(
            f"【{_safe_log_value(account_id)}】发送商品卡片参数无效: "
            f"item_id={_safe_log_value(item_id)}"
        )
        return ApiResponse(success=False, message="商品ID格式无效")

    # 在查库/调用平台接口前拒绝官方机器人
    try:
        ensure_xianyu_message_recipient(to_user_id)
    except ValueError as exc:
        logger.warning(
            f"【{_safe_log_value(account_id)}】发送商品卡片被拒绝 "
            f"to_user_id={_safe_log_value(to_user_id)}: "
            f"{_safe_log_text(str(exc), account.cookie)}"
        )
        return ApiResponse(success=False, code=40001, message=str(exc))

    # 4. 解析商品展示信息（本地商品库优先，缺失字段用缓存/商品详情补齐）
    title, price, image_url, error_message = await _resolve_item_card_info(
        db, account, item_id, current_user.id
    )
    if error_message:
        return ApiResponse(success=False, message=error_message)

    if not (title and image_url and price):
        missing = []
        if not title:
            missing.append("标题")
        if not image_url:
            missing.append("主图")
        if not price:
            missing.append("价格")
        logger.warning(
            f"【{_safe_log_value(account_id)}】商品 {_safe_log_value(item_id)} "
            f"缺少字段: {'/'.join(missing)}"
        )
        return ApiResponse(
            success=False, message="缺少商品标题/主图/价格，无法发送商品卡片"
        )

    # 5. 发送商品卡片消息
    try:
        send_result = await client.send_item_card_message(
            cid=cid,
            to_user_id=to_user_id,
            item_id=item_id,
            title=title,
            image_url=image_url,
            price=price,
        )
    except (ValueError, ImSendRejected) as e:
        # IM 安全拦截等业务错误会抛出明文原因，直接透传给前端展示
        logger.warning(
            f"【{_safe_log_value(account_id)}】发送商品卡片失败: "
            f"{_safe_log_text(str(e), account.cookie)}"
        )
        return ApiResponse(success=False, message=f"发送失败：{e}")
    except Exception as e:
        # 超时/LWP 路径/响应片段等内部错误不透传给前端
        logger.warning(
            f"【{_safe_log_value(account_id)}】发送商品卡片异常: "
            f"{_safe_log_text(str(e), account.cookie)}"
        )
        return ApiResponse(success=False, message="发送失败，请稍后重试")

    logger.info(
        f"【{_safe_log_value(account_id)}】发送商品卡片到 "
        f"{_safe_log_value(to_user_id)}: itemId={_safe_log_value(item_id)}, "
        f"title={_safe_log_value(title)}"
    )
    return ApiResponse(
        success=True,
        message="发送成功",
        data={
            "messageId": send_result.get("messageId", ""),
            "item": {
                "itemId": item_id,
                "title": title,
                "imageUrl": image_url,
                "price": price,
            },
        },
    )
