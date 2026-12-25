"""统一异常处理注册。

从 ``_bootstrap.py`` 抽离，保持应用装配层只负责组装。
"""
from __future__ import annotations

from fastapi import FastAPI, HTTPException, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from loguru import logger

from common.db.error_messages import get_public_database_error_message


def setup_error_handlers(app: FastAPI) -> None:
    """注册全局异常处理器，统一返回 HTTP 200 业务响应。"""

    @app.exception_handler(HTTPException)
    async def http_exception_handler(request: Request, exc: HTTPException):
        """将 HTTP 异常转换为项目统一的 HTTP 200 业务错误响应。"""
        logger.warning(
            "HTTP异常: {} - {}\n请求路径: {}\n请求方法: {}",
            exc.status_code,
            exc.detail,
            request.url.path,
            request.method,
        )
        return JSONResponse(
            status_code=200,
            content={
                "success": False,
                "code": exc.status_code,
                "message": exc.detail,
                "data": None,
            },
        )

    @app.exception_handler(RequestValidationError)
    async def request_validation_exception_handler(
        request: Request, exc: RequestValidationError
    ):
        """将请求参数校验错误转换为项目统一的 HTTP 200 业务响应。"""
        # 不记录完整的 Pydantic error 对象：其中可能包含请求体原文（Cookie、密码等敏感数据）。
        error_fields = [
            {
                "loc": [str(part) for part in error.get("loc", ())],
                "type": str(error.get("type", "unknown")),
            }
            for error in exc.errors()
        ]
        logger.warning(
            "请求参数校验失败: fields={}\n请求路径: {}\n请求方法: {}",
            error_fields,
            request.url.path,
            request.method,
        )
        return JSONResponse(
            status_code=200,
            content={
                "success": False,
                "code": 400,
                "message": "请求参数不正确",
                "data": None,
            },
        )

    @app.exception_handler(Exception)
    async def global_exception_handler(request: Request, exc: Exception):
        """捕获所有未处理的异常，返回统一格式的错误响应。"""
        # 注意：loguru 默认对 message 调用 str.format(*args, **kwargs)。
        # 如果用 f-string 把 str(exc) 拼进 message，且 str(exc) 中含有 '{xxx}' 字面量
        # （例如 ResponseValidationError 的报错里就含有 dict repr），
        # loguru 会把这些 '{xxx}' 误认为是 format 占位符，进而抛 KeyError，
        # 让全局异常处理器自身崩溃，掩盖原始错误。
        # 解决：把动态值通过位置参数传入，message 里用 '{}' 占位。
        logger.opt(exception=exc).error(
            "全局异常捕获: {}: {}\n请求路径: {}\n请求方法: {}",
            type(exc).__name__,
            str(exc),
            request.url.path,
            request.method,
        )

        if isinstance(exc, HTTPException):
            return JSONResponse(
                status_code=200,
                content={
                    "success": False,
                    "code": exc.status_code,
                    "message": exc.detail,
                    "data": None,
                },
            )

        # 已知基础设施异常转换为清晰提示，避免向用户暴露驱动堆栈和数据库地址。
        public_error_message = get_public_database_error_message(exc)

        return JSONResponse(
            status_code=200,
            content={
                "success": False,
                "code": 500,
                "message": public_error_message or f"服务器内部错误: {str(exc)}",
                "data": None,
            },
        )