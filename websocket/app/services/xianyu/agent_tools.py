"""团购券 AI 客服工具层（Phase A）

功能：
1. 为 AI 回复引擎提供可调用的"工具"函数（窄签名 async 函数，返回统一结构的 dict）
2. 每个工具的返回值带元数据：data（数据）、source（来源表）、confirmed（数据是否已确认）、found（是否命中）
3. 数据访问直接使用项目既有 async_session_maker 会话工厂，与 auto_reply_service / ai_reply_engine 保持一致

安全约束（重要）：
- 租户隔离：search_order_by_buyer / check_delivery 强制 account_id 过滤，
  防止 buyer_id（闲鱼平台级 ID，跨账号复用）跨账号命中其他账号的数据
- search_order_by_buyer 只返回白名单安全字段，绝不返回买家手机号、收货人姓名/地址、金额成本等敏感信息
- check_delivery 只返回统计信息，绝不把券码 code 值放进返回结果
- 所有进入 AI prompt 的自由文本字段做长度截断，防止超长内容撑爆上下文/注入

注意：
- 本模块只做数据检索，不做回复生成；接入 AI 引擎属于 Phase B
"""
from __future__ import annotations

from datetime import datetime
from typing import Any

from loguru import logger
from sqlalchemy import select

from common.db.session import async_session_maker
from common.models.group_buy_code import GroupBuyCode
from common.models.xy_catalog_item import XYCatalogItem
from common.models.xy_faq import VoucherFaq
from common.models.xy_faq_item import VoucherFaqItem
from common.models.xy_order import XYOrder
from common.models.xy_voucher_config import VoucherConfig
from common.models.xy_voucher_package import VoucherPackage
from common.models.xy_voucher_product_store import VoucherProductStore
from common.models.xy_voucher_store import VoucherStore
from common.models.xy_voucher_usage_rule import VoucherUsageRule

# 进 prompt 的自由文本长度上限：答案模板 500 字符，门店/规则等说明类文本 200 字符
_ANSWER_MAX_LEN = 500
_NOTE_MAX_LEN = 200
# 列表型工具返回的行数上限：防止极端数据量撑爆 AI prompt
_LIST_RESULT_LIMIT = 20


def _truncate(text: str | None, max_len: int) -> str | None:
    """截断进 prompt 的自由文本，超长以"…"结尾标示"""
    if text is None:
        return None
    text = str(text)
    if len(text) <= max_len:
        return text
    return text[:max_len] + "…"


def _meta(data: Any, source: str, confirmed: bool = False, found: bool = True, **extra: Any) -> dict:
    """构造统一的工具返回结构（带元数据）"""
    result: dict[str, Any] = {
        "data": data,
        "source": source,
        "confirmed": confirmed,
        "found": found,
    }
    result.update(extra)
    return result


def _not_found(source: str, reason: str) -> dict:
    """构造未命中/数据未维护的返回结构"""
    return _meta(None, source, found=False, reason=reason)


def _mask_order_no(order_no: str) -> str:
    """订单号脱敏：长度 >12 才保留前4后4（如 2026***1111），否则全部打码"""
    order_no = str(order_no)
    if len(order_no) <= 12:
        return "*" * len(order_no)
    return f"{order_no[:4]}***{order_no[-4:]}"


def _match_text(haystacks: list[str | None], keyword: str) -> bool:
    """大小写不敏感的包含式匹配（用于别名/问题变体等文本字段）"""
    kw = keyword.strip().lower()
    if not kw:
        return False
    return any(h and kw in str(h).strip().lower() for h in haystacks)


async def _resolve_voucher_config_id(
    session: Any, item_id: str, *, account_pk: int | None = None
) -> int | None:
    """解析商品当前绑定的团购券配置ID。

    同一 item_id 可能存在多条目录行（不同账号/不同归属/同步记录）：
    - 传入 account_pk 时仅在该账号的目录行内解析，避免同 item_id 跨账号/跨归属串配置；
    - 不传时保持兼容的全局口径，取最新一条已绑定配置的记录。
    查询内连接团购券配置表以校验配置真实存在（管理员可跨归属绑定配置，
    因此不再限制 config.owner_id == item.owner_id）。
    商品未绑定任何有效配置或目录中不存在该商品时返回 None。
    """
    conditions = [
        XYCatalogItem.item_id == str(item_id),
        XYCatalogItem.voucher_config_id.isnot(None),
    ]
    if account_pk is not None:
        conditions.append(XYCatalogItem.account_pk == account_pk)
    stmt = (
        select(XYCatalogItem.voucher_config_id)
        .join(VoucherConfig, VoucherConfig.id == XYCatalogItem.voucher_config_id)
        .where(*conditions)
        .order_by(XYCatalogItem.id.desc())
        .limit(1)
    )
    result = await session.execute(stmt)
    value = result.scalar_one_or_none()
    return int(value) if value is not None else None


async def search_store(
    item_id: str,
    city: str | None = None,
    store_keyword: str | None = None,
    account_pk: int | None = None,
) -> dict:
    """查询商品绑定的团购券配置可用门店列表

    先由 item_id 解析绑定的团购券配置（xy_catalog_items.voucher_config_id），再联查
    xy_voucher_product_stores + xy_voucher_stores，只返回 usable=True 且 status=active 的门店。
    account_pk 可选：传入时仅在该账号的目录行内解析绑定配置（防同 item_id 串配置）。
    - 商品未绑定团购券配置时返回 found=False
    - city 精确匹配
    - store_keyword 对 store_name + aliases 做大小写不敏感的模糊匹配
    - 配置在 product_stores 表无任何记录时返回 found=False（门店数据未维护，回答不可靠）

    Returns:
        {"data": [门店列表], "source": "xy_voucher_stores", "confirmed": ..., "found": bool}
    """
    async with async_session_maker() as session:
        config_id = await _resolve_voucher_config_id(
            session, item_id, account_pk=account_pk
        )
        if config_id is None:
            return _not_found("xy_voucher_stores", "该商品未绑定团购券配置")

        # 先判断配置是否维护过门店数据（不限过滤条件），用于区分"未维护"和"无匹配"
        exists_stmt = (
            select(VoucherProductStore.id)
            .where(VoucherProductStore.config_id == config_id)
            .limit(1)
        )
        maintained = (await session.execute(exists_stmt)).scalar_one_or_none() is not None

        stmt = (
            select(VoucherProductStore, VoucherStore)
            .join(VoucherStore, VoucherProductStore.store_id == VoucherStore.id)
            .where(
                VoucherProductStore.config_id == config_id,
                VoucherProductStore.usable.is_(True),
                VoucherStore.status == "active",
            )
            .order_by(VoucherStore.id.asc())
        )
        if city:
            stmt = stmt.where(VoucherStore.city == city)
        result = await session.execute(stmt)
        rows = result.all()

    if not maintained:
        return _not_found("xy_voucher_stores", "该商品门店数据未维护，无法提供可靠门店信息")
    if not rows:
        return _not_found("xy_voucher_stores", "该商品没有匹配的可用门店")

    stores: list[dict] = []
    for _, store in rows:
        if store_keyword and not (
            _match_text([store.store_name], store_keyword)
            or _match_text((store.aliases or []) if isinstance(store.aliases, list) else [], store_keyword)
        ):
            continue
        stores.append(
            {
                "store_id": store.id,
                "brand": store.brand,
                "city": store.city,
                "store_name": store.store_name,
                "address": _truncate(store.address, _NOTE_MAX_LEN),
            }
        )

    if not stores:
        return _not_found("xy_voucher_stores", "该商品没有匹配的可用门店")

    # 行数上限：防止极端门店数量撑爆 prompt（截断后仍标记 found=True）
    return _meta(stores[:_LIST_RESULT_LIMIT], "xy_voucher_stores", confirmed=True)


async def check_usage_rule(
    item_id: str, account_pk: int | None = None
) -> dict:
    """查询商品绑定的团购券配置使用规则

    先由 item_id 解析绑定的团购券配置，再查 xy_voucher_usage_rules（一个配置一条规则）。
    account_pk 可选：传入时仅在该账号的目录行内解析绑定配置（防同 item_id 串配置）。
    商品未绑定配置或无规则记录均返回 found=False。
    """
    async with async_session_maker() as session:
        config_id = await _resolve_voucher_config_id(
            session, item_id, account_pk=account_pk
        )
        if config_id is None:
            return _not_found("xy_voucher_usage_rules", "该商品未绑定团购券配置")
        stmt = select(VoucherUsageRule).where(VoucherUsageRule.config_id == config_id)
        result = await session.execute(stmt)
        rule = result.scalar_one_or_none()

    if rule is None:
        return _not_found("xy_voucher_usage_rules", "该商品使用规则未维护，无法提供可靠使用说明")

    data = {
        "validity_start": rule.validity_start.isoformat() if rule.validity_start else None,
        "validity_end": rule.validity_end.isoformat() if rule.validity_end else None,
        "available_days": rule.available_days,
        "time_slots": rule.time_slots,
        "holiday_limit": _truncate(rule.holiday_limit, _NOTE_MAX_LEN),
        "need_booking": rule.need_booking,
        "room_limit": _truncate(rule.room_limit, _NOTE_MAX_LEN),
        "stacking": _truncate(rule.stacking, _NOTE_MAX_LEN),
        "redeem_method": _truncate(rule.redeem_method, _NOTE_MAX_LEN),
        "refund_policy": _truncate(rule.refund_policy, _NOTE_MAX_LEN),
    }
    # confirmed 以商家确认时间为准：已确认的数据才允许 AI 直接引用为确定答案
    return _meta(data, "xy_voucher_usage_rules", confirmed=rule.confirmed_at is not None)


async def search_package(
    item_id: str, keyword: str | None = None, account_pk: int | None = None
) -> dict:
    """查询商品绑定的团购券配置套餐列表

    先由 item_id 解析绑定的团购券配置，再查 xy_voucher_packages 按 sort_order 升序；
    keyword 对 package_name/package_content 模糊匹配。
    account_pk 可选：传入时仅在该账号的目录行内解析绑定配置（防同 item_id 串配置）。
    商品未绑定配置时返回 found=False。
    """
    async with async_session_maker() as session:
        config_id = await _resolve_voucher_config_id(
            session, item_id, account_pk=account_pk
        )
        if config_id is None:
            return _not_found("xy_voucher_packages", "该商品未绑定团购券配置")
        stmt = (
            select(VoucherPackage)
            .where(VoucherPackage.config_id == config_id, VoucherPackage.status == "active")
            .order_by(VoucherPackage.sort_order.asc(), VoucherPackage.id.asc())
        )
        result = await session.execute(stmt)
        packages = result.scalars().all()

    if not packages:
        return _not_found("xy_voucher_packages", "该商品套餐数据未维护")

    data: list[dict] = []
    for pkg in packages:
        if keyword and not _match_text([pkg.package_name, pkg.package_content], keyword):
            continue
        data.append(
            {
                "package_name": pkg.package_name,
                "people_count": pkg.people_count,
                "package_content": _truncate(pkg.package_content, _NOTE_MAX_LEN),
                "price": str(pkg.price) if pkg.price is not None else None,
            }
        )

    if not data:
        return _not_found("xy_voucher_packages", "没有匹配的套餐")

    # 行数上限：防止极端套餐数量撑爆 prompt（截断后仍标记 found=True）
    return _meta(data[:_LIST_RESULT_LIMIT], "xy_voucher_packages", confirmed=True)


async def _resolve_item_owner_id(
    session: Any, item_id: str, *, account_pk: int | None = None
) -> int | None:
    """解析商品目录行对应的 owner_id（FAQ 关联归属隔离用）。

    同一 item_id 可能存在多条目录行（不同账号/不同归属/同步记录）：
    - 传入 account_pk 时仅在该账号的目录行内解析，避免同 item_id 跨账号/跨归属串 FAQ；
    - 不传时按最新一条目录行（id 最大）解析归属。
    目录中不存在该商品时返回 None。
    """
    conditions = [XYCatalogItem.item_id == str(item_id)]
    if account_pk is not None:
        conditions.append(XYCatalogItem.account_pk == account_pk)
    stmt = (
        select(XYCatalogItem.owner_id)
        .where(*conditions)
        .order_by(XYCatalogItem.id.desc())
        .limit(1)
    )
    result = await session.execute(stmt)
    value = result.scalar_one_or_none()
    return int(value) if value is not None else None


async def search_faq(
    question_text: str,
    item_id: str | None = None,
    intent_code: str | None = None,
    account_pk: int | None = None,
) -> dict:
    """检索 FAQ 共享知识库

    语义：
    - 只返回 enabled=True 且 review_status=approved 的 FAQ；
    - 商品 FAQ：先按 item_id 解析商品归属 owner，再通过 xy_faq_items 关联检索该商品绑定的 FAQ
      并做问题匹配（多个商品可共享同一 FAQ；account_pk 可选，传入时按该账号目录行解析归属防串租户）；
    - 回退语义：商品关联 FAQ 匹配结果为空时回退全局通用 FAQ（owner_id IS NULL，管理员维护）——
      即便商品已绑定 FAQ，只要问题不匹配就回退，保证优先回答命中的问题；
    - 注意：通用 FAQ 回退只发生在 search_faq 工具检索时；事实注入（_build_voucher_fact_block）
      只注入商品在 AI 设置中绑定的 FAQ，未绑定的通用 FAQ 不会进入事实块。
    question_text 与 canonical_question/variants 做包含式匹配，按 id 升序取 top 3（结果确定）。
    """
    if not question_text or not question_text.strip():
        return _not_found("xy_faq", "问题文本为空")

    matched: list[dict] = []

    async with async_session_maker() as session:
        base_where = [VoucherFaq.enabled.is_(True), VoucherFaq.review_status == "approved"]
        if intent_code:
            base_where.append(VoucherFaq.intent_code == intent_code)

        async def _collect(where_clause, *, item_level: bool) -> None:
            """检索一批 FAQ 并把问题命中的追加到 matched"""
            stmt = select(VoucherFaq).where(*base_where, where_clause).order_by(VoucherFaq.id.asc())
            result = await session.execute(stmt)
            for faq in result.scalars():
                variants = faq.variants if isinstance(faq.variants, list) else []
                if _match_text([faq.canonical_question, *variants], question_text):
                    matched.append(
                        {
                            "intent_code": faq.intent_code,
                            "question": _truncate(faq.canonical_question, _ANSWER_MAX_LEN),
                            "answer": _truncate(faq.answer_template, _ANSWER_MAX_LEN),
                            "item_level": item_level,
                        }
                    )

        # 1. 商品关联 FAQ 优先（通过 xy_faq_items 多对多关联读取）
        if item_id:
            owner_id = await _resolve_item_owner_id(session, item_id, account_pk=account_pk)
            if owner_id is not None:
                linked_faq_ids = select(VoucherFaqItem.faq_id).where(
                    VoucherFaqItem.owner_id == owner_id,
                    VoucherFaqItem.item_id == str(item_id),
                )
                await _collect(VoucherFaq.id.in_(linked_faq_ids), item_level=True)

        # 2. 商品关联 FAQ 无匹配时回退通用 FAQ（无论商品是否绑定 FAQ）
        if not matched:
            await _collect(VoucherFaq.owner_id.is_(None), item_level=False)

    if not matched:
        return _not_found("xy_faq", "FAQ 知识库中没有匹配的问题")

    return _meta(matched[:3], "xy_faq", confirmed=True)


# search_order_by_buyer 返回的安全字段白名单（绝不包含金额/成本/收货人/手机号/发货内容）。
# 返回 dict 逐字段按此白名单构造，新增敏感字段不会自动进入返回结果。
_ORDER_SAFE_FIELDS = (
    "order_no_masked",
    "status",
    "spec_name",
    "spec_value",
    "quantity",
    "delivery_method",
    "card_only_delivered",
    "created_at",
)


async def search_order_by_buyer(account_id: str, chat_buyer_id: str, item_id: str | None = None) -> dict:
    """按买家ID查询当前账号下的订单（只返回安全字段）

    查 xy_orders 中 account_id=account_id 且 buyer_id=chat_buyer_id 且
    order_role='sold'（当前账号作为卖家售出）的订单。
    account_id 为必填租户隔离条件：buyer_id 是闲鱼平台级 ID，跨账号复购时
    同一 buyer 可能出现在多个账号下，必须限定账号避免越权命中。
    只返回白名单安全字段，绝不返回买家手机号、收货人姓名/地址、金额成本、发货内容等敏感信息。
    """
    if not account_id or not str(account_id).strip():
        return _not_found("xy_orders", "账号ID为空")
    if not chat_buyer_id or not str(chat_buyer_id).strip():
        return _not_found("xy_orders", "买家ID为空")

    async with async_session_maker() as session:
        stmt = (
            select(XYOrder)
            .where(
                XYOrder.account_id == str(account_id).strip(),
                XYOrder.buyer_id == str(chat_buyer_id).strip(),
                XYOrder.order_role == "sold",
            )
            .order_by(XYOrder.created_at.desc())
            .limit(10)
        )
        if item_id:
            stmt = stmt.where(XYOrder.item_id == str(item_id))
        result = await session.execute(stmt)
        orders = result.scalars().all()

    if not orders:
        return _not_found("xy_orders", "未找到该买家在本账号下的订单")

    data = []
    for order in orders:
        row: dict[str, Any] = {}
        for field in _ORDER_SAFE_FIELDS:
            if field == "order_no_masked":
                row[field] = _mask_order_no(order.order_no)
            elif field == "created_at":
                row[field] = order.created_at.isoformat() if order.created_at else None
            else:
                row[field] = getattr(order, field)
        data.append(row)
    return _meta(data, "xy_orders", confirmed=True)


async def check_delivery(item_id: str, buyer_id: str, account_id: str) -> dict:
    """查询买家在本账号该商品下的券码发放统计（绝不返回券码内容）

    查 xy_group_buy_codes 中 account_id + item_id + buyer_id 匹配的券码，只返回统计信息：
    available/delivered 数量与最近交付时间。code 字段不进入返回结果。
    account_id 为必填租户隔离条件：buyer_id 是闲鱼平台级 ID，跨账号复购时
    同一 buyer 可能在多个账号下都有券码，必须限定账号避免跨账号统计。
    """
    if not account_id or not str(account_id).strip():
        return _not_found("xy_group_buy_codes", "账号ID为空")
    if not buyer_id or not str(buyer_id).strip():
        return _not_found("xy_group_buy_codes", "买家ID为空")

    async with async_session_maker() as session:
        stmt = (
            select(GroupBuyCode.status, GroupBuyCode.delivered_at)
            .where(
                GroupBuyCode.account_id == str(account_id).strip(),
                GroupBuyCode.item_id == str(item_id),
                GroupBuyCode.buyer_id == str(buyer_id).strip(),
            )
        )
        result = await session.execute(stmt)
        rows = result.all()

    if not rows:
        return _not_found("xy_group_buy_codes", "未找到该买家在本账号此商品下的券码发放记录")

    available = sum(1 for status, _ in rows if status == "available")
    delivered = sum(1 for status, _ in rows if status == "delivered")
    delivered_times = [t for _, t in rows if t is not None]
    last_delivered_at: datetime | None = max(delivered_times) if delivered_times else None

    data = {
        "total": len(rows),
        "available": available,
        "delivered": delivered,
        "last_delivered_at": last_delivered_at.isoformat() if last_delivered_at else None,
    }
    return _meta(data, "xy_group_buy_codes", confirmed=True)


async def run_tool(name: str, **kwargs: Any) -> dict:
    """按名称调用工具（供 Phase B 的 AI 引擎统一调度入口）

    未知工具名返回 found=False 并说明原因，不抛异常。
    工具执行异常时返回 {"error": True, "found": False, ...}，与"数据不存在"区分。
    """
    tools = {
        "search_store": search_store,
        "check_usage_rule": check_usage_rule,
        "search_package": search_package,
        "search_faq": search_faq,
        "search_order_by_buyer": search_order_by_buyer,
        "check_delivery": check_delivery,
    }
    func = tools.get(name)
    if func is None:
        return _not_found("agent_tools", f"未知工具: {name}")
    try:
        return await func(**kwargs)
    except Exception as e:
        # 工具层异常不向 AI 引擎抛出，避免中断回复流程。
        # 只记录异常类型，不记录异常消息（消息可能内嵌 buyer_id 等外部输入）。
        logger.warning(f"[agent_tools] 工具 {name} 执行失败: {type(e).__name__}")
        return _meta(
            None, f"agent_tools:{name}", found=False,
            error=True, reason=f"工具执行失败: {type(e).__name__}",
        )
