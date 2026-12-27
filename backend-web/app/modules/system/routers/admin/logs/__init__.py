"""管理端日志路由（按资源拆分，include 顺序与原文件一致）。

- table：风控/账号登录日志清理与通用数据表接口
- system：操作日志、系统日志、统计与日志文件
- batches：补发/补评/擦亮/小红花/登录续期/关通知等定时批次日志与清理
"""
from fastapi import APIRouter

from . import batches, system, table

router = APIRouter(tags=["admin"])
router.include_router(table.router)
router.include_router(system.router)
router.include_router(batches.router)

__all__ = ["router"]