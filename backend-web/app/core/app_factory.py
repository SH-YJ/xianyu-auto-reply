"""FastAPI 应用装配。

只负责创建 app、挂中间件/静态目录/路由与异常处理，业务初始化见 lifespan。
"""
from __future__ import annotations

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware
from loguru import logger

from app.api import api_router
from app.api.errors import setup_error_handlers
from app.core.config import get_settings
from app.core.health import health_router
from app.core.lifespan import lifespan
from app.core.middleware import OperationAuditMiddleware
from app.core.qrcode_files import STATIC_ROOT, QrcodeStaticFiles

settings = get_settings()


def create_app() -> FastAPI:
    """创建并配置 FastAPI 应用。"""
    app = FastAPI(
        title=settings.project_name,
        version=settings.version,
        lifespan=lifespan,
    )

    app.add_middleware(
        CORSMiddleware,
        allow_origins=settings.cors_origins,
        allow_credentials=True,
        allow_methods=["*"],
        allow_headers=["*"],
    )

    # 操作审计：add_middleware 后注册的先执行，放在 CORS 之后即可拿到真实响应状态。
    app.add_middleware(OperationAuditMiddleware)

    # 静态资源和二维码上传使用同一个配置目录。
    STATIC_ROOT.mkdir(parents=True, exist_ok=True)
    app.mount("/static", QrcodeStaticFiles(directory=str(STATIC_ROOT)), name="static")
    logger.info("静态文件路径已挂载: /static -> {}", STATIC_ROOT)

    app.include_router(api_router, prefix="/api/v1")
    app.include_router(health_router)

    setup_error_handlers(app)
    return app