"""
商品搜索服务模块

基于Playwright实现闲鱼商品搜索功能
"""
from app.modules.search.services.searcher import (
    ItemSearchService,
    search_xianyu_items,
    search_multiple_pages_xianyu,
)
from app.modules.search.services.parser import ItemParser
from app.modules.search.services.slider_handler import SliderHandler
from app.modules.search.services.browser import BrowserManager

__all__ = [
    "ItemSearchService",
    "ItemParser",
    "SliderHandler",
    "BrowserManager",
    "search_xianyu_items",
    "search_multiple_pages_xianyu",
]
