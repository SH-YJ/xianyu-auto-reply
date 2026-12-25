"""订单路由（按资源拆分，include 顺序与原文件一致）。

- queries：订单列表、拉取、统计、详情
- mutations：删除、成本价、无需物流、取消、提醒收货、改价
- refunds：退款记录与同意退款
- delivery：手动发货
"""
from fastapi import APIRouter

from . import delivery, mutations, queries, refunds

router = APIRouter()
router.include_router(queries.router)
router.include_router(mutations.router)
router.include_router(refunds.router)
router.include_router(delivery.router)

__all__ = ["router"]