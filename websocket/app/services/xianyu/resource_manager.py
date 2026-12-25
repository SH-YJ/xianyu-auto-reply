"""
资源管理模块

功能:
1. 自动回复暂停管理
2. 浏览器资源关闭和清理
3. 后台任务管理

负责处理各种资源的关闭和清理
"""

import asyncio
import time
from loguru import logger

from common.utils.text.text_utils import safe_str


class AutoReplyPauseManager:
    """自动回复暂停管理器
    
    功能:
    - 管理每个chat_id的暂停状态
    - 支持账号特定的暂停时间
    - 自动清理过期的暂停记录
    """
    
    def __init__(self):
        # 存储每个账号下chat_id的暂停信息
        # key: (cookie_id, chat_id) 元组，value: pause_until_timestamp
        # 设计要点：暂停必须按账号隔离，避免账号A对某个chat手动回复后账号B在相同chat上也被误暂停
        self.paused_chats: dict[tuple[str, str], float] = {}
        # 最近一次买家消息上下文：用于将人工回复精确关联到买家和商品。
        # key: (cookie_id, chat_id), value: (buyer_id, item_id, recorded_at)
        self.buyer_contexts: dict[tuple[str, str], tuple[str, str, float]] = {}
        # AI 专用暂停：不影响关键词和默认回复。
        # key: (cookie_id, buyer_id, item_id), value: pause_until_timestamp
        self.paused_ai_contexts: dict[tuple[str, str, str], float] = {}

    def remember_buyer_context(
        self, chat_id: str, cookie_id: str, buyer_id: str, item_id: str
    ) -> None:
        """记录买家发来的消息上下文，供随后人工回复建立精确 AI 暂停。"""
        normalized_chat_id = str(chat_id or "").strip()
        normalized_buyer_id = str(buyer_id or "").strip()
        normalized_item_id = str(item_id or "").strip()
        if not normalized_chat_id or not normalized_buyer_id or not normalized_item_id:
            return
        self.buyer_contexts[(cookie_id, normalized_chat_id)] = (
            normalized_buyer_id,
            normalized_item_id,
            time.time(),
        )

    def pause_ai_reply(
        self, cookie_id: str, buyer_id: str, item_id: str, pause_minutes: int
    ) -> tuple[str, str] | None:
        """按明确的账号、买家、商品维度暂停 AI 回复（内存/数据库两条路径共用）。

        Args:
            cookie_id: 账号标识
            buyer_id: 买家用户ID
            item_id: 商品ID
            pause_minutes: 暂停时长（分钟）
        Returns:
            成功时返回 (buyer_id, item_id)，参数不合法时返回 None
        """
        normalized_buyer_id = str(buyer_id or "").strip()
        normalized_item_id = str(item_id or "").strip()
        if not normalized_buyer_id or not normalized_item_id or pause_minutes <= 0:
            return None

        pause_until = time.time() + pause_minutes * 60
        self.paused_ai_contexts[(cookie_id, normalized_buyer_id, normalized_item_id)] = pause_until
        end_time = time.strftime("%Y-%m-%d %H:%M:%S", time.localtime(pause_until))
        logger.info(
            f"【{cookie_id}】人工回复后暂停 AI：buyer_id={normalized_buyer_id}, item_id={normalized_item_id}, "
            f"时长={pause_minutes}分钟，恢复时间: {end_time}"
        )
        return normalized_buyer_id, normalized_item_id

    def pause_ai_reply_for_manual_message(
        self, chat_id: str, cookie_id: str, item_id: str, pause_minutes: int
    ) -> tuple[str, str] | None:
        """按当前会话内存中记录的买家和商品，暂停该精确维度的 AI 回复。

        仅使用内存上下文；内存缺失（如服务重启、卖家主动发起会话）时返回 None，
        由调用方决定是否从数据库兜底反查。
        """
        normalized_chat_id = str(chat_id or "").strip()
        context = self.buyer_contexts.get((cookie_id, normalized_chat_id))
        if not context:
            logger.info(
                f"【{cookie_id}】人工回复 AI 暂停内存未命中：未找到会话 {normalized_chat_id} 的买家上下文"
            )
            return None

        buyer_id, remembered_item_id, _ = context
        # item_id 优先取本次消息的，缺失时回退到内存记录的买家消息商品
        target_item_id = str(item_id or remembered_item_id).strip()
        return self.pause_ai_reply(cookie_id, buyer_id, target_item_id, pause_minutes)

    def get_remaining_ai_pause_time(
        self, cookie_id: str, buyer_id: str, item_id: str
    ) -> int:
        """获取指定买家和商品的 AI 暂停剩余秒数。"""
        key = (str(cookie_id or ""), str(buyer_id or ""), str(item_id or ""))
        pause_until = self.paused_ai_contexts.get(key)
        if not pause_until:
            return 0
        remaining = max(0, int(pause_until - time.time()))
        if remaining == 0:
            self.paused_ai_contexts.pop(key, None)
        return remaining

    def is_ai_reply_paused(self, cookie_id: str, buyer_id: str, item_id: str) -> bool:
        """检查指定买家和商品是否仍在 AI 专用暂停期内。"""
        return self.get_remaining_ai_pause_time(cookie_id, buyer_id, item_id) > 0

    def pause_chat(self, chat_id: str, cookie_id: str):
        """暂停指定chat_id的自动回复,使用账号特定的暂停时间
        
        Args:
            chat_id: 会话ID
            cookie_id: 账号标识
        """
        # 获取账号特定的暂停时间
        try:
            from common.db.compat import db_manager
            pause_minutes = db_manager.get_cookie_pause_duration(cookie_id)
            logger.debug(f"【{cookie_id}】从数据库获取暂停时间: {pause_minutes}分钟")
        except Exception as e:
            logger.error(f"获取账号 {cookie_id} 暂停时间失败: {e},使用默认10分钟")
            pause_minutes = 10

        # 如果暂停时间为0,表示不暂停
        if pause_minutes == 0:
            logger.info(f"【{cookie_id}】检测到手动发出消息,但暂停时间设置为0,不暂停自动回复")
            return

        pause_duration_seconds = pause_minutes * 60
        pause_until = time.time() + pause_duration_seconds
        # 按 (cookie_id, chat_id) 隔离存储，仅影响当前账号
        self.paused_chats[(cookie_id, chat_id)] = pause_until

        # 计算暂停结束时间
        end_time = time.strftime("%Y-%m-%d %H:%M:%S", time.localtime(pause_until))
        logger.info(f"【{cookie_id}】检测到手动发出消息,chat_id {chat_id} 自动回复暂停{pause_minutes}分钟,恢复时间: {end_time}")

    def is_chat_paused(self, chat_id: str, cookie_id: str) -> bool:
        """检查指定账号下的chat_id是否处于暂停状态
        
        Args:
            chat_id: 会话ID
            cookie_id: 账号标识（每个账号独立暂停）
            
        Returns:
            是否暂停
        """
        key = (cookie_id, chat_id)
        if key not in self.paused_chats:
            return False

        current_time = time.time()
        pause_until = self.paused_chats[key]

        if current_time >= pause_until:
            # 暂停时间已过,移除记录
            del self.paused_chats[key]
            return False

        return True

    def get_remaining_pause_time(self, chat_id: str, cookie_id: str) -> int:
        """获取指定账号下的chat_id剩余暂停时间(秒)
        
        Args:
            chat_id: 会话ID
            cookie_id: 账号标识
            
        Returns:
            剩余暂停时间(秒)
        """
        key = (cookie_id, chat_id)
        if key not in self.paused_chats:
            return 0

        current_time = time.time()
        pause_until = self.paused_chats[key]
        remaining = max(0, int(pause_until - current_time))

        return remaining

    def cleanup_expired_pauses(self):
        """清理已过期的暂停记录"""
        current_time = time.time()
        expired_keys = [key for key, pause_until in self.paused_chats.items()
                        if current_time >= pause_until]

        for key in expired_keys:
            del self.paused_chats[key]

        expired_ai_keys = [
            key for key, pause_until in self.paused_ai_contexts.items()
            if current_time >= pause_until
        ]
        for key in expired_ai_keys:
            del self.paused_ai_contexts[key]

        stale_context_keys = [
            key for key, (_, _, recorded_at) in self.buyer_contexts.items()
            if current_time - recorded_at >= 24 * 60 * 60
        ]
        for key in stale_context_keys:
            del self.buyer_contexts[key]


# 全局暂停管理器实例
pause_manager = AutoReplyPauseManager()
