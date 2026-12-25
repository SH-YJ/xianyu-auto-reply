"""管理端路由（按资源拆分）。

- ``users``：用户管理 + RBAC 角色权限
- ``logs``：系统/操作日志、各类定时批次日志与清理
- ``maintenance``：备份、缓存刷新、系统统计、定时任务管理
"""
from fastapi import APIRouter

from . import logs, maintenance, users

router = APIRouter(tags=["admin"])
router.include_router(users.router)
router.include_router(logs.router)
router.include_router(maintenance.router)

__all__ = ["router"]