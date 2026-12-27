"""
AI回复引擎模块

负责AI对话生成、意图识别、议价拒绝
支持OpenAI兼容API、DashScope、Gemini等多种AI服务

功能：
1. 意图检测（基于关键词的本地检测）
2. AI回复生成（支持OpenAI/DashScope/Gemini）
3. 对话上下文管理
4. 议价拒绝（不支持议价，价格意图直接固定拒绝）
"""
from __future__ import annotations

import asyncio
import base64
import json
import re
import time
from datetime import datetime, timezone, timedelta
from typing import Any, Dict, List, Optional

import httpx
from loguru import logger
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from common.db.session import async_session_maker
from common.utils.crypto.secret_crypto import decrypt_secret
from common.utils.net.safe_http import (
    TEXT_RESPONSE_MAX_BYTES,
    describe_http_exception,
    pinned_httpx_client,
    read_httpx_limited,
    resolve_public_target,
)
from common.models.xy_account import XYAccount
from common.models.ai_chat_message import AIChatMessage
from app.services.xianyu.resource_manager import pause_manager
from common.services.ai.ai_provider_service import (
    DEFAULT_AI_BASE_URL,
    build_anthropic_url,
    build_gemini_url,
    clean_ai_text,
    get_ai_settings_missing_fields,
    get_ai_provider_name,
    normalize_ai_provider_type,
    normalize_openai_base_url,
    read_ai_enabled,
)


# AI 回复防抖参数：买家连续发消息时，等待消息安静下来再合并成一次请求
AI_REPLY_DEBOUNCE_QUIET_SECONDS = 4
AI_REPLY_DEBOUNCE_STEP_SECONDS = 1
AI_REPLY_DEBOUNCE_MAX_SECONDS = 10
# 合并消息的时间窗：只把最近这段时间内未回复的买家消息打包
AI_REPLY_BATCH_WINDOW_SECONDS = 30
# 单账号内每个买家每天最多触发 AI 调用的次数（防恶意刷消息烧 token）。
# 只有真正调用 AI 服务的请求才计数；议价固定拒绝、关键词/默认回复不占额度。
# 超限后当天该买家不再走 AI，自动回落到默认回复链路。内存计数，重启清零。
AI_REPLY_DAILY_LIMIT_PER_BUYER = 20
# 视觉识别下载买家图片的最大字节数（10MB），避免恶意大图耗尽内存
MAX_IMAGE_DOWNLOAD_BYTES = 10 * 1024 * 1024


def _as_utc(value: datetime | None) -> datetime | None:
    """把数据库返回的 naive 时间按 UTC 处理，便于与 aware 时间比较。"""
    if value is None:
        return None
    return value if value.tzinfo else value.replace(tzinfo=timezone.utc)


class AIReplyEngine:
    """AI回复引擎
    
    负责：
    - 意图检测（本地关键词）
    - AI回复生成（支持OpenAI/DashScope/Gemini）
    - 对话上下文管理
    - 议价拒绝（价格意图直接固定拒绝，不支持议价）
    """
    
    _instance: Optional["AIReplyEngine"] = None
    
    def __init__(self):
        """初始化AI回复引擎"""
        self._init_default_prompts()
        self._chat_locks: Dict[str, asyncio.Lock] = {}
        self._chat_locks_usage_time: Dict[str, float] = {}  # 锁使用时间记录
        self._chat_locks_lock = asyncio.Lock()
        self._chat_locks_max_size = 10000  # 最大锁数量
        self._chat_locks_expire_time = 7200  # 锁过期时间（2小时）
        # 已回复水位：记录每个会话本批消息的最新时间，避免同一批消息被逐条回复
        self._reply_watermarks: Dict[tuple[str, str], datetime] = {}
        # 买家每日 AI 调用计数：(cookie_id, user_id) -> (北京时间日期, 次数)
        self._buyer_daily_counts: Dict[tuple[str, str], tuple[str, int]] = {}
        logger.info("AI回复引擎初始化完成")
    
    @classmethod
    def get_instance(cls) -> "AIReplyEngine":
        """获取单例实例"""
        if cls._instance is None:
            cls._instance = AIReplyEngine()
        return cls._instance
    
    def _init_default_prompts(self):
        """初始化默认提示词"""
        self.default_prompts = {
            "tech": """你是一位技术专家，专业解答产品相关问题。
语言要求：简短专业，每句≤10字，总字数≤40字。
回答重点：产品功能、使用方法、注意事项。
注意：基于商品信息回答，避免过度承诺。""",

            "default": """你是一位资深电商卖家，提供优质客服。
语言要求：简短友好，每句≤10字，总字数≤40字。
回答重点：商品介绍、物流、售后等常见问题。
价格政策：一律按标价出售，不得主动承诺或暗示任何优惠、折扣、降价。
注意：结合商品信息，给出实用建议。"""
        }

    def _build_no_bargain_reply(self, item_info: Dict[str, Any]) -> str:
        """生成固定的议价拒绝话术。

        系统不支持议价：价格意图不走大模型，直接用固定话术拒绝，
        杜绝模型自行给出任何优惠；知道标价时报出标价。
        """
        try:
            price_num = float(item_info.get("price") or 0)
        except (TypeError, ValueError):
            price_num = 0
        if price_num > 0:
            price_text = str(int(price_num)) if price_num == int(price_num) else f"{price_num:g}"
            return f"这款{price_text}元，是标价哦，不支持议价，喜欢可以直接拍～"
        return "这款是标价哦，不支持议价，喜欢可以直接拍～"

    def _check_buyer_daily_limit(self, cookie_id: str, user_id: str) -> bool:
        """检查并占用买家当日 AI 调用额度，达到上限返回 True。

        按北京时间自然日计数，内存存储（重启清零，防滥用足够）；
        顺手清理过期日期的计数，避免字典无界增长。
        """
        if not user_id:
            return False
        tz_bj = timezone(timedelta(hours=8))
        today = datetime.now(tz_bj).strftime("%Y-%m-%d")
        expired = [k for k, (day, _) in self._buyer_daily_counts.items() if day != today]
        for k in expired:
            self._buyer_daily_counts.pop(k, None)
        key = (cookie_id, user_id)
        day, count = self._buyer_daily_counts.get(key, (today, 0))
        if count >= AI_REPLY_DAILY_LIMIT_PER_BUYER:
            return True
        self._buyer_daily_counts[key] = (today, count + 1)
        return False
    
    def _normalize_text(self, value: Any) -> str:
        if value is None:
            return ""
        if isinstance(value, str):
            return value.strip()
        if isinstance(value, list):
            parts: List[str] = []
            for item in value:
                if isinstance(item, str):
                    if item:
                        parts.append(item)
                    continue
                if isinstance(item, dict):
                    text = item.get("text")
                else:
                    text = getattr(item, "text", None)
                if text is not None:
                    parts.append(str(text))
            return "".join(parts).strip()
        return str(value).strip()

    def _shorten_text(self, value: Any, limit: int = 800) -> str:
        text = self._normalize_text(value)
        if len(text) <= limit:
            return text
        return f"{text[:limit]}..."

    # 图片消息 URL 识别：买家图片由消息解析层替换为 URL 文本（多张换行拼接），
    # 这里按常见图片扩展名抽回 URL 列表（最多取前 3 张，控制 token 消耗）
    _IMAGE_URL_RE = re.compile(
        r"https?://[^\s\"']+\.(?:jpg|jpeg|png|webp|gif|bmp|heic)(?:\?[^\s\"']*)?",
        re.IGNORECASE,
    )
    _MAX_IMAGES_PER_MESSAGE = 3

    @classmethod
    def _extract_image_urls(cls, text: str) -> List[str]:
        urls: List[str] = []
        for match in cls._IMAGE_URL_RE.finditer(text or ""):
            url = match.group(0)
            if url not in urls:
                urls.append(url)
            if len(urls) >= cls._MAX_IMAGES_PER_MESSAGE:
                break
        return urls

    @staticmethod
    async def _download_image_b64(url: str) -> tuple[str, str]:
        """异步下载图片并转 base64（Gemini inline_data 需要），失败返回空串"""
        try:
            # 图片 URL 来自买家消息，属于不可信输入：解析并固定到公网 IP（防 SSRF / DNS 重绑定）
            target = await resolve_public_target(url, "图片地址")
            async with pinned_httpx_client(
                target, timeout=30.0, follow_redirects=False
            ) as client:
                async with client.stream(
                    "GET", url, follow_redirects=False, timeout=30.0
                ) as response:
                    response.raise_for_status()
                    content_type = (
                        response.headers.get("content-type") or ""
                    ).split(";")[0].strip().lower()
                    if not content_type.startswith("image/"):
                        logger.warning(
                            f"下载图片类型不支持，跳过该图片: {url}: {content_type or 'unknown'}"
                        )
                        return "", ""
                    declared = response.headers.get("content-length")
                    if declared and declared.isdigit() and int(declared) > MAX_IMAGE_DOWNLOAD_BYTES:
                        logger.warning(f"下载图片超过大小限制，跳过该图片: {url}")
                        return "", ""
                    chunks: list[bytes] = []
                    total = 0
                    async for chunk in response.aiter_bytes():
                        total += len(chunk)
                        if total > MAX_IMAGE_DOWNLOAD_BYTES:
                            logger.warning(f"下载图片超过大小限制，跳过该图片: {url}")
                            return "", ""
                        chunks.append(chunk)
            content = b"".join(chunks)
            if not content:
                return "", ""
            return base64.b64encode(content).decode(), content_type
        except Exception as e:
            logger.warning(f"下载图片失败，跳过该图片: {url}: {describe_http_exception(e)}")
            return "", ""

    @staticmethod
    def _attach_images_openai(request_messages: List[Dict]) -> List[Dict]:
        """把带 images 的消息转为 OpenAI 多模态 content 数组（text + image_url）"""
        converted: List[Dict] = []
        for msg in request_messages:
            images = msg.get("images")
            if not images:
                converted.append(msg)
                continue
            parts: List[Dict[str, Any]] = [{"type": "text", "text": msg.get("content") or ""}]
            for url in images:
                parts.append({"type": "image_url", "image_url": {"url": url}})
            converted.append({**msg, "content": parts})
        return converted

    def _extract_readable_item_desc(self, value: Any) -> str:
        text = self._normalize_text(value)
        if not text:
            return "暂无商品描述"

        parsed: Any = None
        if isinstance(value, dict):
            parsed = value
        elif text.startswith("{") or text.startswith("["):
            try:
                parsed = json.loads(text)
            except Exception:
                parsed = None

        if isinstance(parsed, dict):
            for key in ("description", "desc", "item_description", "itemDesc", "content"):
                desc = self._normalize_text(parsed.get(key))
                if desc and not desc.startswith("{") and not desc.startswith("["):
                    return self._shorten_text(desc)

            detail_params = parsed.get("detail_params")
            if isinstance(detail_params, dict):
                parts = [
                    self._normalize_text(detail_params.get("title")),
                    self._normalize_text(detail_params.get("postInfo")),
                ]
            else:
                parts = [self._normalize_text(parsed.get("title"))]

            readable = "，".join(part for part in parts if part)
            return self._shorten_text(readable) if readable else "暂无商品描述"

        if text.startswith("{") or text.startswith("["):
            return "暂无商品描述"

        return self._shorten_text(text)

    def _build_openai_messages(self, messages: List[Dict]) -> List[Dict]:
        patched_messages = []
        direct_rule = "重要：只输出给买家的最终回复文本，不要输出思考过程、分析过程或解释，回复控制在40字以内。"
        has_system = False
        for msg in messages:
            if msg.get("role") == "system" and not has_system:
                has_system = True
                content = self._normalize_text(msg.get("content"))
                patched_messages.append({**msg, "content": f"{content}\n{direct_rule}" if content else direct_rule})
            else:
                patched_messages.append(msg)
        if not has_system:
            patched_messages.insert(0, {"role": "system", "content": direct_rule})
        return patched_messages

    def _convert_messages_to_text_parts(self, messages: List[Dict]) -> List[Dict]:
        converted_messages = []
        for msg in messages:
            content = msg.get("content")
            if isinstance(content, str):
                converted_messages.append({**msg, "content": [{"type": "text", "text": content}]})
            else:
                converted_messages.append(msg)
        return converted_messages

    async def _create_openai_completion(
        self,
        client: Any,
        settings: Dict,
        messages: List[Dict],
        max_tokens: int,
        temperature: float,
        disable_thinking: bool,
    ) -> Any:
        kwargs: Dict[str, Any] = {
            "model": settings["model_name"],
            "messages": messages,
            "max_tokens": max_tokens,
            "temperature": temperature,
        }
        if disable_thinking:
            kwargs["extra_body"] = {"enable_thinking": False}
        return await client.chat.completions.create(**kwargs)

    async def _create_openai_completion_with_fallbacks(
        self,
        client: Any,
        settings: Dict,
        messages: List[Dict],
        max_tokens: int,
        temperature: float,
    ) -> Any:
        from openai import BadRequestError

        text_part_messages = self._convert_messages_to_text_parts(messages)
        attempts = [
            ("字符串content+禁用思考", messages, True),
            ("字符串content", messages, False),
            ("数组content+禁用思考", text_part_messages, True),
            ("数组content", text_part_messages, False),
        ]
        last_error: Optional[BadRequestError] = None
        for label, attempt_messages, disable_thinking in attempts:
            try:
                return await self._create_openai_completion(
                    client=client,
                    settings=settings,
                    messages=attempt_messages,
                    max_tokens=max_tokens,
                    temperature=temperature,
                    disable_thinking=disable_thinking,
                )
            except BadRequestError as exc:
                last_error = exc
                logger.info(
                    f"OpenAI API请求方式被拒绝，尝试下一种方式: {label}, "
                    f"model={settings.get('model_name')}: {describe_http_exception(exc)}"
                )
        if last_error:
            raise last_error
        raise RuntimeError("OpenAI API请求失败")

    async def _get_chat_lock(self, chat_id: str) -> asyncio.Lock:
        """获取指定chat_id的锁"""
        async with self._chat_locks_lock:
            current_time = time.time()
            
            # 定期清理过期的锁（当锁数量超过阈值时）
            if len(self._chat_locks) > self._chat_locks_max_size:
                await self._cleanup_expired_chat_locks(current_time)
            
            if chat_id not in self._chat_locks:
                self._chat_locks[chat_id] = asyncio.Lock()
            
            # 更新使用时间
            self._chat_locks_usage_time[chat_id] = current_time
            return self._chat_locks[chat_id]
    
    async def _cleanup_expired_chat_locks(self, current_time: float = None):
        """清理过期的聊天锁（防止内存泄漏）"""
        if current_time is None:
            current_time = time.time()
        
        expired_keys = [
            chat_id for chat_id, usage_time in self._chat_locks_usage_time.items()
            if current_time - usage_time > self._chat_locks_expire_time
        ]
        
        for chat_id in expired_keys:
            # 只清理未被持有的锁
            lock = self._chat_locks.get(chat_id)
            if lock and not lock.locked():
                self._chat_locks.pop(chat_id, None)
                self._chat_locks_usage_time.pop(chat_id, None)
        
        if expired_keys:
            logger.debug(f"AI回复引擎清理了 {len(expired_keys)} 个过期聊天锁")
    
    async def cleanup_chat_locks(self):
        """公开的清理方法，可在外部定期调用"""
        async with self._chat_locks_lock:
            await self._cleanup_expired_chat_locks()
    
    def detect_intent(self, message: str, cookie_id: str) -> str:
        """检测用户消息意图（基于关键词的本地检测）

        只识别「议价」意图：明确要求让利/砍价的话术才返回 price，
        触发固定拒绝。问价话术（多少钱/价格/报价/出吗等）不在此列，
        未命中议价词的消息落到 default，由 AI 正常回答价格。

        Args:
            message: 用户消息
            cookie_id: 账号ID

        Returns:
            意图类型: price/tech/default
        """
        try:
            msg_lower = message.lower()

            # 议价关键词：买家明确索要让利
            bargain_keywords = [
                # 直接砍价
                "便宜", "优惠", "打折", "折扣", "刀", "砍",
                # 要求降价/减少
                "降价", "降点", "能少", "少点", "少一点", "再少", "最少",
                "让点", "让一点", "让价",
                # 抹零、运费
                "抹零", "抹个零", "包邮", "包个邮",
                # 探底线属于砍价前奏
                "最低", "底价", "实诚价",
            ]
            # 报价式议价：「80可以吗」「500卖不卖」「108元能拿走吗」这类表达
            # 不含砍价关键词，仅靠关键词会误判为 default，导致拒绝逻辑失效
            price_patterns = (
                r"\d+\s*(?:元|块|k|w)?\s*能?\s*(?:可以吗|行吗|行不行|卖吗|卖不卖|出吗|出不出|要吗|可以|行|拿走|包邮)",
                r"(?:卖|出|收|给|报价|能到|能)\s*\d+\s*(?:元|块|k|w)?",
                r"\d+\s*(?:元|块|k|w)\s*(?:卖|出|收|给|可以|行)",
            )
            if any(kw in msg_lower for kw in bargain_keywords) or any(
                re.search(pattern, msg_lower) for pattern in price_patterns
            ):
                logger.debug(f"【{cookie_id}】本地意图检测: price (议价) ({message[:20]}...)")
                return "price"
            
            # 技术相关关键词
            tech_keywords = [
                "怎么用", "参数", "坏了", "故障", "设置", "说明书",
                "功能", "用法", "教程", "驱动"
            ]
            if any(kw in msg_lower for kw in tech_keywords):
                logger.debug(f"【{cookie_id}】本地意图检测: tech ({message[:20]}...)")
                return "tech"
            
            logger.debug(f"【{cookie_id}】本地意图检测: default ({message[:20]}...)")
            return "default"
            
        except Exception as e:
            logger.error(f"【{cookie_id}】本地意图检测失败: {e}")
            return "default"
    
    async def _get_account(self, cookie_id: str, db_session: AsyncSession) -> Optional[XYAccount]:
        """获取账号信息"""
        stmt = select(XYAccount).where(XYAccount.account_id == cookie_id)
        result = await db_session.execute(stmt)
        return result.scalars().first()
    
    def _is_time_in_range(self, start_str: str, end_str: str) -> bool:
        """判断当前北京时间是否在指定范围内"""
        if not start_str or not end_str:
            return True
        try:
            from datetime import datetime, timezone, timedelta, time
            # 获取当前北京时间
            tz_bj = timezone(timedelta(hours=8))
            now_bj = datetime.now(tz_bj)
            current_time = now_bj.time()

            # 解析开始和结束时间
            def parse_time_str(t_str: str) -> time:
                parts = [int(p) for p in t_str.split(":")]
                if len(parts) == 2:
                    return time(parts[0], parts[1])
                elif len(parts) >= 3:
                    return time(parts[0], parts[1], parts[2])
                raise ValueError(f"Invalid time format: {t_str}")

            start_time = parse_time_str(start_str)
            end_time = parse_time_str(end_str)

            if start_time <= end_time:
                return start_time <= current_time <= end_time
            else:
                # 跨天情况 (例如 22:00 到 06:00)
                return current_time >= start_time or current_time <= end_time
        except Exception as e:
            logger.error(f"时间范围解析判断失败: {start_str} - {end_str}, error: {e}")
            return True

    async def is_ai_enabled(self, cookie_id: str, db_session: AsyncSession) -> bool:
        """检查指定账号是否启用AI回复（同时检查API Key是否配置及时间范围）"""
        try:
            account = await self._get_account(cookie_id, db_session)
            if not account:
                return False
            
            # 从账号的 metadata_json 中获取AI设置
            ai_settings = (account.metadata_json or {}).get("ai_reply_settings") or {}
            
            # 检查AI是否启用（兼容历史 enabled 字段）
            settings = self._extract_ai_settings(ai_settings)
            if not settings.get("ai_enabled"):
                return False
            
            missing_fields = get_ai_settings_missing_fields(settings)
            if missing_fields:
                logger.warning(f"【{cookie_id}】AI已启用但配置未填写完整，跳过AI回复: {'、'.join(missing_fields)}")
                return False
            
            # 检查启用时间范围
            start_str = settings.get("ai_time_range_start", "")
            end_str = settings.get("ai_time_range_end", "")
            if not self._is_time_in_range(start_str, end_str):
                logger.info(f"【{cookie_id}】当前时间不在AI启用时间段（{start_str} - {end_str}）内，跳过AI回复")
                return False
            
            return True
        except Exception as e:
            logger.error(f"【{cookie_id}】检查AI启用状态失败: {e}")
            return False
    
    async def get_ai_settings(self, cookie_id: str, db_session: AsyncSession) -> Dict[str, Any]:
        """获取AI回复设置"""
        try:
            account = await self._get_account(cookie_id, db_session)
            if not account:
                return self._get_default_settings()
            
            # 从账号的 metadata_json 中获取AI设置
            ai_settings = (account.metadata_json or {}).get("ai_reply_settings") or {}
            
            if not ai_settings:
                return self._get_default_settings()
            
            return self._extract_ai_settings(ai_settings)
        except Exception as e:
            logger.error(f"【{cookie_id}】获取AI设置失败: {e}")
            return self._get_default_settings()
    
    def _get_default_settings(self) -> Dict[str, Any]:
        """获取默认AI设置"""
        return {
            "ai_enabled": False,
            "provider_type": "openai_compatible",
            "api_key": "",
            "base_url": DEFAULT_AI_BASE_URL,
            "model_name": "qwen-plus",
            "custom_prompts": "",
            "ai_time_range_start": "",
            "ai_time_range_end": "",
            "manual_reply_ai_pause_enabled": False,
            # 视觉识别：开启后买家发来的图片URL转为多模态消息发给视觉模型
            "vision_enabled": False,
            "manual_reply_ai_pause_minutes": 10,
        }

    def _extract_ai_settings(self, ai_settings: Dict[str, Any]) -> Dict[str, Any]:
        payload = self._get_default_settings()
        payload.update({k: v for k, v in (ai_settings or {}).items() if v is not None})
        payload["ai_enabled"] = read_ai_enabled(ai_settings)
        payload["provider_type"] = normalize_ai_provider_type(
            payload.get("provider_type"),
            payload.get("base_url"),
            payload.get("model_name"),
        )
        payload["api_key"] = decrypt_secret(clean_ai_text(payload.get("api_key")))
        payload["base_url"] = clean_ai_text(payload.get("base_url"))
        payload["model_name"] = clean_ai_text(payload.get("model_name"))
        payload["custom_prompts"] = payload.get("custom_prompts") or ""
        payload["ai_time_range_start"] = payload.get("ai_time_range_start") or ""
        payload["ai_time_range_end"] = payload.get("ai_time_range_end") or ""
        payload["manual_reply_ai_pause_enabled"] = bool(
            payload.get("manual_reply_ai_pause_enabled", False)
        )
        payload["vision_enabled"] = bool(payload.get("vision_enabled", False))
        payload["manual_reply_ai_pause_minutes"] = max(
            1, min(1440, int(payload.get("manual_reply_ai_pause_minutes", 10) or 10))
        )
        return payload
    
    def _get_api_provider_name(self, settings: Dict) -> str:
        """识别AI服务商名称（用于日志显示）"""
        return get_ai_provider_name(
            settings.get("provider_type"),
            settings.get("base_url"),
            settings.get("model_name"),
        )

    async def _call_openai_api(
        self,
        settings: Dict,
        messages: List[Dict],
        max_tokens: int = 8192,
        temperature: float = 0.5,
    ) -> str:
        """调用OpenAI兼容API"""
        try:
            from openai import AsyncOpenAI

            base_url = normalize_openai_base_url(settings["base_url"])
            target = await resolve_public_target(base_url, "AI接口地址")
            # 不跟随重定向：跳转目标未经过公网地址校验。
            # OpenAI SDK 内部自行发送请求，max_response_bytes 让 SDK 的非流式请求
            # 同样受限读取响应体（超限抛 ValueError）
            async with pinned_httpx_client(
                target,
                timeout=httpx.Timeout(600.0, connect=5.0),
                follow_redirects=False,
                max_response_bytes=TEXT_RESPONSE_MAX_BYTES,
                label="AI接口地址",
            ) as http_client:
                async with AsyncOpenAI(
                    api_key=settings["api_key"],
                    base_url=base_url,
                    http_client=http_client,
                ) as client:
                    request_messages = self._attach_images_openai(self._build_openai_messages(messages))
                    response = await self._create_openai_completion_with_fallbacks(
                        client=client,
                        settings=settings,
                        messages=request_messages,
                        max_tokens=max_tokens,
                        temperature=temperature,
                    )

                    choice = response.choices[0]
                    message = choice.message
                    reply_text = self._normalize_text(message.content)
                    if not reply_text:
                        message_keys = []
                        try:
                            message_data = message.model_dump()
                            message_keys = [key for key, val in message_data.items() if val]
                        except Exception:
                            message_keys = []
                        logger.warning(
                            f"OpenAI API返回空内容: finish_reason={getattr(choice, 'finish_reason', None)}, message字段={message_keys}"
                        )
                        if getattr(choice, "finish_reason", None) == "length":
                            retry_max_tokens = max(max_tokens * 2, 1024)
                            logger.warning(
                                f"OpenAI API输出被截断，使用 max_tokens={retry_max_tokens} 重试一次"
                            )
                            retry_response = await self._create_openai_completion_with_fallbacks(
                                client=client,
                                settings=settings,
                                messages=request_messages,
                                max_tokens=retry_max_tokens,
                                temperature=temperature,
                            )
                            retry_choice = retry_response.choices[0]
                            retry_message = retry_choice.message
                            reply_text = self._normalize_text(retry_message.content)
                            if not reply_text:
                                retry_keys = []
                                try:
                                    retry_data = retry_message.model_dump()
                                    retry_keys = [key for key, val in retry_data.items() if val]
                                except Exception:
                                    retry_keys = []
                                logger.warning(
                                    f"OpenAI API重试后仍返回空内容: finish_reason={getattr(retry_choice, 'finish_reason', None)}, message字段={retry_keys}"
                                )
                    return reply_text

        except Exception as e:
            logger.error(f"OpenAI API调用失败: {describe_http_exception(e)}")
            raise
    
    async def _call_dashscope_api(
        self,
        settings: Dict,
        messages: List[Dict],
        max_tokens: int = 100,
        temperature: float = 0.7,
    ) -> str:
        """调用DashScope API"""
        try:
            base_url = settings["base_url"]
            # 保留对用户配置 base_url 的公网校验语义
            await resolve_public_target(base_url, "AI接口地址")
            if "/apps/" in base_url:
                app_id = base_url.split("/apps/")[-1].split("/")[0]
            else:
                raise ValueError("DashScope API URL中未找到app_id")
            
            url = f"https://dashscope.aliyuncs.com/api/v1/apps/{app_id}/completion"
            target = await resolve_public_target(url, "AI接口地址")

            system_content = ""
            user_content = ""
            for msg in messages:
                if msg["role"] == "system":
                    system_content = msg["content"]
                elif msg["role"] == "user":
                    user_content = msg["content"]
                    if msg.get("images"):
                        # DashScope应用协议不支持直传图片，保持URL文本行为
                        logger.info("DashScope应用不支持直传图片，本条消息仅按文本处理")
            
            if system_content and user_content:
                prompt = f"{system_content}\n\n用户问题：{user_content}\n\n请直接回答用户的问题："
            elif user_content:
                prompt = user_content
            else:
                prompt = "\n".join([f"{msg['role']}: {msg['content']}" for msg in messages])
            
            data = {
                "input": {"prompt": prompt},
                "parameters": {"max_tokens": max_tokens, "temperature": temperature},
                "debug": {},
            }
            headers = {
                "Authorization": f"Bearer {settings['api_key']}",
                "Content-Type": "application/json",
            }
            
            async with pinned_httpx_client(
                target, timeout=30.0, follow_redirects=False
            ) as client:
                # 流式读取并限制响应体大小，不跟随重定向（重定向 / 超限抛 ValueError）
                response = await read_httpx_limited(
                    client, "POST", url, headers=headers, json=data,
                    max_bytes=TEXT_RESPONSE_MAX_BYTES, label="AI接口地址",
                )
                response.raise_for_status()
                result = response.json()
            
            if "output" in result and "text" in result["output"]:
                reply_text = self._normalize_text(result["output"]["text"])
                if not reply_text:
                    logger.warning("DashScope API返回空内容")
                return reply_text
            else:
                raise Exception(f"DashScope API响应格式错误: {result}")
                
        except Exception as e:
            logger.error(f"DashScope API调用失败: {describe_http_exception(e)}")
            raise
    
    async def _call_gemini_api(
        self,
        settings: Dict,
        messages: List[Dict],
        max_tokens: int = 100,
        temperature: float = 0.7,
    ) -> str:
        """调用Gemini API"""
        try:
            api_key = settings["api_key"]
            model_name = settings["model_name"]
            base_url = settings.get("base_url", "")
            
            url = build_gemini_url(base_url, f"/models/{model_name}:generateContent")
            target = await resolve_public_target(url, "AI接口地址")

            system_instruction = ""
            user_text_parts: List[str] = []
            image_parts: List[Dict[str, Any]] = []

            for msg in messages:
                if msg["role"] == "system":
                    system_instruction = msg["content"]
                elif msg["role"] == "user":
                    user_text_parts.append(msg["content"])
                    # 视觉识别：Gemini 需要 base64 inline_data，下载图片转换
                    for image_url in msg.get("images") or []:
                        data, mime = await self._download_image_b64(image_url)
                        if data:
                            image_parts.append({"inline_data": {"mime_type": mime, "data": data}})

            user_content = "\n".join(user_text_parts)

            if not user_content:
                raise ValueError("未在消息中找到用户内容")

            payload = {
                "contents": [
                    {
                        "role": "user",
                        "parts": [{"text": user_content}] + image_parts,
                    }
                ],
                "generationConfig": {
                    "temperature": temperature,
                    "maxOutputTokens": max_tokens,
                },
            }
            
            if system_instruction:
                payload["systemInstruction"] = {
                    "parts": [{"text": system_instruction}]
                }
            
            # 密钥走请求头，不放进 URL 查询串（避免随完整 URL 进入日志）
            headers = {"Content-Type": "application/json", "x-goog-api-key": api_key}
            
            async with pinned_httpx_client(
                target, timeout=30.0, follow_redirects=False
            ) as client:
                # 流式读取并限制响应体大小，不跟随重定向（重定向 / 超限抛 ValueError）
                response = await read_httpx_limited(
                    client, "POST", url, headers=headers, json=payload,
                    max_bytes=TEXT_RESPONSE_MAX_BYTES, label="AI接口地址",
                )
                response.raise_for_status()
                result = response.json()
            
            reply_text = result["candidates"][0]["content"]["parts"][0]["text"]
            normalized_reply = self._normalize_text(reply_text)
            if not normalized_reply:
                logger.warning("Gemini API返回空内容")
            return normalized_reply
            
        except Exception as e:
            logger.error(f"Gemini API调用失败: {describe_http_exception(e)}")
            raise
    
    async def _call_anthropic_api(
        self,
        settings: Dict,
        messages: List[Dict],
        max_tokens: int = 100,
        temperature: float = 0.7,
    ) -> str:
        """调用Anthropic Claude官方API"""
        try:
            api_key = settings["api_key"]
            model_name = settings["model_name"]
            base_url = settings.get("base_url", "")
            
            url = build_anthropic_url(base_url, "/messages")
            target = await resolve_public_target(url, "AI接口地址")
            
            system_content = ""
            user_messages: List[Dict[str, Any]] = []
            for msg in messages:
                role = msg.get("role")
                content = msg.get("content", "")
                if role == "system":
                    system_content = content
                elif role in ("user", "assistant"):
                    images = msg.get("images") or []
                    if images:
                        # 视觉识别：Claude 支持 URL source 图片块（2024-10+ 接口）
                        blocks: List[Dict[str, Any]] = [
                            {"type": "image", "source": {"type": "url", "url": image_url}}
                            for image_url in images
                        ]
                        blocks.append({"type": "text", "text": content or ""})
                        user_messages.append({"role": role, "content": blocks})
                    else:
                        user_messages.append({"role": role, "content": content})
            
            payload: Dict[str, Any] = {
                "model": model_name,
                "max_tokens": max_tokens,
                "temperature": temperature,
                "messages": user_messages or [{"role": "user", "content": ""}],
            }
            if system_content:
                payload["system"] = system_content
            
            headers = {
                "x-api-key": api_key,
                "anthropic-version": "2023-06-01",
                "Content-Type": "application/json",
            }
            
            async with pinned_httpx_client(
                target, timeout=30.0, follow_redirects=False
            ) as client:
                # 流式读取并限制响应体大小，不跟随重定向（重定向 / 超限抛 ValueError）
                response = await read_httpx_limited(
                    client, "POST", url, headers=headers, json=payload,
                    max_bytes=TEXT_RESPONSE_MAX_BYTES, label="AI接口地址",
                )
                response.raise_for_status()
                result = response.json()
            
            content_parts = result.get("content", []) if isinstance(result, dict) else []
            for item in content_parts:
                if isinstance(item, dict) and item.get("type") == "text" and item.get("text"):
                    reply_text = self._normalize_text(item["text"])
                    if not reply_text:
                        logger.warning("Anthropic API返回空内容")
                    return reply_text
            raise RuntimeError(f"Anthropic API响应格式错误: {result}")
            
        except Exception as e:
            logger.error(f"Anthropic API调用失败: {describe_http_exception(e)}")
            raise

    async def generate_reply(
        self,
        message: str,
        item_info: Dict[str, Any],
        chat_id: str,
        cookie_id: str,
        user_id: str,
        item_id: str,
        db_session: AsyncSession,
        skip_wait: bool = False,
    ) -> Optional[str]:
        """生成AI回复
        
        Args:
            message: 用户消息
            item_info: 商品信息
            chat_id: 聊天ID
            cookie_id: 账号ID
            user_id: 用户ID
            item_id: 商品ID
            db_session: 数据库会话
            skip_wait: 是否跳过等待（默认False）
            
        Returns:
            AI回复或None
        """
        try:
            # 商品级开关：只有开启AI的商品才走AI，其余直接回落到关键词/默认回复
            if not item_info.get("ai_reply_enabled"):
                logger.info(f"【{cookie_id}】商品 {item_id} 未开启AI回复，跳过AI")
                return None

            # 检查AI是否启用
            if not await self.is_ai_enabled(cookie_id, db_session):
                return None
            
            # 检测意图
            intent = self.detect_intent(message, cookie_id)
            logger.info(f"【{cookie_id}】检测到意图: {intent}")
            
            # 保存用户消息到数据库
            now = datetime.now(timezone.utc)
            user_message = AIChatMessage(
                chat_id=chat_id,
                cookie_id=cookie_id,
                user_id=user_id,
                item_id=item_id,
                role="user",
                content=message,
                intent=intent,
                created_at=now,
            )
            db_session.add(user_message)
            await db_session.commit()
            message_created_at = now
            
            # 防抖：等买家把话说完再回复。每 1 秒检查一次最新消息时间，
            # 安静超过设定秒数才继续；总等待有上限，避免刷屏导致迟迟不回复
            if not skip_wait:
                logger.info(
                    f"【{cookie_id}】消息已保存，等待 {AI_REPLY_DEBOUNCE_QUIET_SECONDS} 秒收集后续消息"
                )
                waited = 0
                while waited < AI_REPLY_DEBOUNCE_MAX_SECONDS:
                    await asyncio.sleep(AI_REPLY_DEBOUNCE_STEP_SECONDS)
                    waited += AI_REPLY_DEBOUNCE_STEP_SECONDS
                    latest_time = (
                        await db_session.execute(
                            select(func.max(AIChatMessage.created_at)).where(
                                AIChatMessage.chat_id == chat_id,
                                AIChatMessage.cookie_id == cookie_id,
                                AIChatMessage.role == "user",
                            )
                        )
                    ).scalar()
                    latest_dt = _as_utc(latest_time)
                    if latest_dt is None:
                        break
                    idle_seconds = (datetime.now(timezone.utc) - latest_dt).total_seconds()
                    if idle_seconds >= AI_REPLY_DEBOUNCE_QUIET_SECONDS:
                        break

            # 获取chat锁，确保同一对话串行处理
            chat_lock = await self._get_chat_lock(chat_id)

            async with chat_lock:
                # 同一批消息只允许最后一条触发的调用生成回复：
                # 已被上一批回复覆盖的消息直接跳过，避免逐条回复
                watermark = self._reply_watermarks.get((cookie_id, chat_id))
                if watermark and message_created_at and message_created_at <= watermark:
                    logger.info(f"【{cookie_id}】消息已包含在上一批回复中，跳过当前消息")
                    return None

                # 拉取本轮待回复的买家消息，合并成一次 AI 请求
                batch_threshold = datetime.now(timezone.utc) - timedelta(
                    seconds=AI_REPLY_BATCH_WINDOW_SECONDS
                )
                if watermark and watermark > batch_threshold:
                    batch_threshold = watermark
                batch_stmt = (
                    select(AIChatMessage.content, AIChatMessage.created_at)
                    .where(
                        AIChatMessage.chat_id == chat_id,
                        AIChatMessage.cookie_id == cookie_id,
                        AIChatMessage.role == "user",
                        AIChatMessage.created_at >= batch_threshold,
                    )
                    .order_by(AIChatMessage.created_at.asc())
                )
                batch_rows = (await db_session.execute(batch_stmt)).all()
                if batch_rows:
                    batch_contents = [row[0] for row in batch_rows if row[0]]
                    latest_message_time = _as_utc(batch_rows[-1][1]) or message_created_at
                else:
                    batch_contents = [message]
                    latest_message_time = message_created_at
                if len(batch_contents) > 1:
                    message = "买家连续发来多条消息，请合并理解后统一回复：\n" + "\n".join(
                        f"{index}. {content}"
                        for index, content in enumerate(batch_contents, 1)
                    )
                    # 合并后重新判定意图，避免按单条消息误判
                    intent = self.detect_intent(message, cookie_id)
                    logger.info(
                        f"【{cookie_id}】合并 {len(batch_contents)} 条消息统一回复，意图={intent}"
                    )
                
                # 获取AI设置
                settings = await self.get_ai_settings(cookie_id, db_session)
                if not settings.get("ai_enabled"):
                    return None
                if (
                    settings.get("manual_reply_ai_pause_enabled")
                    and pause_manager.is_ai_reply_paused(cookie_id, user_id, item_id)
                ):
                    logger.info(
                        f"【{cookie_id}】AI 回复前检测到人工回复暂停：buyer_id={user_id}, item_id={item_id}"
                    )
                    return None
                
                # 获取对话历史
                context_stmt = (
                    select(AIChatMessage.role, AIChatMessage.content)
                    .where(
                        AIChatMessage.chat_id == chat_id,
                        AIChatMessage.cookie_id == cookie_id,
                    )
                    .order_by(AIChatMessage.created_at.desc())
                    .limit(20)
                )
                context_result = await db_session.execute(context_stmt)
                context_rows = context_result.all()
                context = [{"role": row[0], "content": row[1]} for row in reversed(context_rows)]
                
                # 不支持议价：价格意图直接固定拒绝，不经大模型生成，
                # 杜绝任何降价承诺；其余意图正常走 AI 回复
                if intent == "price":
                    logger.info(f"【{cookie_id}】检测到议价/价格意图，直接拒绝议价")
                    refuse_reply = self._build_no_bargain_reply(item_info)

                    # 保存拒绝回复
                    refuse_message = AIChatMessage(
                        chat_id=chat_id,
                        cookie_id=cookie_id,
                        user_id=user_id,
                        item_id=item_id,
                        role="assistant",
                        content=refuse_reply,
                        intent=intent,
                        created_at=datetime.now(timezone.utc),
                    )
                    db_session.add(refuse_message)
                    await db_session.commit()
                    # 本批消息已用拒绝回复覆盖，记下水位避免逐条重复回复
                    self._reply_watermarks[(cookie_id, chat_id)] = (
                        latest_message_time or message_created_at
                    )
                    return refuse_reply

                # 恶意刷消息防护：每买家每日 AI 调用次数上限，超限当天回落默认回复
                if self._check_buyer_daily_limit(cookie_id, user_id):
                    logger.info(
                        f"【{cookie_id}】买家 {user_id} 今日AI调用已达上限"
                        f"({AI_REPLY_DAILY_LIMIT_PER_BUYER})，跳过AI回复"
                    )
                    return None

                # 构建提示词
                custom_prompts = settings.get("custom_prompts", "")
                if isinstance(custom_prompts, str) and custom_prompts:
                    try:
                        custom_prompts = json.loads(custom_prompts)
                    except Exception:
                        custom_prompts = {}
                elif not isinstance(custom_prompts, dict):
                    custom_prompts = {}
                
                system_prompt = custom_prompts.get(
                    intent, self.default_prompts.get(intent, self.default_prompts["default"])
                )
                
                # 构建商品信息
                item_desc = f"商品标题: {self._shorten_text(item_info.get('title', '未知'), 120)}\n"
                item_desc += f"商品价格: {item_info.get('price', '未知')}元\n"
                item_desc += f"商品描述: {self._extract_readable_item_desc(item_info.get('desc'))}"
                
                # 添加商品AI提示词
                ai_prompt = item_info.get('ai_prompt', '')
                if ai_prompt:
                    # 商品AI提示词（模板应用后的成品）可能很长（如门店清单），
                    # 上限放宽到 3000 字，避免规则被截断后 AI 按残缺规则回答
                    item_desc += f"\n商品特殊说明: {self._shorten_text(ai_prompt, 3000)}"

                # 库存信息：仅在有数据时注入；数据只含 有货/无货，
                # 不给具体数量，杜绝模型向买家透露库存数
                stock_text = self._shorten_text(item_info.get("stock_text", ""), 800)
                if stock_text:
                    item_desc += (
                        "\n库存信息（回答是否有货问题时以下列数据为准，"
                        "标注「无货」的规格必须如实告知暂无库存，不得答复有货；"
                        "也不要向买家透露任何具体库存数量）：\n"
                        f"{stock_text}"
                    )
                
                logger.info(f"[AI回复] 商品信息构建完成: {item_desc}")
                
                # 构建对话历史
                context_str = "\n".join([
                    f"{msg['role']}: {msg['content']}" for msg in context[-10:]
                ])
                
                # 构建用户消息
                # 视觉识别：开启且买家消息含图片URL时，把URL抽出转图片消息，
                # 文本里用占位描述替代（避免URL重复占用token）
                vision_enabled = bool(settings.get("vision_enabled"))
                image_urls = self._extract_image_urls(message) if vision_enabled else []
                buyer_message_text = message
                if image_urls:
                    stripped = message
                    for url in image_urls:
                        stripped = stripped.replace(url, "")
                    stripped = stripped.strip()
                    buyer_message_text = (
                        f"买家发来了 {len(image_urls)} 张图片（见附带图片）"
                        if not stripped
                        else f"买家发来了 {len(image_urls)} 张图片（见附带图片），并附文字：{stripped}"
                    )
                user_prompt = f"""商品信息：
{item_desc}

对话历史：
{context_str}

用户消息：{buyer_message_text}

请根据以上信息生成回复："""

                messages = [
                    {"role": "system", "content": system_prompt},
                    {"role": "user", "content": user_prompt, **({"images": image_urls} if image_urls else {})},
                ]
                
                # 调用AI生成回复
                reply = None
                
                # 检查API Key是否配置（必须是非空字符串）
                api_key = (settings.get("api_key") or "").strip()
                if not api_key:
                    logger.warning(f"【{cookie_id}】API Key未配置，跳过AI调用")
                    return None
                
                # 识别AI服务商
                provider_name = self._get_api_provider_name(settings)
                logger.info(f"【{cookie_id}】AI设置: 服务商={provider_name}, model={settings.get('model_name')}, api_key长度={len(api_key)}")
                
                provider_type = normalize_ai_provider_type(
                    settings.get("provider_type"),
                    settings.get("base_url"),
                    settings.get("model_name"),
                )
                logger.info(f"【{cookie_id}】使用{provider_name} API生成回复 (provider_type={provider_type})")
                if provider_type == "dashscope_app":
                    reply = await self._call_dashscope_api(settings, messages)
                elif provider_type == "gemini":
                    reply = await self._call_gemini_api(settings, messages)
                elif provider_type == "anthropic":
                    reply = await self._call_anthropic_api(settings, messages)
                else:
                    reply = await self._call_openai_api(settings, messages)
                
                if reply:
                    # 二次检测：大模型返回后，若人工已介入暂停，则放弃本次回复
                    if (
                        pause_manager.is_chat_paused(chat_id, cookie_id)
                        or (
                            settings.get("manual_reply_ai_pause_enabled")
                            and pause_manager.is_ai_reply_paused(cookie_id, user_id, item_id)
                        )
                    ):
                        logger.info(f"【{cookie_id}】AI回复生成成功，但检测到会话 {chat_id} 已被人工介入暂停，跳过保存和发送")
                        return None

                    # 保存AI回复（带重试机制，防止连接丢失）
                    await self._save_ai_message_with_retry(
                        cookie_id, chat_id, user_id, item_id, reply, intent
                    )
                    # 记录已回复水位：同一批消息不再逐条触发回复
                    self._reply_watermarks[(cookie_id, chat_id)] = (
                        latest_message_time or message_created_at
                    )
                    logger.info(f"【{cookie_id}】AI回复生成成功: {reply[:50]}...")
                
                return reply
                
        except Exception as e:
            # HTTP 客户端异常只记录类型、状态码与去掉查询串的地址（避免密钥随 URL 进入日志）
            logger.error(f"【{cookie_id}】AI回复生成失败: {describe_http_exception(e)}")
            return None
    
    async def _save_ai_message_with_retry(
        self,
        cookie_id: str,
        chat_id: str,
        user_id: str,
        item_id: str,
        content: str,
        intent: str,
        max_retry: int = 3
    ) -> bool:
        """保存AI聊天消息（带重试机制）
        
        Args:
            cookie_id: Cookie ID
            chat_id: 会话ID
            user_id: 用户ID
            item_id: 商品ID
            content: 消息内容
            intent: 意图
            max_retry: 最大重试次数
        Returns:
            是否保存成功
        """
        for attempt in range(max_retry):
            try:
                async with async_session_maker() as db_session:
                    ai_message = AIChatMessage(
                        chat_id=chat_id,
                        cookie_id=cookie_id,
                        user_id=user_id,
                        item_id=item_id,
                        role="assistant",
                        content=content,
                        intent=intent,
                        created_at=datetime.now(timezone.utc),
                    )
                    db_session.add(ai_message)
                    await db_session.commit()
                    return True
            except Exception as e:
                if attempt < max_retry - 1:
                    logger.warning(f"【{cookie_id}】保存AI消息失败，重试({attempt + 1}/{max_retry}): {type(e).__name__}")
                    await asyncio.sleep(0.5)
                else:
                    logger.error(f"【{cookie_id}】保存AI消息最终失败: {type(e).__name__}: {e}")
        return False


# 全局AI回复引擎实例
_ai_reply_engine: Optional[AIReplyEngine] = None


def get_ai_reply_engine() -> AIReplyEngine:
    """获取全局AI回复引擎"""
    global _ai_reply_engine
    if _ai_reply_engine is None:
        _ai_reply_engine = AIReplyEngine.get_instance()
    return _ai_reply_engine
