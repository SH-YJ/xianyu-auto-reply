"""团购券码服务（兼容转发层）

实现已迁移到 ``common.services.cards.group_buy_code_service`` 与
``common.utils.xianyu.group_buy_ticket``，供 websocket 的订单自动发货链路复用。
此处仅保留原有导入路径，避免上层路由改动。
"""
from __future__ import annotations

from common.services.cards.group_buy_code_service import (  # noqa: F401
    MAX_IMPORT_CODES,
    STATUS_AVAILABLE,
    STATUS_DELIVERED,
    STATUS_SENDING,
    STALE_SENDING_MINUTES,
    GroupBuyCodeService,
)
from common.utils.xianyu.group_buy_ticket import (  # noqa: F401
    extract_item_image_url,
    extract_item_skus,
    fetch_image_bytes,
    format_spec_text,
    load_item_ticket_info,
    render_code_ticket_image,
    resolve_sku_price,
)

__all__ = [
    "MAX_IMPORT_CODES",
    "STATUS_AVAILABLE",
    "STATUS_DELIVERED",
    "STATUS_SENDING",
    "STALE_SENDING_MINUTES",
    "GroupBuyCodeService",
    "extract_item_image_url",
    "extract_item_skus",
    "fetch_image_bytes",
    "format_spec_text",
    "load_item_ticket_info",
    "render_code_ticket_image",
    "resolve_sku_price",
]
