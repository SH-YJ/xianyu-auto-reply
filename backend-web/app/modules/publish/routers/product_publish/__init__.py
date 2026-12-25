"""商品发布路由（按资源拆分，include 顺序与原文件一致）。

- category：平台类目推荐
- materials：素材库与自动续售规则
- publish：单品/批量发布与批次状态、后台任务
- logs：发布日志
- upload：图片/视频上传
"""
from fastapi import APIRouter

from . import category, logs, materials, publish, service_cards, upload

router = APIRouter()
router.include_router(category.router)
router.include_router(service_cards.router)
router.include_router(materials.router)
router.include_router(publish.router)
router.include_router(logs.router)
router.include_router(upload.router)

__all__ = ["router"]