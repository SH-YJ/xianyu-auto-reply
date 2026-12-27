"""
飞书应答机器人服务

功能：
1. 读写飞书机器人配置（系统设置键值存储，键见 SETTING_KEYS）
2. 处理飞书回调：URL 验证、接收消息事件(im.message.receive_v1)、卡片回传交互(card.action.trigger)
3. 命令引擎：@机器人发菜单卡片，按钮点击或文本指令触发系统内容查询
4. 租户令牌缓存与卡片消息回复发送（httpx）

接入方式为公网回调 URL：飞书把事件与卡片交互推送到 /api/v1/feishu-bot/callback，
回调安全性由 verification_token 校验与可选的 encrypt_key 加解密保证（路由本身不做登录鉴权）。
"""
from __future__ import annotations

import asyncio
import base64
import hashlib
import hmac
import json
import re
import time
from dataclasses import dataclass
from typing import Any, Dict, Mapping

import httpx
from Crypto.Cipher import AES
from Crypto.Util.Padding import pad, unpad
from loguru import logger
from sqlalchemy.ext.asyncio import AsyncSession

from app.modules.analytics.services.dashboard_stats import DashboardStatsService
from app.modules.system.services.system_setting import SystemSettingService
from common.services.cards.group_buy_code_service import (
    STATUS_AVAILABLE,
    STATUS_DELIVERED,
    GroupBuyCodeService,
)

FEISHU_BASE_URL = "https://open.feishu.cn/open-apis"

# 库存卡片最多展示的商品行数，超出部分折叠为汇总提示
MAX_STOCK_ROWS = 12
# 商品标题在卡片里的展示截断长度
MAX_STOCK_TITLE_LEN = 24
# 回调去重缓存的有效期（秒），覆盖飞书超时重试窗口
CALLBACK_DEDUP_TTL = 600
# 回调签名时间戳最大允许偏差（秒），防止旧请求重放
FEISHU_SIGNATURE_MAX_SKEW_SECONDS = 300

_SETTING_ENABLED_KEY = "feishu_bot.enabled"
_SETTING_MODE_KEY = "feishu_bot.mode"
_SETTING_APP_ID_KEY = "feishu_bot.app_id"
_SETTING_APP_SECRET_KEY = "feishu_bot.app_secret"
_SETTING_VERIFICATION_TOKEN_KEY = "feishu_bot.verification_token"
_SETTING_ENCRYPT_KEY_KEY = "feishu_bot.encrypt_key"

# 接入模式：callback-公网请求地址回调；long_connection-WebSocket 长连接（无需公网地址）
BOT_MODE_CALLBACK = "callback"
BOT_MODE_LONG_CONNECTION = "long_connection"
BOT_MODES = (BOT_MODE_CALLBACK, BOT_MODE_LONG_CONNECTION)

ALL_SETTING_KEYS = (
    _SETTING_ENABLED_KEY,
    _SETTING_MODE_KEY,
    _SETTING_APP_ID_KEY,
    _SETTING_APP_SECRET_KEY,
    _SETTING_VERIFICATION_TOKEN_KEY,
    _SETTING_ENCRYPT_KEY_KEY,
)


class FeishuBotError(Exception):
    """飞书机器人业务错误，message 为可直接展示给管理员的中文提示。"""


@dataclass(frozen=True)
class FeishuBotConfig:
    """飞书机器人配置（对应系统设置键值）。"""

    enabled: bool = False
    mode: str = BOT_MODE_CALLBACK
    app_id: str = ""
    app_secret: str = ""
    verification_token: str = ""
    encrypt_key: str = ""

    @property
    def has_credentials(self) -> bool:
        return bool(self.app_id and self.app_secret)


@dataclass(frozen=True)
class BotCommand:
    """一个可执行命令：按钮 value 标识 + 文本指令关键词 + 卡片按钮文案。"""

    action: str
    label: str
    keywords: tuple[str, ...]
    description: str


# 命令注册表：新增菜单项时在此扩展 action + 查询分支即可
BOT_COMMANDS: tuple[BotCommand, ...] = (
    BotCommand(
        action="today_orders",
        label="今日订单",
        keywords=("今日订单", "今天订单", "订单", "销售额", "营业额"),
        description="今日成交单数、销售额与利润",
    ),
    BotCommand(
        action="code_stock",
        label="券码库存",
        keywords=("券码库存", "券码", "库存", "团购"),
        description="团购券码可用余量（按商品汇总）",
    ),
    BotCommand(
        action="menu",
        label="菜单",
        keywords=("菜单", "帮助", "指令", "help"),
        description="重新查看可用指令",
    ),
)

_COMMAND_BY_ACTION = {command.action: command for command in BOT_COMMANDS}
# 文本指令大小写不敏感，统一小写后精确匹配
_COMMAND_BY_KEYWORD: Dict[str, BotCommand] = {
    keyword.lower(): command
    for command in BOT_COMMANDS
    for keyword in command.keywords
}

# 租户令牌缓存：app_id -> (token, 过期时间戳)
_tenant_token_cache: Dict[str, tuple[str, float]] = {}
_tenant_token_lock = asyncio.Lock()

# 回调去重缓存：去重键 -> 过期时间戳（进程内，飞书超时重试场景足够）
_callback_dedup_cache: Dict[str, float] = {}
_callback_dedup_lock = asyncio.Lock()


# ---------------------------------------------------------------------------
# 配置读写
# ---------------------------------------------------------------------------

def _is_truthy(raw_value: object) -> bool:
    return str(raw_value or "").strip().lower() in {"true", "1", "yes", "on"}


async def load_feishu_bot_config(service: SystemSettingService) -> FeishuBotConfig:
    """从系统设置读取飞书机器人配置。"""
    settings = await service.list_settings()
    mode = str(settings.get(_SETTING_MODE_KEY) or "").strip().lower()
    if mode not in BOT_MODES:
        mode = BOT_MODE_CALLBACK
    return FeishuBotConfig(
        enabled=_is_truthy(settings.get(_SETTING_ENABLED_KEY)),
        mode=mode,
        app_id=str(settings.get(_SETTING_APP_ID_KEY) or "").strip(),
        app_secret=str(settings.get(_SETTING_APP_SECRET_KEY) or "").strip(),
        verification_token=str(settings.get(_SETTING_VERIFICATION_TOKEN_KEY) or "").strip(),
        encrypt_key=str(settings.get(_SETTING_ENCRYPT_KEY_KEY) or "").strip(),
    )


def validate_feishu_bot_config(
    *,
    enabled: bool,
    mode: str,
    app_id: str,
    app_secret: str,
    verification_token: str,
    encrypt_key: str,
) -> str | None:
    """校验机器人配置，返回错误提示；None 表示通过。"""
    if mode not in BOT_MODES:
        return "接入模式无效，请选择请求地址回调或长连接"
    if app_id and not app_id.startswith("cli_"):
        return "App ID 应以 cli_ 开头，请到飞书开发者后台-凭证与基础信息复制"
    if enabled:
        if not app_id or not app_secret:
            return "启用机器人前请先填写 App ID 与 App Secret"
        if mode == BOT_MODE_CALLBACK and not verification_token:
            return "请求地址回调模式启用前请先填写 Verification Token（事件与回调页-加密策略处获取）"
    if app_secret and len(app_secret) < 16:
        return "App Secret 格式不正确"
    if verification_token and len(verification_token) < 16:
        return "Verification Token 格式不正确"
    return None


async def save_feishu_bot_config(
    service: SystemSettingService,
    *,
    enabled: bool,
    mode: str,
    app_id: str,
    app_secret: str,
    verification_token: str,
    encrypt_key: str,
) -> None:
    """保存机器人配置并清理对应凭证的令牌缓存。"""
    await service.set_settings(
        {
            _SETTING_ENABLED_KEY: ("true" if enabled else "false", None),
            _SETTING_MODE_KEY: (mode if mode in BOT_MODES else BOT_MODE_CALLBACK, None),
            _SETTING_APP_ID_KEY: (app_id.strip(), None),
            _SETTING_APP_SECRET_KEY: (app_secret.strip(), None),
            _SETTING_VERIFICATION_TOKEN_KEY: (verification_token.strip(), None),
            _SETTING_ENCRYPT_KEY_KEY: (encrypt_key.strip(), None),
        }
    )
    async with _tenant_token_lock:
        _tenant_token_cache.pop(app_id.strip(), None)


async def test_feishu_credentials(
    *,
    app_id: str,
    app_secret: str,
) -> None:
    """校验凭证可用性（获取租户令牌），失败抛 FeishuBotError。"""
    await _get_tenant_token(app_id=app_id, app_secret=app_secret, force_refresh=True)


# ---------------------------------------------------------------------------
# 租户令牌与消息发送
# ---------------------------------------------------------------------------

async def _get_tenant_token(*, app_id: str, app_secret: str, force_refresh: bool = False) -> str:
    """获取并缓存 tenant_access_token（提前 120 秒过期）。"""
    if not app_id or not app_secret:
        raise FeishuBotError("飞书机器人未配置 App ID / App Secret")

    async with _tenant_token_lock:
        cached = _tenant_token_cache.get(app_id)
        if cached and not force_refresh and cached[1] > time.time() + 120:
            return cached[0]

        try:
            async with httpx.AsyncClient(timeout=10) as client:
                response = await client.post(
                    f"{FEISHU_BASE_URL}/auth/v3/tenant_access_token/internal",
                    json={"app_id": app_id, "app_secret": app_secret},
                )
                data = response.json()
        except Exception as exc:  # noqa: BLE001 - 网络异常统一转业务提示
            raise FeishuBotError(f"连接飞书开放平台失败：{exc}") from exc

        token = str(data.get("tenant_access_token") or "")
        if data.get("code") not in (0, None) or not token:
            raise FeishuBotError(f"获取飞书租户令牌失败：{data.get('msg') or data.get('code')}")
        expire_seconds = int(data.get("expire") or 7200)
        _tenant_token_cache[app_id] = (token, time.time() + expire_seconds)
        return token


def _card_content(card: Mapping[str, Any]) -> str:
    """飞书消息 API 的 content 字段要求卡片 JSON 序列化后的字符串。"""
    return json.dumps(card, ensure_ascii=False)


async def _post_im_message(config: FeishuBotConfig, url: str, payload: Dict[str, Any]) -> None:
    token = await _get_tenant_token(app_id=config.app_id, app_secret=config.app_secret)
    try:
        async with httpx.AsyncClient(timeout=10) as client:
            response = await client.post(
                url,
                json=payload,
                headers={"Authorization": f"Bearer {token}"},
            )
            data = response.json()
    except Exception as exc:  # noqa: BLE001 - 网络异常统一转业务提示
        raise FeishuBotError(f"发送飞书消息失败：{exc}") from exc
    if data.get("code") not in (0, None):
        raise FeishuBotError(f"发送飞书消息失败：{data.get('msg') or data.get('code')}")


async def send_card_reply(config: FeishuBotConfig, message_id: str, card: Mapping[str, Any]) -> None:
    """以回复指定消息的方式发送卡片。"""
    await _post_im_message(
        config,
        f"{FEISHU_BASE_URL}/im/v1/messages/{message_id}/reply",
        {"msg_type": "interactive", "content": _card_content(card)},
    )


async def send_card_to_chat(config: FeishuBotConfig, chat_id: str, card: Mapping[str, Any]) -> None:
    """按会话 ID 直接发送卡片（卡片回传没有消息 ID 时的兜底）。"""
    await _post_im_message(
        config,
        f"{FEISHU_BASE_URL}/im/v1/messages?receive_id_type=chat_id",
        {"receive_id": chat_id, "msg_type": "interactive", "content": _card_content(card)},
    )


# ---------------------------------------------------------------------------
# 卡片构建（消息卡片 JSON 1.0 结构）
# ---------------------------------------------------------------------------

def _card_header(title: str, template: str) -> Dict[str, Any]:
    return {
        "template": template,
        "title": {"tag": "lark_md", "content": title},
    }


def _menu_buttons() -> list[Dict[str, Any]]:
    """除「菜单」外的全部命令生成一个按钮。"""
    buttons: list[Dict[str, Any]] = []
    for index, command in enumerate(BOT_COMMANDS):
        if command.action == "menu":
            continue
        buttons.append(
            {
                "tag": "button",
                "text": {"tag": "plain_text", "content": command.label},
                "type": "primary" if index == 0 else "default",
                "value": {"action": command.action},
            }
        )
    return buttons


def _back_to_menu_action() -> Dict[str, Any]:
    return {
        "tag": "action",
        "actions": [
            {
                "tag": "button",
                "text": {"tag": "plain_text", "content": "返回菜单"},
                "type": "default",
                "value": {"action": "menu"},
            }
        ],
    }


def build_menu_card() -> Dict[str, Any]:
    """菜单卡片：按钮触发查询，同时提示文本指令。"""
    keyword_lines = "\n".join(
        f"- **{command.label}**：{command.description}（回复：{' / '.join(command.keywords)}）"
        for command in BOT_COMMANDS
        if command.action != "menu"
    )
    return {
        "config": {"wide_screen_mode": True},
        "header": _card_header("闲鱼小助手 · 查询菜单", "blue"),
        "elements": [
            {"tag": "div", "text": {"tag": "lark_md", "content": "点击按钮查询系统内容，也可以直接回复文字指令："}},
            {"tag": "action", "actions": _menu_buttons()},
            {"tag": "hr"},
            {"tag": "div", "text": {"tag": "lark_md", "content": keyword_lines}},
            {
                "tag": "note",
                "elements": [
                    {"tag": "plain_text", "content": "群聊中需 @机器人 后回复指令；按钮点击立即返回结果"}
                ],
            },
        ],
    }


def build_today_stats_card(stats: Mapping[str, Any]) -> Dict[str, Any]:
    """今日订单与销售额卡片（管理员全局口径，与工作台首页一致）。"""
    content = (
        f"**成交单数**：{stats.get('today_orders', 0)}\n"
        f"**销售额**：¥{stats.get('today_amount', 0)}\n"
        f"**今日利润**：¥{stats.get('today_profit', 0)}\n"
        f"**已发货**：{stats.get('today_shipped', 0)}　**待处理**：{stats.get('today_pending', 0)}"
    )
    return {
        "config": {"wide_screen_mode": True},
        "header": _card_header("今日订单与销售额", "green"),
        "elements": [
            {"tag": "div", "text": {"tag": "lark_md", "content": content}},
            {"tag": "hr"},
            _back_to_menu_action(),
            {
                "tag": "note",
                "elements": [
                    {"tag": "plain_text", "content": "口径：按真实下单时间(北京时间自然日)，不含已关闭订单"}
                ],
            },
        ],
    }


def _format_stock_line(title: str, available: int, delivered: int) -> str:
    display_title = title if len(title) <= MAX_STOCK_TITLE_LEN else f"{title[:MAX_STOCK_TITLE_LEN]}…"
    return f"**{display_title}**　可用 {available} · 已核销 {delivered}"


def build_code_stock_card(rows: list[Dict[str, Any]]) -> Dict[str, Any]:
    """团购券码库存卡片：按商品汇总可用/已核销数量。"""
    if not rows:
        elements: list[Dict[str, Any]] = [
            {"tag": "div", "text": {"tag": "lark_md", "content": "暂无券码数据"}},
            {"tag": "hr"},
            _back_to_menu_action(),
        ]
        return {
            "config": {"wide_screen_mode": True},
            "header": _card_header("团购券码库存", "turquoise"),
            "elements": elements,
        }

    total_available = sum(row["available"] for row in rows)
    total_delivered = sum(row["delivered"] for row in rows)
    shown = rows[:MAX_STOCK_ROWS]
    lines = [_format_stock_line(row["title"], row["available"], row["delivered"]) for row in shown]
    if len(rows) > len(shown):
        lines.append(f"……另有 {len(rows) - len(shown)} 件商品未展示")
    summary = f"共 {len(rows)} 件商品　可用 {total_available} · 已核销 {total_delivered}"
    return {
        "config": {"wide_screen_mode": True},
        "header": _card_header("团购券码库存", "turquoise"),
        "elements": [
            {"tag": "div", "text": {"tag": "lark_md", "content": summary}},
            {"tag": "hr"},
            {"tag": "div", "text": {"tag": "lark_md", "content": "\n".join(lines)}},
            {"tag": "hr"},
            _back_to_menu_action(),
            {
                "tag": "note",
                "elements": [
                    {"tag": "plain_text", "content": "口径：全部账号的券码（管理员视角），已作废/退款待审核不计入"}
                ],
            },
        ],
    }


# ---------------------------------------------------------------------------
# 系统内容查询
# ---------------------------------------------------------------------------

async def query_today_stats(session: AsyncSession) -> Dict[str, Any]:
    """复用工作台首页的今日统计口径（管理员全局）。"""
    return await DashboardStatsService(session).get_admin_today_stats()


async def query_code_stock(session: AsyncSession) -> list[Dict[str, Any]]:
    """团购券码按商品汇总可用/已核销数量，按可用余量降序。"""
    summary = await GroupBuyCodeService(session).summary_by_product(owner_id=None)
    aggregated: Dict[str, Dict[str, Any]] = {}
    for row in summary:
        item_id = str(row.get("item_id") or "")
        if not item_id:
            continue
        bucket = aggregated.setdefault(
            item_id,
            {"title": "", "available": 0, "delivered": 0},
        )
        status = str(row.get("status") or "")
        count = int(row.get("count") or 0)
        title = str(row.get("item_title") or "")
        if title and not bucket["title"]:
            bucket["title"] = title
        if status == STATUS_AVAILABLE:
            bucket["available"] += count
        elif status == STATUS_DELIVERED:
            bucket["delivered"] += count
    rows = [
        {"title": bucket["title"] or item_id, "available": bucket["available"], "delivered": bucket["delivered"]}
        for item_id, bucket in aggregated.items()
    ]
    rows.sort(key=lambda item: (item["available"], item["delivered"]), reverse=True)
    return rows


# ---------------------------------------------------------------------------
# 命令执行
# ---------------------------------------------------------------------------

async def execute_command(action: str, session: AsyncSession) -> Dict[str, Any]:
    """执行命令并返回结果卡片。"""
    command = _COMMAND_BY_ACTION.get(action)
    if command is None:
        return build_menu_card()
    if command.action == "menu":
        return build_menu_card()
    if command.action == "today_orders":
        return build_today_stats_card(await query_today_stats(session))
    if command.action == "code_stock":
        return build_code_stock_card(await query_code_stock(session))
    return build_menu_card()


def resolve_command(action: object, text: str) -> BotCommand | None:
    """按按钮 value 或文本关键词解析命令；无法识别时返回 None。"""
    action_value = str(action or "").strip()
    if action_value:
        return _COMMAND_BY_ACTION.get(action_value)
    keyword = str(text or "").strip().lower()
    if keyword:
        return _COMMAND_BY_KEYWORD.get(keyword)
    return None


def extract_text_command(message_type: str, content_json: str) -> str:
    """从接收消息事件中提取文本指令。

    群聊 @机器人 的消息内容形如 {"text": "@_user_1 订单"}，占位符由 mentions 描述，
    这里直接剥离 @占位符 后取剩余文本；非文本消息返回空串（走菜单兜底）。
    """
    if message_type != "text":
        return ""
    try:
        content = json.loads(content_json or "{}")
    except (TypeError, ValueError):
        return ""
    text = str(content.get("text") or "")
    text = re.sub(r"@_user_\d+", "", text)
    return text.strip()


# ---------------------------------------------------------------------------
# 回调解密与校验
# ---------------------------------------------------------------------------

def _derive_aes_material(encrypt_key: str) -> tuple[bytes, bytes]:
    """由 encrypt_key 派生 AES-256-CBC 密钥与初始向量。"""
    key = hashlib.sha256(encrypt_key.encode("utf-8")).digest()
    iv = base64.b64decode(encrypt_key)[:16]
    return key, iv


def decrypt_feishu_payload(encrypt_key: str, encrypted: str) -> Dict[str, Any]:
    """解密飞书回调密文（{"encrypt": base64} 中的值）。"""
    try:
        key, iv = _derive_aes_material(encrypt_key)
        cipher = AES.new(key, AES.MODE_CBC, iv)
        plain = unpad(cipher.decrypt(base64.b64decode(encrypted)), AES.block_size)
        return json.loads(plain.decode("utf-8"))
    except Exception as exc:  # noqa: BLE001 - 解密失败统一转业务提示
        raise FeishuBotError("飞书回调密文解密失败，请检查 encrypt_key 配置") from exc


def encrypt_feishu_payload(encrypt_key: str, payload: Mapping[str, Any]) -> str:
    """按飞书约定加密回调响应（URL 验证回包需与请求同模式）。"""
    key, iv = _derive_aes_material(encrypt_key)
    cipher = AES.new(key, AES.MODE_CBC, iv)
    padded = pad(json.dumps(dict(payload)).encode("utf-8"), AES.block_size)
    return base64.b64encode(cipher.encrypt(padded)).decode("utf-8")


def verify_feishu_signature(
    encrypt_key: str,
    *,
    timestamp: str,
    nonce: str,
    raw_body: bytes,
    signature: str,
) -> bool:
    """校验 X-Lark-Signature：sha256(timestamp + nonce + encrypt_key + body)。"""
    try:
        timestamp_value = int(str(timestamp or "").strip())
    except (TypeError, ValueError):
        return False
    if abs(int(time.time()) - timestamp_value) > FEISHU_SIGNATURE_MAX_SKEW_SECONDS:
        return False
    digest = hashlib.sha256(
        f"{timestamp}{nonce}{encrypt_key}".encode("utf-8") + raw_body
    ).hexdigest()
    return hmac.compare_digest(digest, str(signature or ""))


def is_feishu_url_verification(payload: Mapping[str, Any]) -> bool:
    return str(payload.get("type") or "") == "url_verification"


def build_url_verification_response(
    payload: Mapping[str, Any],
    *,
    encrypted: bool,
    encrypt_key: str,
) -> Dict[str, Any]:
    """URL 验证回包：明文模式回 {"challenge": ...}，加密模式回 {"encrypt": ...}。"""
    challenge = str(payload.get("challenge") or "")
    response: Dict[str, Any] = {"challenge": challenge}
    if encrypted and encrypt_key:
        return {"encrypt": encrypt_feishu_payload(encrypt_key, response)}
    return response


# ---------------------------------------------------------------------------
# 回调去重与事件分发
# ---------------------------------------------------------------------------

async def mark_and_check_dedup(dedup_key: str) -> bool:
    """登记去重键，返回 True 表示重复回调（应跳过处理）。

    进程内 TTL 缓存；backend-web 为单进程部署，覆盖飞书超时重试足够。
    """
    now = time.time()
    duplicated = False
    expired: list[str] = []
    async with _callback_dedup_lock:
        if dedup_key in _callback_dedup_cache and _callback_dedup_cache[dedup_key] > now:
            duplicated = True
        else:
            for key, expiry in _callback_dedup_cache.items():
                if expiry <= now:
                    expired.append(key)
            if not duplicated:
                _callback_dedup_cache[dedup_key] = now + CALLBACK_DEDUP_TTL
        for key in expired:
            _callback_dedup_cache.pop(key, None)
    return duplicated


@dataclass(frozen=True)
class CallbackOutcome:
    """回调处理结果：HTTP 状态码 + 响应体。"""

    status_code: int = 200
    payload: Dict[str, Any] | None = None


async def handle_feishu_callback(
    *,
    raw_body: bytes,
    headers: Mapping[str, str],
    config: FeishuBotConfig,
    session: AsyncSession,
) -> CallbackOutcome:
    """处理请求地址模式的飞书回调，返回应答。

    只负责传输层事务（加解密/签名），业务分发见 dispatch_feishu_payload；
    消息回复通过飞书 API 异步送达。
    """
    # 公开回调未配置任何校验方式时 fail-closed，避免未授权请求触发业务查询
    if not config.verification_token and not config.encrypt_key:
        logger.warning("📱 飞书回调未配置 verification_token 与 encrypt_key，已拒绝")
        return CallbackOutcome(
            status_code=403,
            payload={"code": 403, "msg": "callback auth not configured"},
        )

    encrypted = False
    payload: Dict[str, Any]
    body_json: Dict[str, Any] = {}
    try:
        parsed_body = json.loads(raw_body.decode("utf-8")) if raw_body else {}
        if isinstance(parsed_body, dict):
            body_json = parsed_body
        if isinstance(body_json, dict) and body_json.get("encrypt"):
            if not config.encrypt_key:
                logger.warning("📱 飞书回调收到密文但未配置 encrypt_key，已拒绝")
                return CallbackOutcome(status_code=400, payload={"code": 400, "msg": "未配置加密密钥"})
            payload = decrypt_feishu_payload(config.encrypt_key, str(body_json["encrypt"]))
            encrypted = True
        elif isinstance(body_json, dict):
            payload = body_json
        else:
            payload = {}
    except FeishuBotError:
        raise
    except Exception as exc:  # noqa: BLE001 - 非法请求体直接拒绝
        logger.warning("📱 飞书回调请求体解析失败: {}", exc)
        return CallbackOutcome(status_code=400, payload={"code": 400, "msg": "bad request"})

    if config.encrypt_key:
        # 配置了加密密钥时必须使用密文回调
        if not encrypted:
            logger.warning("📱 飞书回调未使用密文，已拒绝")
            return CallbackOutcome(status_code=403, payload={"code": 403, "msg": "encrypted callback required"})
        signature = headers.get("X-Lark-Signature", "")
        timestamp = headers.get("X-Lark-Request-Timestamp", "")
        nonce = headers.get("X-Lark-Request-Nonce", "")
        if not signature or not timestamp or not nonce or not verify_feishu_signature(
            config.encrypt_key,
            timestamp=timestamp,
            nonce=nonce,
            raw_body=raw_body,
            signature=signature,
        ):
            logger.warning("📱 飞书回调签名校验失败")
            return CallbackOutcome(status_code=403, payload={"code": 403, "msg": "signature mismatch"})

    # verification_token：配置了则强制校验（缺失或不匹配一律拒绝）
    if config.verification_token:
        header = payload.get("header")
        token = str(
            (header.get("token") if isinstance(header, Mapping) else "")
            or payload.get("token")
            or ""
        )
        if not token or not hmac.compare_digest(
            token.encode("utf-8"), config.verification_token.encode("utf-8")
        ):
            logger.warning("📱 飞书回调 token 校验失败")
            return CallbackOutcome(status_code=403, payload={"code": 403, "msg": "token mismatch"})

    if is_feishu_url_verification(payload):
        return CallbackOutcome(payload=build_url_verification_response(payload, encrypted=encrypted, encrypt_key=config.encrypt_key))

    return await dispatch_feishu_payload(payload=payload, config=config, session=session, encrypted=encrypted)


async def dispatch_feishu_payload(
    *,
    payload: Mapping[str, Any],
    config: FeishuBotConfig,
    session: AsyncSession,
    encrypted: bool = False,
) -> CallbackOutcome:
    """事件与卡片回调统一分发：请求地址回调与长连接共用。

    处理流程：
    1. URL 验证请求回 challenge（长连接模式不会收到该请求）
    2. verification_token 校验（长连接由连接鉴权保证，header 无 token 时跳过）
    3. 未启用机器人：明文应答 200，避免飞书反复重试
    4. im.message.receive_v1：解析文本指令/兜底菜单，回卡片消息
    5. card.action.trigger：按按钮 value 执行查询，回卡片消息并 toast
    """
    if is_feishu_url_verification(payload):
        return CallbackOutcome(payload=build_url_verification_response(payload, encrypted=encrypted, encrypt_key=config.encrypt_key))

    # verification_token：配置了则强制校验（长连接模式下 header 可能无 token，跳过）
    if config.verification_token:
        token = str(payload.get("header", {}).get("token") or payload.get("token") or "")
        if token and not hmac.compare_digest(
            token.encode("utf-8"), config.verification_token.encode("utf-8")
        ):
            logger.warning("📱 飞书回调 token 校验失败")
            return CallbackOutcome(status_code=403, payload={"code": 403, "msg": "token mismatch"})

    if not config.enabled or not config.has_credentials:
        logger.info("📱 飞书机器人未启用，忽略回调: {}", payload.get("header", {}).get("event_type", "-"))
        return CallbackOutcome(payload={})

    header = payload.get("header") or {}
    event_type = str(header.get("event_type") or "")
    event_id = str(header.get("event_id") or "")
    event = payload.get("event") or {}
    if not event_type and str(payload.get("type") or "") == "card_action_trigger":
        # 兼容旧版卡片回调结构：action/operator 在顶层，无 header/event 包裹
        event_type = "card.action.trigger"
        event = {key: payload.get(key) for key in ("action", "operator", "context") if key in payload}

    if event_type == "im.message.receive_v1":
        message = event.get("message") or {}
        message_id = str(message.get("message_id") or "")
        if not message_id:
            return CallbackOutcome(payload={})
        if await mark_and_check_dedup(f"msg:{message_id}"):
            logger.info("📱 飞书消息重复推送，已跳过: {}", message_id)
            return CallbackOutcome(payload={})
        await _handle_message_event(config, message, session)
        return CallbackOutcome(payload={})

    if event_type == "card.action.trigger":
        if event_id and await mark_and_check_dedup(f"evt:{event_id}"):
            logger.info("📱 飞书卡片回调重复推送，已跳过: {}", event_id)
            return CallbackOutcome(payload={})
        return await _handle_card_action_event(config, event, session)

    return CallbackOutcome(payload={})


async def _handle_message_event(
    config: FeishuBotConfig,
    message: Mapping[str, Any],
    session: AsyncSession,
) -> None:
    """处理接收消息事件：解析文本指令，回复结果卡片（无指令时回复菜单）。"""
    message_id = str(message.get("message_id") or "")
    message_type = str(message.get("message_type") or "")
    text = extract_text_command(message_type, str(message.get("content") or ""))
    command = resolve_command(None, text)
    action = command.action if command else ""
    try:
        card = await execute_command(action, session)
        await send_card_reply(config, message_id, card)
        logger.info("📱 飞书机器人已回复消息: message_id={} action={}", message_id, action or "menu")
    except FeishuBotError as exc:
        logger.error("📱 飞书机器人回复失败: message_id={} error={}", message_id, exc)
    except Exception:  # noqa: BLE001 - 查询异常不能让回调返回非 200（否则飞书重试）
        logger.exception("📱 飞书机器人处理消息异常: message_id={}", message_id)


async def _handle_card_action_event(
    config: FeishuBotConfig,
    event: Mapping[str, Any],
    session: AsyncSession,
) -> CallbackOutcome:
    """处理卡片回传：按按钮 value 执行查询，发送结果卡片并返回 toast。"""
    action_obj = event.get("action") or {}
    action_value = action_obj.get("value")
    if isinstance(action_value, str):
        try:
            action_value = json.loads(action_value)
        except (TypeError, ValueError):
            action_value = {}
    action = ""
    if isinstance(action_value, Mapping):
        action = str(action_value.get("action") or "")
    context = event.get("context") or {}
    message_id = str(context.get("open_message_id") or "")
    chat_id = str(context.get("open_chat_id") or "")
    if not message_id and not chat_id:
        logger.warning("📱 飞书卡片回调缺少会话信息，无法发送结果")
        return CallbackOutcome(
            payload={"toast": {"type": "error", "content": "回调缺少会话信息，无法发送结果"}},
        )

    try:
        card = await execute_command(action, session)
        if message_id:
            await send_card_reply(config, message_id, card)
        elif chat_id:
            await send_card_to_chat(config, chat_id, card)
        logger.info("📱 飞书机器人已响应卡片交互: action={}", action or "menu")
        return CallbackOutcome(
            payload={"toast": {"type": "success", "content": "查询结果已发送"}},
        )
    except FeishuBotError as exc:
        logger.error("📱 飞书机器人卡片交互失败: action={} error={}", action, exc)
        return CallbackOutcome(
            payload={"toast": {"type": "error", "content": str(exc)}},
        )
    except Exception:  # noqa: BLE001 - 查询异常返回错误 toast，避免飞书重试
        logger.exception("📱 飞书机器人卡片交互异常: action={}", action)
        return CallbackOutcome(
            payload={"toast": {"type": "error", "content": "查询失败，请稍后重试"}},
        )


__all__ = [
    "ALL_SETTING_KEYS",
    "BOT_COMMANDS",
    "BOT_MODE_CALLBACK",
    "BOT_MODE_LONG_CONNECTION",
    "BOT_MODES",
    "CallbackOutcome",
    "FeishuBotConfig",
    "FeishuBotError",
    "build_menu_card",
    "decrypt_feishu_payload",
    "dispatch_feishu_payload",
    "execute_command",
    "extract_text_command",
    "handle_feishu_callback",
    "load_feishu_bot_config",
    "mark_and_check_dedup",
    "resolve_command",
    "save_feishu_bot_config",
    "test_feishu_credentials",
    "validate_feishu_bot_config",
]
