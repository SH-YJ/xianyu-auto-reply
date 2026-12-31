"""
聊天记录导出服务（购买前消息 → Excel）。

功能：
1. 按商品聚合「咨询过该商品的会话」并导出指定时间段内、下单时间之前的聊天消息
2. 进度状态写入 Redis，供前端轮询；Excel 文件写入系统临时目录（不进静态目录，避免直链暴露）

风控防护（核心设计）：
- 复用 ImSessionManager 已连接的 IM 长连接（与真人网页翻聊天记录同通道），不新建连接
- get_messages 首页从「时间段结束点」开始拉，按截断时间提前停止，最小化翻页量
- 页间隔/会话间隔随机 sleep，模拟真人翻页节奏
- IM 流控（400600001）指数退避重试；命中滑块风控关键词立即中止任务
- 单会话/单任务页数硬上限，防止失控拉取
"""
from __future__ import annotations

import asyncio
import io
import json
import os
import random
import re
import uuid
from collections import defaultdict
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from pathlib import Path
from tempfile import gettempdir

from loguru import logger
from openpyxl import Workbook
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from common.db.redis_client import get_redis_client
from common.models import XYCatalogItem, XYAccount, XYOrder
from common.utils.excel_utils import write_excel_sheet
from .im_client import GoofishImClient
from .im_token import CAPTCHA_KEYWORDS

# ==================== 常量（风控防护参数） ====================

# 单个会话最多翻页数
MAX_PAGES_PER_CONVERSATION = 50
# 单个导出任务最多翻页总数
MAX_PAGES_PER_TASK = 300
# 每页拉取条数（与前端聊天记录分页一致）
PAGE_LIMIT = 20
# IM 流控重试上限
FLOW_CONTROL_MAX_RETRIES = 3
# 页间隔随机区间（秒）
PAGE_DELAY_RANGE = (0.8, 1.5)
# 会话间隔随机区间（秒）
CONVERSATION_DELAY_RANGE = (2.0, 3.5)
# 进度状态 Redis TTL（秒）
STATUS_TTL_SECONDS = 2 * 3600
# 临时文件保留时长（秒），创建新任务时惰性清理更旧的遗留文件
FILE_RETENTION_SECONDS = 2 * 3600
# 时间跨度上限（天）
MAX_RANGE_DAYS = 90
# 单用户同时运行的导出任务上限（不同账号可并行，防止无限放大 IM 流量）
MAX_RUNNING_TASKS_PER_USER = 2

# task_id 合法格式（uuid4().hex，用于下载路径拼接前的防御性校验）
_TASK_ID_PATTERN = re.compile(r"[0-9a-f]{32}")

_BEIJING_TZ = timezone(timedelta(hours=8))

_EXPORT_DIR_NAME = "xianyu_chat_exports"


class ChatExportError(Exception):
    """导出任务业务错误（message 可直接展示给用户）"""


# ==================== 时间与订单辅助 ====================


def beijing_naive_to_ms(value: datetime) -> int:
    """北京时间的 naive datetime → 毫秒时间戳（对齐项目 naive_beijing 惯例）"""
    return int(value.replace(tzinfo=_BEIJING_TZ).timestamp() * 1000)


def _to_ms(value) -> int:
    """秒/毫秒时间戳（含数字字符串）统一成毫秒，无法识别时返回 0"""
    try:
        number = float(value)
    except (TypeError, ValueError):
        return 0
    if number <= 0:
        return 0
    return int(number * 1000) if number < 1_000_000_000_000 else int(number)


def _ms_to_beijing_str(ms: int | None) -> str:
    """毫秒时间戳 → 北京时间字符串（Excel 展示用）"""
    if not ms:
        return ""
    return datetime.fromtimestamp(ms / 1000, _BEIJING_TZ).strftime("%Y-%m-%d %H:%M:%S")


# 平台代发的订单流转通知：整体包在方括号里（如 [我已付款，等待你发货]、
# [记得及时确认收货]、[你已发货]），is_system_message 的正则匹配不到带外层
# 方括号的变体，导出时按此兜底剔除
_BRACKET_SYSTEM_RE = re.compile(r"^\[([^[\]]{1,40})\]$")

# 方括号内文案含这些关键词即视为平台通知（订单流转/评价/收货提醒等）
_BRACKET_SYSTEM_KEYWORDS = (
    "付款", "发货", "收货", "拍下", "评价", "交货", "验收",
    "交易成功", "交易关闭", "退款", "等待", "确认",
)


def _is_bracket_system_notice(text: str) -> bool:
    """判断 "[xxx]" 形式的平台系统通知（导出场景不需要这些订单流转噪音）"""
    value = (text or "").strip()
    m = _BRACKET_SYSTEM_RE.match(value)
    if not m:
        return False
    inner = m.group(1)
    return any(keyword in inner for keyword in _BRACKET_SYSTEM_KEYWORDS)


def _dt_to_ms(value: datetime | None) -> int:
    """数据库 datetime 字段 → 毫秒时间戳

    naive 值显式按北京时间解释（xy_orders.placed_at 写入的是北京时间 naive，
    order_service 直接 strptime 平台返回的北京时间字符串），消除对进程本地时区
    （TZ 环境变量）的隐式依赖；aware 值转换到北京时区后取毫秒。
    """
    if value is None:
        return 0
    if getattr(value, "tzinfo", None):
        value = value.astimezone(_BEIJING_TZ).replace(tzinfo=None)
    return int(value.replace(tzinfo=_BEIJING_TZ).timestamp() * 1000)


def _export_dir() -> Path:
    directory = Path(gettempdir()) / _EXPORT_DIR_NAME
    # 0o700：仅当前用户可进入，避免同机其他用户读取/预置符号链接。
    # exist_ok=True 时 mkdir 不改已有目录权限，旧版本可能创建过 0755 目录，回填一次
    existed = directory.exists()
    directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    if existed:
        try:
            os.chmod(directory, 0o700)
        except OSError as e:
            logger.warning(f"回填导出目录权限失败: {e}")
    return directory


def _cleanup_stale_files() -> None:
    """清理超过保留时长的遗留导出文件（应用启动与每次创建任务时调用）"""
    try:
        now_ts = datetime.now().timestamp()
        for file_path in _export_dir().glob("*.xlsx"):
            if now_ts - file_path.stat().st_mtime > FILE_RETENTION_SECONDS:
                file_path.unlink()
    except OSError as e:
        logger.warning(f"清理导出临时文件失败: {e}")


@dataclass
class _OrderInfo:
    """某买家/会话在该商品下的最早一单信息（购买前截断依据）"""

    placed_ms: int = 0
    order_no: str = ""
    buyer_id: str = ""
    chat_id: str = ""


@dataclass
class _ExportContext:
    """导出任务的启动前准备数据"""

    cutoff_map: dict[str, int] = field(default_factory=dict)
    order_map: dict[str, _OrderInfo] = field(default_factory=dict)
    order_chat_ids: set[str] = field(default_factory=set)


# ==================== 导出服务 ====================


class ChatExportService:
    """聊天记录导出服务（进程内单例，任务用 asyncio.create_task 驱动）"""

    def __init__(self):
        # account_id -> task_id：同账号同时只允许一个导出任务
        self._running_tasks: dict[str, str] = {}
        # task_id -> asyncio.Task：持强引用防 GC
        self._tasks: dict[str, asyncio.Task] = {}
        # owner_id -> set[task_id]：用户级并发上限统计
        self._owner_running: dict[int, set[str]] = defaultdict(set)
        # account_id -> asyncio.Lock：串行化同账号的"检查+注册"，消除 await 空隙竞态
        self._account_locks: dict[str, asyncio.Lock] = defaultdict(asyncio.Lock)

    # -------------------- 对外接口 --------------------

    async def start_export(
        self,
        db: AsyncSession,
        account_id: str,
        owner_id: int,
        item_id: str,
        start_dt: datetime,
        end_dt: datetime,
    ) -> str:
        """校验参数并启动导出任务，返回任务ID

        Args:
            db: 数据库会话（仅用于启动前的查询，任务体自建会话）
            account_id: 账号标识
            owner_id: 所属用户ID（越权校验后的归属者）
            item_id: 商品ID
            start_dt / end_dt: 北京时间 naive datetime（含边界）
        """
        # 同账号串行化"互斥检查 + 注册"（中间含多个 await 点，无锁可并发启动双任务）
        async with self._account_locks[account_id]:
            if account_id in self._running_tasks:
                running_task_id = self._running_tasks[account_id]
                task = self._tasks.get(running_task_id)
                if task and not task.done():
                    raise ChatExportError("该账号已有导出任务正在进行，请等待完成后再试")
                self._running_tasks.pop(account_id, None)

            # 用户级并发上限：防止同一用户在多个账号上并行启动任务放大 IM 流量
            owner_running = {tid for tid in self._owner_running.get(owner_id, set())
                             if self._tasks.get(tid) and not self._tasks[tid].done()}
            self._owner_running[owner_id] = owner_running
            if len(owner_running) >= MAX_RUNNING_TASKS_PER_USER:
                raise ChatExportError(
                    f"您已有 {len(owner_running)} 个导出任务在进行（上限 {MAX_RUNNING_TASKS_PER_USER}），请等待完成"
                )

            # ---- 锁内完成全部参数校验与任务注册，避免检查-注册间的竞态 ----
            if end_dt <= start_dt:
                raise ChatExportError("结束时间必须晚于开始时间")
            if (end_dt - start_dt) > timedelta(days=MAX_RANGE_DAYS):
                raise ChatExportError(f"时间跨度不能超过 {MAX_RANGE_DAYS} 天")

            # 商品校验：取标题用于 Excel 展示
            account = (await db.execute(
                select(XYAccount).where(XYAccount.account_id == account_id)
            )).scalar_one_or_none()
            if not account:
                raise ChatExportError("账号不存在或无权操作")
            item = (await db.execute(
                select(XYCatalogItem).where(
                    XYCatalogItem.account_pk == account.id,
                    XYCatalogItem.item_id == item_id,
                )
            )).scalar_one_or_none()
            item_title = item.title if item else item_id

            start_ms = beijing_naive_to_ms(start_dt)
            end_ms = beijing_naive_to_ms(end_dt)

            context = await self._load_order_context(db, account_id, owner_id, item_id)

            task_id = uuid.uuid4().hex
            status_key = self._status_key(account_id, task_id)
            await self._write_status(status_key, {
                "taskId": task_id,
                "status": "running",
                "phase": "准备中",
                "conversationsTotal": 0,
                "conversationsDone": 0,
                "messagesCollected": 0,
                "pagesFetched": 0,
                "message": "",
                "fileName": "",
            })

            # 惰性清理遗留临时文件
            _cleanup_stale_files()

            task = asyncio.create_task(
                self._run_export(
                    account_id=account_id,
                    item_id=item_id,
                    item_title=item_title,
                    start_ms=start_ms,
                    end_ms=end_ms,
                    context=context,
                    task_id=task_id,
                    status_key=status_key,
                )
            )
            self._tasks[task_id] = task
            self._running_tasks[account_id] = task_id
            self._owner_running[owner_id].add(task_id)

        def _release(_t: asyncio.Task):
            self._tasks.pop(task_id, None)
            if self._running_tasks.get(account_id) == task_id:
                self._running_tasks.pop(account_id, None)
            self._owner_running[owner_id].discard(task_id)

        task.add_done_callback(_release)
        return task_id

    async def get_status(self, account_id: str, task_id: str) -> dict | None:
        """读取任务进度（Redis）"""
        return await self._read_status(self._status_key(account_id, task_id))

    async def get_download_path(self, account_id: str, task_id: str) -> tuple[Path, str] | None:
        """返回可下载的文件路径与文件名；任务不存在/未完成/文件缺失时返回 None"""
        # task_id 由内部 uuid4().hex 生成，提前拒绝非 32 位十六进制输入，
        # 杜绝任何形式的路径拼接风险（防御纵深）
        if not _TASK_ID_PATTERN.fullmatch(task_id or ""):
            return None
        status = await self._read_status(self._status_key(account_id, task_id))
        if not status or status.get("status") != "completed":
            return None
        file_name = str(status.get("fileName") or "")
        # 文件名是展示用途的下载名，禁止路径穿越成分；实际读取路径固定按 task_id 构造
        if not file_name or "/" in file_name or "\\" in file_name or ".." in file_name:
            return None
        file_path = _export_dir() / f"{task_id}.xlsx"
        if not file_path.is_file():
            return None
        return file_path, file_name

    # -------------------- 订单上下文 --------------------

    async def _load_order_context(
        self, db: AsyncSession, account_id: str, owner_id: int, item_id: str
    ) -> _ExportContext:
        """查询该商品的全部已售订单，构建购买前截断上下文

        - cutoff_map: "chat:{cid}" / "buyer:{bid}" → 最早下单时间(ms)，用于拉取时提前截断
        - order_map: 同 key → 最早一单信息（订单号/下单时间），写入 Excel
        - order_chat_ids: 有订单的会话ID集合，直接并入发现结果（零 IM 成本）
        """
        rows = (await db.execute(
            select(XYOrder.chat_id, XYOrder.buyer_id, XYOrder.order_no,
                   XYOrder.placed_at, XYOrder.created_at)
            .where(
                XYOrder.owner_id == owner_id,
                XYOrder.account_id == account_id,
                XYOrder.item_id == item_id,
                XYOrder.order_role == "sold",
            )
        )).all()

        context = _ExportContext()
        for chat_id, buyer_id, order_no, placed_at, created_at in rows:
            ms = _dt_to_ms(placed_at or created_at)
            if not ms:
                continue
            info = _OrderInfo(placed_ms=ms, order_no=order_no or "", buyer_id=buyer_id or "",
                              chat_id=chat_id or "")
            for key in (f"chat:{chat_id}" if chat_id else None,
                        f"buyer:{buyer_id}" if buyer_id else None):
                if not key:
                    continue
                # 同一会话/买家多单时取最早下单时间（购买前 = 最早一单之前）
                existing = context.cutoff_map.get(key)
                if existing is None or ms < existing:
                    context.cutoff_map[key] = ms
                    context.order_map[key] = info
            if chat_id:
                context.order_chat_ids.add(chat_id)
        return context

    # -------------------- 任务体 --------------------

    async def _run_export(
        self,
        *,
        account_id: str,
        item_id: str,
        item_title: str,
        start_ms: int,
        end_ms: int,
        context: _ExportContext,
        task_id: str,
        status_key: str,
    ) -> None:
        """导出任务主体：发现会话 → 逐会话拉取 → 生成Excel"""
        from app.modules.chat.services.chat_new import get_im_session_manager

        try:
            manager = get_im_session_manager()
            client = manager.clients.get(account_id)
            if not client or not client.is_connected:
                raise ChatExportError("账号未连接在线聊天，请先在聊天界面连接账号")

            await self._update_status(status_key, phase="正在发现相关会话")
            conversations, coverage_note = await self._discover_conversations(
                client, item_id, start_ms, context
            )

            await self._update_status(
                status_key,
                conversationsTotal=len(conversations),
                phase=f"拉取聊天记录（共 {len(conversations)} 个会话）",
            )
            logger.info(
                f"【{account_id}】导出任务 {task_id}: 商品 {item_id} 发现 "
                f"{len(conversations)} 个会话，开始逐会话拉取"
            )

            all_rows: list[dict] = []
            summary_rows: list[dict] = []
            pages_fetched = 0

            for index, conv in enumerate(conversations):
                # 每个会话之间随机间隔，降低请求频率
                if index > 0:
                    await asyncio.sleep(random.uniform(*CONVERSATION_DELAY_RANGE))
                result = await self._fetch_conversation_messages(
                    client, conv, start_ms, end_ms, context
                )
                all_rows.extend(result["rows"])
                summary_rows.append(result["summary"])
                pages_fetched += result["pages"]
                await self._update_status(
                    status_key,
                    conversationsDone=index + 1,
                    messagesCollected=len(all_rows),
                    pagesFetched=pages_fetched,
                )
                # 任务总页数硬上限：超出后停止拉取，Excel 中标注截断
                if pages_fetched >= MAX_PAGES_PER_TASK:
                    logger.warning(
                        f"【{account_id}】导出任务 {task_id} 达到任务级页数上限 "
                        f"{MAX_PAGES_PER_TASK}，剩余会话标记截断"
                    )
                    for conv in conversations[index + 1:]:
                        summary_rows.append(self._empty_summary(conv, "已达任务页数上限，未拉取"))
                    break

            await self._update_status(status_key, phase="正在生成Excel文件")
            file_name = self._write_excel(
                task_id, item_title, start_ms, end_ms, all_rows, summary_rows, context,
                coverage_note=coverage_note,
            )
            await self._update_status(
                status_key,
                status="completed",
                phase="导出完成",
                message="",
                fileName=file_name,
            )
            logger.info(
                f"【{account_id}】导出任务 {task_id} 完成: "
                f"{len(all_rows)} 条消息，{len(conversations)} 个会话，{pages_fetched} 页"
            )

        except ChatExportError as e:
            logger.warning(f"【{account_id}】导出任务 {task_id} 业务中止: {e}")
            await self._update_status(status_key, status="failed", message=str(e))
        except asyncio.CancelledError:
            await self._update_status(status_key, status="failed", message="任务已取消")
            raise
        except Exception as e:
            # 详情仅入日志：原始异常可能含路径/驱动报错细节，不回显给前端
            logger.exception(f"【{account_id}】导出任务 {task_id} 异常: {e}")
            await self._update_status(
                status_key, status="failed",
                message="导出失败，请稍后重试；如持续失败请联系管理员查看服务日志",
            )

    # -------------------- 会话发现 --------------------

    @staticmethod
    def _conversation_cutoff(
        context: _ExportContext, cid: str, buyer_id: str
    ) -> int | None:
        """会话的购买前截断时间：chat 与 buyer 两 key 截断时间的最小值

        同一买家在该商品下有多单时，"购买前"以最早一单为准；chat/buyer 两路
        key 都存在时取更早的，保证发现阶段与拉取阶段的判定一致。
        无任何订单记录时返回 None（不截断）。
        """
        cutoffs = [v for key in (f"chat:{cid}", f"buyer:{buyer_id}" if buyer_id else None)
                   if key and (v := context.cutoff_map.get(key)) is not None]
        return min(cutoffs) if cutoffs else None

    @staticmethod
    def _order_info_for(
        context: _ExportContext, cid: str, buyer_id: str
    ) -> _OrderInfo | None:
        """展示用订单信息：与截断判定同一 min 规则，取最早下单的那一单

        chat/buyer 两 key 都有订单时返回 placed_ms 更早的条目，与
        "购买前 = 最早一单之前"的截断语义一致（仅 chat 优先的旧取法会
        展示较晚订单）。无任何订单记录时返回 None。
        """
        infos = [info for key in (f"chat:{cid}", f"buyer:{buyer_id}" if buyer_id else None)
                 if key and (info := context.order_map.get(key)) is not None]
        return min(infos, key=lambda info: info.placed_ms) if infos else None

    async def _discover_conversations(
        self,
        client: GoofishImClient,
        item_id: str,
        start_ms: int,
        context: _ExportContext,
    ) -> tuple[list[dict], str]:
        """发现咨询指定商品的会话：订单表 chat_id 直接并入 ∪ IM会话列表过滤补充

        IM 会话列表按最后消息时间倒序分页，最后消息时间早于 start_ms 的会话
        不可能有目标时间段内的消息，停止翻页。

        买家最早下单时间（chat/buyer 两 key 取 min）不晚于 start_ms 的会话，
        窗口内只可能有购买后消息，在发现阶段直接排除，不进入逐会话拉取队列。

        Returns:
            (会话列表, 覆盖提示)：会话较多命中翻页上限时提示可能未全覆盖。
        """
        from app.modules.chat.routers.chat_new.conversations import _parse_conversation

        found: dict[str, dict] = {}

        # 1) 订单表中的会话（零 IM 成本）：买家信息可从订单上下文取到
        for chat_id in context.order_chat_ids:
            info = context.order_map.get(f"chat:{chat_id}")
            buyer_id = info.buyer_id if info else ""
            # 窗口起点不早于最早下单时间：窗口内只可能有购买后消息，不纳入
            cutoff = self._conversation_cutoff(context, chat_id, buyer_id)
            if cutoff is not None and cutoff <= start_ms:
                continue
            found[chat_id] = {
                "cid": chat_id,
                "otherUserId": buyer_id,
                "otherUserName": "",
                "hasOrder": True,
            }

        # 2) IM 会话列表分页过滤 itemId（补充「咨询未下单」的会话 + 买家昵称）
        cursor: int | None = None
        im_pages = 0
        while im_pages < 10:  # 会话列表最多翻 10 页，防失控
            body = await self._call_im_with_backoff(
                lambda: client.get_conversations(start_timestamp=cursor, limit=20),
                "会话列表",
            )
            if not isinstance(body, dict):
                break
            user_convs = body.get("userConvs", []) or []
            page_modify_times: list[int] = []
            for item in user_convs:
                conv = item.get("singleChatUserConversation", item) if isinstance(item, dict) else item
                info = _parse_conversation(conv, client.myid)
                if not info:
                    continue
                # 会话列表按 modifyTime 倒序分页；收集本页时间用于整页提前停止判断
                if info.get("modifyTime"):
                    page_modify_times.append(info["modifyTime"])
                # 只保留咨询目标商品的会话；无商品ID的会话无法归属，跳过
                if info.get("itemId") != item_id:
                    continue
                # 最后消息时间早于时间段起点 → 此会话在时间段内无消息，跳过
                if info.get("lastMessageTime", 0) and info["lastMessageTime"] < start_ms:
                    continue
                cid = info["cid"]
                other_user_id = info.get("otherUserId") or ""
                # 窗口起点不早于最早下单时间：窗口内只可能有购买后消息，
                # 拉取阶段也会被剔除，直接不纳入。订单路径只按 chat key
                # 保留的会话（订单行缺买家ID），此处以 IM 解析出的会话对方
                # 身份重判：命中则从 found 中对称剔除，避免 fetch 阶段按
                # chat key 截断漏掉该买家的购买后消息过滤
                cutoff = self._conversation_cutoff(context, cid, other_user_id)
                if cutoff is not None and cutoff <= start_ms:
                    found.pop(cid, None)
                    continue
                existing = found.get(cid)
                if existing:
                    # 订单会话：用 IM 数据补全买家ID/昵称
                    existing["otherUserId"] = existing["otherUserId"] or other_user_id
                    existing["otherUserName"] = info.get("otherUserName") or ""
                else:
                    found[cid] = {
                        "cid": cid,
                        "otherUserId": other_user_id,
                        "otherUserName": info.get("otherUserName") or "",
                        "hasOrder": False,
                    }
            if not body.get("hasMore"):
                break
            next_cursor = body.get("nextCursor")
            if not next_cursor:
                break
            # 整页会话的 modifyTime 都早于时间段起点：后续页只会更旧，
            # 不可能有窗口内消息，安全停止（modifyTime 是平台分页键）
            if page_modify_times and max(page_modify_times) < start_ms:
                break
            cursor = int(next_cursor)
            im_pages += 1
            await asyncio.sleep(random.uniform(*PAGE_DELAY_RANGE))

        # 命中翻页上限且平台仍有更多会话：可能漏掉更旧的目标会话，给出可见提示
        coverage_note = ""
        if im_pages >= 10 and isinstance(body, dict) and body.get("hasMore"):
            coverage_note = (
                f"该商品相关会话较多，仅覆盖最近 {10 * 20} 条会话范围内的"
                f"{len(found)} 个；更早的会话未包含"
            )
            logger.warning(f"导出任务会话发现达到翻页上限: {coverage_note}")

        return list(found.values()), coverage_note

    # -------------------- 单会话消息拉取 --------------------

    async def _fetch_conversation_messages(
        self,
        client: GoofishImClient,
        conv: dict,
        start_ms: int,
        end_ms: int,
        context: _ExportContext,
    ) -> dict:
        """拉取单个会话在时间窗内、截断时间之前的消息

        Returns:
            {"rows": [...], "summary": {...}, "pages": int}
        """
        from app.modules.chat.routers.chat_new.conversations import _parse_message

        cid = conv["cid"]
        buyer_id = conv.get("otherUserId") or ""
        # 截断时间：chat/buyer 两 key 取最早下单时间（与发现阶段预过滤同一判定；
        # 无订单则不截断）。同一买家多单时取最早一单，避免截断点取到较晚订单
        cutoff = self._conversation_cutoff(context, cid, buyer_id)
        # 展示用订单：与截断同一 min 规则（最早下单的那一单）
        order_info = self._order_info_for(context, cid, buyer_id)
        # 下单时间早于窗口起点：窗口内全是购买后的消息，无需发起任何 IM 请求
        if cutoff and cutoff <= start_ms:
            summary = {
                "cid": cid,
                "buyerId": buyer_id,
                "buyerName": conv.get("otherUserName") or "",
                "messageCount": 0,
                "firstTime": "",
                "lastTime": "",
                "hasOrder": order_info is not None,
                "orderNo": order_info.order_no if order_info else "",
                "placedAt": _ms_to_beijing_str(order_info.placed_ms) if order_info else "",
                "note": "",
            }
            return {"rows": [], "summary": summary, "pages": 0}

        rows: list[dict] = []
        cursor: int | None = end_ms  # 首页从时间段结束点开始往回拉
        pages = 0
        reached_window_start = False
        rate_limited = False  # 流控重试耗尽：拉取中断，数据可能不完整
        body: dict = {}

        while pages < MAX_PAGES_PER_CONVERSATION:
            body = await self._call_im_with_backoff(
                lambda: client.get_messages(cid=cid, start_timestamp=cursor, limit=PAGE_LIMIT),
                f"会话 {cid} 消息",
            )
            # 流控耗尽返回错误体（无 userMessageModels/hasMore）：本会话拉取中断
            if isinstance(body, dict) and body.get("code") == "400600001":
                rate_limited = True
                break
            pages += 1
            models = body.get("userMessageModels", []) or [] if isinstance(body, dict) else []
            # IM 返回倒序（新→旧），取本页最旧消息时间用于提前停止判断
            oldest_ms = 0
            for model in models:
                message = model.get("message", {}) if isinstance(model, dict) else {}
                msg_time = _to_ms(message.get("createAt", 0) or message.get("time", 0))
                if msg_time and (not oldest_ms or msg_time < oldest_ms):
                    oldest_ms = msg_time

            for model in models:
                info = _parse_message(model, client.myid)
                if not info:
                    continue
                # 导出只保留买家的真实对话：卖家回复与平台系统通知剔除
                if info.get("isSelf"):
                    continue  # 卖家（当前账号）发出的消息
                msg_text = str(info.get("text") or "")
                # type=system 已由 _parse_message 用 is_system_message 标记；
                # 整体包方括号的订单通知（[我已付款，等待你发货] 等）匹配不到
                # 该正则，用 _is_bracket_system_notice 兜底
                if info.get("type") == "system" or _is_bracket_system_notice(msg_text):
                    continue
                # _parse_message 返回原始 createAt（可能是秒级），统一归一化为毫秒
                # （值已是毫秒时 _to_ms 为恒等变换，两种单位下均正确）
                msg_time = _to_ms(info.get("time", 0))
                if not msg_time or msg_time < start_ms or msg_time > end_ms:
                    continue
                if cutoff and msg_time >= cutoff:
                    continue  # 购买后的消息，跳过
                rows.append({
                    "buyerId": buyer_id,
                    "buyerName": conv.get("otherUserName") or info.get("senderName") or "",
                    "cid": cid,
                    "senderName": info.get("senderName") or "",
                    "isSelf": bool(info.get("isSelf")),
                    "type": info.get("type") or "text",
                    "text": info.get("text") or "",
                    "images": info.get("images") or [],
                    "time": msg_time,
                })

            if not isinstance(body, dict) or not body.get("hasMore"):
                break
            next_cursor = body.get("nextCursor")
            if not next_cursor:
                break
            # 提前停止：本页最旧消息已早于窗口起点，无需继续翻页。
            # 翻页从 end_ms 往回进行，导出目标是 [start_ms, 截断点) 的购买前
            # 消息，唯一的正确早停条件是"已越过窗口起点"；购买边界（cutoff）
            # 不能作为早停条件——[start_ms, cutoff) 恰是全部目标数据，cutoff
            # 的职责仅限行级过滤（msg_time >= cutoff 剔除）与零请求跳过
            if oldest_ms and oldest_ms <= start_ms:
                reached_window_start = True
                break
            cursor = int(next_cursor)
            await asyncio.sleep(random.uniform(*PAGE_DELAY_RANGE))

        truncated = (
            pages >= MAX_PAGES_PER_CONVERSATION
            and not reached_window_start
            and not rate_limited
            and isinstance(body, dict)
            and bool(body.get("hasMore"))
        )

        # 拉取不完整的可见标注：截断 / 限流中断，避免误导用户以为"无记录"
        note = ""
        if rate_limited:
            note = "该会话拉取时被平台限流，记录可能不完整"
        elif truncated:
            note = f"已达单会话页数上限 {MAX_PAGES_PER_CONVERSATION}，可能未覆盖全部记录"

        summary = {
            "cid": cid,
            "buyerId": buyer_id,
            "buyerName": conv.get("otherUserName") or "",
            "messageCount": len(rows),
            "firstTime": _ms_to_beijing_str(min((r["time"] for r in rows), default=0)),
            "lastTime": _ms_to_beijing_str(max((r["time"] for r in rows), default=0)),
            "hasOrder": order_info is not None,
            "orderNo": order_info.order_no if order_info else "",
            "placedAt": _ms_to_beijing_str(order_info.placed_ms) if order_info else "",
            "note": note,
        }
        return {"rows": rows, "summary": summary, "pages": pages}

    def _empty_summary(self, conv: dict, note: str) -> dict:
        return {
            "cid": conv.get("cid") or "",
            "buyerId": conv.get("otherUserId") or "",
            "buyerName": conv.get("otherUserName") or "",
            "messageCount": 0,
            "firstTime": "",
            "lastTime": "",
            "hasOrder": conv.get("hasOrder", False),
            "orderNo": "",
            "placedAt": "",
            "note": note,
        }

    # -------------------- IM 调用（流控退避 + 风控中止） --------------------

    @staticmethod
    def _looks_like_risk_control(body: dict) -> bool:
        """判定 IM 响应是否为滑块风控拦截

        只扫描协议级字段（code/reason/developerMessage/msg/moreInfo），
        不扫 userMessageModels：聊天正文里出现"请稍后重试"等通用文案
        （买家消息、平台系统通知）不应被误判为风控而中止整个导出。
        """
        protocol_text = json.dumps({
            key: body.get(key)
            for key in ("code", "reason", "developerMessage", "msg", "moreInfo", "punishUrl")
            if body.get(key)
        }, ensure_ascii=False)
        return any(keyword in protocol_text for keyword in CAPTCHA_KEYWORDS)

    async def _call_im_with_backoff(self, call, label: str) -> dict:
        """调用 IM 接口：400600001 流控指数退避重试；滑块风控关键词立即中止"""
        last_body: dict = {}
        for attempt in range(FLOW_CONTROL_MAX_RETRIES):
            body = await call()
            if not isinstance(body, dict):
                return {}
            # 流控错误：指数退避重试
            if body.get("code") == "400600001":
                wait_sec = (attempt + 1) * 2
                logger.warning(f"导出拉取{label}被流控，{wait_sec}秒后重试"
                               f"（{attempt + 1}/{FLOW_CONTROL_MAX_RETRIES}）")
                await asyncio.sleep(wait_sec)
                last_body = body
                continue
            # 滑块/风控：立即中止，避免重试轰炸加重风控
            if self._looks_like_risk_control(body):
                raise ChatExportError("触发闲鱼风控验证，导出已中止。请稍后在浏览器完成验证后重试")
            return body
        # 流控重试耗尽，返回最后一次错误体（code=400600001），由调用方标注限流
        logger.warning(f"导出拉取{label}流控重试耗尽")
        return last_body

    # -------------------- Excel 生成 --------------------

    def _write_excel(
        self,
        task_id: str,
        item_title: str,
        start_ms: int,
        end_ms: int,
        all_rows: list[dict],
        summary_rows: list[dict],
        context: _ExportContext,
        coverage_note: str = "",
    ) -> str:
        """生成 Excel 并原子写入临时目录，返回下载文件名"""
        wb = Workbook()
        wb.remove(wb.active)  # 移除默认 sheet

        msg_rows = []
        for r in all_rows:
            content = r["text"]
            if r["type"] == "image":
                urls = "；".join(r["images"]) if r["images"] else ""
                content = f"[图片] {urls}" if urls else "[图片]"
            elif r["type"] not in ("text", "system"):
                content = f"[{r['type']}] {content}" if content else f"[{r['type']}]"
            # 该会话/买家对应的订单信息（购买前截断的那一单，min 规则）
            order = self._order_info_for(context, r["cid"], r["buyerId"])
            msg_rows.append([
                r["buyerName"],
                r["buyerId"],
                r["cid"],
                item_title,
                _ms_to_beijing_str(r["time"]),
                "我" if r["isSelf"] else (r["senderName"] or "买家"),
                r["type"],
                content,
                order.order_no if order else "",
                _ms_to_beijing_str(order.placed_ms) if order else "",
            ])

        write_excel_sheet(
            wb,
            "购买前消息",
            ["买家昵称", "买家ID", "会话ID", "商品标题", "消息时间", "发送者", "消息类型",
             "内容", "订单号", "下单时间"],
            msg_rows,
        )

        sum_rows = [
            [
                s["buyerName"],
                s["buyerId"],
                s["messageCount"],
                s["firstTime"],
                s["lastTime"],
                s["hasOrder"],
                s["orderNo"],
                s["placedAt"],
                s["note"] or ("该时间段无购买前记录" if s["messageCount"] == 0 else ""),
            ]
            for s in summary_rows
        ]
        # 会话较多命中发现上限时，在汇总表尾追加整体覆盖提示
        if coverage_note:
            sum_rows.append([coverage_note] + [""] * 8)

        write_excel_sheet(
            wb,
            "会话汇总",
            ["买家昵称", "买家ID", "消息条数", "最早消息时间", "最晚消息时间",
             "是否有订单", "订单号", "下单时间", "备注"],
            sum_rows,
        )

        buf = io.BytesIO()
        wb.save(buf)
        wb.close()

        # 原子写入：先写临时文件再替换（参考 qrcode_files.py 模式）
        final_path = _export_dir() / f"{task_id}.xlsx"
        tmp_path = final_path.with_suffix(".tmp")
        try:
            tmp_path.write_bytes(buf.getvalue())
            # 0o600：仅当前用户可读写（聊天内容属买家个人数据，限制同机其他用户读取）
            os.chmod(tmp_path, 0o600)
            tmp_path.replace(final_path)
        finally:
            if tmp_path.exists():
                tmp_path.unlink()

        # 下载文件名带商品标题与时间段，便于归档（冒号是 Windows 文件非法字符，替换掉）
        range_text = (
            f"{_ms_to_beijing_str(start_ms).replace(':', '时', 1)}至"
            f"{_ms_to_beijing_str(end_ms).replace(':', '时', 1)}"
        )
        safe_title = item_title.replace("/", "_").replace("\\", "_")[:50]
        return f"购买前聊天记录_{safe_title}_{range_text}.xlsx"

    # -------------------- Redis 状态 --------------------

    @staticmethod
    def _status_key(account_id: str, task_id: str) -> str:
        return f"chat_export:{account_id}:{task_id}"

    @staticmethod
    async def _write_status(key: str, data: dict) -> None:
        try:
            redis = await get_redis_client()
            await redis.set(key, json.dumps(data, ensure_ascii=False), ex=STATUS_TTL_SECONDS)
        except Exception as e:
            logger.warning(f"写导出进度失败: {e}")

    @classmethod
    async def _update_status(cls, key: str, **fields) -> None:
        """在现有状态上合并字段（任务串行无并发问题）"""
        current = await cls._read_status(key) or {}
        current.update(fields)
        await cls._write_status(key, current)

    @staticmethod
    async def _read_status(key: str) -> dict | None:
        try:
            redis = await get_redis_client()
            raw = await redis.get(key)
            if not raw:
                return None
            parsed = json.loads(raw)
            return parsed if isinstance(parsed, dict) else None
        except Exception as e:
            logger.warning(f"读导出进度失败: {e}")
            return None


# ==================== 模块级访问 ====================

_service: ChatExportService | None = None


def get_chat_export_service() -> ChatExportService:
    """获取导出服务单例"""
    global _service
    if _service is None:
        _service = ChatExportService()
    return _service
