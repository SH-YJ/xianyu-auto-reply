"""分销管理路由（按资源拆分，include 顺序与原文件一致）。

- supply：货源与对接记录
- pickup：提货地址与订单发货内容查询
- dealers：分销商与二级分销
- fund：资金流水
- bindings：货源绑定与“对接我的”
- agent_orders：代理订单
"""
from fastapi import APIRouter

from . import agent_orders, bindings, dealers, fund, pickup, supply

router = APIRouter()
router.include_router(supply.router)
router.include_router(pickup.router)
router.include_router(dealers.router)
router.include_router(fund.router)
router.include_router(bindings.router)
router.include_router(agent_orders.router)

__all__ = ["router"]