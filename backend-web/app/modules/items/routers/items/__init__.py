"""商品管理路由（按资源拆分，include 顺序即 FastAPI 匹配顺序）。

- listing：列表、按卡券/账号查询
- default_reply：商品默认回复
- ai_prompt：商品 AI 提示词
- sell_same：按已有商品发布全新商品并复用本地配置
- detail：商品详情与编辑（动态路由，必须排在具体路由之后）
- settings：擦亮、通知、返利、改价、发货方式
- batch：删除、批量上下架、从闲鱼采集
- search：闲鱼商品搜索
"""
from fastapi import APIRouter

from . import ai_prompt, batch, default_reply, detail, listing, search, sell_same, settings

items_router = APIRouter()
items_router.include_router(listing.router)
items_router.include_router(default_reply.router)
items_router.include_router(ai_prompt.router)
items_router.include_router(sell_same.router)
items_router.include_router(detail.router)
items_router.include_router(settings.router)
items_router.include_router(batch.router)
items_router.include_router(search.router)

__all__ = ["items_router"]