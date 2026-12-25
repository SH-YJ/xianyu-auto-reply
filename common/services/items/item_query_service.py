"""商品管理分页查询：先定位本页商品，再在同一次查询中读取配置状态。

保留商品 ID、标题、完整详情包含搜索以及本地扩展筛选（在售状态、
返利链接、商品默认回复），减少数据库往返；序列化仍复用公共服务的
批量状态查询，保证响应结构与旧接口完全一致。
"""
from __future__ import annotations

from time import perf_counter

from loguru import logger
from sqlalchemy import String, cast, exists, func, or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from common.db.retry import with_db_retry
from common.models.default_reply import DefaultReply
from common.models.xy_account import XYAccount
from common.models.xy_catalog_item import XYCatalogItem


class ItemQueryService:
    """商品管理专用查询，复用请求会话，不创建独立连接池。"""

    def __init__(self, session: AsyncSession):
        """保存请求会话；参数为 AsyncSession，无返回值。"""
        self.session = session

    @staticmethod
    def _conditions(owner_id, account_id, keyword, is_polished,
                    is_multi_spec, multi_quantity_delivery,
                    item_status=None, has_default_reply=None,
                    is_rebate_link=None) -> list:
        """构建筛选条件；参数为用户、账号、关键词和各状态筛选，返回 SQL 表达式列表。"""
        conditions = []
        if owner_id is not None:
            conditions.append(XYCatalogItem.owner_id == owner_id)
        if account_id:
            # 唯一账号标识转换为主键，商品查询和计数都无需 JOIN 账号表。
            account_pk = select(XYAccount.id).where(
                XYAccount.account_id == account_id
            ).scalar_subquery()
            conditions.append(XYCatalogItem.account_pk == account_pk)
        if keyword and keyword.strip():
            pattern = f"%{keyword.strip()}%"
            conditions.append(or_(
                XYCatalogItem.item_id.like(pattern),
                XYCatalogItem.title.like(pattern),
                cast(XYCatalogItem.metadata_json, String).like(pattern),
            ))
        if is_polished is not None:
            conditions.append(XYCatalogItem.is_polished == is_polished)
        # 在售状态筛选（直接字段，与公共服务口径一致）
        if item_status in ("on_sale", "off_shelf"):
            conditions.append(XYCatalogItem.item_status == item_status)
        # 返利链接筛选（直接字段）
        if is_rebate_link is not None:
            conditions.append(XYCatalogItem.is_rebate_link == is_rebate_link)
        # 商品级默认回复筛选（存在即已配置；子查询引用账号表，
        # 调用方需保证查询里已 OUTER JOIN XYAccount）
        if has_default_reply is not None:
            default_reply_exists = exists().where(
                DefaultReply.account_id == XYAccount.account_id,
                DefaultReply.item_id == XYCatalogItem.item_id,
            )
            conditions.append(
                default_reply_exists if has_default_reply else ~default_reply_exists
            )
        for key, value in (
            ("is_multi_spec", is_multi_spec),
            ("multi_quantity_delivery", multi_quantity_delivery),
        ):
            if value is None:
                continue
            field = XYCatalogItem.metadata_json[key]
            conditions.append(field.as_boolean() == value if value else or_(
                XYCatalogItem.metadata_json.is_(None),
                field.as_boolean() == False,
                field.is_(None),
            ))
        return conditions

    @staticmethod
    def _page_statement(conditions: list, page: int, page_size: int):
        """按筛选和分页构造查询，返回本页商品与账号标识；状态由公共服务批量补齐。"""
        # 派生表先分页，时间相同按主键稳定排序；孤儿账号商品保留（outerjoin）。
        page_ids = (
            select(XYCatalogItem.id).where(*conditions)
            .order_by(XYCatalogItem.created_at.desc(), XYCatalogItem.id.desc())
            .offset((page - 1) * page_size).limit(page_size).subquery("page_items")
        )
        return (
            select(XYCatalogItem, XYAccount.account_id)
            .join(page_ids, page_ids.c.id == XYCatalogItem.id)
            .outerjoin(XYAccount, XYCatalogItem.account_pk == XYAccount.id)
            .order_by(XYCatalogItem.created_at.desc(), XYCatalogItem.id.desc())
        )

    @with_db_retry(max_retries=2)
    async def get_page(
        self, owner_id: int | None, account_id: str | None = None,
        page: int = 1, page_size: int = 20, keyword: str | None = None,
        is_polished: bool | None = None, is_multi_spec: bool | None = None,
        multi_quantity_delivery: bool | None = None,
        item_status: str | None = None, has_default_reply: bool | None = None,
        is_rebate_link: bool | None = None,
    ) -> tuple[list, int]:
        """获取真实分页数据。

        Args:
            owner_id: 用户作用域，None 为管理员；其余参数为账号、分页及各筛选条件。
        Returns:
            (商品与账号标识行列表, 精确总数)，保留孤儿账号商品。
        """
        started = perf_counter()
        conditions = self._conditions(
            owner_id, account_id, keyword, is_polished,
            is_multi_spec, multi_quantity_delivery,
            item_status, has_default_reply, is_rebate_link,
        )
        try:
            count = select(func.count(XYCatalogItem.id)).select_from(XYCatalogItem)
            if has_default_reply is not None:
                # 默认回复子查询引用账号表，计数同样需要 JOIN。
                count = count.outerjoin(XYAccount, XYCatalogItem.account_pk == XYAccount.id)
            count = count.where(*conditions)
            total = (await self.session.execute(count)).scalar_one()
            rows = []
            if total and (page - 1) * page_size < total:
                result = await self.session.execute(
                    self._page_statement(conditions, page, page_size)
                )
                rows = result.all()
            logger.info(
                "商品分页查询完成: owner_id={}, account_id={}, page={}, page_size={}, "
                "keyword={}, total={}, returned={}, duration_ms={:.1f}",
                owner_id, account_id, page, page_size, keyword, total, len(rows),
                (perf_counter() - started) * 1000,
            )
            return rows, total
        except Exception:
            # 连接失败后先回滚，让重试重新获取健康连接，不能复用失败事务。
            await self.session.rollback()
            logger.exception("商品分页查询失败: owner_id={}, account_id={}, page={}",
                             owner_id, account_id, page)
            raise
