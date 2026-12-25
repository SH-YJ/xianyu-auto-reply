"""
「卖同款」发布服务。

功能：
1. 读取原商品的本地配置；
2. 使用原商品配置调用闲鱼发布接口创建一条全新商品（可指定发布到其他账号）；
3. 发布成功后把原商品的本地配置复制到新商品：
   成本价、返利链接、AI 提示词、消息通知、自动发货模式、多数量发货、
   商品默认回复、商品关键词、关联卡券、自动上架规则。
"""
from __future__ import annotations

import asyncio
from datetime import datetime, timezone
from decimal import Decimal
from typing import Any

from loguru import logger
from sqlalchemy import delete, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.paths import STATIC_ROOT
from app.modules.items.services.item_auto_relist import ItemAutoRelistService
from common.db.session import async_session_maker
from common.models.card_item_relation import CardItemRelation
from common.models.default_reply import DefaultReply
from common.models.item_auto_relist_rule import ItemAutoRelistRule
from common.models.xy_account import XYAccount
from common.models.xy_catalog_item import XYCatalogItem
from common.models.xy_keyword_rule import XYKeywordRule
from common.services.accounts.account_capability_service import resolve_publish_capability
from common.services.items.item_service import ItemService as CommonItemService
from common.services.publish.publish_execution_service import execute_single_publish

# 复制到新商品的商品元数据字段：发货模式与多数量发货属于本地配置，不在平台商品上
_COPIED_METADATA_KEYS = ("auto_delivery_mode", "multi_quantity_delivery")
# 发布后平台商品列表存在索引延迟：新商品未带详情入库时补抓列表页的最大尝试次数与间隔
_SYNC_RETRY_ATTEMPTS = 3
_SYNC_RETRY_DELAY_SECONDS = 2


async def _get_catalog_item(
    session: AsyncSession, *, owner_id: int, account_pk: int, item_id: str
) -> XYCatalogItem | None:
    """按用户、账号和商品标识读取本地商品记录。"""
    result = await session.execute(
        select(XYCatalogItem).where(
            XYCatalogItem.owner_id == owner_id,
            XYCatalogItem.account_pk == account_pk,
            XYCatalogItem.item_id == item_id,
        )
    )
    return result.scalars().first()


async def _has_item_detail(*, owner_id: int, account_pk: int, item_id: str) -> bool:
    """判断本地商品是否已带平台详情（detail 决定库存、规格数等展示字段）。"""
    async with async_session_maker() as check_session:
        row = await _get_catalog_item(
            check_session, owner_id=owner_id, account_pk=account_pk, item_id=item_id
        )
        return row is not None and bool((row.metadata_json or {}).get("detail"))


async def _ensure_new_item_detail_synced(
    *, owner_id: int, target_account: XYAccount, new_item_id: str
) -> bool:
    """确认新商品已带平台详情入库，未收录时补抓在售列表页直到命中。

    发布执行服务在发布后已等待并同步过一次商品列表，但平台索引存在延迟或同步锁
    被占用时仍可能漏掉新商品：此时本地只有发布结果兜底建的轻量行，商品管理里的
    库存显示为「-」、需要手动获取一次。这里直接补抓第一页（新发布商品通常在最前），
    命中新商品且落库后返回，避免本地数据与平台不一致。
    """
    if await _has_item_detail(owner_id=owner_id, account_pk=int(target_account.id), item_id=new_item_id):
        return True

    for attempt in range(1, _SYNC_RETRY_ATTEMPTS + 1):
        try:
            async with async_session_maker() as sync_session:
                # 重新读取账号，确保使用发布过程中刷新后的最新 Cookie
                account = (
                    await sync_session.execute(
                        select(XYAccount).where(
                            XYAccount.account_id == target_account.account_id,
                            XYAccount.owner_id == owner_id,
                        )
                    )
                ).scalars().first()
                if account is None:
                    return False
                result = await CommonItemService(sync_session).fetch_items_page_from_account(
                    account, page=1, page_size=20
                )
                if not result.get("success"):
                    logger.warning(
                        f"卖同款补抓新商品列表失败: account={target_account.account_id}, "
                        f"new_item_id={new_item_id}, attempt={attempt}, message={result.get('message')}"
                    )
        except Exception as exc:  # noqa: BLE001
            logger.warning(
                f"卖同款补抓新商品列表异常: account={target_account.account_id}, "
                f"new_item_id={new_item_id}, attempt={attempt}, error={exc}"
            )
        if await _has_item_detail(owner_id=owner_id, account_pk=int(target_account.id), item_id=new_item_id):
            logger.info(
                f"卖同款新商品已补同步到本地: account={target_account.account_id}, "
                f"new_item_id={new_item_id}, attempt={attempt}"
            )
            return True
        if attempt < _SYNC_RETRY_ATTEMPTS:
            await asyncio.sleep(_SYNC_RETRY_DELAY_SECONDS)
    logger.warning(
        f"卖同款新商品补同步后仍缺少平台详情: account={target_account.account_id}, "
        f"new_item_id={new_item_id}"
    )
    return False


async def _copy_item_local_config(
    *,
    owner_id: int,
    source_account_pk: int,
    source_account_id: str,
    source_item_id: str,
    target_account_pk: int,
    target_account_id: str,
    new_item_id: str,
    cost_price: float,
) -> list[str]:
    """把原商品的本地配置复制到新商品，返回已复用的配置名称。

    发布到其他账号时，账号级的本地配置（默认回复、关键词、自动上架）按目标账号
    重新写入；商品级配置（成本价、卡券关联等）直接跟随新商品标识。

    使用独立会话读取发布后同步写入的新商品，避免请求会话的标识映射看不到
    同步结果；复制过程失败只记录日志，不影响平台已发布成功的结果。
    """
    copied: list[str] = []
    async with async_session_maker() as copy_session:
        source = await _get_catalog_item(
            copy_session,
            owner_id=owner_id,
            account_pk=source_account_pk,
            item_id=source_item_id,
        )
        if source is None:
            logger.warning(
                f"卖同款未找到原商品本地记录，跳过本地配置复用: account={source_account_id}, "
                f"source_item_id={source_item_id}"
            )
            return copied

        target = await _get_catalog_item(
            copy_session,
            owner_id=owner_id,
            account_pk=target_account_pk,
            item_id=new_item_id,
        )
        if target is None:
            # 发布后同步可能因平台索引延迟未收录新商品，兜底建行保证本地配置不丢
            target = XYCatalogItem(
                owner_id=owner_id,
                account_pk=target_account_pk,
                item_id=new_item_id,
                title=source.title,
                price=source.price,
                item_status="on_sale",
                metadata_json={
                    "description": (source.metadata_json or {}).get("description", ""),
                },
                created_at=datetime.now(timezone.utc),
            )
            copy_session.add(target)

        # 成本价以弹窗填写的值为准（发布执行服务已写入时这里再确认一次，兜底建行也能带上）
        target.cost_price = Decimal(str(cost_price)).quantize(Decimal("0.01"))
        target.is_rebate_link = bool(source.is_rebate_link)
        target.ai_prompt = source.ai_prompt
        target.ai_reply_enabled = bool(source.ai_reply_enabled)
        target.message_notify_enabled = source.message_notify_enabled
        source_meta = source.metadata_json or {}
        target_meta = dict(target.metadata_json or {})
        for key in _COPIED_METADATA_KEYS:
            if key in source_meta:
                target_meta[key] = source_meta[key]
        target.metadata_json = target_meta
        copied.append("商品配置")

        # 商品级默认回复按 (account_id, item_id) 唯一：先清空新商品的旧记录再复制；
        # 换账号发布时回复配置挂到目标账号下
        await copy_session.execute(
            delete(DefaultReply).where(
                DefaultReply.account_id == target_account_id,
                DefaultReply.item_id == new_item_id,
            )
        )
        replies = (
            await copy_session.execute(
                select(DefaultReply).where(
                    DefaultReply.account_id == source_account_id,
                    DefaultReply.item_id == source_item_id,
                )
            )
        ).scalars().all()
        for reply in replies:
            copy_session.add(
                DefaultReply(
                    account_id=target_account_id,
                    item_id=new_item_id,
                    enabled=reply.enabled,
                    reply_type=reply.reply_type,
                    reply_content=reply.reply_content,
                    reply_image=reply.reply_image,
                    api_url=reply.api_url,
                    api_timeout=reply.api_timeout,
                    location_name=reply.location_name,
                    location_longitude=reply.location_longitude,
                    location_latitude=reply.location_latitude,
                    location_title=reply.location_title,
                    location_subtitle=reply.location_subtitle,
                    reply_once=reply.reply_once,
                )
            )
        if replies:
            copied.append("默认回复")

        # 关键词规则：只复制绑定在原商品上的规则，通用规则（item_id 为空）不复制；
        # 规则按账号主键归属，换账号发布时挂到目标账号下
        await copy_session.execute(
            delete(XYKeywordRule).where(
                XYKeywordRule.account_pk == target_account_pk,
                XYKeywordRule.item_id == new_item_id,
            )
        )
        keyword_rules = (
            await copy_session.execute(
                select(XYKeywordRule).where(
                    XYKeywordRule.account_pk == source_account_pk,
                    XYKeywordRule.item_id == source_item_id,
                )
            )
        ).scalars().all()
        for rule in keyword_rules:
            copy_session.add(
                XYKeywordRule(
                    owner_id=rule.owner_id,
                    account_pk=target_account_pk,
                    keyword=rule.keyword,
                    reply_content=rule.reply_content,
                    reply_type=rule.reply_type,
                    image_url=rule.image_url,
                    location_name=rule.location_name,
                    location_longitude=rule.location_longitude,
                    location_latitude=rule.location_latitude,
                    location_title=rule.location_title,
                    location_subtitle=rule.location_subtitle,
                    item_id=new_item_id,
                    priority=rule.priority,
                    is_active=rule.is_active,
                )
            )
        if keyword_rules:
            copied.append("关键词")

        # 关联卡券：按来源 + 卡券 + 对接记录去重，重复执行不会产生重复关联
        existing_relations = (
            await copy_session.execute(
                select(CardItemRelation).where(CardItemRelation.item_id == new_item_id)
            )
        ).scalars().all()
        seen_relations = {
            (row.card_id, row.source or "own", row.dock_record_id or 0)
            for row in existing_relations
        }
        source_relations = (
            await copy_session.execute(
                select(CardItemRelation).where(CardItemRelation.item_id == source_item_id)
            )
        ).scalars().all()
        for relation in source_relations:
            key = (relation.card_id, relation.source or "own", relation.dock_record_id or 0)
            if key in seen_relations:
                continue
            seen_relations.add(key)
            copy_session.add(
                CardItemRelation(
                    user_id=relation.user_id,
                    card_id=relation.card_id,
                    item_id=new_item_id,
                    source=relation.source,
                    dock_record_id=relation.dock_record_id or 0,
                )
            )
        if source_relations:
            copied.append("关联卡券")

        await copy_session.commit()

    # 自动上架规则复用商品自动上架服务保存：启用时会触发调度器扫描，
    # 与商品管理页手动开启的行为保持一致
    try:
        async with async_session_maker() as rule_session:
            source_rule = (
                await rule_session.execute(
                    select(ItemAutoRelistRule).where(
                        ItemAutoRelistRule.owner_id == owner_id,
                        ItemAutoRelistRule.account_id == source_account_id,
                        ItemAutoRelistRule.item_id == source_item_id,
                    )
                )
            ).scalars().first()
            if source_rule is not None and source_rule.enabled:
                # 只复用已开启的规则：关闭状态的规则没有实际行为，不必复制到新商品
                await ItemAutoRelistService(rule_session).save(
                    owner_id=owner_id,
                    account_id=target_account_id,
                    item_id=new_item_id,
                    enabled=True,
                    delay_seconds=source_rule.delay_seconds,
                )
                copied.append("自动上架")
    except Exception as exc:  # noqa: BLE001
        logger.warning(
            f"卖同款复制自动上架规则失败（不影响发布结果）: account={target_account_id}, "
            f"source_item_id={source_item_id}, new_item_id={new_item_id}, error={exc}"
        )
    return copied


async def sell_same_item(
    *,
    session: AsyncSession,
    source_account: XYAccount,
    target_account: XYAccount,
    source_item_id: str,
    item_data: dict[str, Any],
) -> dict[str, Any]:
    """按原商品配置发布全新商品，并把本地配置复制到新商品。

    Args:
        session: 请求会话，交给发布执行服务记录发布日志。
        source_account: 原商品所属账号。
        target_account: 发布账号，可与其他账号相同或不同，必须属于同一用户。
        source_item_id: 原商品标识。
        item_data: 前端编辑后的发布载荷（与商品编辑请求同构）。
    Returns:
        发布执行结果，附带本地配置复用情况。
    """
    if int(source_account.owner_id) != int(target_account.owner_id):
        return {"success": False, "message": "只能发布到同一用户下的闲鱼账号"}

    owner_id = int(target_account.owner_id)
    source = await _get_catalog_item(
        session,
        owner_id=owner_id,
        account_pk=int(source_account.id),
        item_id=source_item_id,
    )
    if source is None:
        return {"success": False, "message": "未找到原商品，请先同步商品列表后再试"}

    publish_data = dict(item_data)
    video_dropped = False
    # 发布账号能力：普通卖家账号不支持多规格/独立库存，也不能发布视频。
    # 多规格直接拦下避免静默丢规格；视频按发布执行服务的普通卖家规则移除并提示。
    capability = await resolve_publish_capability(target_account)
    if capability.get("success") and capability.get("is_fish_shop") is False:
        if publish_data.get("specifications") or publish_data.get("sku_rows"):
            return {
                "success": False,
                "message": "发布账号是普通卖家账号，不支持多规格/独立库存商品，请改选鱼小铺账号或清除规格",
            }
        if publish_data.get("videos"):
            publish_data["videos"] = []
            video_dropped = True

    # 成本价优先使用编辑弹窗里填写的值；未提供时沿用原商品的成本价。
    # 返利链接不在弹窗里编辑，始终沿用原商品，避免同款商品悄悄失去直拍取消保护。
    payload_cost_price = item_data.get("cost_price")
    publish_data["cost_price"] = (
        float(payload_cost_price) if payload_cost_price is not None else float(source.cost_price or 0)
    )
    publish_data["is_rebate_link"] = bool(source.is_rebate_link)

    result = await execute_single_publish(
        session=session,
        user_id=owner_id,
        account_id=target_account.account_id,
        item_data=publish_data,
        static_root=STATIC_ROOT,
    )
    if not result.get("success"):
        return result

    new_item_id = str(result.get("item_id") or "").strip()
    if not new_item_id:
        return {
            **result,
            "message": f"{result.get('message') or '商品发布成功'}，但未返回新商品ID，本地配置未复用",
            "copied_config": [],
        }

    # 平台商品列表索引有延迟：同步漏掉新商品时补抓详情，避免本地库存/规格显示为空
    await _ensure_new_item_detail_synced(
        owner_id=owner_id,
        target_account=target_account,
        new_item_id=new_item_id,
    )

    try:
        copied = await _copy_item_local_config(
            owner_id=owner_id,
            source_account_pk=int(source_account.id),
            source_account_id=source_account.account_id,
            source_item_id=source_item_id,
            target_account_pk=int(target_account.id),
            target_account_id=target_account.account_id,
            new_item_id=new_item_id,
            cost_price=publish_data["cost_price"],
        )
    except Exception as exc:  # noqa: BLE001
        logger.exception(
            f"卖同款复用本地配置失败: account={target_account.account_id}, "
            f"source_item_id={source_item_id}, new_item_id={new_item_id}, error={exc}"
        )
        return {
            **result,
            "message": f"{result.get('message') or '商品发布成功'}，本地配置复用失败：{exc}",
            "copied_config": [],
        }

    message = result.get("message") or "商品发布成功"
    if copied:
        message = f"{message}，已复用原商品的本地配置（{'、'.join(copied)}）"
    if video_dropped:
        message = f"{message}；普通卖家账号不支持视频，已忽略视频"
    logger.info(
        f"卖同款发布完成: source_account={source_account.account_id}, "
        f"target_account={target_account.account_id}, source_item_id={source_item_id}, "
        f"new_item_id={new_item_id}, copied={copied}"
    )
    return {**result, "message": message, "copied_config": copied}


__all__ = ["sell_same_item"]