# -*- coding: utf-8 -*-
"""P1-10 一次性转换脚本：scheduler_service.py 27 个任务循环收敛 + 租约 + 看门狗。

每个动作都带校验，任何一步不符合预期立即 abort，不写文件。
"""
import re
import sys
import pathlib

TARGET = pathlib.Path(r"D:\Codes\xianyu-auto-reply-main\scheduler\app\services\scheduler_service.py")
src = TARGET.read_text(encoding="utf-8")
orig = src

# ──────────────────────────── 工具 ────────────────────────────
def find_func_block(text, name):
    """返回 (start, end)：函数体从 '    async def name' 行首到下一个同级 def/注释前。"""
    m = re.search(r"\n    async def " + name + r"\(self\) -> None:\n", text)
    if not m:
        return None
    start = m.start() + 1  # 含函数首行（去掉前面的换行）
    rest = text[m.end():]
    nxt = re.search(r"\n    (async def |def |@|#[ =])", rest)
    end = m.end() + (nxt.start() if nxt else len(rest))
    return start, end

# ──────────────────────────── 1. 解析 start() 建立 handle 映射 ────────────────────────────
handle_map = {}  # loop_name -> handle_attr
for m in re.finditer(r"self\.(_\w+_task_handle) = asyncio\.create_task\(self\.(_run_\w+_loop)\(\)\)", src):
    handle_map[m.group(2)] = m.group(1)
assert len(handle_map) == 27, f"start() 中应为 27 个 create_task，实际 {len(handle_map)}"
print(f"[1] start() 27 个 create_task 解析 OK")

# ──────────────────────────── 2. 解析 25 个标准循环的元数据 ────────────────────────────
STANDARD_LOOPS = [
    "_run_redelivery_loop", "_run_rate_loop", "_run_polish_loop", "_run_day_switch_loop",
    "_run_cleanup_browser_data_loop", "_run_cleanup_unconfigured_browser_data_loop",
    "_run_fetch_orders_loop", "_run_fetch_pending_orders_loop", "_run_fetch_refund_orders_loop",
    "_run_fetch_items_loop", "_run_login_renew_loop", "_run_token_renewal_loop",
    "_run_cookies_refresh_loop", "_run_api_cookie_renew_loop", "_run_close_notice_loop",
    "_run_red_flower_loop", "_run_db_backup_loop", "_run_delivery_timeout_loop",
    "_run_listing_monitor_loop", "_run_seller_fill_loop", "_run_dm_send_loop",
    "_run_auto_order_loop", "_run_image_cleanup_loop", "_run_scheduled_publish_loop",
    "_run_remind_confirm_loop",
]
SPECIAL_LOOPS = ["_run_auto_relist_loop", "_run_item_auto_relist_loop"]

meta = {}  # loop_name -> dict(code, execute_attr, default_interval, label, handle_attr)
for name in STANDARD_LOOPS:
    blk = find_func_block(src, name)
    assert blk, f"{name} 未找到"
    body = src[blk[0]:blk[1]]
    m_reload = re.search(r"reload_task_config\((TASK_CODE_\w+)\)", body)
    m_cached = re.search(r"get_cached_config\((TASK_CODE_\w+)\)", body)
    assert m_reload and m_cached and m_reload.group(1) == m_cached.group(1), f"{name} 任务码不一致"
    code = m_reload.group(1)
    m_exec = re.findall(r"self\.(_\w+_task)\.execute\(\)", body)
    assert len(m_exec) == 1, f"{name} execute 调用数异常: {m_exec}"
    # 兜底配置有两种书写格式（if not config / or {...}），宽松提取首个 fallback 字典
    m_int = re.search(r'"interval_seconds": ([^,\n]+)', body)
    m_en = re.search(r'"enabled": (True|False)', body)
    assert m_int and m_en, f"{name} 默认间隔/启停未找到"
    m_def = m_int
    m_label = re.search(r'logger\.info\("\[定时任务调度\] (.+?)任务循环开始"\)', body)
    assert m_label, f"{name} 标签未找到"
    # 确认循环体内 execute 只有一处且为 await 形式
    assert f"await self.{m_exec[0]}.execute()" in body, f"{name} execute 形式异常"
    meta[name] = dict(
        code=code, execute_attr=m_exec[0], default_interval=m_int.group(1).strip(),
        default_enabled=m_en.group(1), label=m_label.group(1).strip(), handle_attr=handle_map[name],
    )
print(f"[2] 25 个标准循环元数据解析 OK（rate 的默认间隔={meta['_run_rate_loop']['default_interval']}）")

# ──────────────────────────── 3. 删除 25 个标准循环函数 ────────────────────────────
for name in sorted(STANDARD_LOOPS, key=lambda n: -src.find(f"    async def {name}(")):
    blk = find_func_block(src, name)
    assert blk, f"{name} 二次定位失败"
    src = src[:blk[0]] + src[blk[1]:]
    src = re.sub(r"\n{3,}", "\n\n", src) if False else src  # 不做全局压缩，避免误伤
print(f"[3] 已删除 {len(STANDARD_LOOPS)} 个标准循环函数")

# ──────────────────────────── 4. 特殊循环 execute 改走租约（仅限循环函数体内，不动 trigger_task） ────────────────────────────
for loop_name, old, new in [
    (
        "_run_auto_relist_loop",
        "await self._auto_relist_task.execute()",
        'await self._execute_with_leader_lease(TASK_CODE_AUTO_RELIST, "商品自动续售", self._auto_relist_task.execute)',
    ),
    (
        "_run_item_auto_relist_loop",
        "await self._item_auto_relist_task.execute()",
        'await self._execute_with_leader_lease(TASK_CODE_ITEM_AUTO_RELIST, "商品自动上架", self._item_auto_relist_task.execute)',
    ),
]:
    blk = find_func_block(src, loop_name)
    assert blk, f"{loop_name} 未找到"
    body = src[blk[0]:blk[1]]
    assert body.count(old) == 1, f"{loop_name} 中 '{old}' 出现次数异常"
    src = src[:blk[0]] + body.replace(old, new) + src[blk[1]:]
print("[4] 特殊循环（自动续售/商品自动上架）execute 已改走租约（手动触发分支保持原样）")

# ──────────────────────────── 5. 插入基础设施方法 ────────────────────────────
INFRA = '''
    # ==================== 通用任务循环与调度基础设施 ====================

    _TASK_LEASE_EXPIRE_SECONDS = 30      # 任务租约 TTL（心跳续期；实例死亡后 30 秒内自动释放）
    _TASK_LEASE_HEARTBEAT_SECONDS = 10   # 租约心跳间隔
    _CONFIG_WATCH_INTERVAL = 30          # 睡眠分片：每片后检查一次配置
    _CONFIG_WATCH_RELOAD_EVERY = 10      # 每隔 N 片从 DB 兜底重载一次配置
    _LOOP_REBUILD_DELAY_SECONDS = 10     # 循环意外退出后的重建延迟

    async def _supervise_task_loop(self, task_code: str, loop_factory) -> None:
        """任务循环守护：循环异常退出或提前返回时自动重建，避免任务静默消失。

        stop() 的取消以 CancelledError 透传，不触发重建。
        """
        spec = self._task_specs.get(task_code)
        label = spec.label if spec else task_code
        while self._running:
            try:
                await loop_factory()
            except asyncio.CancelledError:
                raise
            except BaseException as e:  # noqa: BLE001 守护层兜住一切非取消异常
                logger.opt(exception=e).error(f"[定时任务调度] {label}任务循环意外崩溃")
            if not self._running:
                return
            logger.warning(
                f"[定时任务调度] {label}任务循环退出（未到停止时机），"
                f"{self._LOOP_REBUILD_DELAY_SECONDS} 秒后重建"
            )
            try:
                await asyncio.sleep(self._LOOP_REBUILD_DELAY_SECONDS)
            except asyncio.CancelledError:
                raise

    async def _run_task_loop(self, spec: "_TaskSpec") -> None:
        """标准任务循环：配置热读 + 分片睡眠 + 单实例租约执行

        - 每轮从缓存读取间隔与启停（backend-web 推送 reload 后下一轮生效）
        - 分片睡眠：间隔/启停变化提前醒来应用，长间隔下不再钝感（原 rate 循环专属行为推广到全部任务）
        - 每轮执行前抢 Redis 租约：多实例部署时只有持锁实例执行本轮（防双跑）；
          租约心跳续期，执行超过 TTL 不会被抢占；实例死亡后租约到期自动释放
        """
        logger.info(f"[定时任务调度] {spec.label}任务循环开始")
        await self.reload_task_config(spec.code)
        while self._running:
            config = ScheduledTaskService.get_cached_config(spec.code) or {
                "interval_seconds": spec.default_interval,
                "enabled": spec.default_enabled,
            }
            interval = config.get("interval_seconds", spec.default_interval)
            enabled = config.get("enabled", spec.default_enabled)

            if enabled:
                await self._execute_with_leader_lease(spec.code, spec.label, spec.execute)

            await self._sleep_with_config_watch(spec.code, interval)
        logger.info(f"[定时任务调度] {spec.label}任务循环结束")

    async def _sleep_with_config_watch(self, task_code: str, interval: float) -> None:
        """分片睡眠：每片后检查缓存配置，间隔或启停有变化提前结束等待，让下轮立即应用新配置"""
        slept = 0.0
        chunks = 0
        while slept < interval and self._running:
            chunk = min(self._CONFIG_WATCH_INTERVAL, interval - slept)
            await asyncio.sleep(chunk)
            slept += chunk
            chunks += 1
            if chunks % self._CONFIG_WATCH_RELOAD_EVERY == 0:
                # HTTP 推送 reload 失效时的兜底：低频从 DB 重载一次
                try:
                    await self.reload_task_config(task_code)
                except Exception as e:
                    logger.debug(f"[定时任务调度] {task_code} 兜底重载配置失败: {e}")
            latest = ScheduledTaskService.get_cached_config(task_code)
            if latest and (
                latest.get("interval_seconds") != interval or not latest.get("enabled", True)
            ):
                return

    async def _execute_with_leader_lease(self, task_code: str, label: str, execute_fn) -> None:
        """抢到 Redis 租约才执行本轮任务；抢不到（另一实例持锁）则跳过本轮。

        Redis 不可用时跳过本轮（fail-closed，与自动续售的既有策略一致），下一轮重试；
        execute 的业务异常按原有方式记录，循环继续。
        """
        try:
            async with distributed_lock(
                f"scheduler_task:{task_code}",
                expire=self._TASK_LEASE_EXPIRE_SECONDS,
                blocking=False,
            ) as lock:
                if not lock.is_locked:
                    logger.debug(f"[定时任务调度] {label}本轮由其他实例持锁执行，跳过")
                    return
                stop_event = asyncio.Event()
                heartbeat = asyncio.create_task(
                    self._renew_lease_heartbeat(lock, stop_event, label)
                )
                try:
                    await execute_fn()
                except asyncio.CancelledError:
                    raise
                except Exception as e:
                    logger.error(f"[定时任务调度] {label}任务执行异常: {e}")
                finally:
                    stop_event.set()
                    heartbeat.cancel()
                    with suppress(asyncio.CancelledError):
                        await heartbeat
                    if heartbeat.done() and not heartbeat.cancelled() and heartbeat.exception():
                        logger.warning(
                            f"[定时任务调度] {label}本轮租约续期中断（Redis 异常），"
                            "期间可能与其他实例重叠执行"
                        )
        except asyncio.CancelledError:
            raise
        except Exception as e:
            logger.warning(f"[定时任务调度] {label} Redis 调度锁不可用，本轮跳过并等待下轮重试: {e}")

    async def _renew_lease_heartbeat(self, lock, stop_event: asyncio.Event, label: str) -> None:
        """租约心跳：周期性续期，避免长任务期间锁自然过期被其他实例抢占"""
        while True:
            try:
                await asyncio.wait_for(stop_event.wait(), timeout=self._TASK_LEASE_HEARTBEAT_SECONDS)
                return  # 本轮执行结束，正常退出
            except asyncio.TimeoutError:
                pass
            except asyncio.CancelledError:
                raise
            try:
                extended = await lock.extend(self._TASK_LEASE_EXPIRE_SECONDS)
            except Exception as e:
                logger.warning(f"[定时任务调度] {label}租约续期异常: {e}")
                return
            if not extended:
                logger.warning(f"[定时任务调度] {label}租约续期失败，本轮可能被其他实例接管")
                return

'''

anchor = "    async def _run_auto_relist_loop"
idx = src.find(anchor)
assert idx > 0, "特殊循环锚点未找到"
# 找到该行行首（含缩进前的换行）
line_start = src.rfind("\n", 0, idx) + 1
src = src[:line_start] + INFRA.lstrip("\n") + "\n" + src[line_start:]
print("[5] 基础设施方法已插入")

# ──────────────────────────── 6. 模块级 _TaskSpec ────────────────────────────
SPEC_CLASS = '''@dataclass
class _TaskSpec:
    """任务注册表条目：驱动通用循环、看门狗与配置重载。

    execute 为 None 的任务使用 loop_attr 指向的特殊循环方法。
    """
    code: str
    handle_attr: str                     # 状态端点引用的实例属性名（保持兼容）
    label: str                           # 中文标签（日志用）
    default_interval: int                # 缓存缺失时的兜底间隔（秒）
    default_enabled: bool = True         # 缓存缺失时的兜底启停（部分任务默认关闭）
    execute: Optional[Callable[[], "any"]] = None  # 标准循环的单次执行
    loop_attr: Optional[str] = None      # 特殊循环方法名
'''
# rate 专属常量连同其注释一并移除（分片睡眠已下沉到通用循环）
old_const_block = (
    "# 补评价任务长间隔下的配置检查分片（秒）：每60秒重读一次配置，保证修改间隔/启停能及时生效\n"
    "RATE_CONFIG_CHECK_INTERVAL = 60\n"
)
assert old_const_block in src, "常量块未找到"
assert src.count("RATE_CONFIG_CHECK_INTERVAL") == 1, "RATE_CONFIG_CHECK_INTERVAL 仍有其他引用，不删除"
insert_at = src.find(old_const_block)
src = src[:insert_at] + SPEC_CLASS + "\n\n" + src[insert_at + len(old_const_block):]
print("[6] _TaskSpec 已插入（RATE_CONFIG_CHECK_INTERVAL 已移除）")

# ──────────────────────────── 7. __init__ 插入任务注册表 ────────────────────────────
init_anchor = "        self._remind_confirm_task = remind_confirm_task_service\n"
idx3 = src.find(init_anchor)
assert idx3 > 0, "__init__ 锚点未找到"
spec_lines = ["\n", "        # 任务注册表：统一驱动循环/看门狗/配置重载（元数据提取自原 27 个循环实现）\n",
              "        self._task_specs: dict[str, _TaskSpec] = {\n"]
SPECIAL_META = {
    "_run_auto_relist_loop": dict(code="TASK_CODE_AUTO_RELIST", label="商品自动续售",
                                  default_interval=30, default_enabled=True,
                                  loop_attr="_run_auto_relist_loop"),
    "_run_item_auto_relist_loop": dict(code="TASK_CODE_ITEM_AUTO_RELIST", label="商品自动上架",
                                       default_interval=60, default_enabled=True,
                                       loop_attr="_run_item_auto_relist_loop"),
}
for name in handle_map:  # 保持 start() 原建任务顺序
    if name in meta:
        m = meta[name]
        spec_lines.append(
            f"            {m['code']}: _TaskSpec({m['code']}, \"{m['handle_attr']}\", "
            f"\"{m['label']}\", {m['default_interval']}, {m['default_enabled']}, "
            f"self.{m['execute_attr']}.execute),\n"
        )
    else:
        m = dict(SPECIAL_META[name], handle_attr=handle_map[name])
        spec_lines.append(
            f"            {m['code']}: _TaskSpec({m['code']}, \"{m['handle_attr']}\", "
            f"\"{m['label']}\", {m['default_interval']}, {m['default_enabled']}, "
            f"loop_attr=\"{m['loop_attr']}\"),\n"
        )
spec_lines.append("        }\n")
src = src[:idx3 + len(init_anchor)] + "".join(spec_lines) + src[idx3 + len(init_anchor):]
print("[7] 任务注册表已插入 __init__")

# ──────────────────────────── 8. start() 改为按注册表启动 ────────────────────────────
m_start = re.search(
    r"(        self\._running = True\n)(.*?)(        logger\.info\(\"\[定时任务调度\] 已启动\"\)\n)",
    src, re.S,
)
assert m_start, "start() 结构未匹配"
new_start = (
    m_start.group(1)
    + "        # 按任务注册表启动全部循环，统一挂看门狗守护（循环意外退出自动重建）\n"
    + "        for task_code, spec in self._task_specs.items():\n"
    + "            loop_factory = (\n"
    + "                getattr(self, spec.loop_attr)\n"
    + "                if spec.loop_attr\n"
    + "                else functools.partial(self._run_task_loop, spec)\n"
    + "            )\n"
    + "            setattr(\n"
    + "                self,\n"
    + "                spec.handle_attr,\n"
    + "                asyncio.create_task(self._supervise_task_loop(task_code, loop_factory)),\n"
    + "            )\n"
    + m_start.group(3)
)
src = src[:m_start.start()] + new_start + src[m_start.end():]
print("[8] start() 已改为按注册表启动")

# ──────────────────────────── 9. reload_all_configs 按注册表遍历 ────────────────────────────
m_reload = re.search(
    r"    async def reload_all_configs\(self\) -> None:\n"
    r"        \"\"\"重新加载所有任务配置\"\"\"\n"
    r"        for task_code in \[TASK_CODE_REDELIVERY[^\]]+\]:\n"
    r"            await self\.reload_task_config\(task_code\)\n"
    r"        for task_code in \[TASK_CODE_DELIVERY_TIMEOUT[^\]]+\]:\n"
    r"            await self\.reload_task_config\(task_code\)\n"
    r"        await self\.reload_task_config\(TASK_CODE_IMAGE_CLEANUP\)\n"
    r"        await self\.reload_task_config\(TASK_CODE_AUTO_RELIST\)\n"
    r"        await self\.reload_task_config\(TASK_CODE_ITEM_AUTO_RELIST\)\n"
    r"        await self\.reload_task_config\(TASK_CODE_SCHEDULED_PUBLISH\)\n",
    src,
)
assert m_reload, "reload_all_configs 结构未匹配"
new_reload = (
    "    async def reload_all_configs(self) -> None:\n"
    "        \"\"\"重新加载所有任务配置（按任务注册表遍历，避免新增任务漏登记）\"\"\"\n"
    "        for task_code in self._task_specs:\n"
    "            await self.reload_task_config(task_code)\n"
)
src = src[:m_reload.start()] + new_reload + src[m_reload.end():]
print("[9] reload_all_configs 已按注册表遍历（修复漏登记 REMIND_CONFIRM 的缺口）")

# ──────────────────────────── 10. imports ────────────────────────────
src = src.replace(
    "import asyncio\nfrom typing import Optional\n",
    "import asyncio\nimport functools\nfrom contextlib import suppress\nfrom dataclasses import dataclass\n"
    "from typing import Awaitable, Callable, Optional\n",
    1,
)
src = src.replace(
    "from common.db.session import async_session_maker\n",
    "from common.db.redis_client import distributed_lock\nfrom common.db.session import async_session_maker\n",
    1,
)
print("[10] imports 已更新")

# ──────────────────────────── 11. 终检 ────────────────────────────
assert "async def _run_redelivery_loop" not in src, "标准循环未删干净"
assert src.count("_supervise_task_loop") == 2, "守护方法应恰好定义+调用各一次"
assert src.count("distributed_lock(") == 1, "distributed_lock 引用数异常"
assert "_run_auto_relist_loop" in src and "_run_item_auto_relist_loop" in src
assert "functools.partial(self._run_task_loop, spec)" in src
line_count = src.count("\n") + 1
print(f"[11] 终检 OK，转换后行数: {line_count}（原 {orig.count(chr(10)) + 1}）")

# 写盘前语法自检：编译不过不落盘
try:
    compile(src, str(TARGET), "exec")
except SyntaxError as e:
    print(f"SYNTAX CHECK FAILED: {e}")
    sys.exit(1)
print("[12] 语法自检 OK")

TARGET.write_text(src, encoding="utf-8")
print("WRITTEN:", TARGET)
