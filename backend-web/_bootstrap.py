"""Backend-Web 服务启动入口（装配逻辑见 app.core.app_factory）。"""
from __future__ import annotations

import faulthandler
import sys
from pathlib import Path

from loguru import logger

from app.core.app_factory import create_app
from app.core.config import get_settings
from common.utils.system.logging_utils import setup_logging
from common.utils.net.network_utils import resolve_listen_host

faulthandler.enable()

settings = get_settings()

# 配置日志（控制台 + 文件 + 第三方库拦截）
setup_logging(
    log_file=Path(__file__).parent / "logs" / "backend-web.log",
    log_level=settings.log_level,
    third_party_loggers=["uvicorn", "uvicorn.error", "uvicorn.access", "fastapi", "httpx", "httpcore", "sqlalchemy"],
)

app = create_app()


def run_server():
    """启动HTTP服务（供 main.py 的 __main__ 块调用）"""
    import uvicorn

    # 解析监听地址：默认 :: 双栈，Windows 或 IPv6 不可用时自动回退到 0.0.0.0
    listen_host = resolve_listen_host(settings.host, settings.service_port)

    uvicorn.run(
        "main:app",
        host=listen_host,
        port=settings.service_port,
        reload=False,
        log_level=settings.log_level.lower(),
        # 保留公共日志工具配置，确保 Uvicorn 日志也进入普通日志和 error.log。
        log_config=None,
    )
