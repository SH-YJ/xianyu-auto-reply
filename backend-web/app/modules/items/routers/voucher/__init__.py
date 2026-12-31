"""团购券 AI 客服管理端路由（items 模块 voucher 子域）。

路由前缀与挂载：
- /voucher/configs        团购券配置管理
- /voucher/stores         门店库管理
- /voucher/config-stores  配置-门店适用关系
- /voucher/packages       配置套餐
- /voucher/usage-rules    配置使用规则
- /voucher/faqs           FAQ 知识库

各子路由已自带 ``/voucher/*`` 前缀，在 backend-web/app/api/router.py 中直接以
``voucher_router`` 挂载（不再额外添加 prefix）。
"""
from fastapi import APIRouter

from . import config_stores, configs, faqs, packages, stores, usage_rules

router = APIRouter()
router.include_router(configs.router)
router.include_router(stores.router)
router.include_router(config_stores.router)
router.include_router(packages.router)
router.include_router(usage_rules.router)
router.include_router(faqs.router)

__all__ = ["router"]
