"""
在线聊天(新) API路由

功能：
1. 获取当前用户的账号列表（供前端选择）
2. 连接/断开指定账号的IM
3. 获取会话列表
4. 获取聊天记录
5. 获取已连接账号列表
6. WebSocket接口，实时推送IM消息给前端

与自动回复WebSocket隔离，使用独立的token和device_id
"""
from __future__ import annotations

import asyncio
import base64
import json
import time
from datetime import timedelta
from urllib.parse import unquote

from fastapi import APIRouter, Depends
from loguru import logger
from pydantic import BaseModel

from app.api.deps import get_db_session, require_permission
from app.modules.accounts.services.account import AccountService
from app.modules.chat.services.chat_new import get_im_session_manager
from app.modules.chat.services.chat_new.push_message_parser import is_system_message, strip_html_tags
from app.modules.chat.services.chat_new.avatar_service import (
    avatar_cache_key,
    get_owner_user_info,
    get_user_info,
    AVATAR_CACHE_TTL,
)
from app.modules.chat.services.blacklist import BlacklistService
from app.modules.chat.services.chat_new.official_blacklist_service import official_blacklist_request
from app.modules.items.services.xianyu_item_edit import fetch_item_platform_status
from common.services.items.auto_relist_utils import naive_beijing
from common.services.items.item_service import update_item_shelf_status
from common.services.integrations.xianyu_mtop import get_system_proxy, mtop_call
from common.db.redis_client import get_redis_client
from common.models import User, XYAccount, XYCatalogItem, XYOrder
from common.schemas.common import ApiResponse
from common.utils.crypto.auth_scope import is_admin_user
from common.utils.temporal.time_utils import get_beijing_now_naive
from common.utils.xianyu.xianyu_utils import trans_cookies
from common.utils.xianyu.xianyu_message_parser import (
    load_content_json,
    interpret_content,
    parse_dx_card,
)
from sqlalchemy import func, or_, select
from sqlalchemy.ext.asyncio import AsyncSession


# 无效昵称黑名单（系统生成的非真实用户昵称 / 系统消息摘要）
_INVALID_NICK_SET = {
    "交易消息", "系统消息", "卡片消息",
    "我完成了评价", "对方完成了评价", "快给ta一个评价吧～",
    "卖家已发货", "买家已付款", "买家已确认收货", "等待您发货",
    "超时未付款，系统关闭了订单",
}

# 系统通知文案关键词：平台会把这类消息文案当作 reminderTitle/昵称返回
_SYSTEM_NICK_KEYWORDS = (
    "我已付款", "我已拍下", "买家已拍下", "买家已付款", "我已交货", "已交货",
    "请添加", "请验收", "请确认", "确认收货", "交易成功", "等待买家", "等待卖家",
    "待付款", "待发货", "已发货", "自提信息", "评价",
)



router = APIRouter(prefix="/chat-new")

from ._shared import (
    _get_owned_chat_account,
    _is_valid_nick,
    account_not_connected_response,
    im_flow_control_response,
)

async def _attach_item_images(
    db: AsyncSession, account_id: str, conversations: list[dict]
) -> None:
    """为会话补充咨询商品的首图、价格与在售状态（从本地商品库读取，避免额外调用平台接口）"""
    item_ids = {c.get("itemId") for c in conversations if c.get("itemId")}
    item_titles = {c.get("itemTitle") for c in conversations if c.get("itemTitle")}
    conditions = []
    if item_ids:
        conditions.append(XYCatalogItem.item_id.in_(list(item_ids)))
    if item_titles:
        # 部分会话 extension 只有标题没有商品ID，按标题兜底匹配
        conditions.append(XYCatalogItem.title.in_(list(item_titles)))
    if not conditions:
        return
    try:
        account = (await db.execute(
            select(XYAccount).where(XYAccount.account_id == account_id)
        )).scalar_one_or_none()
        if not account:
            return
        rows = (await db.execute(
            select(
                XYCatalogItem.item_id,
                XYCatalogItem.title,
                XYCatalogItem.price,
                XYCatalogItem.metadata_json,
                XYCatalogItem.item_status,
            ).where(
                XYCatalogItem.account_pk == account.id,
                or_(*conditions),
            )
        )).all()
    except Exception as e:
        logger.warning(f"【{account_id}】查询商品首图失败: {e}")
        return

    image_by_id: dict[str, str] = {}
    image_by_title: dict[str, str] = {}
    price_by_id: dict[str, str] = {}
    price_by_title: dict[str, str] = {}
    status_by_id: dict[str, str] = {}
    catalog_ids: set[str] = set()
    for item_id, title, price, metadata, item_status in rows:
        catalog_ids.add(item_id)
        # 本地在售状态只按商品ID对应，不按标题兜底，避免同名商品串状态
        status_by_id[item_id] = item_status or "on_sale"
        detail = metadata.get("detail") or {} if isinstance(metadata, dict) else {}
        if isinstance(detail, str):
            try:
                detail = json.loads(detail)
            except (json.JSONDecodeError, TypeError):
                detail = {}
        image = ""
        if isinstance(detail, dict):
            image = str(detail.get("image_url") or "")
            pic_info = detail.get("pic_info")
            if not image and isinstance(pic_info, dict):
                # 个人版商品图在 pic_info.picUrl，兼容其他常见字段名
                for key in ("picUrl", "url", "imageUrl", "pic_url"):
                    if pic_info.get(key):
                        image = str(pic_info[key])
                        break
        # 阿里 CDN 图片统一走 https，避免页面为 https 时被浏览器拦截
        if image.startswith("http://") and "alicdn.com" in image:
            image = "https://" + image[len("http://"):]
        if image:
            if item_id:
                image_by_id[item_id] = image
            if title:
                image_by_title[title] = image
        # 价格单独收集：即使没有图片也要展示
        if price:
            if item_id:
                price_by_id[item_id] = str(price)
            if title:
                price_by_title[title] = str(price)

    for conv in conversations:
        conv["itemImage"] = (
            image_by_id.get(conv.get("itemId") or "")
            or image_by_title.get(conv.get("itemTitle") or "")
            or ""
        )
        conv["itemPrice"] = (
            price_by_id.get(conv.get("itemId") or "")
            or price_by_title.get(conv.get("itemTitle") or "")
            or ""
        )
        # 买家/卖家角色判定：会话商品ID能匹配到本账号商品库（在售+已售出都在）→ 卖家会话；
        # 有商品ID但匹配不到 → 咨询的是别人的商品 → 买家会话。
        # 商品库为空（账号未同步商品）时无法判定，保持默认卖家，避免误跳过订单数据加载。
        item_id = conv.get("itemId") or ""
        if item_id and catalog_ids:
            conv["role"] = "seller" if item_id in catalog_ids else "buyer"
        else:
            conv["role"] = "seller"
        # 已下架（含已售出）时，聊天头部商品卡展示「上架」按钮
        conv["relistable"] = status_by_id.get(item_id) == "off_shelf"


@router.get("/conversations/{account_id}")
async def get_conversations(
    account_id: str,
    cursor: int = None,
    limit: int = 20,
    current_user: User = Depends(require_permission("online-chat-new", op="auto")),
    db: AsyncSession = Depends(get_db_session),
):
    """
    获取指定账号的会话列表

    Args:
        account_id: 账号ID
        cursor: 分页游标（首页不传，翻页传nextCursor）
        limit: 每页数量，默认20
    """
    try:
        if not await _get_owned_chat_account(account_id, current_user, db):
            return ApiResponse(success=False, message="账号不存在或无权操作")
        manager = get_im_session_manager()
        client = manager.clients.get(account_id)
        if not client or not client.is_connected:
            return account_not_connected_response()

        body = await client.get_conversations(
            start_timestamp=cursor, limit=limit
        )

        # 检测IM错误响应（流控或其他服务端错误）
        if isinstance(body, dict) and "reason" in body:
            reason = body.get("reason", "")
            err_code = body.get("code", "")
            logger.warning(
                f"【{account_id}】IM会话列表返回错误, "
                f"code={err_code}, reason={reason}"
            )
            # 流控错误：专用业务码 40092，前端据此进入冷却避免自动加载反复触发
            if err_code == "400600001":
                return im_flow_control_response()
            return ApiResponse(success=False, message=f"IM服务异常: {reason or err_code}")

        # 解析会话列表
        conversations = []
        # 对方用户ID依赖 myid 判断，IM 未取到 unb 时用数据库中的 unb 兜底，
        # 否则会把「自己」当成对方，导致头像/昵称显示成自己
        myid = client.myid
        if not myid:
            account_row = (await db.execute(
                select(XYAccount).where(XYAccount.account_id == account_id)
            )).scalar_one_or_none()
            myid = (account_row.unb if account_row else "") or ""

        user_convs = body.get("userConvs", [])
        for item in user_convs:
            # 实际会话数据嵌套在 singleChatUserConversation 中
            conv = item.get("singleChatUserConversation", item) if isinstance(item, dict) else item
            conv_info = _parse_conversation(conv, myid)
            if conv_info:
                conversations.append(conv_info)
        sort_bound = _platform_sort_bound(user_convs)
        _sort_by_last_message(conversations)

        # 从 Redis 批量读取所有会话的缓存，按优先级确定昵称并回写更优数据
        try:
            redis_client = await get_redis_client()
            read_pipe = redis_client.pipeline()
            for c in conversations:
                read_pipe.get(avatar_cache_key(account_id, c["cid"]))
            results = await read_pipe.execute()

            write_pipe = redis_client.pipeline()
            need_write = False

            for c, cached_raw in zip(conversations, results):
                # 解析缓存数据
                cached_data = {}
                if cached_raw:
                    try:
                        parsed = json.loads(cached_raw) if isinstance(cached_raw, str) else cached_raw
                        if isinstance(parsed, str):
                            cached_data = {"avatar": parsed, "nick": ""}
                        elif isinstance(parsed, dict):
                            cached_data = parsed
                    except (json.JSONDecodeError, TypeError):
                        cached_data = {}

                cached_nick = cached_data.get("nick", "")
                cached_avatar = cached_data.get("avatar", "")
                cached_user_id = str(cached_data.get("userId") or "")
                # 缓存里的用户ID与会话对方不一致时丢弃，避免显示成别人（包括自己）的头像和昵称
                if cached_user_id and cached_user_id != c.get("otherUserId"):
                    cached_nick = ""
                    cached_avatar = ""
                conv_nick = c.get("otherUserName", "")  # 从会话列表 reminderTitle 提取的

                # 昵称优先级：会话列表有效昵称 > 缓存昵称
                if _is_valid_nick(conv_nick):
                    # 会话列表有有效昵称
                    # 如果缓存无昵称或缓存昵称带***而会话列表不带，则更新缓存
                    if not cached_nick or ("***" in cached_nick and "***" not in conv_nick):
                        new_cache = {
                            "avatar": cached_avatar,
                            "nick": conv_nick,
                            "userId": c.get("otherUserId") or "",
                        }
                        write_pipe.set(
                            avatar_cache_key(account_id, c["cid"]),
                            json.dumps(new_cache, ensure_ascii=False),
                            ex=AVATAR_CACHE_TTL,
                        )
                        need_write = True
                else:
                    # 会话列表无有效昵称，使用缓存昵称
                    if cached_nick:
                        c["otherUserName"] = cached_nick

                # 头像：缓存有头像且会话没有时补填
                if cached_avatar and not c.get("otherUserAvatar"):
                    c["otherUserAvatar"] = cached_avatar

            if need_write:
                await write_pipe.execute()

        except Exception as e:
            logger.warning(f"【{account_id}】Redis批量处理用户信息失败: {e}")

        # 补充咨询商品的首图（读取本地商品库，不额外调用平台接口）
        await _attach_item_images(db, account_id, conversations)

        return ApiResponse(
            success=True,
            data={
                "conversations": conversations,
                "hasMore": body.get("hasMore", False),
                "nextCursor": body.get("nextCursor", None),
                "sortBound": sort_bound,
            },
        )

    except Exception as e:
        logger.error(f"【{account_id}】获取会话列表失败: {e}")
        return ApiResponse(success=False, message=f"获取会话列表失败: {str(e)}")


@router.get("/messages/{account_id}/{cid}")
async def get_messages(
    account_id: str,
    cid: str,
    cursor: int = None,
    limit: int = 20,
    current_user: User = Depends(require_permission("online-chat-new", op="auto")),
    db: AsyncSession = Depends(get_db_session),
):
    """
    获取指定会话的聊天记录

    Args:
        account_id: 账号ID
        cid: 会话ID
        cursor: 分页游标（首页不传，翻页传nextCursor）
        limit: 每页数量，默认20
    """
    try:
        if not await _get_owned_chat_account(account_id, current_user, db):
            return ApiResponse(success=False, message="账号不存在或无权操作")
        manager = get_im_session_manager()
        client = manager.clients.get(account_id)
        if not client or not client.is_connected:
            return account_not_connected_response()

        body = await client.get_messages(
            cid=cid, start_timestamp=cursor, limit=limit
        )

        # IM 返回错误时不能伪装成成功的空分页，否则前端会把断线补偿边界
        # 当成已补齐并清除待补偿状态，导致真实消息永久漏拉。
        if isinstance(body, dict) and "reason" in body:
            # 流控同样走专用业务码，前端据此进入冷却
            if body.get("code") == "400600001":
                return im_flow_control_response()
            err_msg = body.get("developerMessage", body.get("reason", ""))
            logger.warning(f"【{account_id}】IM消息列表返回错误: {err_msg}，保留补偿边界等待重试")
            return ApiResponse(
                success=False,
                message=f"获取聊天记录失败，IM服务暂时不可用: {err_msg or '未知错误'}",
            )

        # 解析消息列表（IM返回倒序，需反转为正序：最旧在前，最新在后）
        messages = []
        models = body.get("userMessageModels", [])
        for model in models:
            msg_info = _parse_message(model, client.myid)
            if msg_info:
                messages.append(msg_info)
        messages.reverse()

        return ApiResponse(
            success=True,
            data={
                "messages": messages,
                "hasMore": body.get("hasMore", False)
                    if isinstance(body.get("hasMore"), bool)
                    else body.get("hasMore", 0) == 1,
                "nextCursor": body.get("nextCursor", None),
            },
        )

    except Exception as e:
        logger.error(f"【{account_id}】获取聊天记录失败: {e}")
        return ApiResponse(success=False, message=f"获取聊天记录失败: {str(e)}")


# ==================== 发送消息请求模型 ====================


class SendMessageRequest(BaseModel):
    """发送消息请求体"""
    cid: str
    toUserId: str
    text: str


class RecallMessageRequest(BaseModel):
    messageId: str
    messageTime: int


class AvatarQueryItem(BaseModel):
    """单条头像查询项"""
    userId: str
    cid: str


class AvatarQueryRequest(BaseModel):
    """批量查询头像请求体"""
    queries: list[AvatarQueryItem]


@router.post("/send-message/{account_id}")
async def send_message(
    account_id: str,
    req: SendMessageRequest,
    current_user: User = Depends(require_permission("online-chat-new", op="auto")),
    db: AsyncSession = Depends(get_db_session),
):
    """
    发送文本消息

    Args:
        account_id: 账号ID
        req: 包含 cid（会话ID）、toUserId（对方用户ID）、text（消息内容）
    """
    try:
        if not await _get_owned_chat_account(account_id, current_user, db):
            return ApiResponse(success=False, message="账号不存在或无权操作")
        manager = get_im_session_manager()
        client = manager.clients.get(account_id)
        if not client or not client.is_connected:
            return account_not_connected_response()

        if not req.text.strip():
            return ApiResponse(success=False, message="消息内容不能为空")

        send_result = await client.send_text_message(
            cid=req.cid,
            to_user_id=req.toUserId,
            text=req.text,
        )
        logger.info(
            f"【{account_id}】发送消息到 {req.toUserId}: {req.text[:50]}"
        )
        return ApiResponse(
            success=True,
            message="发送成功",
            data={"messageId": send_result.get("messageId", "")},
        )

    except Exception as e:
        # send_text_message 在被 IM 安全拦截等业务错误时会抛出明文原因，
        # 直接透传给前端展示（如"内容存在不当信息..."），便于用户调整后重发。
        logger.warning(f"【{account_id}】发送消息失败: {e}")
        return ApiResponse(success=False, message=f"发送失败：{str(e)}")


@router.post("/recall-message/{account_id}")
async def recall_message(
    account_id: str,
    req: RecallMessageRequest,
    current_user: User = Depends(require_permission("online-chat-new", op="auto")),
    db: AsyncSession = Depends(get_db_session),
):
    if not await _get_owned_chat_account(account_id, current_user, db):
        return ApiResponse(success=False, message="账号不存在或无权操作")
    client = get_im_session_manager().clients.get(account_id)
    if not client or not client.is_connected:
        return account_not_connected_response()
    if not req.messageId:
        return ApiResponse(success=False, message="缺少消息ID，无法撤回")
    message_time_ms = req.messageTime * 1000 if req.messageTime < 1_000_000_000_000 else req.messageTime
    elapsed_ms = int(time.time() * 1000) - message_time_ms
    if elapsed_ms < -10_000 or elapsed_ms > 120_000:
        return ApiResponse(success=False, message="消息发送超过两分钟，无法撤回")
    try:
        await client.recall_message(req.messageId)
        return ApiResponse(success=True, message="消息已撤回")
    except Exception as e:
        logger.error(f"【{account_id}】撤回消息失败: {e}")
        return ApiResponse(success=False, message=f"撤回失败: {e}")



@router.post("/unread/clean/{account_id}")
async def clean_all_unread(
    account_id: str,
    current_user: User = Depends(require_permission("online-chat-new", op="auto")),
    db: AsyncSession = Depends(get_db_session),
):
    """清除该账号在闲鱼的聊天未读数（对应闲鱼聊天界面「清除未读」）"""
    account = await _get_owned_chat_account(account_id, current_user, db)
    if not account or not account.cookie:
        return ApiResponse(success=False, message="账号不存在或Cookie为空")
    result = await mtop_call(
        account_id=account_id,
        cookies_str=account.cookie,
        api="mtop.taobao.idlemessage.pc.session.unread.clean",
        version="1.0",
        data={},
        owner_id=account.owner_id,
        extra_params={"spm_cnt": "a21ybx.im.0.0"},
    )
    if not result.get("success"):
        return ApiResponse(success=False, message=result.get("error") or "清除未读失败")
    return ApiResponse(success=True, message="已清除全部未读")



def _to_timestamp_ms(value) -> int:
    """把秒/毫秒时间戳（含数字字符串）统一成毫秒，无法识别时返回 0"""
    try:
        number = float(value)
    except (TypeError, ValueError):
        return 0
    if number <= 0:
        return 0
    return int(number * 1000) if number < 1_000_000_000_000 else int(number)


def _sort_by_last_message(conversations: list[dict]) -> None:
    """
    会话列表按最后一条消息的时间倒序（时间相同保持平台原有先后）

    平台按会话 modifyTime 返回，已读、清未读等操作都会刷新它，很久没有新消息的会话会被顶到前面；
    列表展示的却是最后一条消息的时间，顺序必须与展示的时间一致，否则旧消息会排在新消息上面。
    """
    conversations.sort(key=lambda c: (-c["lastMessageTime"], -c["modifyTime"]))


def _platform_sort_bound(raw_convs: list) -> int | None:
    """
    平台分页键（会话 modifyTime）在本页的最小值

    新消息必然刷新 modifyTime，所以本页之后所有会话的最后一条消息都不会晚于这个值，
    前端据此判断按消息时间重排后的列表头部是否还会被后续分页改动。
    平台返回顺序与 modifyTime 倒序对不上时无法确定边界，返回 None。
    """
    bound: int | None = None
    for item in raw_convs:
        conv = item.get("singleChatUserConversation", item) if isinstance(item, dict) else item
        modify_time = _to_timestamp_ms(conv.get("modifyTime")) if isinstance(conv, dict) else 0
        if not modify_time or (bound is not None and modify_time > bound):
            return None
        bound = modify_time
    return bound


def _parse_conversation(conv: dict, myid: str) -> dict | None:
    """
    解析单个会话数据

    数据结构参照 goofish-client 类型定义：
    userConvs[i] = {
        type: number,
        singleChatUserConversation: {
            singleChatConversation: { cid, pairFirst, pairSecond, extension },
            lastMessage: { message: { content, extension, ... } },
            modifyTime,
            redPoint,
        }
    }

    Args:
        conv: 原始会话数据（已解包 singleChatUserConversation）
        myid: 当前账号的用户ID

    Returns:
        格式化后的会话字典
    """
    try:
        # 获取单聊会话信息
        single_conv = conv.get("singleChatConversation", {})
        cid = single_conv.get("cid", "")
        if not cid:
            return None
        # 去掉 @goofish 后缀
        raw_cid = cid
        if "@goofish" in cid:
            cid = cid.split("@")[0]
        if not cid:
            return None

        # 通过 pairFirst/pairSecond 确定对方用户ID
        # 注意：pairFirst/pairSecond 可能带 @goofish 后缀，需先去掉再比较
        pair_first_raw = single_conv.get("pairFirst", "")
        pair_second_raw = single_conv.get("pairSecond", "")
        pair_first = pair_first_raw.split("@")[0] if "@" in pair_first_raw else pair_first_raw
        pair_second = pair_second_raw.split("@")[0] if "@" in pair_second_raw else pair_second_raw
        other_user_id = pair_second if pair_first == myid else pair_first

        # 过滤无效会话：otherUserId 为空或 "0" 的是系统/通知类会话，不返回给前端
        if not other_user_id or other_user_id == "0":
            return None

        # 从 extension 获取商品信息（可用作显示补充）
        ext = single_conv.get("extension", {})
        if isinstance(ext, str):
            try:
                ext = json.loads(ext)
            except (json.JSONDecodeError, TypeError):
                ext = {}
        item_title = ext.get("itemTitle", "") if isinstance(ext, dict) else ""
        # 会话对应的商品ID：客户订单按「会话 + 商品」精确匹配，避免同一买家其他商品的订单混入
        item_id = (
            str(ext.get("itemId") or ext.get("item_id") or "") if isinstance(ext, dict) else ""
        )

        # 最后一条消息
        last_msg_obj = conv.get("lastMessage", {})
        last_message = last_msg_obj.get("message", {}) if last_msg_obj else {}
        last_msg_summary = _extract_message_summary(last_message)
        # 用最后一条消息自身的发送时间，不能用会话的 modifyTime：
        # modifyTime 会因已读/清未读等操作刷新，导致很久以前的会话跳到列表顶部并显示成当前时间。
        modify_time_ms = _to_timestamp_ms(conv.get("modifyTime"))
        last_msg_time = (
            _to_timestamp_ms(last_message.get("createAt"))
            or _to_timestamp_ms(last_message.get("time"))
            or modify_time_ms
        )

        # 未读数（redPoint）
        unread_count = conv.get("redPoint", 0)

        # 从最后一条消息的 extension 中提取对方名称
        # reminderTitle 是最后一条消息的发送者名称，需要判断是否为对方
        last_ext = last_message.get("extension", {})
        if isinstance(last_ext, str):
            try:
                last_ext = json.loads(last_ext)
            except (json.JSONDecodeError, TypeError):
                last_ext = {}
        sender_user_id_raw = last_ext.get("senderUserId", "") if isinstance(last_ext, dict) else ""
        sender_user_id = str(sender_user_id_raw).split("@")[0] if "@" in str(sender_user_id_raw) else str(sender_user_id_raw)
        reminder_title = last_ext.get("reminderTitle", "") if isinstance(last_ext, dict) else ""
        # 只有当最后一条消息的发送者是对方时，reminderTitle 才是对方名称
        # 用 other_user_id 比较比 myid 更可靠（避免格式不一致）
        # 昵称必须是有效的（非空、非纯数字），否则视为未获取到
        if sender_user_id and sender_user_id == other_user_id and _is_valid_nick(reminder_title):
            other_user_name = reminder_title
        else:
            other_user_name = ""

        return {
            "cid": cid,
            "rawCid": raw_cid,
            "otherUserId": other_user_id,
            "otherUserName": other_user_name,
            "otherUserAvatar": "",
            "itemTitle": item_title,
            "itemId": item_id,
            "lastMessageSummary": last_msg_summary,
            "lastMessageTime": last_msg_time,
            "modifyTime": modify_time_ms,
            "unreadCount": unread_count,
        }
    except Exception as e:
        logger.warning(f"解析会话数据失败: {e}")
        return None


def _parse_message_card_view(extension: dict) -> str | None:
    """从历史消息 extension 的 bizTag 解析交易卡片视角归属

    取证结论：contentType=26 dxCard 交易卡片的 senderUserId 不可靠，
    视角标注在 bizTag（JSON 字符串或 dict）的 taskName 尾部——
    「_卖家」= 给当前账号（卖家）看，「_买家」= 给对方（买家）看。

    HTTP 历史消息的 extension 是否携带 bizTag 以实测为准：拿不到就返回
    None（保持原 senderUserId 归属逻辑），不做猜测。
    """
    try:
        if not isinstance(extension, dict):
            return None
        biz_tag = extension.get("bizTag")
        if biz_tag is None:
            return None
        if isinstance(biz_tag, dict):
            task_name = str(biz_tag.get("taskName", "") or "")
        else:
            parsed = json.loads(str(biz_tag))
            task_name = str(parsed.get("taskName", "") or "") if isinstance(parsed, dict) else ""
        if task_name.endswith("_卖家"):
            return "seller"
        if task_name.endswith("_买家"):
            return "buyer"
        return None
    except Exception:
        # 容错：bizTag 解析失败只影响卡片归属展示，不影响消息流
        return None


def _parse_message(model: dict, myid: str) -> dict | None:
    """
    解析单条消息

    参照 XianYuApis-master/goofish_live.py 的解析逻辑：
    - send_user_name = user_message["message"]["extension"]["reminderTitle"]
    - send_user_id   = user_message["message"]["extension"]["senderUserId"]
    - base64解码 user_message["message"]["content"]["custom"]["data"]
    - 解码后格式：
      文本: {"contentType": 1, "text": {"text": "实际消息"}}
      图片: {"contentType": 2, "image": {"pics": [{"url":"...", "width":0, "height":0}]}}

    Args:
        model: userMessageModels 中的单条数据
        myid: 当前账号的用户ID

    Returns:
        格式化后的消息字典
    """
    try:
        message = model.get("message", {})
        extension = message.get("extension", {})
        if isinstance(extension, str):
            try:
                extension = json.loads(extension)
            except (json.JSONDecodeError, TypeError):
                extension = {}

        sender_id_raw = str(extension.get("senderUserId", "") or "") if isinstance(extension, dict) else ""
        # 去掉 @goofish 后缀，保证与 myid 比较和前端显示一致
        sender_id = sender_id_raw.split("@")[0] if "@" in sender_id_raw else sender_id_raw
        sender_name = str(extension.get("reminderTitle", "") or "") if isinstance(extension, dict) else ""
        is_self = sender_id == myid

        # 解析消息内容
        content = message.get("content", {})
        custom = content.get("custom", {})
        custom_data = custom.get("data", "")

        msg_type = "text"
        msg_text = ""
        msg_images = []
        msg_location = None
        msg_card = None

        if custom_data:
            # 文本/图片/语音等通用内容解析统一走公共模块（HTTP 历史消息载荷为 base64）；
            # 卡片(card)与 summary 降级为本 HTTP 接口特有。这里用 load_content_json 只做解码
            # （不套 looks_like_content 内容白名单），保证纯 {title/template} 卡片（不带
            # contentType/内容键）仍能进入下方 elif 分支被识别为 card，而非被误降级成 summary。
            decoded = load_content_json(custom_data)
            if decoded is not None:
                # 订单/交易类 dxCard 卡片（contentType=26）：解析出卡片结构供前端按
                # 闲鱼 App 样式渲染，text 用卡片标题（无方括号）
                msg_card = parse_dx_card(decoded)
                if msg_card is not None:
                    msg_type = "system"
                    msg_text = msg_card["title"]
                else:
                    msg_text, msg_images, msg_type, msg_location = interpret_content(decoded)
                    if msg_type == "image" and not msg_images:
                        # 图片但未取到 URL，占位提示
                        msg_text = "[图片]"
                    elif not msg_type:
                        # 公共模块未识别：卡片/系统消息或未知类型，走本接口特有降级
                        content_type = decoded.get("contentType", 0)
                        if "title" in decoded or "template" in decoded:
                            msg_type = "card"
                            msg_text = str(
                                decoded.get("title", decoded.get("template", "[卡片消息]"))
                            )
                        else:
                            msg_type = "text"
                            summary = custom.get("summary", "")
                            msg_text = str(summary) if summary else f"[未知消息类型:{content_type}]"
            else:
                # base64解码或JSON解析失败，用 summary 降级
                summary = custom.get("summary", "")
                msg_text = str(summary) if summary else "[无法解析的消息]"
        else:
            # 没有 custom.data，用 summary 降级
            summary = custom.get("summary", "")
            msg_text = str(summary) if summary else "[系统消息]"

        # 平台代发的系统通知（订单流转/评价/自提等）居中展示，不归入买卖双方
        if is_system_message(msg_text):
            msg_type = "system"
            # 通知文案可能内嵌 <font> 等富文本标签（如「温馨提醒…查看商品详情」），
            # 展示前剥离标签只留纯文字
            msg_text = strip_html_tags(msg_text)

        # 撤回识别：对方撤回后平台把原消息内容置空（无 custom.data 且无 summary），
        # 降级成「[系统消息]」占位。sender 是对方且内容为占位符时，渲染为
        # 「对方撤回了一条消息」撤回提示（不是平台系统通知）
        if (
            msg_type == "system"
            and msg_text in ("[系统消息]", "系统消息")
            and not is_self
        ):
            msg_type = "recall"
            msg_text = "对方撤回了一条消息"

        # 交易卡片视角归属：senderUserId 不可靠，以 extension.bizTag.taskName
        # 尾部「_卖家」/「_买家」为准（extension 无 bizTag 时为 None）
        msg_card_view = (
            _parse_message_card_view(extension) if msg_card is not None else None
        )

        # 位置消息未能解析出坐标时打印原始内容，便于按真实结构补充映射
        if not msg_location and "位置" in str(msg_text):
            logger.info(
                f"位置消息原始内容: {json.dumps(content, ensure_ascii=False, default=str)[:2000]}"
            )

        # 消息时间戳（goofish IM 中字段名为 createAt）
        msg_time = message.get("createAt", 0) or message.get("time", 0)

        # 历史消息无法可靠得知「对方是否已读」：readStatus 只是当前账号自己的已读状态，
        # 对自己发出的消息恒为 2。已读状态改由实时已读回执（message_read）驱动。
        is_read = False

        return {
            "messageId": str(message.get("messageId", "") or ""),
            "senderId": sender_id,
            "senderName": sender_name,
            "isSelf": is_self,
            "type": msg_type,
            "text": msg_text,
            "images": msg_images,
            "location": msg_location,
            "card": msg_card,
            # 交易卡片视角归属（"seller"=当前账号 / "buyer"=对方 / None=未知），
            # 与推送路径 push_message_parser.py 的输出字段保持一致；
            # 前端卡片归属以 isSelf 为准，此字段仅作参考
            "cardView": msg_card_view,
            "read": is_read,
            "time": msg_time,
        }
    except Exception as e:
        logger.warning(f"解析消息失败: {e}")
        return None


def _extract_message_summary(message: dict) -> str:
    """
    从 lastMessage.message 提取摘要文本

    数据结构：message.content.custom.summary / message.content.custom.data (base64)
    """
    try:
        content = message.get("content", {})
        custom = content.get("custom", {})

        # 优先使用 summary 字段
        summary = custom.get("summary", "")
        if summary:
            return summary[:50]

        # 尝试解码 data (base64)
        custom_data = custom.get("data", "")
        if custom_data:
            try:
                decoded = json.loads(
                    base64.b64decode(custom_data).decode("utf-8")
                )
                if "text" in decoded:
                    text_obj = decoded["text"]
                    # text 可能是 dict（如 {"text": "实际内容"}）或字符串
                    if isinstance(text_obj, dict):
                        text = text_obj.get("text", "")
                    else:
                        text = str(text_obj)
                    return text[:50] if text else ""
                if "picUrl" in decoded:
                    return "[图片]"
                if "title" in decoded:
                    return decoded["title"][:50]
            except Exception:
                pass

        # 降级使用 degrade 字段
        degrade = custom.get("degrade", "")
        if degrade:
            return degrade[:50]
    except Exception:
        pass
    return ""
