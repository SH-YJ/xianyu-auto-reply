"""
推送消息解析器

功能：
1. 解密 IM WebSocket 主动推送的消息（base64/MessagePack）
2. 解析标准聊天消息、卡片消息、卡片更新消息
3. 提取文本/图片/语音等消息内容
4. 格式化为前端可消费的统一格式

参照自动回复 websocket/app/services/xianyu/message_handler.py 的解密和解析逻辑
"""
import base64
import json
import re
from typing import Any, Dict, List, Optional, Tuple

from loguru import logger

from common.utils.xianyu.xianyu_utils import decrypt
from common.utils.xianyu.xianyu_message_parser import (
    load_content_json,
    parse_content_payloads,
    parse_dx_card,
)


# 系统通知文案关键词：平台会把这类消息文案当作发送者昵称返回
_SYSTEM_NICK_KEYWORDS = (
    "我已付款", "我已拍下", "买家已拍下", "买家已付款", "我已交货", "已交货",
    "请添加", "请验收", "请确认", "确认收货", "交易成功", "等待买家", "等待卖家",
    "待付款", "待发货", "已发货", "自提信息", "评价",
)


def _sanitize_nick(name: str) -> str:
    """过滤掉被误当作昵称的系统通知文案"""
    value = (name or "").strip()
    if not value or value.isdigit():
        return ""
    if any(keyword in value for keyword in _SYSTEM_NICK_KEYWORDS):
        return ""
    return value


# 系统通知文本特征：订单流转、评价、自提等平台代发的提醒
_SYSTEM_TEXT_PATTERNS = tuple(
    re.compile(pattern)
    for pattern in (
        r"^我已(发货|收货|评价|完成)",
        r"^你已(发货|收货|完成)",
        r"^我完成了评价",
        r"^对方(也)?(完成了?评价|已)",
        r"^买家(确认|完成了?)",
        r"^卖家(已|确认)",
        r"^(交易成功|交易关闭|订单已|超时未付款)",
        r"^(等待|请等待)(你|买家|卖家)(发货|付款|确认收货)",
        r"^请(添加自提信息|确认收货|验收)",
        r"^自提信息",
        r"^快给(ta|对方|买家|卖家)一个评价",
        r"^\[?系统消息\]?$",
    )
)
# 系统通知都是短句，过长的文本基本是用户真实输入，避免误判
_SYSTEM_TEXT_MAX_LEN = 40

# 平台通知文案可能内嵌富文本标签（如「温馨提醒…<font color='#4F7CAF' weight='w400'>查看商品详情</font>」），
# 判定与展示前先剥离标签，避免整段文案被当成普通聊天文本渲染
_HTML_TAG_RE = re.compile(r"<[^>]+>")
# 「温馨提醒」类平台提醒（商品信息变更等）：说明文字较长，单独放宽长度上限
_REMINDER_TEXT_PREFIX = "温馨提醒"
_REMINDER_TEXT_MAX_LEN = 120

# 方括号通知固定白名单：平台透传的通知文案（方括号形式）逐条列举。
# 不用长度/特征猜测——闲鱼表情码（[阴险][haha][求红包] 等）也是方括号形式，
# 任何模糊规则都会把用户输入的表情误判成系统通知（用户实测两轮返工的教训）。
# 线上日志与用户截图确认过的通知文案全集；裸文本正则命中不受此白名单影响。
_BRACKET_SYSTEM_NOTICES = frozenset({
    # 订单流转
    "[我已拍下，待付款]", "[我已付款，等待你发货]", "[我已发货]", "[你已发货]",
    "[我已收货]", "[你已收货]",
    "[买家已拍下，待付款]", "[买家已付款，等待卖家发货]",
    "[未付款，买家关闭了订单]", "[未付款，你关闭了订单]",
    "[等待买家付款]", "[等待卖家发货]", "[等待买家收货]", "[等待卖家收货]",
    "[你关闭了订单，钱款已原路退返]",
    "[买家已确认收货，交易成功]", "[买家确认收货，交易成功]", "[交易成功]", "[交易关闭]",
    "[超时未付款，交易关闭]", "[订单已发货]", "[订单已完成]",
    # 发货/收货提醒
    "[记得及时确认收货]", "[请及时发货]", "[请添加自提信息]", "[自提信息]",
    # 评价
    "[我完成了评价]", "[对方完成了评价]", "[对方也完成了评价]",
    "[快给对方一个评价]", "[快给买家一个评价]", "[快给卖家一个评价]",
    # 退款
    "[我发起了退款申请]", "[退款成功，钱款已原路退返]",
    "[我申请了退款]", "[同意退款，钱款已原路退回]", "[退款关闭]",
    "[拒绝退款申请]", "[撤销退款申请]",
})


def strip_html_tags(text: str) -> str:
    """剥离平台通知内嵌的 HTML 标签（如「温馨提醒…<font color=…>查看商品详情</font>」）"""
    return _HTML_TAG_RE.sub("", text or "").strip()


def is_system_message(text: str) -> bool:
    """判断一条消息文本是否为平台系统通知（订单/评价/自提等）

    这类消息由平台代发，与买卖双方的真实聊天内容无关，前端应居中展示，
    而不是渲染成某一方的气泡。

    匹配两类特征：
    1. 裸文本命中 _SYSTEM_TEXT_PATTERNS（如「我已发货」「等待买家付款」）
    2. 方括号文案命中 _BRACKET_SYSTEM_NOTICES 固定白名单（如「[你已发货]」
       「[退款成功，钱款已原路退回]」）——平台通知经 summary/reminderContent
       透传时统一带方括号。表情码（[阴险][haha] 等）同为方括号形式，模糊规则
       无法区分，因此方括号只做固定匹配，不在白名单里的一律不是通知。
    3. 「温馨提醒」类平台长通知（商品信息变更等），文案可能内嵌 <font> 富文本
       标签，判定前先剥离标签，长度上限单独放宽。

    Args:
        text: 消息文本
    Returns:
        是否为系统通知
    """
    value = strip_html_tags(text or "")
    if not value:
        return False
    # 方括号：只认固定白名单，其余（表情码/占位符/任意括号内容）一律不判通知
    if value in _BRACKET_SYSTEM_NOTICES:
        return True
    # 「温馨提醒」类平台提醒：单独放宽长度（说明文字较长）
    if value.startswith(_REMINDER_TEXT_PREFIX) and len(value) <= _REMINDER_TEXT_MAX_LEN:
        return True
    if len(value) > _SYSTEM_TEXT_MAX_LEN:
        return False
    return any(pattern.match(value) for pattern in _SYSTEM_TEXT_PATTERNS)


# 交易卡片视角标注后缀 → 归属方：taskName 尾部「_卖家」/「_买家」表示这张卡片给谁看
_CARD_VIEW_SUFFIXES = (
    ("_卖家", "seller"),
    ("_买家", "buyer"),
)


def _extract_card_view(msg_10: Any) -> Optional[str]:
    """从推送消息 msg["1"]["10"]["bizTag"] 解析交易卡片的视角归属

    取证结论（线上日志 12 条真实报文）：contentType=26 dxCard 交易卡片的
    senderUserId 不可靠（有时=买家，有时=卖家自己，有时=收件人自己），
    真正的视角标注在 bizTag JSON 字符串的 taskName 字段尾部——
    「_卖家」表示这张卡片给卖家（当前账号）看，「_买家」表示给买家（对方）看。

    Args:
        msg_10: msg["1"]["10"] 字典（可能缺失或不是 dict）
    Returns:
        "seller" | "buyer" | None（无 bizTag/解析失败时为 None，调用方按未知处理）
    """
    try:
        if not isinstance(msg_10, dict):
            return None
        biz_tag = msg_10.get("bizTag")
        if isinstance(biz_tag, dict):
            task_name = str(biz_tag.get("taskName", "") or "")
        else:
            # bizTag 是 JSON 字符串（unicode 转义形式，json.loads 可直接解码）
            parsed = json.loads(str(biz_tag or ""))
            task_name = str(parsed.get("taskName", "") or "") if isinstance(parsed, dict) else ""
        for suffix, view in _CARD_VIEW_SUFFIXES:
            if task_name.endswith(suffix):
                return view
        return None
    except Exception:
        # bizTag 解析完全容错：失败只影响卡片归属展示，不影响消息流
        return None


class PushMessageParser:
    """推送消息解析器，负责解密和解析 IM 主动推送的消息"""

    def __init__(self, account_id: str, myid: str):
        """
        初始化解析器

        Args:
            account_id: 账号标识（用于日志）
            myid: 当前登录用户 ID（用于判断是否自己发出）
        """
        self.account_id = account_id
        self.myid = myid

    def decrypt_push_data(self, data: str) -> Optional[dict]:
        """
        解密推送消息数据

        参照自动回复 message_handler._decrypt_message：
        先尝试 base64 -> JSON，失败则用 decrypt() 解密 MessagePack

        Args:
            data: 原始推送数据字符串

        Returns:
            解密后的消息字典，失败返回 None
        """
        try:
            try:
                decoded_str = base64.b64decode(data).decode("utf-8")
                parsed = json.loads(decoded_str)
                if isinstance(parsed, dict) and "chatType" in parsed:
                    return None  # 系统提示消息，跳过
                return parsed
            except Exception:
                decrypted = json.loads(decrypt(data))
                return decrypted
        except Exception:
            return None

    def parse(self, msg: dict) -> Optional[dict]:
        """
        解析解密后的推送消息，提取聊天内容并打印日志

        Returns:
            解析后的消息字典（event/cid/message），无法解析返回 None
        """
        try:
            # 已读回执（MsgReadToSender）：{"1": messageId, "2": receiverCount,
            # "3": unreadCount, "4": cid, "5": conversationType, "6": eventTime}
            if (
                isinstance(msg.get("1"), str)
                and isinstance(msg.get("4"), str)
                and isinstance(msg.get("6"), (int, float))
            ):
                return self._parse_read_receipt(msg)

            # 标准聊天消息：msg["1"] 为 dict 且有 msg["1"]["10"]["reminderContent"]
            msg_1 = msg.get("1")
            if isinstance(msg_1, dict):
                msg_10 = msg_1.get("10", {})
                if isinstance(msg_10, dict) and msg_10.get("reminderContent") is not None:
                    return self._parse_standard_chat(msg_1, msg_10)
                # 卡片消息（msg["1"]["6"]["3"] 存在）
                msg_6 = msg_1.get("6", {})
                if isinstance(msg_6, dict) and "3" in msg_6:
                    return self._parse_card_chat(msg_1, msg_6)

            # 卡片更新消息：msg["1"] 为字符串, msg["4"]["reminderContent"]
            if isinstance(msg.get("1"), str) and isinstance(msg.get("4"), dict):
                msg_4 = msg["4"]
                if "reminderContent" in msg_4:
                    return self._parse_card_update(msg, msg_4)

            return None
        except Exception as e:
            logger.warning(f"【{self.account_id}】解析推送消息失败: {e}")
            return None

    # ==================== 内部解析方法 ====================

    def _parse_read_receipt(self, msg: dict) -> Optional[dict]:
        """解析买家已读回执（MsgReadToSender）
        
        字段：1=messageId, 2=接收者数量, 3=未读数量, 4=会话ID, 5=会话类型, 6=事件时间
        未读数量为 0 表示全部接收者已读。
        """
        try:
            cid_raw = str(msg.get("4") or "")
            cid = cid_raw.split("@")[0] if "@" in cid_raw else cid_raw
            message_id = str(msg.get("1") or "")
            if not cid or not message_id:
                return None
            try:
                unread_count = int(msg.get("3") or 0)
            except (TypeError, ValueError):
                unread_count = 0
            return {
                "event": "message_read",
                "cid": cid,
                "messageIds": [message_id],
                "read": unread_count == 0,
                "time": msg.get("6") or 0,
            }
        except Exception as e:
            logger.warning(f"【{self.account_id}】解析已读回执失败: {e}")
            return None

    def _parse_standard_chat(self, msg_1: dict, msg_10: dict) -> Optional[dict]:
        """解析标准聊天推送消息"""
        try:
            sender_id_raw = str(msg_10.get("senderUserId", "") or "")
            # 去掉 @goofish 后缀，保证前端显示和对比一致
            sender_id = sender_id_raw.split("@")[0] if "@" in sender_id_raw else sender_id_raw
            sender_name = _sanitize_nick(
                msg_10.get("senderNick") or msg_10.get("reminderTitle") or ""
            )
            reminder = msg_10.get("reminderContent", "")
            cid_raw = str(msg_1.get("2", ""))
            cid = cid_raw.split("@")[0] if "@" in cid_raw else cid_raw
            msg_time = msg_1.get("5", 0)

            # 解析 base64 内容
            text_content, images, msg_type, location = self._decode_content(msg_1)
            # 订单/交易类 dxCard 卡片（contentType=26）：解析出卡片结构供前端按
            # 闲鱼 App 样式渲染（用户名 + 白底卡片），text 用卡片标题（无方括号）
            card = self._extract_dx_card(msg_1)
            if card is not None:
                msg_type = "system"
                text_content = card["title"]
            if not text_content and not images:
                text_content = reminder
                msg_type = "text"
            # 平台代发的系统通知（订单流转/评价/自提等）居中展示，不归入买卖双方
            if is_system_message(text_content):
                msg_type = "system"
                # 通知文案可能内嵌 <font> 等富文本标签（如「温馨提醒…查看商品详情」），
                # 展示前剥离标签只留纯文字
                text_content = strip_html_tags(text_content)
            # 撤回识别（实时推送）：对方撤回后推送无实际内容（内容解码为空，
            # reminder 为空或退化成「系统消息」占位），与历史路径
            # conversations._parse_message 的识别口径一致
            is_self = sender_id == self.myid
            plain_text = str(text_content or "").strip()
            if (
                not card
                and not images
                and not location
                and not is_self
                and plain_text in ("", "[系统消息]", "系统消息")
            ):
                return {
                    "event": "new_message",
                    "cid": cid,
                    "message": {
                        "messageId": str(msg_1.get("3", "") or ""),
                        "senderId": sender_id,
                        "senderName": sender_name,
                        "isSelf": is_self,
                        "type": "recall",
                        "text": "对方撤回了一条消息",
                        "images": [],
                        "location": None,
                        "card": None,
                        "cardView": None,
                        "time": msg_time,
                    },
                }
            # 位置消息未能解析出坐标时打印原始报文，便于按真实结构补充映射
            if not location and "位置" in str(reminder):
                logger.info(
                    f"【{self.account_id}】位置消息原始报文: msg_1={json.dumps(msg_1, ensure_ascii=False, default=str)[:1500]}, "
                    f"msg_10={json.dumps(msg_10, ensure_ascii=False, default=str)[:1500]}"
                )

            # 交易卡片视角归属：senderUserId 不可靠，以 bizTag.taskName 尾部
            # 「_卖家」/「_买家」为准（card 为 None 时该字段也为 None）
            card_view = _extract_card_view(msg_10) if card is not None else None

            if is_self:
                logger.info(
                    f"【{self.account_id}】[推送-发出] cid={cid}, "
                    f"内容: {text_content or '[图片]'}"
                )
            else:
                logger.info(
                    f"【{self.account_id}】[推送-收到] cid={cid}, "
                    f"发送者={sender_name}({sender_id}), "
                    f"内容: {text_content or '[图片]'}"
                )

            return {
                "event": "new_message",
                "cid": cid,
                "message": {
                    "messageId": str(msg_1.get("3", "") or ""),
                    "senderId": sender_id,
                    "senderName": sender_name,
                    "isSelf": is_self,
                    "type": msg_type,
                    "text": text_content,
                    "images": images,
                    "location": location,
                    "card": card,
                    # 交易卡片视角归属（"seller"=给当前账号看 / "buyer"=给对方看 / None=未知），
                    # 仅 card 存在时可能有值；前端卡片归属以 isSelf 为准，此字段仅作参考
                    "cardView": card_view,
                    "time": msg_time,
                },
            }
        except Exception as e:
            logger.warning(f"【{self.account_id}】解析标准聊天推送失败: {e}")
            return None

    def _extract_dx_card(self, msg_1: dict) -> Optional[Dict[str, Any]]:
        """提取 msg["1"]["6"]["3"] 载荷中的订单/交易 dxCard 卡片结构

        Returns:
            {"title","desc","buttonText","targetUrl"}；非 dxCard 载荷返回 None
        """
        try:
            msg_6 = msg_1.get("6", {})
            if not isinstance(msg_6, dict):
                return None
            msg_6_3 = msg_6.get("3", {})
            if not isinstance(msg_6_3, dict):
                return None
            decoded = load_content_json(msg_6_3.get("5", "")) or load_content_json(
                msg_6_3.get("1", "")
            )
            return parse_dx_card(decoded)
        except Exception:
            return None

    def _parse_card_chat(self, msg_1: dict, msg_6: dict) -> Optional[dict]:
        """解析卡片类型聊天推送消息"""
        try:
            msg_6_3 = msg_6.get("3", {})
            text_content = msg_6_3.get("2", "[卡片消息]")
            # 订单/交易类 dxCard 卡片：解析出卡片结构供前端按闲鱼 App 样式渲染
            card = self._extract_dx_card(msg_1)
            if card is not None:
                text_content = card["title"]
            cid_raw = str(msg_1.get("2", ""))
            cid = cid_raw.split("@")[0] if "@" in cid_raw else cid_raw
            msg_time = msg_1.get("5", 0)

            msg_1_1 = msg_1.get("1", {})
            sender_raw = msg_1_1.get("1", "") if isinstance(msg_1_1, dict) else ""
            sender_id = (
                sender_raw.split("@")[0]
                if "@" in str(sender_raw)
                else str(sender_raw)
            )

            # 交易卡片视角归属：senderUserId 不可靠，以 bizTag.taskName 尾部
            # 「_卖家」/「_买家」为准（card 为 None 时该字段也为 None）
            card_view = (
                _extract_card_view(msg_1.get("10")) if card is not None else None
            )

            logger.info(
                f"【{self.account_id}】[推送-卡片] cid={cid}, 内容: {text_content}"
            )

            return {
                "event": "new_message",
                "cid": cid,
                "message": {
                    "messageId": str(msg_1.get("3", "") or ""),
                    "senderId": sender_id,
                    "senderName": "系统",
                    "isSelf": sender_id == self.myid,
                    # 解析出 dxCard 的消息固定为 system：卡片文案（如「未付款，买家关闭订单」）
                    # 不一定命中 is_system_message 的正则，但有 card 结构就应按系统通知渲染
                    "type": "system"
                    if (card is not None or is_system_message(str(text_content)))
                    else "card",
                    "text": str(text_content),
                    "images": [],
                    "card": card,
                    # 交易卡片视角归属（"seller"=给当前账号看 / "buyer"=给对方看 / None=未知）
                    "cardView": card_view,
                    "time": msg_time,
                },
            }
        except Exception as e:
            logger.warning(f"【{self.account_id}】解析卡片推送失败: {e}")
            return None

    def _parse_card_update(self, msg: dict, msg_4: dict) -> Optional[dict]:
        """解析卡片更新推送消息（如付款状态变更）"""
        try:
            reminder = msg_4.get("reminderContent", "")
            sender_id_raw = str(msg_4.get("senderUserId", "") or "")
            # 去掉 @goofish 后缀
            sender_id = sender_id_raw.split("@")[0] if "@" in sender_id_raw else sender_id_raw
            sender_name = str(msg_4.get("reminderTitle", "") or "系统")
            cid_raw = str(msg.get("2", ""))
            cid = cid_raw.split("@")[0] if "@" in cid_raw else cid_raw
            msg_time = msg.get("5", 0)

            logger.info(
                f"【{self.account_id}】[推送-卡片更新] cid={cid}, "
                f"发送者={sender_name}, 内容: {reminder}"
            )

            return {
                "event": "new_message",
                "cid": cid,
                "message": {
                    "messageId": str(msg.get("3", "") or ""),
                    "senderId": sender_id,
                    "senderName": sender_name,
                    "isSelf": sender_id == self.myid,
                    "type": "system" if is_system_message(str(reminder)) else "text",
                    # 系统通知文案可能内嵌 <font> 等富文本标签，展示前剥离
                    "text": strip_html_tags(reminder) if is_system_message(str(reminder)) else reminder,
                    "images": [],
                    "time": msg_time,
                },
            }
        except Exception as e:
            logger.warning(f"【{self.account_id}】解析卡片更新推送失败: {e}")
            return None

    def _decode_content(
        self, msg_1: dict
    ) -> Tuple[str, List[str], str, Optional[Dict[str, Any]]]:
        """
        从推送消息中解码内容（兼容明文 JSON 与 base64 两种载荷）

        IM 主动推送的图片/文本内容 JSON 实际位于 msg["1"]["6"]["3"]["5"]，且为
        【明文 JSON 字符串】；旧格式则在 ["1"] 为 base64。信封字段在此提取，内容
        解析（识别明文/base64、判定文本/图片/语音）统一交由公共模块
        common.utils.xianyu.xianyu_message_parser 处理，与 HTTP 历史消息、自动回复侧共用
        同一套逻辑，避免各写一套互相不同步。

        Returns:
            (text, images, msg_type, location) 四元组，location 仅位置消息有值
        """
        try:
            msg_6 = msg_1.get("6", {})
            if not isinstance(msg_6, dict):
                return ("", [], "text", None)
            msg_6_3 = msg_6.get("3", {})
            if not isinstance(msg_6_3, dict):
                return ("", [], "text", None)

            # 候选载荷按优先级：["5"]（实时推送明文 JSON）→ ["1"]（旧格式 base64）
            return parse_content_payloads([msg_6_3.get("5", ""), msg_6_3.get("1", "")])
        except Exception:
            return ("", [], "text", None)
