"""
商品服务

功能：
1. 商品目录CRUD操作
2. 商品信息更新（标题、价格、描述等）
3. 商品列表查询
4. 批量删除商品
5. 抓取闲鱼商品并入库（带账号级并发锁）

公共读写实现位于 common 目录；网页分页只优化"定位本页商品"的 SQL，
筛选条件与序列化口径完全继承公共服务（含本地扩展的在售状态、
返利链接、商品默认回复筛选与自动上架状态），scheduler 使用公共服务保持兼容。
"""
from common.services.items.item_query_service import ItemQueryService
from common.services.items.item_service import ItemService as CommonItemService


class ItemService(CommonItemService):
    """网页商品服务：公共读写逻辑保持兼容，分页定位使用优化查询。"""

    async def list_items_paginated(
        self,
        owner_id: int | None,
        account_id: str | None = None,
        page: int = 1,
        page_size: int = 20,
        keyword: str | None = None,
        is_polished: bool | None = None,
        is_multi_spec: bool | None = None,
        multi_quantity_delivery: bool | None = None,
        item_status: str | None = None,
        has_default_reply: bool | None = None,
        is_rebate_link: bool | None = None,
    ) -> tuple[list[dict], int]:
        """查询商品页；参数与公共服务相同，返回兼容原接口的商品列表和精确总数。"""
        rows, total = await ItemQueryService(self.session).get_page(
            owner_id, account_id, page, page_size, keyword, is_polished,
            is_multi_spec, multi_quantity_delivery,
            item_status, has_default_reply, is_rebate_link,
        )
        # 序列化沿用公共服务的批量状态查询，保证响应结构与旧接口一致。
        items_data = list(rows)
        default_reply_map = await self._get_default_reply_status_batch(items_data)
        card_set = await self._get_card_status_batch(items_data)
        auto_relist_map = await self._get_auto_relist_status_batch(items_data)
        items = [
            self._serialize_item(
                item, acct_id,
                default_reply_map.get((acct_id, item.item_id)),
                item.item_id in card_set,
                auto_relist_map.get((acct_id, item.item_id)),
            )
            for item, acct_id in items_data
        ]
        return items, total

__all__ = ["ItemService"]
