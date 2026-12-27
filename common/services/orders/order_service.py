"""
订单服务

功能：
1. 订单列表查询（支持按账号、状态筛选）
2. 订单详情查询
3. 订单状态更新
4. 待发货订单查询
5. 关联商品表获取商品标题

此服务位于common目录下，供backend-web和websocket服务共同使用
"""
from __future__ import annotations

import asyncio
import time
from datetime import datetime, timedelta
from decimal import ROUND_HALF_UP, Decimal, InvalidOperation
from typing import Optional, Dict

import aiohttp
from sqlalchemy import delete, func, select, update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession
from loguru import logger

from common.utils.temporal.date_filters import date_range_conditions
from common.utils.account.proxy import get_account_proxy_route

from common.models.xy_order import XYOrder
from common.models.xy_account import XYAccount
from common.models.xy_catalog_item import XYCatalogItem
from common.models.auto_reply_message_log import XYAutoReplyMessageLog
from common.services.accounts.account_capability_service import ACCOUNT_TYPE_FISH_SHOP


# 复用的 goofish API 连接池（TCPConnector）
# 背景：订单详情/列表等接口会被定时补发货等任务高频调用，原先每次请求都新建
# aiohttp.ClientSession（连带新建 TCPConnector），导致 TCP 连接无法 keep-alive 复用、
# DNS 反复解析、短时间内大量 TIME_WAIT 连接堆积，浪费 CPU 与文件描述符。
# 这里改为共享一个进程级连接池，ClientSession 仍按调用创建（其本身开销很小），
# 但通过 connector_owner=False 让会话关闭时不关闭连接池，从而保持长连接被后续请求复用。
_goofish_connector: Optional[aiohttp.BaseConnector] = None

# 闲鱼软件服务费规则：
# - 普通账号：基础 0.6%；当月成交订单数 > 10 且累计成交额 > 1 万元时，
#   超出 1 万元的部分再加收 1%（即超出部分合计 1.6%）
# - 鱼小铺：每笔 1.6%，不适用 1 万元门槛
BASE_FEE_RATE = Decimal("0.006")
EXTRA_FEE_RATE = Decimal("0.01")
MONTHLY_FEE_THRESHOLD = Decimal("10000")
MONTHLY_FEE_MIN_ORDER_COUNT = 10
CLOSED_ORDER_STATUSES = ("cancelled", "已关闭", "refunded", "退款成功", "已退款")


def _normalize_decimal_amount(value) -> Optional[Decimal]:
    """把订单金额统一成 Decimal。

    DB 里的 amount 可能是 Decimal / float / str / None，各解析入口也可能传来
    Decimal 或字符串，统一走这里避免类型比较（如 Decimal('100.00') != '100.00'）
    导致金额被反复误判为“变化”。

    Returns:
        Decimal 值；None / 空串 / 非法值返回 None
    """
    if value is None:
        return None
    if isinstance(value, Decimal):
        return value
    try:
        text = str(value).strip()
    except Exception:
        return None
    if not text:
        return None
    try:
        return Decimal(text)
    except (InvalidOperation, ValueError):
        return None


# 平台返回的「自动确认收货时间」字段名在不同版本间不固定，用关键字模糊命中
_AUTO_CONFIRM_KEY_HINTS = (
    "autoconfirm", "auto_confirm", "autoreceive", "auto_receive",
    "confirmtime", "confirm_time", "receivetime", "receive_time",
    "expiretime", "expire_time", "timeouttime", "timeout_time",
)

# 平台订单列表接口不返回自动确认收货时间，按「发货时间 + 该天数」推算
AUTO_CONFIRM_DAYS = 3


def _parse_platform_datetime(value) -> Optional[datetime]:
    """把平台返回的时间值统一解析为 datetime（兼容秒/毫秒时间戳与常见日期字符串）"""
    if value is None:
        return None
    try:
        if isinstance(value, (int, float)):
            timestamp = float(value)
            if timestamp <= 0:
                return None
            # 13 位为毫秒时间戳
            if timestamp > 1e12:
                timestamp /= 1000
            if timestamp < 1e9:
                return None
            return datetime.fromtimestamp(timestamp)
        if isinstance(value, str):
            text = value.strip()
            if not text:
                return None
            if text.isdigit():
                return _parse_platform_datetime(int(text))
            for fmt in (
                "%Y-%m-%d %H:%M:%S",
                "%Y-%m-%d %H:%M",
                "%Y/%m/%d %H:%M:%S",
                "%Y-%m-%d",
            ):
                try:
                    return datetime.strptime(text, fmt)
                except ValueError:
                    continue
    except (ValueError, OSError, OverflowError):
        return None
    return None


def _iter_dict_nodes(value, depth: int = 0):
    """深度优先遍历嵌套 dict/list（最多 4 层），用于模糊查找平台字段"""
    if depth > 4:
        return
    if isinstance(value, dict):
        yield value
        for child in value.values():
            yield from _iter_dict_nodes(child, depth + 1)
    elif isinstance(value, list):
        for child in value[:10]:
            yield from _iter_dict_nodes(child, depth + 1)


def _find_auto_confirm_at(item: dict) -> Optional[datetime]:
    """从平台订单数据中找出「自动确认收货时间」

    闲鱼订单列表未文档化该字段，且不同版本命名不一致，这里按关键字模糊匹配：
    优先 auto+confirm 组合，其次 confirm/receive/expire，最后取第一个可解析值。
    """
    matched: list[tuple[str, datetime]] = []
    for node in _iter_dict_nodes(item):
        for key, value in node.items():
            if not isinstance(key, str):
                continue
            normalized = key.lower()
            if not any(hint in normalized for hint in _AUTO_CONFIRM_KEY_HINTS):
                continue
            parsed = _parse_platform_datetime(value)
            if parsed is not None:
                matched.append((normalized, parsed))
    if not matched:
        return None

    def _priority(entry: tuple[str, datetime]) -> tuple[int, int]:
        key = entry[0]
        if "auto" in key and "confirm" in key:
            return (0, len(key))
        if "auto" in key:
            return (1, len(key))
        if "confirm" in key or "receive" in key:
            return (2, len(key))
        return (3, len(key))

    return sorted(matched, key=_priority)[0][1]


def get_goofish_connector() -> aiohttp.BaseConnector:
    """获取复用的 goofish API 连接池（TCPConnector）

    需在事件循环内调用（aiohttp 连接器创建依赖运行中的事件循环）。
    连接池关闭后会自动重建，保证服务长期运行的健壮性。
    """
    global _goofish_connector
    if _goofish_connector is None or _goofish_connector.closed:
        _goofish_connector = aiohttp.TCPConnector(
            limit=100,             # 最大连接数
            limit_per_host=100,    # 单主机最大连接数
            ttl_dns_cache=300,     # DNS 缓存时间（秒）
            keepalive_timeout=60,  # 空闲连接保活时间（秒）
        )
    return _goofish_connector


async def close_goofish_connector() -> None:
    """关闭复用的 goofish API 连接池（进程退出时调用）"""
    global _goofish_connector
    if _goofish_connector is not None and not _goofish_connector.closed:
        await _goofish_connector.close()
        _goofish_connector = None


# 登录成功后触发的全量订单同步后台任务引用，防止 asyncio 回收尚未完成的 Task
_background_order_sync_tasks: set[asyncio.Task] = set()


def schedule_full_order_sync(account_id: str, *, source: str) -> None:
    """登录成功后异步触发一次该账号的全量订单同步。

    不阻塞登录响应：只创建后台 Task；同步任务使用独立数据库会话，并通过
    账号级分布式锁与定时任务互斥（拿不到锁时本次直接跳过，不会死锁）。
    """
    try:
        loop = asyncio.get_running_loop()
    except RuntimeError:
        logger.warning(
            f"登录后全量订单同步未触发: 当前无运行中的事件循环 (账号 {account_id})"
        )
        return
    task = loop.create_task(_run_full_order_sync(account_id, source))
    _background_order_sync_tasks.add(task)
    task.add_done_callback(_background_order_sync_tasks.discard)


async def _run_full_order_sync(account_id: str, source: str) -> None:
    """后台执行全量订单同步（独立会话，异常只记日志不向外抛）。"""
    from common.db.session import async_session_maker

    try:
        async with async_session_maker() as session:
            result = await session.execute(
                select(XYAccount).where(XYAccount.account_id == account_id)
            )
            account = result.scalars().first()
            if not account or not (account.cookie or "").strip():
                logger.info(f"登录后全量订单同步跳过: 账号 {account_id} 不存在或Cookie为空")
                return
            if (account.status or "active") in {"inactive", "disabled", "suspended", "deleted"}:
                logger.info(f"登录后全量订单同步跳过: 账号 {account_id} 状态为 {account.status}")
                return
            sync_result = await OrderService(session).fetch_xianyu_orders(account, query_code="ALL")
            logger.info(
                f"登录后全量订单同步完成: 来源={source}, 账号={account_id}, 结果={sync_result}"
            )
    except Exception as e:
        logger.warning(f"登录后全量订单同步失败: 来源={source}, 账号={account_id}, error={e}")


class OrderService:
    """订单服务 - 读写xy_orders表"""

    def __init__(self, session: AsyncSession):
        self.session = session

    async def _get_item_titles(self, owner_id: int | None, item_ids: list[str]) -> Dict[str, str]:
        """批量获取商品标题
        
        Args:
            owner_id: 用户ID，None表示不限制用户（管理员）
            item_ids: 商品ID列表
            
        Returns:
            {item_id: title} 字典
        """
        if not item_ids:
            return {}
        
        try:
            unique_item_ids = list(set(item_ids))
            stmt = select(XYCatalogItem.item_id, XYCatalogItem.title).where(
                XYCatalogItem.item_id.in_(unique_item_ids)
            )
            if owner_id is not None:
                stmt = stmt.where(XYCatalogItem.owner_id == owner_id)
            result = await self.session.execute(stmt)
            return {row.item_id: row.title or "" for row in result.all()}
        except Exception as e:
            logger.warning(f"获取商品标题失败: {e}")
            return {}

    async def get_order_profit_context(
        self,
        orders: list[XYOrder],
    ) -> tuple[Dict[tuple[str, str], Decimal], Dict[str, Decimal], Dict[int, Decimal]]:
        """批量获取订单的成本价与账号手续费率，用于实时计算利润。

        成本价优先取订单自身的手工覆盖值（xy_orders.cost_price），其次取下单时
        自动写入的快照（xy_orders.cost_price_snapshot），都没有时按「订单账号 + 商品ID」
        关联本地商品表取商品当前成本价（仅作存量无快照订单的兼容回退）：
        xy_orders.account_id 存的是账号标识字符串，xy_catalog_items.account_id 是
        指向 xy_accounts.id 的 BIGINT，因此先经 xy_accounts 做一次映射。

        手续费率按订单所属账号的账号类型判定：鱼小铺 1.6%，普通账号 0.6%；
        普通账号当月成交订单数 > 10 且累计成交额 > 1 万元时，超出 1 万元的部分
        再加收 1%，这部分逐单金额由 _calc_ordinary_order_fees 计算。
        账号类型直接读取本地落库属性（xy_accounts.account_type，登录时检测/
        账号管理页手动刷新，与商品抓取同一套判定），未检测的账号按普通账号处理，
        订单列表与利润统计不再发起任何实时检测请求。

        Args:
            orders: 当前页订单列表。
        Returns:
            (cost_map[(account_id, item_id)] -> 单件成本价,
             fee_rate_map[account_id] -> 基础手续费率小数,
             order_fee_map[order.id] -> 超额部分附加费金额)
        """
        cost_map: Dict[tuple[str, str], Decimal] = {}
        fee_rate_map: Dict[str, Decimal] = {}
        order_fee_map: Dict[int, Decimal] = {}
        account_ids = {order.account_id for order in orders if order.account_id}
        item_ids = {order.item_id for order in orders if order.item_id}
        if not account_ids:
            return cost_map, fee_rate_map, order_fee_map

        try:
            accounts_result = await self.session.execute(
                select(
                    XYAccount.id,
                    XYAccount.account_id,
                    XYAccount.cookie,
                    XYAccount.owner_id,
                    XYAccount.status,
                    XYAccount.account_type,
                ).where(XYAccount.account_id.in_(list(account_ids)))
            )
            account_rows = accounts_result.all()
        except Exception as e:
            logger.warning(f"查询订单账号信息失败，成本与手续费按默认值计算: {e}")
            account_rows = []

        pk_by_account = {row.account_id: row.id for row in account_rows}
        account_rows_by_id = {row.account_id: row for row in account_rows}

        if item_ids and pk_by_account:
            try:
                cost_stmt = select(
                    XYCatalogItem.account_pk,
                    XYCatalogItem.item_id,
                    XYCatalogItem.cost_price,
                ).where(
                    XYCatalogItem.account_pk.in_(list(pk_by_account.values())),
                    XYCatalogItem.item_id.in_(list(item_ids)),
                )
                cost_rows = (await self.session.execute(cost_stmt)).all()
                # (商品表账号PK, item_id) -> 订单里的账号标识，用于回填 key
                pair_to_order_account = {
                    (pk_by_account[order.account_id], order.item_id): order.account_id
                    for order in orders
                    if order.account_id and order.item_id and order.account_id in pk_by_account
                }
                for row in cost_rows:
                    order_account_id = pair_to_order_account.get((row.account_pk, row.item_id))
                    if order_account_id:
                        cost_map[(order_account_id, row.item_id)] = row.cost_price or Decimal("0")
            except Exception as e:
                logger.warning(f"查询商品成本价失败，成本按 0 计算: {e}")

        # 账号类型读本地落库属性（登录时检测/账号管理页手动刷新），未检测按普通账号
        ordinary_account_ids: set[str] = set()
        for account_id, row in account_rows_by_id.items():
            is_fish_shop = (row.account_type or "") == ACCOUNT_TYPE_FISH_SHOP
            fee_rate_map[account_id] = (
                Decimal("0.016") if is_fish_shop else BASE_FEE_RATE
            )
            if not is_fish_shop:
                ordinary_account_ids.add(account_id)

        if ordinary_account_ids:
            order_fee_map = await self._calc_ordinary_order_fees(orders, ordinary_account_ids)

        return cost_map, fee_rate_map, order_fee_map

    async def _calc_ordinary_order_fees(
        self,
        orders: list[XYOrder],
        ordinary_account_ids: set[str],
    ) -> Dict[int, Decimal]:
        """计算普通账号当月超出 1 万元部分的附加服务费（1%）。

        规则：自然月内成交订单数 > 10 且累计成交额 > 1 万元时，仅对超出
        1 万元的部分加收 1%，因此需要按时间顺序把「超额区间」落到具体订单上，
        利润才能逐单对齐。已关闭/已退款的订单不计入当月成交额。

        性能：订单列表每次分页都会走到这里，本页涉及的所有 (账号, 月份) 组合
        合并为一次范围查询取回，再按订单自身 placed_at 归组累加——避免逐组
        全月扫描（老实现每个组各发一条全月查询，翻页时同月数据被反复重算）。
        """
        extra_fee_map: Dict[int, Decimal] = {}
        page_orders = [
            order
            for order in orders
            if order.account_id in ordinary_account_ids
            and (order.order_role or "sold") == "sold"
            and order.placed_at is not None
            and order.amount is not None
        ]
        if not page_orders:
            return extra_fee_map

        # 当前页订单涉及到的 (账号, 月份)，以及覆盖所有组的总查询窗口
        month_orders: Dict[tuple[str, datetime], list[XYOrder]] = {}
        for order in page_orders:
            month_start = order.placed_at.replace(
                day=1, hour=0, minute=0, second=0, microsecond=0
            )
            month_orders.setdefault((order.account_id, month_start), []).append(order)

        span_start = min(month_start for _, month_start in month_orders)
        span_end = max(
            (month_start.replace(day=28) + timedelta(days=4)).replace(day=1)
            for _, month_start in month_orders
        )
        try:
            rows = (
                await self.session.execute(
                    select(
                        XYOrder.id,
                        XYOrder.account_id,
                        XYOrder.amount,
                        XYOrder.placed_at,
                    ).where(
                        XYOrder.account_id.in_({a for a, _ in month_orders}),
                        XYOrder.placed_at >= span_start,
                        XYOrder.placed_at < span_end,
                        XYOrder.status.notin_(CLOSED_ORDER_STATUSES),
                        XYOrder.order_role == "sold",
                    ).order_by(XYOrder.account_id.asc(), XYOrder.placed_at.asc(), XYOrder.id.asc())
                )
            ).all()
        except Exception as e:
            logger.warning(f"统计账号当月成交额失败，超额手续费按 0 计算: {e}")
            return extra_fee_map

        # 按订单自身 placed_at 归到 (账号, 月份) 组，与原来的逐组窗口查询等价
        rows_by_month: Dict[tuple[str, datetime], list] = {}
        for row in rows:
            row_month_start = row.placed_at.replace(
                day=1, hour=0, minute=0, second=0, microsecond=0
            )
            group_key = (row.account_id, row_month_start)
            if group_key in month_orders:
                rows_by_month.setdefault(group_key, []).append(row)

        for (account_id, month_start), orders_in_page in month_orders.items():
            rows_in_month = rows_by_month.get((account_id, month_start), [])
            if len(rows_in_month) <= MONTHLY_FEE_MIN_ORDER_COUNT:
                continue
            month_amount = sum(
                (row.amount if isinstance(row.amount, Decimal) else Decimal(str(row.amount or 0)))
                for row in rows_in_month
            )
            if month_amount <= MONTHLY_FEE_THRESHOLD:
                continue

            page_order_ids = {order.id for order in orders_in_page}
            cumulative = Decimal("0")
            for row in rows_in_month:
                row_amount = row.amount if isinstance(row.amount, Decimal) else Decimal(str(row.amount or 0))
                if row.id in page_order_ids:
                    # 本单落在 1 万元门槛之上的金额部分
                    over_threshold = cumulative + row_amount - MONTHLY_FEE_THRESHOLD
                    taxable = min(row_amount, max(Decimal("0"), over_threshold))
                    if taxable > 0:
                        extra_fee_map[row.id] = taxable * EXTRA_FEE_RATE
                cumulative += row_amount

        return extra_fee_map

    async def _get_item_cost_price(
        self,
        account_pk: int | None,
        item_id: str | None,
    ) -> Optional[Decimal]:
        """按账号主键 + 商品ID 查询商品当前成本价。

        Args:
            account_pk: xy_accounts.id（注意不是账号标识字符串）。
            item_id: 商品ID。

        Returns:
            商品当前成本价；商品不存在、成本价为空或查询失败时返回 None。
        """
        if account_pk is None or not item_id:
            return None
        try:
            stmt = select(XYCatalogItem.cost_price).where(
                XYCatalogItem.account_pk == account_pk,
                XYCatalogItem.item_id == item_id,
            )
            value = (await self.session.execute(stmt)).scalars().first()
            return Decimal(value) if value is not None else None
        except Exception as e:
            logger.warning(f"查询商品成本价失败（account_pk={account_pk}, item_id={item_id}）: {e}")
            return None

    @staticmethod
    def resolve_effective_cost(
        order: XYOrder,
        cost_map: Dict[tuple[str, str], Decimal],
    ) -> tuple[Decimal, str]:
        """解析订单生效的单件成本价。

        优先级：订单手工覆盖 -> 下单时成本快照 -> 商品当前成本价 -> 0。
        商品当前成本价仅用于没有快照的存量订单兼容回退。

        Returns:
            (单件成本价, 来源)；来源取值 order / snapshot / item / none，供前端区分展示。
        """
        if order.cost_price is not None:
            return Decimal(order.cost_price), "order"
        if order.cost_price_snapshot is not None:
            return Decimal(order.cost_price_snapshot), "snapshot"
        item_cost = cost_map.get((order.account_id or "", order.item_id or ""))
        if item_cost is not None:
            return Decimal(item_cost), "item"
        return Decimal("0"), "none"

    async def update_order_cost_price(
        self,
        order_id: int,
        cost_price: Decimal | None,
        owner_id: int | None = None,
    ) -> Optional[XYOrder]:
        """更新单条订单的成本价覆盖。

        Args:
            order_id: 订单主键。
            cost_price: 整单成本价（界面录入口径）；None 表示清除手工覆盖。清除后生效成本
                回落到下单时快照（cost_price_snapshot），无快照的存量订单回落到商品当前成本价。
                库里与快照同口径存「单件成本价」，这里按订单数量折算后落库（保留两位小数）；
                整单成本 = 单件 × 数量，数量后续被同步纠正时自动联动。
            owner_id: 普通用户传入自身 ID 做归属校验；管理员传 None 表示不限归属。

        Returns:
            更新后的订单；订单不存在或无权修改时返回 None。
        """
        try:
            stmt = select(XYOrder).where(XYOrder.id == order_id)
            if owner_id is not None:
                stmt = stmt.where(XYOrder.owner_id == owner_id)
            order = (await self.session.execute(stmt)).scalars().first()
            if not order:
                return None
            if cost_price is not None:
                quantity = int(order.quantity or 0) or 1
                cost_price = (cost_price / Decimal(quantity)).quantize(
                    Decimal("0.01"), rounding=ROUND_HALF_UP
                )
            order.cost_price = cost_price
            await self.session.commit()
            return order
        except Exception as e:
            logger.error(f"更新订单成本价失败: {e}")
            await self.session.rollback()
            return None

    def _build_order_conditions(
        self,
        owner_id: int | None,
        *,
        account_id: str | None = None,
        item_ids: list[str] | None = None,
        order_no: str | None = None,
        status: str | None = None,
        search: str | None = None,
        delivery_method: str | None = None,
        is_bargain: bool | None = None,
        is_rated: bool | None = None,
        start_date: str | None = None,
        end_date: str | None = None,
        delivery_send_status: str | None = None,
        order_role: str | None = "sold",
    ) -> list:
        """构建订单筛选条件，供列表与汇总统计共用。

        抽出来是为了保证「利润汇总」与「列表」使用的是完全相同的筛选口径，
        避免两处各写一份条件后出现统计范围漂移。

        order_role 默认只取 sold（当前账号作为卖家售出）。聊天消息建单可能写入
        bought（买家购买）订单，这些记录保留在库中但默认不出现在订单管理列表里。
        """
        from datetime import datetime, timedelta
        from sqlalchemy import or_

        conditions = []

        # 订单方向过滤：订单管理只展示当前账号作为卖家售出的订单
        if order_role:
            conditions.append(XYOrder.order_role == order_role)

        if owner_id is not None:
            conditions.append(XYOrder.owner_id == owner_id)
        if account_id:
            conditions.append(XYOrder.account_id == account_id)
        if item_ids:
            conditions.append(XYOrder.item_id.in_(item_ids))
        if order_no:
            conditions.append(XYOrder.order_no == order_no)
        if status:
            # 支持逗号分隔的多状态筛选（订单管理默认同时查询多个状态）
            statuses = [value.strip() for value in status.split(",") if value.strip()]
            if len(statuses) > 1:
                conditions.append(XYOrder.status.in_(statuses))
            elif statuses:
                conditions.append(XYOrder.status == statuses[0])

        # 搜索关键词（模糊匹配订单号、商品ID、买家ID）
        if search:
            conditions.append(
                or_(
                    XYOrder.order_no.ilike(f"%{search}%"),
                    XYOrder.item_id.ilike(f"%{search}%"),
                    XYOrder.buyer_id.ilike(f"%{search}%"),
                )
            )

        # 发货方式筛选
        if delivery_method is not None:
            if delivery_method == "none":
                # 未发货：delivery_method 为空或 None
                conditions.append(
                    or_(
                        XYOrder.delivery_method.is_(None),
                        XYOrder.delivery_method == ""
                    )
                )
            else:
                conditions.append(XYOrder.delivery_method == delivery_method)

        # 是否小刀筛选
        if is_bargain is not None:
            conditions.append(XYOrder.is_bargain == is_bargain)

        # 是否已评价筛选
        if is_rated is not None:
            conditions.append(XYOrder.is_rated == is_rated)

        # 北京时间日期范围：校验后共同应用于列表和总数。
        conditions.extend(date_range_conditions(XYOrder.placed_at, start_date, end_date))

        # 关联自动发货消息日志的发送状态筛选
        # 取每个订单号最新一条自动发货日志（以 max(id) 近似最新，与发送状态展示口径一致），
        # 再按发送状态过滤，使列表筛选结果与“发送状态”列显示保持一致。
        if delivery_send_status and delivery_send_status.strip():
            latest_log_subq = (
                select(
                    XYAutoReplyMessageLog.order_no.label("order_no"),
                    func.max(XYAutoReplyMessageLog.id).label("max_id"),
                )
                .where(
                    XYAutoReplyMessageLog.reply_strategy == "auto_delivery",
                    XYAutoReplyMessageLog.order_no.isnot(None),
                )
                .group_by(XYAutoReplyMessageLog.order_no)
                .subquery()
            )
            matched_order_nos = (
                select(XYAutoReplyMessageLog.order_no)
                .join(latest_log_subq, XYAutoReplyMessageLog.id == latest_log_subq.c.max_id)
                .where(XYAutoReplyMessageLog.send_status == delivery_send_status.strip())
            )
            conditions.append(XYOrder.order_no.in_(matched_order_nos))

        return conditions

    async def get_order_stats(
        self,
        owner_id: int | None,
        *,
        account_id: str | None = None,
        item_ids: list[str] | None = None,
        search: str | None = None,
        start_date: str | None = None,
        end_date: str | None = None,
    ) -> Dict:
        """订单资金统计：未回款 / 退款中 / 马上回款（≤24 小时）

        口径与订单列表筛选完全一致（复用 _build_order_conditions）：
        - 未回款：已付款但钱还在平台 → pending_ship + shipped
        - 退款中：单列统计（不计入未回款）
        - 马上回款：待收货且平台自动确认收货时间在 24 小时内
        """
        from sqlalchemy import and_, case

        conditions = self._build_order_conditions(
            owner_id,
            account_id=account_id,
            item_ids=item_ids,
            search=search,
            start_date=start_date,
            end_date=end_date,
        )

        unreceived_statuses = ('pending_ship', 'shipped')

        unreceived_conditions = [XYOrder.status.in_(unreceived_statuses)]
        refunding_conditions = [XYOrder.status == 'refunding']
        now = datetime.now()
        soon_conditions = [
            XYOrder.status == 'shipped',
            XYOrder.auto_confirm_at.isnot(None),
            XYOrder.auto_confirm_at >= now,
            XYOrder.auto_confirm_at <= now + timedelta(hours=24),
        ]

        # 五项统计合并为一条条件聚合（SUM/COUNT + CASE WHEN），避免对同一批订单
        # 条件重复扫描 5 次；写法与 dashboard_stats_service 的单趟聚合一致。
        def _sum_case(extra_conditions):
            # 命中行取 amount、其余 NULL：SUM 自动忽略 NULL，不影响合计
            return case((and_(*extra_conditions), XYOrder.amount), else_=None)

        def _count_case(extra_conditions):
            # 命中行取主键 id（非空）、其余 NULL：COUNT 非空值即计数，与 count(id) 等价
            return case((and_(*extra_conditions), XYOrder.id), else_=None)

        stats_row = (
            await self.session.execute(
                select(
                    func.coalesce(func.sum(_sum_case(unreceived_conditions)), 0),
                    func.count(_count_case(unreceived_conditions)),
                    func.coalesce(func.sum(_sum_case(refunding_conditions)), 0),
                    func.coalesce(func.sum(_sum_case(soon_conditions)), 0),
                    func.count(_count_case(soon_conditions)),
                ).where(and_(*conditions))
            )
        ).first()

        (
            unreceived_amount_raw,
            unreceived_count,
            refunding_amount_raw,
            soon_amount_raw,
            soon_count,
        ) = stats_row
        unreceived_amount = _normalize_decimal_amount(unreceived_amount_raw) or Decimal('0')
        refunding_amount = _normalize_decimal_amount(refunding_amount_raw) or Decimal('0')
        soon_amount = _normalize_decimal_amount(soon_amount_raw) or Decimal('0')
        unreceived_count = int(unreceived_count or 0)
        soon_count = int(soon_count or 0)

        # 按商品聚合未回款金额
        item_stmt = (
            select(
                XYOrder.item_id,
                func.count(XYOrder.id),
                func.coalesce(func.sum(XYOrder.amount), 0),
            )
            .where(and_(*conditions, *unreceived_conditions))
            .group_by(XYOrder.item_id)
        )
        item_rows = (await self.session.execute(item_stmt)).all()

        soon_item_stmt = (
            select(XYOrder.item_id, func.count(XYOrder.id))
            .where(and_(*conditions, *soon_conditions))
            .group_by(XYOrder.item_id)
        )
        soon_items = {
            item_id or '': int(count or 0)
            for item_id, count in (await self.session.execute(soon_item_stmt)).all()
        }

        item_id_list = [item_id for item_id, _, _ in item_rows if item_id]
        titles: Dict[str, str] = {}
        if item_id_list:
            title_stmt = select(XYCatalogItem.item_id, XYCatalogItem.title).where(
                XYCatalogItem.item_id.in_(item_id_list)
            )
            titles = {
                item_id: title or ''
                for item_id, title in (await self.session.execute(title_stmt)).all()
                if item_id
            }

        def _money(value) -> str:
            amount = _normalize_decimal_amount(value) or Decimal('0')
            return format(amount.quantize(Decimal('0.01')), 'f')

        by_item = sorted(
            [
                {
                    'item_id': item_id or '',
                    'item_title': titles.get(item_id or '', ''),
                    'order_count': int(count or 0),
                    'unreceived_amount': _money(amount),
                    'soon_settle_count': soon_items.get(item_id or '', 0),
                }
                for item_id, count, amount in item_rows
            ],
            key=lambda entry: Decimal(entry['unreceived_amount']),
            reverse=True,
        )

        return {
            'unreceived_amount': _money(unreceived_amount),
            'unreceived_count': unreceived_count,
            'refunding_amount': _money(refunding_amount),
            'soon_settle_amount': _money(soon_amount),
            'soon_settle_count': soon_count,
            'by_item': by_item,
        }

    async def list_orders(
        self,
        owner_id: int | None,
        *,
        account_id: str | None = None,
        item_ids: list[str] | None = None,
        order_no: str | None = None,
        status: str | None = None,
        search: str | None = None,
        delivery_method: str | None = None,
        is_bargain: bool | None = None,
        is_rated: bool | None = None,
        start_date: str | None = None,
        end_date: str | None = None,
        delivery_send_status: str | None = None,
        order_role: str | None = "sold",
        page: int = 1,
        page_size: int = 20,
    ) -> tuple[list[XYOrder], int, Dict[str, str]]:
        """获取订单列表（分页），支持多条件筛选
        
        Args:
            owner_id: 用户ID，None表示查询所有用户（管理员）
            account_id: 账号ID筛选
            item_ids: 商品ID筛选
            order_no: 订单号精确筛选
            status: 订单状态筛选
            search: 搜索关键词（匹配订单号、商品ID、买家ID）
            delivery_method: 发货方式筛选（manual/auto/scheduled）
            is_bargain: 是否小刀筛选
            is_rated: 是否已评价筛选
            start_date: 开始日期（YYYY-MM-DD）
            end_date: 结束日期（YYYY-MM-DD）
            delivery_send_status: 关联自动发货消息日志的发送状态筛选（success/failed/unknown/timeout）
            order_role: 订单方向筛选，默认 "sold" 只返回卖家售出订单；传 None 表示不过滤
            page: 页码
            page_size: 每页数量
            
        Returns:
            (订单列表, 总数, 商品标题字典)
        """
        from sqlalchemy import and_

        conditions = self._build_order_conditions(
            owner_id,
            account_id=account_id,
            item_ids=item_ids,
            order_no=order_no,
            status=status,
            search=search,
            delivery_method=delivery_method,
            is_bargain=is_bargain,
            is_rated=is_rated,
            start_date=start_date,
            end_date=end_date,
            delivery_send_status=delivery_send_status,
            order_role=order_role,
        )

        base_stmt = select(XYOrder)
        if conditions:
            base_stmt = base_stmt.where(and_(*conditions))

        # 查询总数：直接基于条件统计，避免把整表 SELECT 包进子查询
        count_stmt = select(func.count(XYOrder.id))
        if conditions:
            count_stmt = count_stmt.where(and_(*conditions))
        total_result = await self.session.execute(count_stmt)
        total = total_result.scalar() or 0

        offset = (page - 1) * page_size
        # MySQL 倒序时 NULL 自然排在最后，无需 CASE；
        # 并列项按状态/主键决胜，避免翻页切换执行计划时返回重复订单。
        ordering = [XYOrder.placed_at.desc()]
        if owner_id is None:
            ordering.append(XYOrder.status.desc())
        ordering.append(XYOrder.id.desc())
        stmt = base_stmt.order_by(*ordering).offset(offset).limit(page_size)
        result = await self.session.execute(stmt)
        orders = list(result.scalars().all())

        page_item_ids = [order.item_id for order in orders if order.item_id]
        item_titles = await self._get_item_titles(owner_id, page_item_ids)

        return orders, total, item_titles

    async def get_delivery_log_status_map(self, order_nos: list[str]) -> Dict[str, Dict[str, str | None]]:
        """批量查询订单对应的自动发货消息日志发送状态

        以订单号关联自动发货日志（reply_strategy == 'auto_delivery'），取每个订单号
        最新一条日志的发送状态与发送失败原因，供订单列表关联展示。

        Args:
            order_nos: 订单号列表

        Returns:
            { 订单号: {"send_status": ..., "send_fail_reason": ...} }
            没有对应日志的订单号不会出现在返回结果中。
        """
        result_map: Dict[str, Dict[str, str | None]] = {}
        valid_order_nos = [no for no in order_nos if no]
        if not valid_order_nos:
            return result_map

        try:
            # 先取每个订单号最新一条自动发货日志的主键（max(id) 即最新插入），
            # 再回查该日志的发送状态与失败原因，保证与"发送状态"筛选口径完全一致。
            latest_log_subq = (
                select(
                    XYAutoReplyMessageLog.order_no.label("order_no"),
                    func.max(XYAutoReplyMessageLog.id).label("max_id"),
                )
                .where(
                    XYAutoReplyMessageLog.order_no.in_(valid_order_nos),
                    XYAutoReplyMessageLog.reply_strategy == "auto_delivery",
                )
                .group_by(XYAutoReplyMessageLog.order_no)
                .subquery()
            )
            stmt = (
                select(
                    XYAutoReplyMessageLog.order_no,
                    XYAutoReplyMessageLog.send_status,
                    XYAutoReplyMessageLog.send_fail_reason,
                )
                .join(latest_log_subq, XYAutoReplyMessageLog.id == latest_log_subq.c.max_id)
            )
            rows = (await self.session.execute(stmt)).all()
            for order_no, send_status, send_fail_reason in rows:
                result_map[order_no] = {
                    "send_status": send_status,
                    "send_fail_reason": send_fail_reason,
                }
        except Exception as e:
            logger.error(f"查询订单自动发货日志发送状态失败: {e}")

        return result_map

    async def get_order_by_id(self, order_no: str) -> Optional[XYOrder]:
        """根据订单号获取订单"""
        stmt = select(XYOrder).where(XYOrder.order_no == order_no)
        result = await self.session.execute(stmt)
        return result.scalars().first()

    async def get_item_title(self, owner_id: int, item_id: str) -> str:
        """获取单个商品标题"""
        if not item_id:
            return ""
        
        try:
            stmt = select(XYCatalogItem.title).where(
                XYCatalogItem.owner_id == owner_id,
                XYCatalogItem.item_id == item_id
            ).limit(1)
            result = await self.session.execute(stmt)
            row = result.scalar()
            return row or ""
        except Exception as e:
            logger.warning(f"获取商品标题失败: {e}")
            return ""

    async def resolve_item_title(self, owner_id: int | None, item_id: str) -> str:
        """解析商品标题（多来源兜底，供买家侧页面展示使用）

        取值顺序：
        1. 商品表 xy_items.title —— 商家在「商品管理」同步过商品时最权威
        2. 自动回复日志 xy_auto_reply_message_log.item_title —— 商品表未同步该商品时，
           用消息侧曾记录过的商品标题兜底（取该商品最近一条有标题的日志）

        两处都取不到时返回空字符串，由调用方决定退化展示（不编造标题）。

        Args:
            owner_id: 所属用户ID，None 表示不限制用户（管理员场景）
            item_id: 商品ID
        Returns:
            商品标题；取不到返回空字符串
        """
        if not item_id:
            return ""

        # 来源一：商品表（复用已有单商品标题查询，内部已含 owner 隔离与异常兜底）
        if owner_id is not None:
            title = await self.get_item_title(owner_id, item_id)
            if title:
                return title

        # 来源二：自动回复日志中记录过的商品标题，取该商品最近一条
        try:
            stmt = (
                select(XYAutoReplyMessageLog.item_title)
                .where(
                    XYAutoReplyMessageLog.item_id == item_id,
                    XYAutoReplyMessageLog.item_title.isnot(None),
                    XYAutoReplyMessageLog.item_title != "",
                )
                .order_by(XYAutoReplyMessageLog.id.desc())
                .limit(1)
            )
            if owner_id is not None:
                stmt = stmt.where(XYAutoReplyMessageLog.owner_id == owner_id)
            result = await self.session.execute(stmt)
            return result.scalar() or ""
        except Exception as e:
            logger.warning(f"从自动回复日志获取商品标题失败: item_id={item_id}, {e}")
            return ""

    async def get_order_by_no(self, order_no: str) -> Optional[XYOrder]:
        """根据订单号获取订单（别名方法）"""
        return await self.get_order_by_id(order_no)

    async def update_order_status(self, order_no: str, status: str) -> bool:
        """更新订单状态"""
        try:
            stmt = (
                update(XYOrder)
                .where(XYOrder.order_no == order_no)
                .values(status=status)
            )
            result = await self.session.execute(stmt)
            await self.session.commit()
            return result.rowcount > 0
        except Exception as e:
            logger.error(f"更新订单状态失败: {e}")
            await self.session.rollback()
            return False

    async def update_order_chat_id(self, order_no: str, chat_id: str) -> bool:
        """更新订单的聊天会话ID（chat_id）
        
        场景：订单手动发货时发现 chat_id 为空，
        调用闲鱼 LWP 接口创建会话后，补写回订单表。
        
        Args:
            order_no: 订单号
            chat_id: 聊天会话ID（不带 @goofish 后缀）
            
        Returns:
            是否更新成功
        """
        if not chat_id:
            logger.warning(f"更新订单 chat_id 失败: chat_id 为空 (order_no={order_no})")
            return False
        try:
            stmt = (
                update(XYOrder)
                .where(XYOrder.order_no == order_no)
                .values(chat_id=chat_id)
            )
            result = await self.session.execute(stmt)
            await self.session.commit()
            return result.rowcount > 0
        except Exception as e:
            logger.error(f"更新订单 chat_id 失败: order_no={order_no}, chat_id={chat_id}, 错误={e}")
            await self.session.rollback()
            return False

    async def get_pending_order_by_buyer(
        self,
        account_pk: int,
        buyer_id: str,
        item_id: Optional[str] = None,
    ) -> Optional[XYOrder]:
        """根据买家ID获取待发货订单
        
        Args:
            account_pk: 账号主键
            buyer_id: 买家ID
            item_id: 商品ID（可选）
            
        Returns:
            待发货订单或None
        """
        try:
            from common.models.xy_account import XYAccount
            
            account_stmt = select(XYAccount).where(XYAccount.id == account_pk)
            account_result = await self.session.execute(account_stmt)
            account = account_result.scalars().first()
            
            if not account:
                return None
            
            stmt = select(XYOrder).where(
                XYOrder.owner_id == account.owner_id,
                XYOrder.account_id == account.account_id,
                XYOrder.buyer_id == buyer_id,
                XYOrder.status.in_(["pending", "paid", "待发货"]),
            )
            
            if item_id:
                stmt = stmt.where(XYOrder.item_id == item_id)
            
            stmt = stmt.order_by(XYOrder.created_at.desc()).limit(1)
            result = await self.session.execute(stmt)
            return result.scalars().first()
            
        except Exception as e:
            logger.error(f"获取待发货订单失败: {e}")
            return None

    async def update_order_delivery_info(
        self,
        order_no: str,
        status: str,
        delivery_method: str,
        delivery_content: str | None = None,
        buyer_fish_nick: str | None = None,
    ) -> bool:
        """更新订单发货信息
        
        Args:
            order_no: 订单号
            status: 新状态
            delivery_method: 发货方式 (manual-手动发货, auto-自动发货, scheduled-定时发货)
            delivery_content: 发货内容（卡券内容）
            buyer_fish_nick: 买家闲鱼昵称（明文）
            
        Returns:
            是否更新成功
        """
        try:
            if delivery_content and len(delivery_content) > 2000:
                delivery_content = delivery_content[:1997] + "..."
            
            values = {
                "status": status,
                "delivery_method": delivery_method,
                "delivery_content": delivery_content,
                "delivery_fail_reason": None,  # 发货成功，清空失败原因
            }
            if buyer_fish_nick:
                values["buyer_fish_nick"] = buyer_fish_nick

            stmt = (
                update(XYOrder)
                .where(XYOrder.order_no == order_no)
                .values(**values)
            )
            result = await self.session.execute(stmt)
            await self.session.commit()
            return result.rowcount > 0
        except Exception as e:
            logger.error(f"更新订单发货信息失败: {e}")
            await self.session.rollback()
            return False

    async def record_delivery_for_closed_order(
        self,
        order_no: str,
        delivery_method: str,
        delivery_content: str | None = None,
        buyer_fish_nick: str | None = None,
    ) -> bool:
        """专为「禁止发货 + 主动关闭订单 + 关闭后只发卡券」场景设计的记录方法

        与 update_order_delivery_info 的区别：
          - 不修改 status：因为订单已经被卖家主动关闭（status 已由关闭流程更新），
            这里再标记为 'shipped' 会导致与闲鱼平台真实状态冲突
          - 写入 card_only_delivered：标记只发卡券流程已完成，供自动续售识别该场景
          - 不清空 delivery_fail_reason：保留 pre_delivery_check_and_close 写入的
            "禁止发货原因"，便于后续追溯为什么走了 card_only 流程

        仅更新 delivery_method 和 delivery_content，让卖家能在订单详情看到补发的卡券内容。

        Args:
            order_no: 订单号
            delivery_method: 发货方式（沿用 'auto' / 'manual' / 'scheduled' 等）
            delivery_content: 补发的卡券内容（>2000 字会截断）
            buyer_fish_nick: 买家闲鱼昵称（明文）

        Returns:
            是否更新成功
        """
        try:
            if delivery_content and len(delivery_content) > 2000:
                delivery_content = delivery_content[:1997] + "..."

            values = {
                "card_only_delivered": True,
                "delivery_method": delivery_method,
                "delivery_content": delivery_content,
            }
            if buyer_fish_nick:
                values["buyer_fish_nick"] = buyer_fish_nick

            stmt = (
                update(XYOrder)
                .where(XYOrder.order_no == order_no)
                .values(**values)
            )
            result = await self.session.execute(stmt)
            await self.session.commit()
            return result.rowcount > 0
        except Exception as e:
            logger.error(f"记录已关闭订单的卡券补发信息失败: {e}")
            await self.session.rollback()
            return False

    async def record_card_only_delivery(
        self,
        order_no: str,
        delivery_method: str,
        delivery_content: str | None = None,
        buyer_fish_nick: str | None = None,
    ) -> bool:
        """记录账号级“只发卡券”已处理结果，不伪造闲鱼平台订单状态。

        卡券内容在调用本方法前可能已经从库存/API 中取出，因此即使消息发送失败也要
        持久化防重标记和内容，避免定时任务再次消费一张新卡券。失败原因由调用方随后写入。
        """
        try:
            if delivery_content and len(delivery_content) > 2000:
                delivery_content = delivery_content[:1997] + "..."

            values = {
                "card_only_delivered": True,
                "delivery_method": delivery_method,
                "delivery_content": delivery_content,
                "delivery_fail_reason": None,
            }
            if buyer_fish_nick:
                values["buyer_fish_nick"] = buyer_fish_nick

            stmt = (
                update(XYOrder)
                .where(XYOrder.order_no == order_no)
                .values(**values)
            )
            result = await self.session.execute(stmt)
            await self.session.commit()
            return result.rowcount > 0
        except Exception as e:
            logger.error(f"记录只发卡券结果失败: {e}")
            await self.session.rollback()
            return False

    async def update_order_delivery_fail_reason(
        self,
        order_no: str,
        fail_reason: str
    ) -> bool:
        """更新订单发货失败原因
        
        Args:
            order_no: 订单号
            fail_reason: 发货失败原因
            
        Returns:
            是否更新成功
        """
        try:
            if fail_reason and len(fail_reason) > 2000:
                fail_reason = fail_reason[:1997] + "..."
            
            stmt = (
                update(XYOrder)
                .where(XYOrder.order_no == order_no)
                .values(delivery_fail_reason=fail_reason)
            )
            result = await self.session.execute(stmt)
            await self.session.commit()
            return result.rowcount > 0
        except Exception as e:
            logger.error(f"更新订单发货失败原因失败: {e}")
            await self.session.rollback()
            return False

    async def create_order_from_message(
        self,
        order_no: str,
        account_id: str,
        status: str,
        item_id: str = None,
        buyer_id: str = None,
        chat_id: str = None,
        price: str = None,
        order_role: str = "sold",
        order_role_reason: str = "",
    ) -> bool:
        """从消息创建订单记录
        
        Args:
            order_no: 订单号
            account_id: 账号ID
            status: 订单状态
            item_id: 商品ID（可选）
            buyer_id: 买家ID（可选）
            chat_id: 聊天会话ID（可选）
            price: 价格（可选）
            order_role: 订单方向，sold-卖家售出（默认）/ bought-买家购买
            order_role_reason: 方向判定依据，仅用于日志
            
        Returns:
            是否创建/更新成功；方向为 bought 时直接返回 False（不落库）
        """
        try:
            # 买家订单不落库：订单管理只展示卖家售出订单，避免买家购买记录继续混入。
            # 已存在的订单（无论 sold 还是 bought）一律不做修改，由存量回填逻辑处理。
            if order_role == 'bought':
                logger.info(
                    f"跳过买家订单建单: order_no={order_no}, account_id={account_id}, "
                    f"依据={order_role_reason or '调用方判定为买家视角'}, "
                    f"item_id={item_id or '-'}, buyer_id={buyer_id or '-'}, status={status}"
                )
                return False

            from common.models.xy_account import XYAccount
            from common.models.xy_catalog_item import XYCatalogItem
            
            # 获取账号信息
            account_stmt = select(XYAccount).where(XYAccount.account_id == account_id)
            account_result = await self.session.execute(account_stmt)
            account = account_result.scalars().first()
            
            if not account:
                logger.warning(f"创建订单失败：账号 {account_id} 不存在")
                return False
            
            # 如果提供了商品ID，验证商品是否属于当前账号
            item_cost: Optional[Decimal] = None
            if item_id:
                item_stmt = select(XYCatalogItem).where(
                    XYCatalogItem.item_id == item_id,
                    XYCatalogItem.account_pk == account.id
                )
                item_result = await self.session.execute(item_stmt)
                item = item_result.scalars().first()
                
                if not item:
                    logger.warning(
                        f"创建订单失败：商品 {item_id} 不属于账号 {account_id} "
                        f"(account_pk={account.id})，跳过处理"
                    )
                    return False
                item_cost = item.cost_price
            
            # 检查订单是否已存在
            existing_stmt = select(XYOrder).where(XYOrder.order_no == order_no)
            existing_result = await self.session.execute(existing_stmt)
            existing_order = existing_result.scalars().first()
            
            if existing_order:
                # 订单已存在，准备更新字段
                update_values = {}
                stale_statuses = {"pending_payment", "pending_ship", "pending", "paid"}
                terminal_statuses = {"shipped", "completed", "cancelled", "closed", "refunded"}
                is_stale_downgrade = (
                    existing_order.status in terminal_statuses and status in stale_statuses
                ) or (
                    existing_order.status in {"pending_ship", "pending", "paid"}
                    and status == "pending_payment"
                )
                if status and status != existing_order.status and not is_stale_downgrade:
                    update_values['status'] = status
                
                # 如果要更新item_id，需要验证商品归属
                if item_id and not existing_order.item_id:
                    item_stmt = select(XYCatalogItem).where(
                        XYCatalogItem.item_id == item_id,
                        XYCatalogItem.account_pk == account.id
                    )
                    item_result = await self.session.execute(item_stmt)
                    item = item_result.scalars().first()
                    
                    if not item:
                        logger.warning(
                            f"更新订单失败：商品 {item_id} 不属于账号 {account_id} "
                            f"(account_pk={account.id})，跳过更新"
                        )
                        return False
                    
                    update_values['item_id'] = item_id
                
                if buyer_id and not existing_order.buyer_id:
                    update_values['buyer_id'] = buyer_id
                if chat_id and not existing_order.chat_id:
                    update_values['chat_id'] = chat_id

                # 成本价快照：仅在为空时补写一次，已有快照绝不覆盖。
                # 补写取商品当前成本价，可能已不是下单时的真实成本，日志中明确标注。
                if existing_order.cost_price_snapshot is None:
                    snapshot_cost = item_cost
                    if snapshot_cost is None and existing_order.item_id:
                        snapshot_cost = await self._get_item_cost_price(
                            account.id, existing_order.item_id
                        )
                    if snapshot_cost is not None:
                        update_values['cost_price_snapshot'] = snapshot_cost
                        logger.info(
                            f"订单 {order_no} 成本价快照补写: {snapshot_cost} "
                            f"（商品当前成本价，可能非下单时真实成本）"
                        )
                # 方向为 bought 的调用已在方法入口直接返回，这里只会处理售出订单。
                
                if update_values:
                    update_stmt = update(XYOrder).where(XYOrder.order_no == order_no).values(**update_values)
                    await self.session.execute(update_stmt)
                    await self.session.commit()
                    logger.info(f"订单 {order_no} 已存在，更新字段: {update_values}")
                else:
                    logger.info(f"订单 {order_no} 已存在，无需更新")
                return True
            
            # 创建新订单（使用当前北京时间作为下单时间）
            from datetime import datetime, timezone, timedelta
            beijing_tz = timezone(timedelta(hours=8))
            now_beijing = datetime.now(beijing_tz).replace(tzinfo=None)
            
            new_order = XYOrder(
                owner_id=account.owner_id,
                account_id=account_id,
                order_no=order_no,
                item_id=item_id or "",
                buyer_id=buyer_id or "",
                chat_id=chat_id or "",
                amount=price or None,
                status=status,
                order_role=order_role or 'sold',
                cost_price_snapshot=item_cost,
                placed_at=now_beijing,
            )
            self.session.add(new_order)
            await self.session.commit()
            logger.info(f"订单 {order_no} 创建成功")
            return True
            
        except Exception as e:
            logger.error(f"创建订单失败: {e}")
            await self.session.rollback()
            return False

    async def delete_order(self, order_id: int, owner_id: int) -> bool:
        """删除订单
        
        Args:
            order_id: 订单ID（主键）
            owner_id: 用户ID（用于权限验证）
            
        Returns:
            是否删除成功
        """
        try:
            stmt = select(XYOrder).where(
                XYOrder.id == order_id,
                XYOrder.owner_id == owner_id
            )
            result = await self.session.execute(stmt)
            order = result.scalars().first()
            
            if not order:
                return False
            
            delete_stmt = delete(XYOrder).where(XYOrder.id == order_id)
            await self.session.execute(delete_stmt)
            await self.session.commit()
            logger.info(f"订单 {order_id} 删除成功")
            return True
            
        except Exception as e:
            logger.error(f"删除订单失败: {e}")
            await self.session.rollback()
            return False

    async def batch_delete_orders(self, order_ids: list[int], owner_id: int) -> dict:
        """批量删除订单
        
        Args:
            order_ids: 订单ID列表（主键）
            owner_id: 用户ID（用于权限验证，None表示管理员）
            
        Returns:
            { deleted: int, failed: int }
        """
        deleted = 0
        failed = 0
        try:
            conditions = [XYOrder.id.in_(order_ids)]
            if owner_id is not None:
                conditions.append(XYOrder.owner_id == owner_id)
            
            delete_stmt = delete(XYOrder).where(*conditions)
            result = await self.session.execute(delete_stmt)
            await self.session.commit()
            deleted = result.rowcount
            failed = len(order_ids) - deleted
            logger.info(f"批量删除订单: 删除{deleted}条, 失败{failed}条")
        except Exception as e:
            logger.error(f"批量删除订单失败: {e}")
            await self.session.rollback()
            failed = len(order_ids)
        
        return {'deleted': deleted, 'failed': failed}

    # ---- 获取闲鱼卖家订单列表 ----

    # 闲鱼订单状态 → 系统状态映射
    _XIANYU_STATUS_MAP = {
        '待付款': 'pending_payment',
        '待发货': 'pending_ship',
        '已发货': 'shipped',
        '交易成功': 'completed',
        '交易关闭': 'cancelled',
        '退款中': 'refunding',
        '退款成功': 'refunded',
        '已退款': 'refunded',
        '退款关闭': 'cancelled',
    }
    _XIANYU_ORDER_PAGE_SIZE = 30
    # 全量同步的兜底翻页上限：nextPage 异常恒为 true 时避免无限翻页（200 页 = 6000 单）
    _XIANYU_ORDER_MAX_SAFETY_PAGES = 200

    async def fetch_xianyu_orders(
        self,
        account,
        query_code: str = "ALL",
        max_pages: int | None = None,
    ) -> dict:
        """获取闲鱼卖家已售订单并同步到数据库（账号级加锁入口）

        通过 Redis 账号级互斥锁，保证同一账号同一时刻只有一个同步流程在
        拉取+落库，避免「定时获取闲鱼订单(ALL)」与「获取待发货订单(NOT_SHIP)」
        两个任务并发 upsert 同一订单。Redis 不可用时降级为无锁执行，
        由 xy_orders 的 (account_id, order_no) 唯一约束做最终兜底。

        Args:
            account: XYAccount 对象，需要 cookie / account_id / owner_id
            query_code: 闲鱼订单查询类型，"ALL"=全部订单，"NOT_SHIP"=待发货订单
            max_pages: 最大拉取页数；None 表示翻到 nextPage=false / 空页为止，
                       传入正整数则最多只拉该页数（如待发货任务只拉 1 页）

        Returns:
            { total_fetched, new_inserted, updated, failed, errors,
              total_count, pages, unique_orders, stop_reason }
        """
        from common.db.redis_client import distributed_lock

        account_id = account.account_id
        lock_name = f"order_sync:{account_id}"
        try:
            async with distributed_lock(
                lock_name, expire=180, blocking=True, timeout=8
            ) as lock:
                if not lock.is_locked:
                    logger.info(
                        f"获取闲鱼订单: 账号 {account_id} 同步锁被占用，"
                        f"跳过本次（避免与其他同步任务并发）"
                    )
                    return {
                        'total_fetched': 0,
                        'new_inserted': 0,
                        'updated': 0,
                        'failed': 0,
                        'errors': ['账号同步锁被占用，已跳过'],
                        'stop_reason': 'lock_busy',
                    }
                return await self._fetch_xianyu_orders_impl(
                    account, query_code, max_pages
                )
        except Exception as e:
            # Redis 不可用等异常时降级为无锁执行，靠唯一约束兜底防止重复插入
            logger.warning(
                f"获取闲鱼订单: 账号 {account_id} 获取同步锁异常，"
                f"降级无锁执行（依赖唯一约束兜底）: {e}"
            )
            return await self._fetch_xianyu_orders_impl(
                account, query_code, max_pages
            )

    async def _fetch_xianyu_orders_impl(
        self,
        account,
        query_code: str = "ALL",
        max_pages: int | None = None,
    ) -> dict:
        """获取闲鱼卖家已售订单并同步到数据库（实际实现，调用方需已持有账号锁）

        翻页规则：以接口返回的 nextPage / 空页为终止条件，totalCount 仅用于日志与
        一致性校验。首次全量同步（账号无 orders_full_synced_at 标记）必须翻到底；
        已完成过全量同步的账号，在累计去重订单数达到 totalCount 时才允许提前停止。

        Args:
            account: XYAccount 对象，需要 cookie / account_id / owner_id
            query_code: 闲鱼订单查询类型，"ALL"=全部订单，"NOT_SHIP"=待发货订单
            max_pages: 最大拉取页数；None 表示翻到 nextPage=false / 空页为止，
                       传入正整数则最多只拉该页数（如待发货任务只拉 1 页）

        Returns:
            { total_fetched, new_inserted, updated, failed, errors,
              total_count, pages, unique_orders, stop_reason }
        """
        import asyncio
        
        cookies_str = account.cookie
        total_fetched = 0
        new_inserted = 0
        updated = 0
        failed = 0
        errors = []
        total_count = 0
        pages_fetched = 0
        stop_reason = "unknown"
        # 本账号累计去重订单号：用于日志、totalCount 校验与提前停止判定
        all_unique_order_nos: set[str] = set()
        # 仅当该账号完成过一次全量同步后，才允许任何形式的提前停止；
        # 首次全量必须按 nextPage / 空页翻到底，避免历史早停造成永久性漏单。
        full_sync_completed_before = bool(getattr(account, "orders_full_synced_at", None))
        is_full_sync = query_code == "ALL" and max_pages is None

        def build_result() -> dict:
            return {
                'total_fetched': total_fetched,
                'new_inserted': new_inserted,
                'updated': updated,
                'failed': failed,
                'errors': errors,
                'total_count': total_count,
                'pages': pages_fetched,
                'unique_orders': len(all_unique_order_nos),
                'stop_reason': stop_reason,
            }

        try:
            first_page_data = await self._fetch_sold_orders_page(
                cookies_str, 1, account_id=account.account_id, query_code=query_code
            )
        except Exception as e:
            errors.append(f"第1页请求失败: {str(e)}")
            logger.error(f"获取闲鱼订单第1页失败: {e}")
            stop_reason = "first_page_error"
            return build_result()

        if not first_page_data:
            errors.append("第1页返回空数据")
            stop_reason = "first_page_empty_response"
            return build_result()

        if first_page_data.get('cookies_str') and first_page_data['cookies_str'] != cookies_str:
            cookies_str = first_page_data['cookies_str']
            logger.info("获取闲鱼订单: Cookie已通过Set-Cookie刷新，后续页使用最新Cookie")

        if first_page_data.get('error'):
            errors.append(first_page_data['error'])
            stop_reason = "first_page_api_error"
            return build_result()

        total_count = first_page_data.get('total_count', 0)
        expected_total_pages = (
            max(1, (total_count + self._XIANYU_ORDER_PAGE_SIZE - 1) // self._XIANYU_ORDER_PAGE_SIZE)
            if total_count > 0 else 0
        )
        logger.info(
            f"获取闲鱼订单: 账号 {account.account_id} 查询类型{query_code} "
            f"totalCount={total_count}, totalCount推算页数={expected_total_pages}, "
            f"全量同步={is_full_sync}, 已有全量标记={full_sync_completed_before}"
        )

        # 翻页以接口返回的 nextPage / 空页为准，totalCount 只做日志与校验。
        # 首次全量同步（无标记）必须翻到底；已完成过全量同步的账号，在累计去重订单数
        # 已达到 totalCount 时才允许提前停止。
        page = 1
        while True:
            if page == 1:
                page_data = first_page_data
            else:
                try:
                    page_data = await self._fetch_sold_orders_page(
                        cookies_str, page, account_id=account.account_id, query_code=query_code
                    )
                except Exception as e:
                    errors.append(f"第{page}页请求失败: {str(e)}")
                    logger.error(f"获取闲鱼订单第{page}页失败: {e}")
                    stop_reason = "request_error"
                    break

                if not page_data:
                    errors.append(f"第{page}页返回空数据")
                    stop_reason = "empty_response"
                    break

                if page_data.get('cookies_str') and page_data['cookies_str'] != cookies_str:
                    cookies_str = page_data['cookies_str']
                    logger.info("获取闲鱼订单: Cookie已通过Set-Cookie刷新，后续页使用最新Cookie")

                if page_data.get('error'):
                    errors.append(page_data['error'])
                    stop_reason = "api_error"
                    break

            pages_fetched = page
            items = page_data.get('items', [])
            next_page = page_data.get('next_page', False)

            if not items:
                stop_reason = "empty_page"
                logger.info(
                    f"获取闲鱼订单: 第{page}页无数据，结束获取 "
                    f"(totalCount={total_count}, 累计去重订单={len(all_unique_order_nos)})"
                )
                break

            parsed_items = []
            unique_order_nos = []
            seen_order_nos = set()
            page_parse_failed = 0

            for item in items:
                parsed = self._parse_sold_order_item(item)
                if not parsed or not parsed.get('order_no'):
                    failed += 1
                    page_parse_failed += 1
                    continue
                parsed_items.append(parsed)
                order_no = parsed['order_no']
                if order_no not in seen_order_nos:
                    seen_order_nos.add(order_no)
                    unique_order_nos.append(order_no)

            existing_orders_map = {}
            if unique_order_nos:
                existing_stmt = select(XYOrder).where(
                    XYOrder.account_id == account.account_id,
                    XYOrder.order_no.in_(unique_order_nos)
                )
                existing_result = await self.session.execute(existing_stmt)
                existing_orders = existing_result.scalars().all()
                # 关键：把批量预加载的订单对象脱离 session（expunge）。
                # 本页会对多条订单依次调用 _upsert_order，其中任一订单触发 rollback
                # （如并发插入命中唯一约束）都会让本 session 内所有对象过期；此后再读取
                # existing.status 等列属性会触发同步刷新 IO，在异步 session 下抛出
                # "greenlet_spawn has not been called" 并导致本页后续订单连环失败。
                # 脱离 session 后这些对象仍保留已加载的列值，rollback 不再影响它们；
                # 更新走 update().where(id==...) 的 Core 语句，也不依赖对象是否在 session 中。
                for existing_order in existing_orders:
                    self.session.expunge(existing_order)
                existing_orders_map = {
                    existing.order_no: existing
                    for existing in existing_orders
                }

            all_unique_order_nos.update(unique_order_nos)

            for parsed in parsed_items:
                try:
                    result = await self._upsert_order(
                        parsed,
                        account,
                        existing=existing_orders_map.get(parsed['order_no'])
                    )
                    total_fetched += 1
                    if result == 'inserted':
                        new_inserted += 1
                    elif result == 'updated':
                        updated += 1
                except Exception as e:
                    await self.session.rollback()
                    failed += 1
                    logger.error(f"处理订单异常: {e}")

            logger.info(
                f"获取闲鱼订单: 第{page}页完成, totalCount={total_count}, "
                f"本页实际{len(items)}条, 本页去重{len(unique_order_nos)}条, "
                f"累计去重{len(all_unique_order_nos)}条, 累计拉取{total_fetched}条, "
                f"nextPage={next_page}"
            )

            # 终止条件以接口的 nextPage 为准，不再用「本页订单是否已存在」提前停止
            if not next_page:
                stop_reason = "next_page_false"
                break

            # 非全量任务（如待发货订单只拉首页）按 max_pages 提前停止
            if max_pages is not None and max_pages > 0 and page >= max_pages:
                stop_reason = "max_pages_reached"
                break

            # 仅当账号已完成过一次全量同步时，才允许按 totalCount 提前停止；
            # 前提是本次已累计到 totalCount 个去重订单，不存在漏页风险。
            if (
                is_full_sync
                and full_sync_completed_before
                and total_count > 0
                and len(all_unique_order_nos) >= total_count
            ):
                stop_reason = "total_count_satisfied"
                logger.info(
                    f"获取闲鱼订单: 账号 {account.account_id} 累计去重订单数已达到 "
                    f"totalCount={total_count} 且仍有下一页，按全量同步标记提前停止"
                )
                break

            # 兜底：nextPage 异常恒为 true 时避免无限翻页
            if page >= self._XIANYU_ORDER_MAX_SAFETY_PAGES:
                stop_reason = "safety_page_limit"
                logger.warning(
                    f"获取闲鱼订单: 账号 {account.account_id} 已翻到兜底上限 "
                    f"{self._XIANYU_ORDER_MAX_SAFETY_PAGES} 页，强制停止，请检查 nextPage 返回值"
                )
                break

            page += 1
            await asyncio.sleep(1.5)

        if total_count > 0 and len(all_unique_order_nos) != total_count:
            logger.warning(
                f"获取闲鱼订单: 账号 {account.account_id} 累计去重订单数 "
                f"{len(all_unique_order_nos)} 与平台 totalCount={total_count} 不一致 "
                f"(停止原因={stop_reason})，请检查是否漏页"
            )

        logger.info(
            f"获取闲鱼订单: 账号 {account.account_id} 查询类型{query_code} 结束, "
            f"停止原因={stop_reason}, totalCount={total_count}, 页数={pages_fetched}, "
            f"累计去重订单={len(all_unique_order_nos)}, 拉取={total_fetched}, "
            f"新增={new_inserted}, 更新={updated}, 解析/落库失败={failed}"
        )

        # 全量同步成功翻到底后写入标记，后续同步才允许任何形式的提前停止
        if (
            is_full_sync
            and stop_reason in {"next_page_false", "empty_page", "total_count_satisfied"}
            and failed == 0
        ):
            try:
                from common.utils.temporal.time_utils import get_beijing_now_naive
                await self.session.execute(
                    update(XYAccount)
                    .where(XYAccount.account_id == account.account_id)
                    .values(orders_full_synced_at=get_beijing_now_naive())
                )
                await self.session.commit()
                logger.info(
                    f"获取闲鱼订单: 账号 {account.account_id} 已记录全量同步完成标记"
                )
            except Exception as e:
                await self.session.rollback()
                logger.warning(
                    f"获取闲鱼订单: 账号 {account.account_id} 写入全量同步标记失败: {e}"
                )

        return build_result()

    async def _fetch_sold_orders_page(
        self, cookies_str: str, page: int,
        account_id: str = None, is_retry: bool = False,
        query_code: str = "ALL",
    ) -> Optional[dict]:
        """获取闲鱼卖家已售订单的单页数据
        
        支持令牌过期自动刷新Cookie并重试一次
        
        Args:
            cookies_str: Cookie字符串
            page: 页码（从1开始）
            account_id: 账号ID，用于令牌过期时更新数据库Cookie（可选）
            is_retry: 是否为令牌过期后的重试请求
            query_code: 查询类型，"ALL"=全部，"NOT_SHIP"=待发货
            
        Returns:
            { items, next_page, total_count, error }
        """
        import json
        import time
        import aiohttp
        from common.utils.xianyu.xianyu_utils import trans_cookies, generate_sign
        from common.utils.account.cookie_refresh import (
            is_token_expired_error,
            apply_cookie_updates_to_account,
            is_session_expired_error, trigger_password_login_async,
            mark_account_session_expired,
            extract_cookies_from_response, merge_cookies,
        )
        
        cookies = trans_cookies(cookies_str)
        timestamp = str(int(time.time() * 1000))
        data_val = json.dumps({
            "pageNumber": page,
            "rowsPerPage": self._XIANYU_ORDER_PAGE_SIZE,
            "orderIds": "",
            "queryCode": query_code,
            "orderSearchParam": "{}"
        }, separators=(',', ':'))
        
        token = cookies.get('_m_h5_tk', '').split('_')[0] if cookies.get('_m_h5_tk') else ''
        sign = generate_sign(timestamp, token, data_val)
        
        params = {
            'jsv': '2.7.2',
            'appKey': '34839810',
            't': timestamp,
            'sign': sign,
            'v': '1.0',
            # 卖家端页面使用 originaljson；json 会在部分账号上被判定为
            # 非卖家端请求，表现为 TOKEN_EMPTY 后 PERMISSION_EXCEPTION。
            'type': 'originaljson',
            'accountSite': 'xianyu',
            'dataType': 'json',
            'timeout': '20000',
            'api': 'mtop.taobao.idle.trade.merchant.sold.get',
            'valueType': 'string',
            'sessionOption': 'AutoLoginOnly',
            'spm_cnt': 'a21107h.42826273.0.0',
        }
        
        headers = {
            'accept': 'application/json',
            'content-type': 'application/x-www-form-urlencoded',
            'cookie': cookies_str.replace('\n', '').replace('\r', ''),
            # 卖家接口会校验来源；缺少 Origin 会被误报为 Session 过期/无权限。
            'origin': 'https://seller.goofish.com',
            'referer': 'https://seller.goofish.com/',
            'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/138.0.0.0 Safari/537.36',
        }
        
        proxy_route = await get_account_proxy_route(account_id)
        proxy_connector = proxy_route.connector  # 只读取一次：socks 代理每次读取都会新建 connector
        async with aiohttp.ClientSession(
            connector=proxy_connector or get_goofish_connector(),
            connector_owner=proxy_connector is not None,
            cookie_jar=aiohttp.DummyCookieJar(),
        ) as session:
            async with session.post(
                'https://h5api.m.goofish.com/h5/mtop.taobao.idle.trade.merchant.sold.get/1.0/',
                params=params,
                data={'data': data_val},
                headers=headers,
                proxy=proxy_route.request_proxy,
                timeout=aiohttp.ClientTimeout(total=20)
            ) as response:
                res_json = await response.json(content_type=None)
                # 成功响应也可能下发新的签名 Cookie，供后续分页使用。
                response_cookies = extract_cookies_from_response(response)
                response_cookies_str = (
                    merge_cookies(cookies_str, response_cookies)
                    if response_cookies else cookies_str
                )
                
                ret = res_json.get('ret', [])
                ret_str = ret[0] if ret else ''
                retry_tag = '[令牌过期重试] ' if is_retry else ''
                
                if 'SUCCESS' not in ret_str:
                    # 检测令牌过期，尝试刷新Cookie并重试
                    if not is_retry and is_token_expired_error(ret):
                        logger.warning(
                            f"账号 {account_id or '未知账号'} 获取闲鱼订单列表第{page}页令牌过期，"
                            f"接口返回: ret={ret}，准备刷新Cookie后重试"
                        )
                        # 响应 Set-Cookie 中的新字段在行锁保护下合并写回数据库，并以合并结果重试
                        response_cookies = extract_cookies_from_response(response)
                        if response_cookies:
                            new_cookies_str, _cookie_saved = await apply_cookie_updates_to_account(
                                account_id, cookies_str, response_cookies
                            )
                            # 用新Cookie重试，并将最新Cookie传递给调用方
                            retry_result = await self._fetch_sold_orders_page(
                                new_cookies_str, page, account_id, is_retry=True,
                                query_code=query_code
                            )
                            if retry_result and 'cookies_str' not in retry_result:
                                retry_result['cookies_str'] = new_cookies_str
                            return retry_result
                        else:
                            logger.warning(f"账号 {account_id or '未知账号'} 获取闲鱼订单列表第{page}页令牌过期，但响应中没有Set-Cookie，无法重试")
                    
                    # 检测Session过期，标记账号冷却并触发后台异步密码登录（不阻塞、不重试）
                    if is_session_expired_error(ret):
                        logger.warning(
                            f"账号 {account_id or '未知账号'} 获取闲鱼订单列表第{page}页Session过期，"
                            f"接口返回: ret={ret}，触发后台异步密码登录"
                        )
                        if account_id:
                            mark_account_session_expired(account_id)
                            trigger_password_login_async(account_id)
                    
                    error_msg = ret_str or '未知错误'
                    logger.warning(
                        f"账号 {account_id or '未知账号'} {retry_tag}获取闲鱼订单列表第{page}页失败: "
                        f"ret={ret}, response={res_json}"
                    )
                    return {'items': [], 'next_page': False, 'total_count': 0, 'error': error_msg}
                
                # 成功时也打印返回值摘要
                logger.info(f"账号 {account_id or '未知账号'} {retry_tag}获取闲鱼订单列表第{page}页成功: ret={ret_str}")
        
        module = res_json.get('data', {}).get('module', {})
        items = module.get('items') or []
        # 关键：接口返回的 nextPage 是 JSON 布尔值（true/false），不是字符串。
        # 历史实现 `module.get('nextPage') == 'true'` 恒为 False，导致永远只拉第 1 页(30 单)，
        # 这是「平台 116 单、本地只有 30 单」的直接原因；这里同时兼容 bool 与字符串两种返回。
        raw_next_page = module.get('nextPage', False)
        if isinstance(raw_next_page, str):
            next_page = raw_next_page.strip().lower() == 'true'
        else:
            next_page = bool(raw_next_page)
        try:
            total_count = int(module.get('totalCount') or 0)
        except (TypeError, ValueError):
            total_count = 0

        return {
            'items': items,
            'next_page': next_page,
            'total_count': total_count,
            'cookies_str': response_cookies_str,
        }

    def _parse_sold_order_item(self, item: dict) -> Optional[dict]:
        """解析闲鱼卖家订单列表中的单条订单
        
        Args:
            item: API返回的单条订单数据
            
        Returns:
            解析后的订单字典
        """
        from decimal import Decimal
        from datetime import datetime
        
        common = item.get('commonData', {})
        buyer_info = item.get('buyerInfoVO', {})
        price_vo = item.get('priceVO', {})
        right_vo = item.get('rightVO', {})
        
        order_no = common.get('orderId', '')
        if not order_no:
            return None
        
        # 状态映射
        raw_status = common.get('orderStatus', '')
        # 退款中特殊处理
        if common.get('inRefund') == 'true':
            status = 'refunding'
        else:
            status = self._XIANYU_STATUS_MAP.get(raw_status, 'unknown')
        
        # 小刀判断：btnList中存在tradeAction=SKIP_PIN
        is_bargain = False
        btn_list = right_vo.get('btnList', [])
        for btn in btn_list:
            if btn.get('tradeAction') == 'SKIP_PIN':
                is_bargain = True
                break
        
        # 评价状态
        seller_rate_status = common.get('sellerRateStatus', '')
        is_rated = seller_rate_status == '4'
        
        # 金额
        total_price = price_vo.get('totalPrice', '0')
        try:
            amount = Decimal(total_price)
        except Exception:
            amount = None
        
        # 数量
        try:
            quantity = int(price_vo.get('buyNum', '1'))
        except (ValueError, TypeError):
            quantity = 1
        
        # 下单时间
        placed_at = None
        create_time_str = common.get('createTime', '')
        if create_time_str:
            try:
                placed_at = datetime.strptime(create_time_str, '%Y-%m-%d %H:%M:%S')
            except ValueError:
                pass

        # 平台自动确认收货时间：用于「未回款 / 马上回款（≤24 小时）」统计
        # 订单列表接口只返回 consignTime（发货时间），没有自动确认收货时间字段，
        # 因此解析不到时按「发货时间 + 3 天」推算。
        auto_confirm_at = _find_auto_confirm_at(item)
        if auto_confirm_at is None and status == 'shipped':
            consign_time = _parse_platform_datetime(common.get('consignTime'))
            if consign_time is not None:
                auto_confirm_at = consign_time + timedelta(days=AUTO_CONFIRM_DAYS)

        return {
            'order_no': order_no,
            'status': status,
            'item_id': common.get('itemId', ''),
            'buyer_id': buyer_info.get('buyerId', ''),
            'buyer_nick': buyer_info.get('userNick', ''),
            'receiver_name': buyer_info.get('name', ''),
            'receiver_phone': buyer_info.get('phone', ''),
            'receiver_address': buyer_info.get('address', ''),
            'amount': amount,
            'quantity': quantity,
            'is_bargain': is_bargain,
            'is_rated': is_rated,
            'placed_at': placed_at,
            'auto_confirm_at': auto_confirm_at,
        }

    async def _upsert_order(self, parsed: dict, account, existing: XYOrder | None = None) -> str:
        """比对并插入或更新订单
        
        Args:
            parsed: 解析后的订单字典
            account: XYAccount 对象
            
        Returns:
            'inserted' / 'updated' / 'skipped'
        """
        order_no = parsed['order_no']

        if existing is None:
            stmt = select(XYOrder).where(
                XYOrder.order_no == order_no,
                XYOrder.account_id == account.account_id
            )
            result = await self.session.execute(stmt)
            existing = result.scalars().first()

        if existing:
            update_values = {}
            # 始终更新状态
            if parsed.get('status') and parsed['status'] != (existing.status or ''):
                update_values['status'] = parsed['status']
            # 补充缺失数据
            if parsed.get('buyer_id') and not existing.buyer_id:
                update_values['buyer_id'] = parsed['buyer_id']
            if parsed.get('buyer_nick') and not existing.buyer_nick:
                update_values['buyer_nick'] = parsed['buyer_nick']
            if parsed.get('item_id') and not existing.item_id:
                update_values['item_id'] = parsed['item_id']
            # 金额同步策略：
            # 买家改价后付款 / 卖家改价会改变实付金额，旧条件 `not existing.amount`
            # 在首次写入（非 0）后永远为 False，导致改价后的金额永远写不进去，
            # 订单列表长期显示改价前的原价。
            # 改为：解析到有效金额（非 None 且 > 0）且与 DB 现值不同就覆盖；
            # 保留 None / <= 0 不写入的守卫，避免解析失败或异常值把金额清空。
            parsed_amount = _normalize_decimal_amount(parsed.get('amount'))
            if parsed_amount is not None and parsed_amount > 0:
                existing_amount = _normalize_decimal_amount(existing.amount)
                if parsed_amount != existing_amount:
                    update_values['amount'] = parsed_amount
                    logger.info(
                        f"订单 {order_no} 金额更新: {existing_amount} -> {parsed_amount}"
                        f"（来源：订单列表同步）"
                    )
            # quantity 同步策略：
            # 旧条件 `not existing.quantity or existing.quantity == 0` 在 existing.quantity=1
            # （Integer 列默认值）时永远为 False，导致一旦订单首次写入就不再同步 quantity，
            # 后续买家改件数（1→2）/ 同步路径首次写入用了默认值 1 等场景都无法纠正。
            # 改为：parsed quantity 解析为正整数且与 DB 现值不同就覆盖，让后续同步能纠正。
            if parsed.get('quantity'):
                try:
                    parsed_qty = int(parsed['quantity'])
                except (TypeError, ValueError):
                    parsed_qty = 0
                if parsed_qty > 0 and parsed_qty != (existing.quantity or 0):
                    update_values['quantity'] = parsed_qty
            # 收货人信息：有新数据且非空时更新
            if parsed.get('receiver_name') and not existing.receiver_name:
                update_values['receiver_name'] = parsed['receiver_name']
            if parsed.get('receiver_phone') and not existing.receiver_phone:
                update_values['receiver_phone'] = parsed['receiver_phone']
            if parsed.get('receiver_address') and not existing.receiver_address:
                update_values['receiver_address'] = parsed['receiver_address']
            # 小刀标记：只标记为True不回退
            if parsed.get('is_bargain') and not existing.is_bargain:
                update_values['is_bargain'] = True
            # 评价状态：只允许 False -> True 单向更新，禁止回退。
            # 售出订单列表接口的 commonData 并不保证携带 sellerRateStatus（实测常为空，
            # 解析结果恒为 False），若按解析值覆盖，会把补评价/实时评价刚写入的 True
            # 在下一轮 10 分钟全量同步时改回 False，订单列表因此长期全部显示「未评价」。
            if parsed.get('is_rated') and not existing.is_rated:
                update_values['is_rated'] = True
            # 下单时间
            if parsed.get('placed_at') and not existing.placed_at:
                update_values['placed_at'] = parsed['placed_at']
            # 自动确认收货时间：平台值变化时覆盖（成交后为 None，用状态过滤即可）
            if parsed.get('auto_confirm_at') and parsed['auto_confirm_at'] != existing.auto_confirm_at:
                update_values['auto_confirm_at'] = parsed['auto_confirm_at']
            
            # 成本价快照：为空时补写一次，已有快照绝不覆盖，也不触碰手工覆盖字段。
            # 补写取商品当前成本价，可能已不是下单时的真实成本，日志中明确标注。
            if existing.cost_price_snapshot is None:
                snapshot_item_id = update_values.get('item_id') or existing.item_id
                snapshot_cost = await self._get_item_cost_price(account.id, snapshot_item_id)
                if snapshot_cost is not None:
                    update_values['cost_price_snapshot'] = snapshot_cost
                    logger.info(
                        f"订单 {order_no} 成本价快照补写: {snapshot_cost} "
                        f"（商品当前成本价，可能非下单时真实成本）"
                    )
            
            if update_values:
                update_stmt = (
                    update(XYOrder)
                    .where(XYOrder.id == existing.id)
                    .values(**update_values)
                )
                await self.session.execute(update_stmt)
                await self.session.commit()
                return 'updated'
            return 'skipped'
        else:
            new_order = XYOrder(
                owner_id=account.owner_id,
                account_id=account.account_id,
                order_no=order_no,
                status=parsed.get('status', 'unknown'),
                item_id=parsed.get('item_id', ''),
                buyer_id=parsed.get('buyer_id', ''),
                buyer_nick=parsed.get('buyer_nick', ''),
                receiver_name=parsed.get('receiver_name', ''),
                receiver_phone=parsed.get('receiver_phone', ''),
                receiver_address=parsed.get('receiver_address', ''),
                amount=parsed.get('amount'),
                quantity=parsed.get('quantity', 1),
                is_bargain=parsed.get('is_bargain', False),
                is_rated=parsed.get('is_rated', False),
                placed_at=parsed.get('placed_at'),
                auto_confirm_at=parsed.get('auto_confirm_at'),
                source='fetch_xianyu',
                # 售出订单同步（merchant.sold.get）与卖家侧退款列表均属卖家售出单
                order_role='sold',
                # 下单时冻结商品当前成本价，后续修改商品成本价不影响该订单利润
                cost_price_snapshot=await self._get_item_cost_price(
                    account.id, parsed.get('item_id')
                ),
            )
            self.session.add(new_order)
            try:
                await self.session.commit()
                return 'inserted'
            except IntegrityError:
                # 并发兜底：(account_id, order_no) 唯一约束命中，说明另一个任务
                # （如定时获取闲鱼订单 / 获取待发货订单）已抢先插入同一订单。
                # 回滚后改走更新分支，避免重复插入，也保证收货信息得到补充。
                await self.session.rollback()
                logger.info(
                    f"订单 {order_no} 并发插入命中唯一约束，转为更新已存在记录"
                )
                stmt = select(XYOrder).where(
                    XYOrder.order_no == order_no,
                    XYOrder.account_id == account.account_id
                )
                result = await self.session.execute(stmt)
                concurrent_existing = result.scalars().first()
                if concurrent_existing is None:
                    # 理论上不会发生（唯一约束刚命中），保守跳过
                    logger.warning(
                        f"订单 {order_no} 唯一约束命中但未查到已存在记录，跳过"
                    )
                    return 'skipped'
                return await self._upsert_order(parsed, account, existing=concurrent_existing)

    # ---- 获取退款订单列表（mtop.taobao.idle.merchant.refund.list）----

    async def _fetch_refund_orders_page(
        self, cookies_str: str, dispute_status: str,
        account_id: str = None, is_retry: bool = False,
    ) -> Optional[dict]:
        """获取闲鱼退款订单列表的单页数据（仅第一页）

        照搬 _fetch_sold_orders_page 的 mtop 调用机制（签名 / 令牌过期自动刷新重试），
        仅更换 API、请求体与响应解析。

        Args:
            cookies_str: Cookie字符串
            dispute_status: 退款查询状态（1/2/3=退款中，5=退款成功）
            account_id: 账号ID（令牌过期时更新数据库Cookie）
            is_retry: 是否为令牌过期后的重试请求

        Returns:
            { items, cookies_str, error }
        """
        import json
        import time
        import aiohttp
        from common.utils.xianyu.xianyu_utils import trans_cookies, generate_sign
        from common.utils.account.cookie_refresh import (
            is_token_expired_error,
            apply_cookie_updates_to_account,
            extract_cookies_from_response,
            is_session_expired_error, trigger_password_login_async,
            mark_account_session_expired
        )

        cookies = trans_cookies(cookies_str)
        timestamp = str(int(time.time() * 1000))
        data_val = json.dumps({
            "pageNumber": 1,
            "rowsPerPage": 20,
            "queryType": "refund",
            "refundSearchParam": {
                "disputeStatus": dispute_status,
                "queryCode": "ALL",
            },
        }, separators=(',', ':'))

        token = cookies.get('_m_h5_tk', '').split('_')[0] if cookies.get('_m_h5_tk') else ''
        sign = generate_sign(timestamp, token, data_val)

        params = {
            'jsv': '2.7.2',
            'appKey': '34839810',
            't': timestamp,
            'sign': sign,
            'v': '1.0',
            'type': 'json',
            'accountSite': 'xianyu',
            'dataType': 'json',
            'timeout': '20000',
            'api': 'mtop.taobao.idle.merchant.refund.list',
            'valueType': 'string',
            'sessionOption': 'AutoLoginOnly',
        }

        headers = {
            'accept': 'application/json',
            'content-type': 'application/x-www-form-urlencoded',
            'idle_site_biz_code': 'COMMONPRO',
            'cookie': cookies_str,
            'Referer': 'https://seller.goofish.com/?site=COMMONPRO',
            'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/138.0.0.0 Safari/537.36',
        }

        proxy_route = await get_account_proxy_route(account_id)
        proxy_connector = proxy_route.connector  # 只读取一次：socks 代理每次读取都会新建 connector
        async with aiohttp.ClientSession(
            connector=proxy_connector or get_goofish_connector(),
            connector_owner=proxy_connector is not None,
            cookie_jar=aiohttp.DummyCookieJar(),
        ) as session:
            async with session.post(
                'https://h5api.m.goofish.com/h5/mtop.taobao.idle.merchant.refund.list/1.0/',
                params=params,
                data={'data': data_val},
                headers=headers,
                proxy=proxy_route.request_proxy,
                timeout=aiohttp.ClientTimeout(total=20)
            ) as response:
                res_json = await response.json()
                ret = res_json.get('ret', [])
                ret_str = ret[0] if ret else ''
                retry_tag = '[令牌过期重试] ' if is_retry else ''

                if 'SUCCESS' not in ret_str:
                    # 令牌过期 → 刷新Cookie重试一次
                    if not is_retry and is_token_expired_error(ret):
                        logger.warning(
                            f"账号 {account_id or '未知账号'} 获取退款订单(disputeStatus={dispute_status})令牌过期，准备刷新Cookie后重试"
                        )
                        # 响应 Set-Cookie 中的新字段在行锁保护下合并写回数据库，并以合并结果重试
                        response_cookies = extract_cookies_from_response(response)
                        if response_cookies:
                            new_cookies_str, _cookie_saved = await apply_cookie_updates_to_account(
                                account_id, cookies_str, response_cookies
                            )
                            retry_result = await self._fetch_refund_orders_page(
                                new_cookies_str, dispute_status, account_id, is_retry=True
                            )
                            if retry_result and 'cookies_str' not in retry_result:
                                retry_result['cookies_str'] = new_cookies_str
                            return retry_result
                        else:
                            logger.warning(f"账号 {account_id or '未知账号'} 获取退款订单令牌过期，但响应中没有Set-Cookie，无法重试")

                    # Session 过期 → 标记冷却 + 触发后台密码登录
                    if is_session_expired_error(ret):
                        logger.warning(
                            f"账号 {account_id or '未知账号'} 获取退款订单 Session 过期，触发后台异步密码登录"
                        )
                        if account_id:
                            mark_account_session_expired(account_id)
                            trigger_password_login_async(account_id)

                    error_msg = ret_str or '未知错误'
                    logger.warning(
                        f"账号 {account_id or '未知账号'} {retry_tag}获取退款订单(disputeStatus={dispute_status})失败: ret={ret}"
                    )
                    return {'items': [], 'cookies_str': cookies_str, 'error': error_msg}

                logger.info(
                    f"账号 {account_id or '未知账号'} {retry_tag}获取退款订单(disputeStatus={dispute_status})成功: ret={ret_str}"
                )

        # 退款列表响应结构：data.data.items（见 退款接口.txt）
        data_node = res_json.get('data', {}).get('data', {})
        items = data_node.get('items', [])
        return {'items': items, 'cookies_str': cookies_str}

    def _parse_refund_item(self, item: dict, status: str) -> Optional[dict]:
        """解析退款订单列表的单条订单

        Args:
            item: API 返回的单条退款订单
            status: 本地状态（refunding / refunded），由调用方按 disputeStatus 传入

        Returns:
            解析后的订单字典（供 _upsert_order 使用）
        """
        from datetime import datetime

        common = item.get('commonData', {})
        buyer_info = item.get('buyerInfoVO', {})
        price_vo = item.get('priceVO', {})

        order_no = common.get('orderId', '')
        if not order_no:
            return None

        try:
            quantity = int(price_vo.get('buyNum', '1'))
        except (ValueError, TypeError):
            quantity = 1
        # 退款路径不返回 amount：退款接口只有 auctionPrice（商品标价），
        # 与买家改价后的实付金额不是同一口径，若参与金额更新会把已修正的金额写坏。
        # 因此这里只同步状态/数量/收货相关信息，金额完全交由订单列表与详情路径维护。

        placed_at = None
        create_time_str = common.get('createTime', '')
        if create_time_str:
            try:
                placed_at = datetime.strptime(create_time_str, '%Y-%m-%d %H:%M:%S')
            except ValueError:
                pass

        return {
            'order_no': order_no,
            'status': status,
            'item_id': common.get('itemId', ''),
            'buyer_id': buyer_info.get('buyerId', ''),
            'buyer_nick': buyer_info.get('userNick', ''),
            'quantity': quantity,
            'placed_at': placed_at,
        }

    async def fetch_refund_orders(self, account) -> dict:
        """获取闲鱼退款订单并同步状态 + 触发注销（账号级加锁入口）

        4 个 disputeStatus（1/2/3=退款中、5=退款成功）各取第一页，
        更新本地订单状态（以闲鱼为准直接覆盖），并对获取到的订单触发退款注销。

        Args:
            account: XYAccount 对象（需要 cookie / account_id / owner_id）

        Returns:
            { total_fetched, updated, failed, errors }
        """
        from common.db.redis_client import distributed_lock

        account_id = account.account_id
        # 独立锁：避免与「获取闲鱼订单/待发货订单」抢同一账号锁导致退款任务被跳过（达不到2分钟一次）。
        # 并发安全由 xy_orders (account_id, order_no) 唯一约束 + _upsert_order 的 IntegrityError 兜底保证。
        lock_name = f"refund_order_sync:{account_id}"
        try:
            async with distributed_lock(lock_name, expire=180, blocking=True, timeout=8) as lock:
                if not lock.is_locked:
                    logger.info(f"获取退款订单: 账号 {account_id} 退款同步锁被占用，跳过本次")
                    return {'total_fetched': 0, 'updated': 0, 'failed': 0, 'errors': ['账号同步锁被占用，已跳过']}
                return await self._fetch_refund_orders_impl(account)
        except Exception as e:
            logger.warning(f"获取退款订单: 账号 {account_id} 获取同步锁异常，降级无锁执行: {e}")
            return await self._fetch_refund_orders_impl(account)

    async def _fetch_refund_orders_impl(self, account) -> dict:
        """获取退款订单实际实现（调用方需已持有账号锁）"""
        from common.services.orders.refund_cancel_service import process_order_unregister

        cookies_str = account.cookie
        total_fetched = 0
        updated = 0
        failed = 0
        errors = []
        processed_order_nos = []

        # disputeStatus → 本地状态：1/2/3=退款中，5=退款成功
        for dispute_status, status in (('1', 'refunding'), ('2', 'refunding'), ('3', 'refunding'), ('5', 'refunded')):
            try:
                page_data = await self._fetch_refund_orders_page(
                    cookies_str, dispute_status, account_id=account.account_id
                )
            except Exception as e:
                failed += 1
                errors.append(f"disputeStatus={dispute_status} 请求失败: {e}")
                logger.error(f"获取退款订单(disputeStatus={dispute_status})失败: {e}")
                continue

            # 同步令牌过期后刷新的 cookie，供后续请求使用
            if page_data and page_data.get('cookies_str'):
                cookies_str = page_data['cookies_str']

            for item in (page_data or {}).get('items', []):
                parsed = self._parse_refund_item(item, status)
                if not parsed or not parsed.get('order_no'):
                    continue
                try:
                    result = await self._upsert_order(parsed, account)
                    total_fetched += 1
                    if result in ('updated', 'inserted'):
                        updated += 1
                    # 退款中的订单：把已核销绑定的团购券码标记为退款待审核
                    # （幂等：已是退款待审核/非 delivered 的券码不再匹配）
                    if status == 'refunding':
                        from common.services.cards.group_buy_code_service import GroupBuyCodeService
                        marked = await GroupBuyCodeService(self.session).mark_refund_pending_by_order(
                            parsed['order_no']
                        )
                        if marked:
                            logger.info(
                                f"获取退款订单: 订单 {parsed['order_no']} 退款中，"
                                f"已把 {marked} 张已核销券码标记为退款待审核"
                            )
                    if parsed['order_no'] not in processed_order_nos:
                        processed_order_nos.append(parsed['order_no'])
                except Exception as e:
                    await self.session.rollback()
                    failed += 1
                    logger.error(f"处理退款订单 {parsed.get('order_no')} 异常: {e}")

        # 对获取到的退款订单触发注销（统一逻辑，内部判断账号开关/发货内容为空/已注销）
        for order_no in processed_order_nos:
            try:
                await process_order_unregister(account.account_id, order_no)
            except Exception as e:
                logger.error(f"退款订单 {order_no} 触发注销异常: {e}")

        logger.info(
            f"获取退款订单完成: 账号 {account.account_id} 处理{total_fetched}条, 更新{updated}条, 失败{failed}"
        )

        # 退款关闭校验：disputeStatus 列表只含进行中/成功的退款，买家撤销的订单不会出现在里面，
        # 本地 refunding 状态会永远残留。这里对本地 refunding 的订单（最多 20 笔）拉一次退款记录，
        # 退款已被买家撤销的：订单状态回退待发货 + 已核销绑定的团购券码由「退款待审核」回退「已核销」
        try:
            await self._check_local_refunding_orders(account, cookies_str)
        except Exception as e:
            logger.warning(f"获取退款订单: 账号 {account.account_id} 本地退款中订单校验失败: {e}")

        return {'total_fetched': total_fetched, 'updated': updated, 'failed': failed, 'errors': errors}

    async def _check_local_refunding_orders(self, account, cookies_str: str) -> None:
        """校验本地退款中(refunding)订单的退款记录，退款已被买家撤销的做回退

        回退动作：
        - 订单状态 refunding → pending_ship（可继续自动发货/手动发货）
        - 已核销绑定的团购券码 refund_pending → delivered（复用 GroupBuyCodeService）

        判定与 backend-web 退款记录接口一致：记录里存在 CLOSE/CANCEL 且不存在
        WAIT/SUCCESS（撤回后重新申请会有新 WAIT 记录，保持退款中不回退）。
        """
        import asyncio
        from common.services.cards.group_buy_code_service import GroupBuyCodeService

        stmt = (
            select(XYOrder)
            .where(
                XYOrder.account_id == account.account_id,
                XYOrder.status == 'refunding',
            )
            .order_by(XYOrder.created_at.desc())
            .limit(20)
        )
        rows = list((await self.session.execute(stmt)).scalars().all())
        if not rows:
            return

        current_cookies = cookies_str
        checked = 0
        for order in rows:
            # 每单间隔 1 秒，避免连续打退款记录接口触发风控
            if checked:
                await asyncio.sleep(1)
            records = await self._fetch_refund_records_page(
                current_cookies, order.order_no, account_id=account.account_id
            )
            if records is None:
                continue
            checked += 1
            statuses = [str(r.get("status") or "") for r in records if isinstance(r, dict)]
            if not statuses:
                continue
            has_closed = any(("CLOSE" in s or "CANCEL" in s) for s in statuses)
            has_active = any(("WAIT" in s or "SUCCESS" in s) for s in statuses)
            if not has_closed or has_active:
                continue

            # 退款已被买家撤销：订单回退待发货（带状态条件防止并发下误改）
            await self.session.execute(
                update(XYOrder).where(
                    XYOrder.order_no == order.order_no,
                    XYOrder.status == 'refunding',
                ).values(status="pending_ship")
            )
            await self.session.commit()
            reverted = await GroupBuyCodeService(self.session).mark_refund_closed_by_order(order.order_no)
            logger.info(
                f"获取退款订单: 订单 {order.order_no} 退款已被买家撤销，状态回退待发货"
                + (f"，{reverted} 张券码由退款待审核回退已核销" if reverted else "")
            )

    async def _fetch_refund_records_page(
        self, cookies_str: str, order_no: str,
        account_id: str = None, is_retry: bool = False,
    ) -> Optional[list]:
        """拉取单个订单的退款记录（mtop.taobao.idle.merchant.refund.service.record）

        照搬 _fetch_refund_orders_page 的 mtop 调用机制（签名 / 令牌过期自动刷新重试）。
        实测响应：res_json.data.data.refundRecordList[]，记录含 status（WAIT_*/SUCCESS/CLOSE/CANCEL）。

        Args:
            cookies_str: Cookie字符串
            order_no: 订单号
            account_id: 账号ID（令牌过期时更新数据库Cookie）
            is_retry: 是否为令牌过期后的重试请求

        Returns:
            refundRecordList（可能为空列表）；API 失败/解析异常返回 None
        """
        import json
        import time
        import aiohttp
        from common.utils.xianyu.xianyu_utils import trans_cookies, generate_sign
        from common.utils.account.cookie_refresh import (
            is_token_expired_error,
            apply_cookie_updates_to_account,
            extract_cookies_from_response,
            is_session_expired_error, trigger_password_login_async,
            mark_account_session_expired
        )

        cookies = trans_cookies(cookies_str)
        timestamp = str(int(time.time() * 1000))
        data_val = json.dumps({"orderId": order_no}, separators=(',', ':'))

        token = cookies.get('_m_h5_tk', '').split('_')[0] if cookies.get('_m_h5_tk') else ''
        sign = generate_sign(timestamp, token, data_val)

        params = {
            'jsv': '2.7.2',
            'appKey': '34839810',
            't': timestamp,
            'sign': sign,
            'v': '1.0',
            'type': 'json',
            'accountSite': 'xianyu',
            'dataType': 'json',
            'timeout': '20000',
            'api': 'mtop.taobao.idle.merchant.refund.service.record',
            'valueType': 'string',
            'sessionOption': 'AutoLoginOnly',
        }

        headers = {
            'accept': 'application/json',
            'content-type': 'application/x-www-form-urlencoded',
            'idle_site_biz_code': 'COMMONPRO',
            'cookie': cookies_str,
            'Referer': 'https://seller.goofish.com/?site=COMMONPRO',
            'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/138.0.0.0 Safari/537.36',
        }

        try:
            proxy_route = await get_account_proxy_route(account_id)
            proxy_connector = proxy_route.connector  # 只读取一次：socks 代理每次读取都会新建 connector
            async with aiohttp.ClientSession(
                connector=proxy_connector or get_goofish_connector(),
                connector_owner=proxy_connector is not None,
                cookie_jar=aiohttp.DummyCookieJar(),
            ) as session:
                async with session.post(
                    'https://h5api.m.goofish.com/h5/mtop.taobao.idle.merchant.refund.service.record/1.0/',
                    params=params,
                    data={'data': data_val},
                    headers=headers,
                    proxy=proxy_route.request_proxy,
                    timeout=aiohttp.ClientTimeout(total=20)
                ) as response:
                    res_json = await response.json()
                    ret = res_json.get('ret', [])
                    ret_str = ret[0] if ret else ''
                    retry_tag = '[令牌过期重试] ' if is_retry else ''

                    if 'SUCCESS' not in ret_str:
                        # 令牌过期 → 刷新Cookie重试一次
                        if not is_retry and is_token_expired_error(ret):
                            logger.warning(
                                f"账号 {account_id or '未知账号'} 订单 {order_no} 退款记录查询令牌过期，准备刷新Cookie后重试"
                            )
                            # 响应 Set-Cookie 中的新字段在行锁保护下合并写回数据库，并以合并结果重试
                            response_cookies = extract_cookies_from_response(response)
                            if response_cookies:
                                new_cookies_str, _cookie_saved = await apply_cookie_updates_to_account(
                                    account_id, cookies_str, response_cookies
                                )
                                return await self._fetch_refund_records_page(
                                    new_cookies_str, order_no, account_id, is_retry=True
                                )

                        # Session 过期 → 标记冷却 + 触发后台密码登录
                        if is_session_expired_error(ret):
                            logger.warning(
                                f"账号 {account_id or '未知账号'} 订单 {order_no} 退款记录查询 Session 过期，触发后台异步密码登录"
                            )
                            if account_id:
                                mark_account_session_expired(account_id)
                                trigger_password_login_async(account_id)

                        logger.warning(
                            f"账号 {account_id or '未知账号'} {retry_tag}订单 {order_no} 退款记录查询失败: ret={ret}"
                        )
                        return None

                data_node = res_json.get('data', {}).get('data', {})
                records = data_node.get('refundRecordList')
                return records if isinstance(records, list) else []

        except Exception as e:
            logger.error(f"账号 {account_id or '未知账号'} 订单 {order_no} 拉取退款记录异常: {e}")
            return None


class OrderDetailService:
    """订单详情服务 - 用于异步获取和更新订单详情信息
    
    功能：
    1. 通过API获取订单详情（规格、数量、收货人等）
    2. 更新订单信息到数据库
    """
    
    def __init__(self, cookie_id: str, cookies_str: str):
        """初始化订单详情服务
        
        Args:
            cookie_id: 账号ID
            cookies_str: Cookie字符串
        """
        self.cookie_id = cookie_id
        # 清洗 cookies_str 中的换行符，防止 header injection
        self.cookies_str = (cookies_str or "").replace("\r", "").replace("\n", "")
    
    async def fetch_and_update_order_detail(
        self,
        order_id: str,
        item_id: str = None,
        buyer_id: str = None
    ) -> bool:
        """获取订单详情并更新到数据库
        
        Args:
            order_id: 订单ID
            item_id: 商品ID（可选，用于更新）
            buyer_id: 买家ID（可选，用于更新）
            
        Returns:
            是否成功
        """
        try:
            from datetime import datetime
            from common.db.session import async_session_maker
            
            # 获取订单详情
            detail = await self._fetch_order_detail(order_id)
            api_failed = detail is None
            
            async with async_session_maker() as session:
                # 查询现有订单
                stmt = select(XYOrder).where(XYOrder.order_no == order_id)
                result = await session.execute(stmt)
                existing_order = result.scalars().first()
                
                if not existing_order:
                    logger.warning(f"【{self.cookie_id}】订单 {order_id} 不存在，无法更新")
                    return False
                
                # 构建更新字段
                update_values = {}
                
                # 更新item_id和buyer_id（如果数据库中为空）
                if item_id and not existing_order.item_id:
                    update_values['item_id'] = item_id
                if buyer_id and not existing_order.buyer_id:
                    update_values['buyer_id'] = buyer_id
                
                # 从API详情中补充item_id和buyer_id（如果参数未传入且数据库中为空）
                if detail:
                    if detail.get('item_id') and not existing_order.item_id and 'item_id' not in update_values:
                        update_values['item_id'] = detail['item_id']
                    if detail.get('buyer_id') and not existing_order.buyer_id and 'buyer_id' not in update_values:
                        update_values['buyer_id'] = detail['buyer_id']
                    # 从API状态节点中检测小刀订单
                    if detail.get('is_bargain') and not existing_order.is_bargain:
                        update_values['is_bargain'] = True
                
                # 更新从API获取的详情
                if detail:
                    if detail.get('spec_name'):
                        update_values['spec_name'] = detail['spec_name']
                    if detail.get('spec_value'):
                        update_values['spec_value'] = detail['spec_value']
                    # 金额：detail['amount'] 取自详情接口 itemInfo.price。
                    # 2026-11-29 实测确证（订单 5127626234168023246：3 件写入 108 = 商品标价）
                    # 该字段是「单价」，与订单列表同步 priceVO.totalPrice（订单总额）口径不同，
                    # 必须乘数量后写入，否则同一字段两种口径（详见客户订单面板单价显示不一致的排查）。
                    detail_amount = _normalize_decimal_amount(detail.get('amount'))
                    detail_quantity = 0
                    try:
                        detail_quantity = int(str(detail.get('quantity', '')).strip() or 0)
                    except (TypeError, ValueError):
                        detail_quantity = 0
                    if detail_quantity <= 0:
                        # 详情未解析到数量时回退 DB 现值，仍解析不到按 1 件处理
                        detail_quantity = int(existing_order.quantity or 0) or 1
                    if detail_amount is not None and detail_amount > 0:
                        total_amount = detail_amount * detail_quantity
                        existing_amount = _normalize_decimal_amount(existing_order.amount)
                        if total_amount != existing_amount:
                            update_values['amount'] = total_amount
                            logger.info(
                                f"【{self.cookie_id}】订单 {order_id} 金额更新: "
                                f"{existing_amount} -> {total_amount}"
                                f"（来源：订单详情接口 itemInfo.price 单价 {detail_amount} × {detail_quantity} 件）"
                            )
                    if detail.get('quantity'):
                        update_values['quantity'] = detail['quantity']
                    
                    # 下单时间：如果API返回了时间且数据库中为空，则更新
                    placed_at_str = detail.get('placed_at_str', '')
                    if placed_at_str and not existing_order.placed_at:
                        try:
                            placed_at = datetime.strptime(placed_at_str, '%Y-%m-%d %H:%M:%S')
                            update_values['placed_at'] = placed_at
                        except ValueError:
                            logger.warning(f"【{self.cookie_id}】订单 {order_id} 下单时间格式不匹配: {placed_at_str}")
                    
                    # 收货人信息：如果新获取的不为空，且（数据库为空 或 数据库中包含脱敏字符*），则更新
                    if self._should_update_receiver_field(detail.get('receiver_name', ''), existing_order.receiver_name):
                        update_values['receiver_name'] = detail['receiver_name']
                    if self._should_update_receiver_field(detail.get('receiver_phone', ''), existing_order.receiver_phone):
                        update_values['receiver_phone'] = detail['receiver_phone']
                    if self._should_update_receiver_field(detail.get('receiver_address', ''), existing_order.receiver_address):
                        update_values['receiver_address'] = detail['receiver_address']
                
                # 成本价快照：为空时补写一次，已有快照绝不覆盖。
                # 详情接口补到 item_id 后也能冻结成本；取商品当前成本价，
                # 可能已不是下单时的真实成本，日志中明确标注。
                if existing_order.cost_price_snapshot is None:
                    snapshot_item_id = update_values.get('item_id') or existing_order.item_id
                    if snapshot_item_id and existing_order.account_id:
                        cost_stmt = (
                            select(XYCatalogItem.cost_price)
                            .join(XYAccount, XYAccount.id == XYCatalogItem.account_pk)
                            .where(
                                XYAccount.account_id == existing_order.account_id,
                                XYCatalogItem.item_id == snapshot_item_id,
                            )
                        )
                        snapshot_cost = (await session.execute(cost_stmt)).scalars().first()
                        if snapshot_cost is not None:
                            update_values['cost_price_snapshot'] = snapshot_cost
                            logger.info(
                                f"【{self.cookie_id}】订单 {order_id} 成本价快照补写: "
                                f"{snapshot_cost}（商品当前成本价，可能非下单时真实成本）"
                            )
                
                if update_values:
                    stmt = update(XYOrder).where(XYOrder.order_no == order_id).values(**update_values)
                    await session.execute(stmt)
                    await session.commit()
                    if api_failed:
                        logger.warning(f"【{self.cookie_id}】订单 {order_id} API获取详情失败，仅通过参数更新了: {list(update_values.keys())}")
                    else:
                        logger.info(f"【{self.cookie_id}】订单 {order_id} 信息已更新: {list(update_values.keys())}")
                    return True
                else:
                    if api_failed:
                        logger.warning(f"【{self.cookie_id}】订单 {order_id} API获取详情失败，且无可更新字段（请查看上方API调用失败日志）")
                        return False
                    logger.info(f"【{self.cookie_id}】订单 {order_id} 无需更新")
                    return True
                    
        except Exception as e:
            logger.error(f"【{self.cookie_id}】获取并更新订单详情失败: {e}")
            return False
    
    def _should_update_receiver_field(self, new_value: str, old_value: str) -> bool:
        """判断是否需要更新收货人字段
        
        Args:
            new_value: 新值
            old_value: 旧值
            
        Returns:
            是否需要更新
        """
        if not new_value:
            return False
        if not old_value:
            return True
        # 如果旧值包含脱敏字符，且新值不包含，则更新
        if '*' in old_value and '*' not in new_value:
            return True
        return False
    
    async def _fetch_order_detail(self, order_id: str, retry_count: int = 0) -> Optional[Dict]:
        """通过API获取订单详情
        
        参照发货服务的模式：每次请求后存储set-cookie，令牌过期时用新cookie重试
        
        Args:
            order_id: 订单ID
            retry_count: 当前重试次数
            
        Returns:
            订单详情字典，包含spec_name, spec_value, amount, quantity, receiver_name等
        """
        max_retry = 3
        
        try:
            import json
            import time
            import aiohttp
            from common.utils.xianyu.xianyu_utils import trans_cookies, generate_sign
            
            cookies = trans_cookies(self.cookies_str)
            timestamp = str(int(time.time() * 1000))
            data_val = json.dumps({"tid": order_id}, separators=(',', ':'))
            
            # 从Cookie中获取token用于签名
            token = cookies.get('_m_h5_tk', '').split('_')[0] if cookies.get('_m_h5_tk') else ''
            sign = generate_sign(timestamp, token, data_val)
            
            params = {
                'jsv': '2.7.2',
                'appKey': '34839810',
                't': timestamp,
                'sign': sign,
                'v': '1.0',
                'type': 'originaljson',
                'accountSite': 'xianyu',
                'dataType': 'json',
                'timeout': '20000',
                'api': 'mtop.idle.web.trade.order.detail',
                'sessionOption': 'AutoLoginOnly',
                'spm_cnt': 'a21ybx.order-detail.0.0',
            }
            
            headers = {
                'accept': 'application/json',
                'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8',
                'content-type': 'application/x-www-form-urlencoded',
                'origin': 'https://www.goofish.com',
                'referer': 'https://www.goofish.com/',
                'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/138.0.0.0 Safari/537.36',
                'cookie': self.cookies_str,
            }
            
            proxy_route = await get_account_proxy_route(self.cookie_id)
            proxy_connector = proxy_route.connector  # 只读取一次：socks 代理每次读取都会新建 connector
            async with aiohttp.ClientSession(
                connector=proxy_connector or get_goofish_connector(),
                connector_owner=proxy_connector is not None,
                cookie_jar=aiohttp.DummyCookieJar(),
            ) as session:
                async with session.post(
                    'https://h5api.m.goofish.com/h5/mtop.idle.web.trade.order.detail/1.0/',
                    params=params,
                    data={'data': data_val},
                    headers=headers,
                    proxy=proxy_route.request_proxy,
                    timeout=aiohttp.ClientTimeout(total=20)
                ) as response:
                    res_json = await response.json()
                    
                    # 处理响应中的set-cookie，更新本地cookie并写入数据库
                    await self._handle_response_cookies(response)
                    
                    # 打印API返回结果用于分析
                    logger.info(f"【{self.cookie_id}】订单 {order_id} API返回: ret={res_json.get('ret', [])}")
                    
                    # 检查响应是否成功
                    ret_list = res_json.get('ret', [])
                    if not any('SUCCESS' in ret for ret in ret_list):
                        # 打印详细的失败原因
                        ret_str = ', '.join(ret_list) if ret_list else '无返回信息'
                        logger.warning(f"【{self.cookie_id}】订单 {order_id} API调用失败: {ret_str}")
                        
                        # 令牌过期时，用更新后的cookie重试
                        from common.utils.account.cookie_refresh import is_token_expired_error
                        if is_token_expired_error(ret_list):
                            if retry_count < max_retry - 1:
                                logger.info(f"【{self.cookie_id}】订单 {order_id} 令牌过期，已更新Cookie，准备重试({retry_count + 1}/{max_retry - 1})...")
                                await asyncio.sleep(0.5)
                                return await self._fetch_order_detail(order_id, retry_count + 1)
                        
                        return None
                    
                    # 解析返回数据
                    return self._parse_order_detail_response(order_id, res_json)
                    
        except Exception as e:
            logger.error(f"【{self.cookie_id}】获取订单详情异常: {type(e).__name__}: {e}")
            if retry_count < max_retry - 1:
                await asyncio.sleep(0.5)
                return await self._fetch_order_detail(order_id, retry_count + 1)
            return None
    
    async def _handle_response_cookies(self, response) -> None:
        """处理响应中的set-cookie，更新本地cookie并写入数据库
        
        令牌过期时服务端会在响应头中返回新的cookie（包含新的_m_h5_tk），
        存储后重试请求即可使用新的token签名
        
        Args:
            response: HTTP响应对象
        """
        try:
            from common.utils.account.cookie_refresh import (
                apply_cookie_updates_to_account, extract_cookies_from_response,
            )
            
            new_cookies = extract_cookies_from_response(response)
            if new_cookies:
                # 响应 Set-Cookie 中的新字段在行锁保护下合并写回数据库，并同步内存 Cookie
                self.cookies_str, cookie_saved = await apply_cookie_updates_to_account(
                    self.cookie_id, self.cookies_str, new_cookies
                )
                logger.info(
                    f"【{self.cookie_id}】已从响应中合并 {len(new_cookies)}个Cookie字段，"
                    f"{'已更新到数据库' if cookie_saved else '但写入数据库失败'}"
                )
        except Exception as e:
            logger.warning(f"【{self.cookie_id}】处理响应Cookie失败: {e}")
    
    def _parse_order_detail_response(self, order_id: str, res_json: dict) -> Optional[Dict]:
        """解析API返回的订单详情数据
        
        Args:
            order_id: 订单号
            res_json: API返回的JSON数据
            
        Returns:
            解析后的订单详情字典
        """
        try:
            data = res_json.get('data', {})
            components = data.get('components', [])
            
            result = {
                'item_id': '',
                'buyer_id': '',
                'spec_name': '',
                'spec_value': '',
                'quantity': '1',
                'amount': '',
                'receiver_name': '',
                'receiver_phone': '',
                'receiver_address': '',
                'is_bargain': False,
            }
            
            # 从顶层data中提取buyer_id和item_id（作为兜底）
            top_peer_user_id = data.get('peerUserId', '')
            top_item_id = data.get('itemId', '')
            if top_peer_user_id:
                result['buyer_id'] = str(top_peer_user_id)
            if top_item_id:
                result['item_id'] = str(top_item_id)
            
            for component in components:
                render_type = component.get('render', '')
                comp_data = component.get('data', {})
                
                # 解析订单信息（包含商品信息）
                if render_type == 'orderInfoVO':
                    logger.info(f"【{self.cookie_id}】订单 {order_id} orderInfoVO keys: {list(comp_data.keys())}")
                    item_info = comp_data.get('itemInfo', {})
                    logger.info(f"【{self.cookie_id}】订单 {order_id} itemInfo keys: {list(item_info.keys())}")
                    
                    # 从orderInfoList中提取下单时间
                    order_info_list = comp_data.get('orderInfoList', [])
                    if order_info_list:
                        logger.info(f"【{self.cookie_id}】订单 {order_id} orderInfoList: {order_info_list}")
                        for info_item in order_info_list:
                            label = info_item.get('label', '') or info_item.get('key', '') or info_item.get('name', '')
                            value = info_item.get('value', '') or info_item.get('text', '')
                            if '时间' in label or 'time' in label.lower() or 'Time' in label:
                                result['placed_at_str'] = value
                                logger.info(f"【{self.cookie_id}】订单 {order_id} 提取到下单时间: {value}")
                    
                    # 获取商品ID
                    api_item_id = item_info.get('itemId', '') or comp_data.get('itemId', '')
                    if api_item_id:
                        result['item_id'] = str(api_item_id)
                    
                    # 获取买家ID
                    api_buyer_id = comp_data.get('buyerUserId', '') or comp_data.get('buyerId', '')
                    if api_buyer_id:
                        result['buyer_id'] = str(api_buyer_id)
                    
                    # 获取数量
                    buy_amount = item_info.get('buyAmount', '1')
                    result['quantity'] = str(buy_amount)
                    
                    # 获取价格
                    price = item_info.get('price', '')
                    if price:
                        result['amount'] = str(price)
                    
                    # 获取规格信息（格式：规格名:规格值）
                    sku_info = item_info.get('skuInfo', '')
                    if sku_info and ':' in sku_info:
                        parts = sku_info.split(':', 1)
                        result['spec_name'] = parts[0].strip()
                        result['spec_value'] = parts[1].strip() if len(parts) > 1 else ''
                
                # 解析收货地址信息
                elif render_type == 'addressInfoVO':
                    result['receiver_name'] = comp_data.get('name', '')
                    result['receiver_phone'] = comp_data.get('phoneNumber', '')
                    result['receiver_address'] = comp_data.get('address', '')
                
                # 解析订单状态，检测小刀订单
                elif render_type == 'orderStatusVO':
                    status_nodes = comp_data.get('orderStatusNodeList', [])
                    for node in status_nodes:
                        node_title = node.get('title', '')
                        if node_title in ('已刀成', '待刀成'):
                            result['is_bargain'] = True
                            break
            
            logger.info(f"【{self.cookie_id}】订单 {order_id} 详情解析成功: item_id={result['item_id']}, buyer_id={result['buyer_id']}, 价格={result['amount']}, 规格={result['spec_name']}:{result['spec_value']}, 小刀={result['is_bargain']}")
            return result
            
        except Exception as e:
            logger.error(f"【{self.cookie_id}】订单 {order_id} 解析API响应失败: {e}")
            return None


class OrderStatusChecker:
    """订单状态检查服务
    
    功能：
    1. check_can_ship - 检查订单是否可以发货
    2. check_can_rate - 检查订单是否可以评价
    
    通过调用闲鱼API获取订单状态节点，分析是否满足发货/评价条件
    支持令牌过期自动刷新Cookie并重试
    """
    
    def __init__(self, cookies_str: str, account_id: str = None):
        """初始化订单状态检查服务
        
        Args:
            cookies_str: Cookie字符串
            account_id: 账号ID，用于令牌过期时更新数据库Cookie（可选）
        """
        # 清洗 cookies_str 中的换行符，防止 header injection
        self.cookies_str = (cookies_str or "").replace("\r", "").replace("\n", "")
        self.account_id = account_id
    
    async def check_can_ship(self, order_id: str) -> Dict:
        """检查订单是否可以发货
        
        判断逻辑：
        - 已付款 + 待发货状态 → 可以发货
        - 小刀订单：已付款 + (已刀成/待发货) → 可以发货
        
        Args:
            order_id: 订单号
            
        Returns:
            {
                'success': bool,  # 请求是否成功
                'can_ship': bool,  # 是否可以发货
                'reason': str,  # 原因说明
                'order_status': str  # 当前订单状态描述
            }
        """
        try:
            # 获取原始API响应
            raw_response = await self._fetch_raw_order_detail(order_id)
            if not raw_response:
                return {
                    'success': False,
                    'can_ship': False,
                    'reason': '无法获取订单状态信息',
                    'order_status': '未知'
                }
            
            # 解析订单状态节点
            status_nodes = self._extract_order_status_nodes(raw_response)
            
            # 如果状态节点为空，尝试从 orderStatusInfo 获取状态
            if not status_nodes:
                order_status_title = self._extract_order_status_title(raw_response)
                if order_status_title:
                    if '交易关闭' in order_status_title:
                        await self._update_order_status_to_cancelled(order_id)
                        return {
                            'success': True,
                            'can_ship': False,
                            'reason': '订单已关闭',
                            'order_status': order_status_title
                        }
                    elif '交易成功' in order_status_title:
                        return {
                            'success': True,
                            'can_ship': False,
                            'reason': '订单已交易成功',
                            'order_status': order_status_title
                        }
                
                return {
                    'success': False,
                    'can_ship': False,
                    'reason': '订单状态节点解析失败',
                    'order_status': '未知'
                }
            
            # 分析订单状态
            can_ship, reason, order_status = self._analyze_can_ship(status_nodes)
            
            return {
                'success': True,
                'can_ship': can_ship,
                'reason': reason,
                'order_status': order_status
            }
            
        except Exception as e:
            logger.error(f"检查订单 {order_id} 是否可发货失败: {e}")
            return {
                'success': False,
                'can_ship': False,
                'reason': f'检查失败: {str(e)}',
                'order_status': '未知'
            }
    
    async def check_can_rate(self, order_id: str) -> Dict:
        """检查订单是否可以评价
        
        判断逻辑：
        - 交易成功 + 待评价状态 → 可以评价
        
        Args:
            order_id: 订单号
            
        Returns:
            {
                'success': bool,  # 请求是否成功
                'can_rate': bool,  # 是否可以评价
                'reason': str,  # 原因说明
                'order_status': str  # 当前订单状态描述
            }
        """
        try:
            # 获取原始API响应
            raw_response = await self._fetch_raw_order_detail(order_id)
            if not raw_response:
                return {
                    'success': False,
                    'can_rate': False,
                    'reason': '无法获取订单状态信息',
                    'order_status': '未知'
                }
            
            # 解析订单状态节点
            status_nodes = self._extract_order_status_nodes(raw_response)
            
            # 如果状态节点为空，尝试从 orderStatusInfo 获取状态
            if not status_nodes:
                order_status_title = self._extract_order_status_title(raw_response)
                if order_status_title:
                    if '交易关闭' in order_status_title:
                        await self._update_order_status_to_cancelled(order_id)
                        return {
                            'success': True,
                            'can_rate': False,
                            'reason': '订单已关闭',
                            'order_status': order_status_title
                        }
                    elif '交易成功' in order_status_title:
                        return {
                            'success': True,
                            'can_rate': False,
                            'reason': '订单已交易成功，但无法确定是否可评价',
                            'order_status': order_status_title
                        }
                
                return {
                    'success': False,
                    'can_rate': False,
                    'reason': '订单状态节点解析失败',
                    'order_status': '未知'
                }
            
            # 分析订单状态
            can_rate, reason, order_status = self._analyze_can_rate(status_nodes)
            
            return {
                'success': True,
                'can_rate': can_rate,
                'reason': reason,
                'order_status': order_status
            }
            
        except Exception as e:
            logger.error(f"检查订单 {order_id} 是否可评价失败: {e}")
            return {
                'success': False,
                'can_rate': False,
                'reason': f'检查失败: {str(e)}',
                'order_status': '未知'
            }
    
    async def _fetch_raw_order_detail(self, order_id: str, is_retry: bool = False) -> Optional[Dict]:
        """获取订单详情的原始API响应
        
        支持令牌过期自动刷新Cookie并重试一次
        
        Args:
            order_id: 订单号
            is_retry: 是否为令牌过期后的重试请求
            
        Returns:
            原始API响应JSON，失败返回None
        """
        try:
            import json
            import time
            import aiohttp
            from common.utils.xianyu.xianyu_utils import trans_cookies, generate_sign
            from common.utils.account.cookie_refresh import (
                is_token_expired_error,
                apply_cookie_updates_to_account,
                extract_cookies_from_response,
                is_session_expired_error, trigger_password_login_async,
                mark_account_session_expired
            )
            
            cookies = trans_cookies(self.cookies_str)
            timestamp = str(int(time.time() * 1000))
            data_val = json.dumps({"tid": order_id}, separators=(',', ':'))
            
            token = cookies.get('_m_h5_tk', '').split('_')[0] if cookies.get('_m_h5_tk') else ''
            sign = generate_sign(timestamp, token, data_val)
            
            params = {
                'jsv': '2.7.2',
                'appKey': '34839810',
                't': timestamp,
                'sign': sign,
                'v': '1.0',
                'type': 'originaljson',
                'accountSite': 'xianyu',
                'dataType': 'json',
                'timeout': '20000',
                'api': 'mtop.idle.web.trade.order.detail',
                'sessionOption': 'AutoLoginOnly',
                'spm_cnt': 'a21ybx.order-detail.0.0',
            }
            
            headers = {
                'accept': 'application/json',
                'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8',
                'content-type': 'application/x-www-form-urlencoded',
                'origin': 'https://www.goofish.com',
                'referer': 'https://www.goofish.com/',
                'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/138.0.0.0 Safari/537.36',
                'cookie': self.cookies_str,
            }
            
            proxy_route = await get_account_proxy_route(self.account_id)
            proxy_connector = proxy_route.connector  # 只读取一次：socks 代理每次读取都会新建 connector
            async with aiohttp.ClientSession(
                connector=proxy_connector or get_goofish_connector(),
                connector_owner=proxy_connector is not None,
                cookie_jar=aiohttp.DummyCookieJar(),
            ) as session:
                async with session.post(
                    'https://h5api.m.goofish.com/h5/mtop.idle.web.trade.order.detail/1.0/',
                    params=params,
                    data={'data': data_val},
                    headers=headers,
                    proxy=proxy_route.request_proxy,
                    timeout=aiohttp.ClientTimeout(total=20)
                ) as response:
                    res_json = await response.json()
                    
                    ret_list = res_json.get('ret', [])
                    retry_tag = '[令牌过期重试] ' if is_retry else ''
                    
                    if not any('SUCCESS' in ret for ret in ret_list):
                        # 检测令牌过期，尝试刷新Cookie并重试
                        if not is_retry and is_token_expired_error(ret_list):
                            logger.warning(
                                f"账号 {self.account_id or '未知账号'} 订单 {order_id} 查询详情令牌过期，"
                                f"接口返回: ret={ret_list}，准备刷新Cookie后重试"
                            )
                            # 响应 Set-Cookie 中的新字段在行锁保护下合并写回数据库，并同步内存 Cookie 后重试
                            response_cookies = extract_cookies_from_response(response)
                            if response_cookies:
                                self.cookies_str, _cookie_saved = await apply_cookie_updates_to_account(
                                    self.account_id, self.cookies_str, response_cookies
                                )
                                return await self._fetch_raw_order_detail(order_id, is_retry=True)
                            else:
                                logger.warning(f"账号 {self.account_id or '未知账号'} 订单 {order_id} 查询详情令牌过期，但响应中没有Set-Cookie，无法重试")
                        
                        # 检测Session过期，标记账号冷却并触发后台异步密码登录（不阻塞、不重试）
                        if is_session_expired_error(ret_list):
                            logger.warning(
                                f"账号 {self.account_id or '未知账号'} 订单 {order_id} 查询详情Session过期，"
                                f"接口返回: ret={ret_list}，触发后台异步密码登录"
                            )
                            if self.account_id:
                                mark_account_session_expired(self.account_id)
                                trigger_password_login_async(self.account_id)
                        
                        logger.warning(
                            f"账号 {self.account_id or '未知账号'} {retry_tag}订单 {order_id} 查询详情API失败: "
                            f"ret={ret_list}, response={res_json}"
                        )
                        return None
                    
                    # 成功时也打印返回值摘要
                    logger.info(f"账号 {self.account_id or '未知账号'} {retry_tag}订单 {order_id} 查询详情API成功: ret={ret_list}")
                    return res_json
                    
        except Exception as e:
            logger.error(f"账号 {self.account_id or '未知账号'} 获取订单 {order_id} 原始详情失败: {e}")
            return None
    
    def _extract_order_status_nodes(self, raw_response: Dict) -> Optional[list]:
        """从原始API响应中提取订单状态节点列表
        
        Args:
            raw_response: 原始API响应
            
        Returns:
            订单状态节点列表
        """
        try:
            data = raw_response.get('data', {})
            components = data.get('components', [])
            
            for component in components:
                render_type = component.get('render', '')
                if render_type == 'orderStatusVO':
                    comp_data = component.get('data', {})
                    status_nodes = comp_data.get('orderStatusNodeList', [])
                    if status_nodes:
                        return status_nodes
                    else:
                        logger.debug(f"orderStatusNodeList 为空，将尝试从 orderStatusInfo.title 获取状态")
                        return None
            
            return None
            
        except Exception as e:
            logger.error(f"提取订单状态节点异常: {e}")
            return None
    
    def _extract_order_status_title(self, raw_response: Dict) -> Optional[str]:
        """从原始API响应中提取订单状态标题
        
        Args:
            raw_response: 原始API响应
            
        Returns:
            订单状态标题
        """
        try:
            data = raw_response.get('data', {})
            components = data.get('components', [])
            
            for component in components:
                render_type = component.get('render', '')
                if render_type == 'orderStatusVO':
                    comp_data = component.get('data', {})
                    order_status_info = comp_data.get('orderStatusInfo', {})
                    title = order_status_info.get('title', '')
                    if title:
                        logger.info(f"从 orderStatusInfo 提取到状态标题: {title}")
                        return title
            
            return None
            
        except Exception as e:
            logger.error(f"提取订单状态标题异常: {e}")
            return None
    
    async def _update_order_status_to_cancelled(self, order_id: str) -> None:
        """更新订单状态为已关闭
        
        Args:
            order_id: 订单号
        """
        try:
            from common.db.session import async_session_maker
            
            async with async_session_maker() as session:
                stmt = update(XYOrder).where(XYOrder.order_no == order_id).values(status="cancelled")
                await session.execute(stmt)
                await session.commit()
                logger.info(f"订单 {order_id} 状态已更新为 cancelled（交易关闭）")
        except Exception as e:
            logger.error(f"更新订单 {order_id} 状态失败: {e}")
    
    def _analyze_can_ship(self, status_nodes: list) -> tuple:
        """分析订单状态节点，判断是否可以发货
        
        可发货条件：
        1. 普通订单：已付款(completed=True) + 待发货(completed=False)
        2. 小刀订单：已付款(completed=True) + 已刀成/待发货(任意状态) + 待收货(completed=False)
        
        Args:
            status_nodes: 订单状态节点列表
            
        Returns:
            (can_ship: bool, reason: str, order_status: str)
        """
        # 构建状态映射
        status_map = {}
        for node in status_nodes:
            title = node.get('title', '')
            completed = node.get('completed', False)
            status_map[title] = completed
        
        # 获取当前订单状态描述
        current_status_parts = []
        for node in status_nodes:
            title = node.get('title', '')
            completed = node.get('completed', False)
            if completed:
                current_status_parts.append(title)
        order_status = ' → '.join(current_status_parts) if current_status_parts else '未知'
        
        # 检查是否已付款
        is_paid = status_map.get('已付款', False)
        if not is_paid:
            return False, '订单未付款', order_status
        
        # 检查是否已发货
        is_shipped = status_map.get('已发货', False)
        if is_shipped:
            return False, '订单已发货', order_status
        
        # 检查是否交易成功/已完成
        is_success = status_map.get('交易成功', False)
        if is_success:
            return False, '订单已交易成功', order_status
        
        # 检查是否待发货状态
        has_pending_ship = '待发货' in status_map
        has_pending_delivery = '待交货' in status_map  # 自提/无需邮寄订单：平台状态流用「待交货」而非「待发货」
        has_bargain_done = '已刀成' in status_map  # 小刀订单特有状态
        has_bargain_pending = '待刀成' in status_map  # 小刀订单等待刀成

        if has_bargain_pending and not status_map.get('待刀成', False):
            # 小刀订单还在等待刀成
            return False, '小刀订单等待刀成', order_status

        if has_pending_ship or has_pending_delivery or has_bargain_done:
            # 已付款且处于待发货状态
            return True, '订单已付款，可以发货', order_status
        
        return False, '订单状态不满足发货条件', order_status
    
    def _analyze_can_rate(self, status_nodes: list) -> tuple:
        """分析订单状态节点，判断是否可以评价
        
        可评价条件：
        - 交易成功(completed=True) + 待评价(completed=False)
        
        Args:
            status_nodes: 订单状态节点列表
            
        Returns:
            (can_rate: bool, reason: str, order_status: str)
        """
        # 构建状态映射
        status_map = {}
        for node in status_nodes:
            title = node.get('title', '')
            completed = node.get('completed', False)
            status_map[title] = completed
        
        # 获取当前订单状态描述
        current_status_parts = []
        for node in status_nodes:
            title = node.get('title', '')
            completed = node.get('completed', False)
            if completed:
                current_status_parts.append(title)
        order_status = ' → '.join(current_status_parts) if current_status_parts else '未知'
        
        # 检查是否交易成功
        is_success = status_map.get('交易成功', False)
        if not is_success:
            return False, '订单未交易成功', order_status
        
        # 检查是否已评价
        is_rated = status_map.get('已评价', False)
        if is_rated:
            return False, '订单已评价', order_status
        
        # 检查是否待评价状态
        has_pending_rate = '待评价' in status_map
        is_pending_rate_completed = status_map.get('待评价', False)
        
        if has_pending_rate and not is_pending_rate_completed:
            # 交易成功且处于待评价状态
            return True, '订单已交易成功，可以评价', order_status
        
        return False, '订单状态不满足评价条件', order_status


# 便捷函数
async def check_can_ship(order_id: str, cookie_string: str, account_id: str = None) -> Dict:
    """检查订单是否可以发货（便捷函数）
    
    Args:
        order_id: 订单号
        cookie_string: Cookie字符串
        account_id: 账号ID，用于令牌过期时更新数据库Cookie（可选）
        
    Returns:
        检查结果字典
    """
    checker = OrderStatusChecker(cookie_string, account_id)
    result = await checker.check_can_ship(order_id)
    # 将更新后的cookies字符串附加到结果中，方便调用方同步
    result['cookies_str'] = checker.cookies_str
    return result


async def check_can_rate(order_id: str, cookie_string: str, account_id: str = None) -> Dict:
    """检查订单是否可以评价（便捷函数）
    
    Args:
        order_id: 订单号
        cookie_string: Cookie字符串
        account_id: 账号ID，用于令牌过期时更新数据库Cookie（可选）
        
    Returns:
        检查结果字典
    """
    checker = OrderStatusChecker(cookie_string, account_id)
    result = await checker.check_can_rate(order_id)
    # 将更新后的cookies字符串附加到结果中，方便调用方同步
    result['cookies_str'] = checker.cookies_str
    return result
