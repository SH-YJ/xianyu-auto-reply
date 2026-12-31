"""
操作审计日志服务

功能：
1. 将请求路径映射到功能模块与动作
2. 写入操作审计日志（失败不影响主流程）
3. 提供查询接口的分页/筛选能力

设计要点：
- 只记录「写操作」（POST/PUT/PATCH/DELETE）与显式标记的敏感读操作
- 绝不记录请求体明文，避免密码 / Cookie / 密钥落库
- 记录失败仅打日志，不阻断业务请求
"""
from __future__ import annotations

import json
import re
from typing import Any

from loguru import logger
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from common.models.operation_log import XYOperationLog

# 路径前缀 -> 模块 code（按前缀长度从长到短匹配，避免 /admin 抢先匹配）
PATH_MODULE_RULES: tuple[tuple[str, str], ...] = (
    ("/api/v1/product-publish", "product-publish"),
    ("/api/v1/product-monitor", "product-monitor"),
    ("/api/v1/group-buy-codes", "group-buy-codes"),
    ("/api/v1/voucher", "items"),
    ("/api/v1/online-chat", "online-chat-new"),
    ("/api/v1/chat-new", "online-chat-new"),
    ("/api/v1/default-replies", "online-chat-new"),
    ("/api/v1/confirm-receipt-messages", "online-chat-new"),
    ("/api/v1/ai-reply-settings", "online-chat-new"),
    ("/api/v1/prompt-templates", "prompt-templates"),
    ("/api/v1/message-filters", "message-filters"),
    ("/api/v1/notification-channels", "notification-channels"),
    ("/api/v1/message-notifications", "message-notifications"),
    ("/api/v1/notification", "notification-channels"),
    ("/api/v1/distribution", "distribution"),
    ("/api/v1/card-dock", "distribution"),
    ("/api/v1/keywords", "keywords"),
    ("/api/v1/cookies", "accounts"),
    ("/api/v1/proxy", "accounts"),
    ("/api/v1/qr-login", "accounts"),
    ("/api/v1/items", "items"),
    ("/api/v1/orders", "orders"),
    ("/api/v1/cards", "cards"),
    ("/api/v1/blacklist", "blacklist"),
    ("/api/v1/messages", "message-logs"),
    ("/api/v1/data-analysis", "data-analysis"),
    ("/api/v1/admin", "admin"),
    ("/api/v1/system-settings", "settings"),
)

# 路径中常见资源标识（数字或长串 ID），用于提取 target
_TARGET_PATTERNS = (
    re.compile(r"/(\d{3,})(?:/|$)"),
    re.compile(r"/([0-9a-zA-Z_-]{16,})(?:/|$)"),
)

# 不记录的路径前缀（登录、健康检查、公开接口、静态资源）
SKIP_PATH_PREFIXES: tuple[str, ...] = (
    "/api/v1/auth/verify",
    "/api/v1/auth/refresh",
    "/api/v1/auth/login",
    "/api/v1/health",
    "/api/v1/public",
    "/api/v1/external",
    "/api/v1/activation",
    "/api/v1/captcha",
    "/api/v1/geetest",
    # 会话列表轮询的订单状态查询（POST 查询，非写操作，记录会刷屏）
    "/api/v1/chat-new/conversation-order-status",
    "/static",
    "/health",
)

# 视为「写操作」的方法
WRITE_METHODS = frozenset({"POST", "PUT", "PATCH", "DELETE"})

METHOD_ACTION: dict[str, str] = {
    "POST": "create",
    "PUT": "update",
    "PATCH": "update",
    "DELETE": "delete",
}


def resolve_module(path: str) -> str | None:
    """按路径前缀解析功能模块 code。"""
    for prefix, module in PATH_MODULE_RULES:
        if path.startswith(prefix):
            return module
    return None


def extract_target(path: str) -> str | None:
    """从路径中提取目标资源标识（取最后一个匹配的 ID 段）。"""
    matches: list[str] = []
    for pattern in _TARGET_PATTERNS:
        matches.extend(pattern.findall(path))
    return matches[-1] if matches else None


def should_audit(method: str, path: str) -> bool:
    """判断该请求是否需要记录审计日志。

    - 只记录写方法
    - 跳过登录/公开接口/静态资源等噪音路径
    - 未匹配到已知模块的写请求不记录（避免记录无意义的第三方调用）
    """
    if method.upper() not in WRITE_METHODS:
        return False
    if any(path.startswith(prefix) for prefix in SKIP_PATH_PREFIXES):
        return False
    return resolve_module(path) is not None


async def record_operation(
    session: AsyncSession,
    *,
    owner_id: int | None,
    operator_name: str | None,
    module: str | None,
    action: str,
    summary: str | None = None,
    http_method: str | None = None,
    request_path: str | None = None,
    target: str | None = None,
    success: bool = True,
    status_code: int | None = None,
    duration_ms: int | None = None,
    message: str | None = None,
    detail: dict[str, Any] | None = None,
    client_ip: str | None = None,
) -> None:
    """写入一条操作审计日志。

    调用方负责 commit；写日志失败只记录错误，不向上抛出（不影响业务）。
    绝不要把请求体 / 密码 / Cookie 放进 detail。
    """
    try:
        detail_text = None
        if detail:
            detail_text = json.dumps(detail, ensure_ascii=False)[:4000]
        session.add(
            XYOperationLog(
                owner_id=owner_id,
                operator_name=operator_name,
                module=module,
                action=action,
                summary=(summary or "")[:255] or None,
                http_method=(http_method or "")[:8] or None,
                request_path=(request_path or "")[:512] or None,
                target=(target or "")[:255] or None,
                success=success,
                status_code=status_code,
                duration_ms=duration_ms,
                message=(message or "")[:512] or None,
                detail=detail_text,
                client_ip=(client_ip or "")[:64] or None,
            )
        )
        await session.flush()
    except Exception:  # noqa: BLE001 - 审计失败不能影响业务
        logger.exception("写入操作审计日志失败")


async def list_operation_logs(
    session: AsyncSession,
    *,
    limit: int = 20,
    offset: int = 0,
    owner_id: int | None = None,
    module: str | None = None,
    action: str | None = None,
    success: bool | None = None,
    keyword: str | None = None,
) -> tuple[list[XYOperationLog], int]:
    """分页查询操作审计日志，返回 (记录列表, 总数)。"""
    conditions = []
    if owner_id is not None:
        conditions.append(XYOperationLog.owner_id == owner_id)
    if module:
        conditions.append(XYOperationLog.module == module)
    if action:
        conditions.append(XYOperationLog.action == action)
    if success is not None:
        conditions.append(XYOperationLog.success.is_(success))
    if keyword:
        like = f"%{keyword.strip()}%"
        conditions.append(
            XYOperationLog.operator_name.ilike(like)
            | XYOperationLog.summary.ilike(like)
            | XYOperationLog.request_path.ilike(like)
        )

    count_stmt = select(func.count()).select_from(XYOperationLog)
    list_stmt = select(XYOperationLog).order_by(XYOperationLog.id.desc())
    if conditions:
        count_stmt = count_stmt.where(*conditions)
        list_stmt = list_stmt.where(*conditions)

    total = (await session.execute(count_stmt)).scalar() or 0
    rows = (
        (await session.execute(list_stmt.limit(limit).offset(offset))).scalars().all()
    )
    return list(rows), total


__all__ = [
    "resolve_module",
    "extract_target",
    "should_audit",
    "record_operation",
    "list_operation_logs",
    "WRITE_METHODS",
    "METHOD_ACTION",
]
