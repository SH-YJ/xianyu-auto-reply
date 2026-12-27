"""统一异常处理注册。

从 ``_bootstrap.py`` 抽离，保持应用装配层只负责组装。
"""
from __future__ import annotations

import re
import secrets

from fastapi import FastAPI, HTTPException, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from loguru import logger

from common.db.error_messages import get_public_database_error_message

# Pydantic 常见错误类型 → 中文通用提示模板。{field} 为字段路径，来自接口定义而非用户输入。
_VALIDATION_ERROR_MESSAGES: dict[str, str] = {
    "missing": "参数 {field} 不能为空",
    "string_too_short": "参数 {field} 长度不足",
    "string_too_long": "参数 {field} 长度超出限制",
    "int_parsing": "参数 {field} 格式不正确",
    "int_type": "参数 {field} 格式不正确",
    "int_from_float": "参数 {field} 格式不正确",
    "float_parsing": "参数 {field} 格式不正确",
    "float_type": "参数 {field} 格式不正确",
    "string_type": "参数 {field} 格式不正确",
    "bool_parsing": "参数 {field} 格式不正确",
}

# Pydantic 把校验器抛出的 ValueError / AssertionError 包装成的前缀
_VALUE_ERROR_PREFIXES = ("Value error, ", "Assertion failed, ")

# 校验消息最大回显长度
_MAX_VALIDATION_MESSAGE_LENGTH = 200

# 请求来源前缀（loc 首元素），不属于字段路径
_REQUEST_SOURCE_PARTS = ("body", "query", "path", "header", "cookie")

# 字段路径白名单：只回显普通的标识符字段名与整数下标，
# 其余（如字典键等多余输入）一律不回显，避免把用户输入带回响应
_FIELD_NAME_PATTERN = re.compile(r"^[A-Za-z_][A-Za-z0-9_]{0,63}$")


def _field_path(loc) -> str:
    """把校验错误位置转换成可安全回显的字段路径（如 ``items.0.name``）。

    Returns:
        字段路径；位置中包含非标识符内容（用户可控的键名）时返回空串，调用方改用通用提示。
    """
    parts = [part for part in loc]
    if parts and parts[0] in _REQUEST_SOURCE_PARTS:
        parts = parts[1:]
    rendered: list[str] = []
    for part in parts:
        if isinstance(part, int) and not isinstance(part, bool):
            rendered.append(str(part))
            continue
        text = str(part)
        if not _FIELD_NAME_PATTERN.match(text):
            return ""
        rendered.append(text)
    # 只有位置下标（如 JSON 解析失败的字节偏移）没有字段含义，不作为字段路径返回
    if not any(not part.isdigit() for part in rendered):
        return ""
    return ".".join(rendered)


# 与具体字段无关的请求体错误
_BODY_ERROR_MESSAGES: dict[str, str] = {
    "json_invalid": "请求体不是合法的 JSON",
}


def build_validation_error_message(error: dict) -> str:
    """把单条 Pydantic 校验错误转换成不包含用户输入的中文提示。

    Args:
        error: ``RequestValidationError.errors()`` 中的单条错误。
    """
    error_type = str(error.get("type") or "")
    raw_message = str(error.get("msg") or "").strip()

    if error_type in ("value_error", "assertion_error"):
        message = raw_message
        raised_by_validator = False
        for prefix in _VALUE_ERROR_PREFIXES:
            if message.startswith(prefix):
                message = message[len(prefix):].strip()
                raised_by_validator = True
                break
        if message.startswith("value is not a valid email address"):
            # EmailStr 由 pydantic 内部校验：原因文本可能引用输入中的非法字符，统一换成中文提示
            field = _field_path(error.get("loc") or ())
            return f"参数 {field} 不是有效的邮箱地址" if field else "邮箱格式不正确"
        if raised_by_validator and message:
            # 校验器（如密码强度）自己给出的消息
            return message[:_MAX_VALIDATION_MESSAGE_LENGTH]
        # 不是校验器抛出的消息：可能带有输入内容，不回显
        return "请求参数不正确"

    # 多余字段的 key 名来自用户输入，不回显
    if error_type == "extra_forbidden":
        return "请求参数包含未定义的字段"
    body_message = _BODY_ERROR_MESSAGES.get(error_type)
    if body_message is not None:
        return body_message

    field = _field_path(error.get("loc") or ())
    if not field:
        return "请求参数不正确"
    template = _VALIDATION_ERROR_MESSAGES.get(error_type)
    if template is not None:
        return template.format(field=field)
    return f"请求参数不正确（{field}）"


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
        """将请求参数校验错误转换为项目统一的 HTTP 200 业务错误响应。"""
        # 不记录完整的 Pydantic error 对象：其中可能包含请求体原文（Cookie、密码等敏感数据）。
        raw_errors = exc.errors()
        error_fields = [
            {
                "loc": [str(part) for part in error.get("loc", ())],
                "type": str(error.get("type", "unknown")),
            }
            for error in raw_errors
        ]
        logger.warning(
            "请求参数校验失败: fields={}\n请求路径: {}\n请求方法: {}",
            error_fields,
            request.url.path,
            request.method,
        )
        # 返回首条校验错误对应的中文提示；不回显任何用户输入，
        # 仅校验器（如密码强度）自己给出的消息会原样返回并限制长度。
        message = build_validation_error_message(raw_errors[0]) if raw_errors else "请求参数不正确"
        return JSONResponse(
            status_code=200,
            content={
                "success": False,
                "code": 400,
                "message": message,
                "data": None,
            },
        )

    @app.exception_handler(Exception)
    async def global_exception_handler(request: Request, exc: Exception):
        """捕获所有未处理的异常，返回统一格式的错误响应。"""
        # 不透明的错误标识：随响应返回给客户端，并与完整异常一起写入日志，便于关联排查。
        error_id = secrets.token_hex(4)
        # 注意：loguru 默认对 message 调用 str.format(*args, **kwargs)。
        # 如果用 f-string 把 str(exc) 拼进 message，且 str(exc) 中含有 '{xxx}' 字面量
        # （例如 ResponseValidationError 的报错里就含有 dict repr），
        # loguru 会把这些 '{xxx}' 误认为是 format 占位符，进而抛 KeyError，
        # 让全局异常处理器自身崩溃，掩盖原始错误。
        # 解决：把动态值通过位置参数传入，message 里用 '{}' 占位。
        logger.opt(exception=exc).error(
            "全局异常捕获 [错误标识={}]: {}: {}\n请求路径: {}\n请求方法: {}",
            error_id,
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
        # 异常原文（可能含 SQL、表名、文件路径等内部信息）不返回客户端，只写入日志。
        if public_error_message:
            message = f"{public_error_message}（错误标识: {error_id}）"
        else:
            message = f"服务器内部错误，请稍后重试（错误标识: {error_id}）"

        return JSONResponse(
            status_code=200,
            content={
                "success": False,
                "code": 500,
                "message": message,
                "data": None,
            },
        )
