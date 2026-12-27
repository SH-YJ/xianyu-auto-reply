"""在线聊天路由（按资源拆分，include 顺序与原文件一致）。

- accounts：账号列表、连接/断开
- conversations：会话、消息、发送/撤回、未读清理及消息解析
- items：商品统计与在售状态
- blocks：买家信息、官方黑名单
- profile：头像与账号资料
- export：购买前聊天记录导出
"""
from fastapi import APIRouter

from . import accounts, blocks, conversations, export, items, profile

router = APIRouter()
router.include_router(accounts.router)
router.include_router(conversations.router)
router.include_router(items.router)
router.include_router(blocks.router)
router.include_router(profile.router)
router.include_router(export.router)

__all__ = ["router"]