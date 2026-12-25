"""商品自动上架规则的状态文案。"""
from __future__ import annotations

ITEM_AUTO_RELIST_STATUS_TEXT = {
    "active": "监听中",
    "waiting": "等待确认下架",
    "retrying": "重试中",
    "error": "自动上架失败",
    "disabled": "未开启",
}

__all__ = ["ITEM_AUTO_RELIST_STATUS_TEXT"]
