"""
返佣系统 - 商品删除后同步清理服务

功能：
1. 闲鱼平台商品删除成功后，同步清理主项目数据库中的关联数据
2. 删除 xy_catalog_items 中的商品记录
3. 删除 xy_card_item_relations 中该商品的卡券关联
4. 删除仅绑定该商品的卡券（删除后即无主，随商品一起清理）
"""
from __future__ import annotations

from loguru import logger
from sqlalchemy import delete, select
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import aliased


async def sync_delete_item_from_db(
    session: AsyncSession,
    owner_id: int,
    item_id: str,
) -> None:
    """
    闲鱼商品删除成功后，同步清理主项目数据库中的关联数据

    清理顺序：
    1. xy_cards（仅绑定该商品的卡券；先算出来，否则删完关联就无从判断）
    2. xy_card_item_relations（卡券商品关联表）
    3. xy_catalog_items（商品记录）

    Args:
        session: 数据库会话
        owner_id: 所属用户ID
        item_id: 闲鱼商品ID
    """
    from common.models.card import Card
    from common.models.card_item_relation import CardItemRelation
    from common.models.xy_catalog_item import XYCatalogItem

    if not item_id:
        return

    try:
        # 1. 删除仅绑定该商品的卡券（还绑着其它商品的卡券保留，只解除本条关联）
        other_relation = aliased(CardItemRelation)
        only_bound_ids = list((await session.execute(
            select(CardItemRelation.card_id).where(
                CardItemRelation.item_id == item_id,
                ~select(other_relation.id).where(
                    other_relation.card_id == CardItemRelation.card_id,
                    other_relation.item_id != item_id,
                ).exists(),
            )
        )).scalars().all())
        card_count = 0
        if only_bound_ids:
            card_result = await session.execute(delete(Card).where(
                Card.user_id == owner_id,
                Card.id.in_(only_bound_ids),
            ))
            card_count = card_result.rowcount
        if card_count > 0:
            logger.info(
                f"用户{owner_id} 商品[{item_id}] 同步删除仅绑定该商品的卡券 {card_count} 条"
            )

        # 2. 删除卡券商品关联记录
        relation_del_stmt = delete(CardItemRelation).where(
            CardItemRelation.user_id == owner_id,
            CardItemRelation.item_id == item_id,
        )
        relation_result = await session.execute(relation_del_stmt)
        relation_count = relation_result.rowcount
        if relation_count > 0:
            logger.info(
                f"用户{owner_id} 商品[{item_id}] 同步删除卡券关联记录 {relation_count} 条"
            )

        # 3. 删除商品记录
        item_del_stmt = delete(XYCatalogItem).where(
            XYCatalogItem.owner_id == owner_id,
            XYCatalogItem.item_id == item_id,
        )
        item_result = await session.execute(item_del_stmt)
        item_count = item_result.rowcount
        if item_count > 0:
            logger.info(
                f"用户{owner_id} 商品[{item_id}] 同步删除商品记录 {item_count} 条"
            )

        # 统一提交不在此处，由调用方统一管理事务
    except Exception as e:
        logger.error(
            f"用户{owner_id} 商品[{item_id}] 同步清理数据库异常: {e}"
        )