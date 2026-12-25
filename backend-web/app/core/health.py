"""健康检查路由。"""
from __future__ import annotations

from fastapi import APIRouter
from loguru import logger

from app.core.config import get_settings

settings = get_settings()
health_router = APIRouter()


@health_router.get("/health")
async def health_check():
    """健康检查接口（返回服务与数据库状态）。"""
    from common.db.session import async_engine
    from sqlalchemy import text

    db_status = "unknown"
    try:
        async with async_engine.connect() as conn:
            await conn.execute(text("SELECT 1"))
            db_status = "connected"
    except Exception as e:
        logger.error(f"数据库连接检查失败: {str(e)}")
        db_status = "disconnected"

    return {
        "success": True,
        "code": 200,
        "message": "服务运行正常",
        "data": {
            "service": settings.project_name,
            "version": settings.version,
            "status": "running",
            "database": db_status,
        },
    }