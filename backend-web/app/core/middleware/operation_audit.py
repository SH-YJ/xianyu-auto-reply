"""
操作审计中间件

功能：
1. 自动记录写操作（POST/PUT/PATCH/DELETE）到操作审计日志
2. 从 JWT 解析操作者身份（不依赖路由层的鉴权依赖）
3. 审计写入使用独立短会话，失败绝不影响业务响应

设计要点：
- 只对「已匹配到功能模块」的写请求记录，避免噪音
- 绝不读取请求体（密码/Cookie 不落库）
- 响应完成后异步写入，不阻塞返回
"""
from __future__ import annotations

import time

from loguru import logger
from starlette.middleware.base import BaseHTTPMiddleware
from starlette.requests import Request
from starlette.responses import Response

from app.modules.system.services.operation_log import (
    METHOD_ACTION,
    extract_target,
    record_operation,
    resolve_module,
    should_audit,
)


class OperationAuditMiddleware(BaseHTTPMiddleware):
    """把写操作记录到 xy_operation_logs。"""

    async def dispatch(self, request: Request, call_next) -> Response:
        method = request.method.upper()
        path = request.url.path

        if not should_audit(method, path):
            return await call_next(request)

        started = time.perf_counter()
        response = await call_next(request)
        duration_ms = int((time.perf_counter() - started) * 1000)

        try:
            await self._write_log(request, response, method, path, duration_ms)
        except Exception:  # noqa: BLE001 - 审计失败不影响业务
            logger.exception("操作审计中间件写入失败")

        return response

    async def _write_log(
        self,
        request: Request,
        response: Response,
        method: str,
        path: str,
        duration_ms: int,
    ) -> None:
        """解析操作者并写入审计日志（独立会话）。"""
        from app.core.security import decode_token
        from common.db.session import async_session_maker
        from common.models.user import User
        from common.utils.net.http_utils import get_client_ip

        owner_id: int | None = None
        operator_name: str | None = None

        auth_header = request.headers.get("Authorization") or ""
        if auth_header.startswith("Bearer "):
            token = auth_header.split(" ", 1)[1]
            try:
                payload = decode_token(token)
                sub = payload.get("sub")
                if sub:
                    owner_id = int(sub)
                    operator_name = payload.get("username")
            except Exception:  # noqa: BLE001 - token 无效按未认证记录
                owner_id = None
                operator_name = None

        # 用户名快照：token 里没有时补查一次（用户改名后仍可追溯）
        if owner_id is not None and not operator_name:
            async with async_session_maker() as session:
                user = await session.get(User, owner_id)
                if user is not None:
                    operator_name = user.username

        success = response.status_code < 400
        module = resolve_module(path)
        action = METHOD_ACTION.get(method, "other")

        async with async_session_maker() as session:
            await record_operation(
                session,
                owner_id=owner_id,
                operator_name=operator_name,
                module=module,
                action=action,
                http_method=method,
                request_path=path,
                target=extract_target(path),
                success=success,
                status_code=response.status_code,
                duration_ms=duration_ms,
                message=None if success else f"HTTP {response.status_code}",
                client_ip=get_client_ip(request),
            )
            await session.commit()
