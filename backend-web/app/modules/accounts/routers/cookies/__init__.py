"""闲鱼账号路由（按资源拆分，include 顺序与原文件一致）。

- listing：账号列表、详情、分页
- create：新增账号、账号可用发货屏蔽规则
- batch：批量启用/禁用、关闭通知、清理 Token 缓存
- settings：单账号备注、延迟、定时任务、发货屏蔽等设置
- stats：账号统计与订单趋势
- transfer：导出/导入、类型检测、登录续期
"""
from fastapi import APIRouter

from . import batch, create, listing, settings, stats, transfer

router = APIRouter()
router.include_router(listing.router)
router.include_router(create.router)
router.include_router(batch.router)
router.include_router(settings.router)
router.include_router(stats.router)
router.include_router(transfer.router)

__all__ = ["router"]