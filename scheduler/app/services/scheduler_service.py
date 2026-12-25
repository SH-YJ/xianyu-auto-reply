"""
定时任务调度服务

功能：
1. 管理定时任务的启动和停止
2. 从数据库读取任务配置（间隔时间、是否启用）
3. 支持动态更新任务配置（实时生效）
4. 定时补发货任务
5. 定时补评价任务
"""
from __future__ import annotations

import asyncio
import functools
from contextlib import suppress
from dataclasses import dataclass
from typing import Any, Awaitable, Callable, Optional

from loguru import logger

from app.services.scheduler.redelivery_task import RedeliveryTask
from app.services.scheduler.rate_task import RateTask
from app.services.scheduler.polish_task import polish_task_service
from app.services.scheduler.day_switch_task import day_switch_task_service
from app.services.scheduler.cleanup_browser_data_task import cleanup_browser_data_task_service
from app.services.scheduler.cleanup_unconfigured_browser_data_task import cleanup_unconfigured_browser_data_task_service
from app.services.scheduler.fetch_orders_task import (
    fetch_orders_task_service,
    fetch_pending_orders_task_service,
    fetch_refund_orders_task_service,
)
from app.services.scheduler.fetch_items_task import fetch_items_task_service
from app.services.scheduler.login_renew_task import login_renew_task_service
from app.services.scheduler.token_renewal_task import token_renewal_task_service
from app.services.scheduler.cookies_refresh_task import cookies_refresh_task_service
from app.services.scheduler.api_cookie_renew_task import api_cookie_renew_task_service
from app.services.scheduler.close_notice_task import close_notice_task_service
from app.services.scheduler.red_flower_task import RedFlowerTask
from app.services.scheduler.db_backup_task import db_backup_task_service
from app.services.scheduler.delivery_timeout_task import delivery_timeout_task_service
from app.services.scheduler.listing_monitor_task import listing_monitor_task_service
from app.services.scheduler.seller_fill_task import seller_fill_task_service
from app.services.scheduler.dm_send_task import dm_send_task_service
from app.services.scheduler.auto_order_task import auto_order_task_service
from app.services.scheduler.image_cleanup_task import image_cleanup_task_service
from app.services.scheduler.auto_relist_task import auto_relist_task_service
from app.services.scheduler.item_auto_relist_task import item_auto_relist_task_service
from app.services.scheduler.scheduled_publish_task import scheduled_publish_task_service
from app.services.scheduler.remind_confirm_task import remind_confirm_task_service
from app.services.scheduled_task_service import (
    ScheduledTaskService,
    RATE_INTERVAL_SECONDS,
    TASK_CODE_REDELIVERY,
    TASK_CODE_RATE,
    TASK_CODE_POLISH,
    TASK_CODE_DAY_SWITCH,
    TASK_CODE_CLEANUP_BROWSER_DATA,
    TASK_CODE_CLEANUP_UNCONFIGURED_BROWSER_DATA,
    TASK_CODE_FETCH_ORDERS,
    TASK_CODE_FETCH_PENDING_ORDERS,
    TASK_CODE_FETCH_REFUND_ORDERS,
    TASK_CODE_FETCH_ITEMS,
    TASK_CODE_LOGIN_RENEW,
    TASK_CODE_TOKEN_RENEWAL,
    TASK_CODE_COOKIES_REFRESH,
    TASK_CODE_API_COOKIE_RENEW,
    TASK_CODE_CLOSE_NOTICE,
    TASK_CODE_RED_FLOWER,
    TASK_CODE_DB_BACKUP,
    TASK_CODE_DELIVERY_TIMEOUT,
    TASK_CODE_LISTING_MONITOR,
    TASK_CODE_SELLER_FILL,
    TASK_CODE_DM_SEND,
    TASK_CODE_AUTO_ORDER,
    TASK_CODE_IMAGE_CLEANUP,
    TASK_CODE_AUTO_RELIST,
    TASK_CODE_ITEM_AUTO_RELIST,
    TASK_CODE_SCHEDULED_PUBLISH,
    TASK_CODE_REMIND_CONFIRM,
)
from common.db.redis_client import distributed_lock
from common.db.session import async_session_maker

@dataclass
class _TaskSpec:
    """任务注册表条目：驱动通用循环、看门狗与配置重载。

    execute 为 None 的任务使用 loop_attr 指向的特殊循环方法。
    """
    code: str
    handle_attr: str                     # 状态端点引用的实例属性名（保持兼容）
    label: str                           # 中文标签（日志用）
    default_interval: int                # 缓存缺失时的兜底间隔（秒）
    default_enabled: bool = True         # 缓存缺失时的兜底启停（部分任务默认关闭）
    execute: Optional[Callable[[], Any]] = None  # 标准循环的单次执行
    loop_attr: Optional[str] = None      # 特殊循环方法名


class SchedulerService:
    """定时任务调度服务 - 支持从数据库读取配置并动态更新"""
    
    _instance: Optional["SchedulerService"] = None
    
    def __init__(self):
        self._running = False
        self._redelivery_task_handle: Optional[asyncio.Task] = None
        self._rate_task_handle: Optional[asyncio.Task] = None
        self._polish_task_handle: Optional[asyncio.Task] = None
        self._day_switch_task_handle: Optional[asyncio.Task] = None
        self._cleanup_browser_data_task_handle: Optional[asyncio.Task] = None
        self._cleanup_unconfigured_browser_data_task_handle: Optional[asyncio.Task] = None
        self._fetch_orders_task_handle: Optional[asyncio.Task] = None
        self._fetch_pending_orders_task_handle: Optional[asyncio.Task] = None
        self._fetch_refund_orders_task_handle: Optional[asyncio.Task] = None
        self._fetch_items_task_handle: Optional[asyncio.Task] = None
        self._login_renew_task_handle: Optional[asyncio.Task] = None
        self._token_renewal_task_handle: Optional[asyncio.Task] = None
        self._cookies_refresh_task_handle: Optional[asyncio.Task] = None
        self._api_cookie_renew_task_handle: Optional[asyncio.Task] = None
        self._close_notice_task_handle: Optional[asyncio.Task] = None
        self._red_flower_task_handle: Optional[asyncio.Task] = None
        self._db_backup_task_handle: Optional[asyncio.Task] = None
        self._delivery_timeout_task_handle: Optional[asyncio.Task] = None
        self._listing_monitor_task_handle: Optional[asyncio.Task] = None
        self._seller_fill_task_handle: Optional[asyncio.Task] = None
        self._dm_send_task_handle: Optional[asyncio.Task] = None
        self._auto_order_task_handle: Optional[asyncio.Task] = None
        self._image_cleanup_task_handle: Optional[asyncio.Task] = None
        self._auto_relist_task_handle: Optional[asyncio.Task] = None
        self._item_auto_relist_task_handle: Optional[asyncio.Task] = None
        self._scheduled_publish_task_handle: Optional[asyncio.Task] = None
        self._remind_confirm_task_handle: Optional[asyncio.Task] = None
        self._redelivery_task = RedeliveryTask()
        self._rate_task = RateTask()
        self._polish_task = polish_task_service
        self._day_switch_task = day_switch_task_service
        self._cleanup_browser_data_task = cleanup_browser_data_task_service
        self._cleanup_unconfigured_browser_data_task = cleanup_unconfigured_browser_data_task_service
        self._fetch_orders_task = fetch_orders_task_service
        self._fetch_pending_orders_task = fetch_pending_orders_task_service
        self._fetch_refund_orders_task = fetch_refund_orders_task_service
        self._fetch_items_task = fetch_items_task_service
        self._login_renew_task = login_renew_task_service
        self._token_renewal_task = token_renewal_task_service
        self._cookies_refresh_task = cookies_refresh_task_service
        self._api_cookie_renew_task = api_cookie_renew_task_service
        self._close_notice_task = close_notice_task_service
        self._red_flower_task = RedFlowerTask()
        self._db_backup_task = db_backup_task_service
        self._delivery_timeout_task = delivery_timeout_task_service
        self._listing_monitor_task = listing_monitor_task_service
        self._seller_fill_task = seller_fill_task_service
        self._dm_send_task = dm_send_task_service
        self._auto_order_task = auto_order_task_service
        self._image_cleanup_task = image_cleanup_task_service
        self._auto_relist_task = auto_relist_task_service
        self._item_auto_relist_task = item_auto_relist_task_service
        self._scheduled_publish_task = scheduled_publish_task_service
        self._remind_confirm_task = remind_confirm_task_service

        # 任务注册表：统一驱动循环/看门狗/配置重载（元数据提取自原 27 个循环实现）
        self._task_specs: dict[str, _TaskSpec] = {
            TASK_CODE_REDELIVERY: _TaskSpec(TASK_CODE_REDELIVERY, "_redelivery_task_handle", "补发货", 5, True, self._redelivery_task.execute),
            TASK_CODE_RATE: _TaskSpec(TASK_CODE_RATE, "_rate_task_handle", "补评价", RATE_INTERVAL_SECONDS, True, self._rate_task.execute),
            TASK_CODE_POLISH: _TaskSpec(TASK_CODE_POLISH, "_polish_task_handle", "擦亮", 60, True, self._polish_task.execute),
            TASK_CODE_DAY_SWITCH: _TaskSpec(TASK_CODE_DAY_SWITCH, "_day_switch_task_handle", "平台日切换", 60, True, self._day_switch_task.execute),
            TASK_CODE_CLEANUP_BROWSER_DATA: _TaskSpec(TASK_CODE_CLEANUP_BROWSER_DATA, "_cleanup_browser_data_task_handle", "清理被禁用账号浏览器数据", 600, True, self._cleanup_browser_data_task.execute),
            TASK_CODE_CLEANUP_UNCONFIGURED_BROWSER_DATA: _TaskSpec(TASK_CODE_CLEANUP_UNCONFIGURED_BROWSER_DATA, "_cleanup_unconfigured_browser_data_task_handle", "清理未配置账号密码的浏览器数据", 10800, False, self._cleanup_unconfigured_browser_data_task.execute),
            TASK_CODE_FETCH_ORDERS: _TaskSpec(TASK_CODE_FETCH_ORDERS, "_fetch_orders_task_handle", "获取闲鱼订单", 600, True, self._fetch_orders_task.execute),
            TASK_CODE_FETCH_PENDING_ORDERS: _TaskSpec(TASK_CODE_FETCH_PENDING_ORDERS, "_fetch_pending_orders_task_handle", "获取待发货订单", 60, True, self._fetch_pending_orders_task.execute),
            TASK_CODE_FETCH_REFUND_ORDERS: _TaskSpec(TASK_CODE_FETCH_REFUND_ORDERS, "_fetch_refund_orders_task_handle", "获取退款订单", 120, True, self._fetch_refund_orders_task.execute),
            TASK_CODE_FETCH_ITEMS: _TaskSpec(TASK_CODE_FETCH_ITEMS, "_fetch_items_task_handle", "获取闲鱼商品", 1200, True, self._fetch_items_task.execute),
            TASK_CODE_LOGIN_RENEW: _TaskSpec(TASK_CODE_LOGIN_RENEW, "_login_renew_task_handle", "登录续期", 600, True, self._login_renew_task.execute),
            TASK_CODE_TOKEN_RENEWAL: _TaskSpec(TASK_CODE_TOKEN_RENEWAL, "_token_renewal_task_handle", "Token续期", 20, True, self._token_renewal_task.execute),
            TASK_CODE_COOKIES_REFRESH: _TaskSpec(TASK_CODE_COOKIES_REFRESH, "_cookies_refresh_task_handle", "COOKIES续期", 600, True, self._cookies_refresh_task.execute),
            TASK_CODE_API_COOKIE_RENEW: _TaskSpec(TASK_CODE_API_COOKIE_RENEW, "_api_cookie_renew_task_handle", "接口续期Cookies", 600, True, self._api_cookie_renew_task.execute),
            TASK_CODE_CLOSE_NOTICE: _TaskSpec(TASK_CODE_CLOSE_NOTICE, "_close_notice_task_handle", "关闭账号消息通知", 600, False, self._close_notice_task.execute),
            TASK_CODE_RED_FLOWER: _TaskSpec(TASK_CODE_RED_FLOWER, "_red_flower_task_handle", "求小红花", 300, False, self._red_flower_task.execute),
            TASK_CODE_DB_BACKUP: _TaskSpec(TASK_CODE_DB_BACKUP, "_db_backup_task_handle", "数据库备份", 3600, True, self._db_backup_task.execute),
            TASK_CODE_DELIVERY_TIMEOUT: _TaskSpec(TASK_CODE_DELIVERY_TIMEOUT, "_delivery_timeout_task_handle", "发货超时检测", 60, True, self._delivery_timeout_task.execute),
            TASK_CODE_LISTING_MONITOR: _TaskSpec(TASK_CODE_LISTING_MONITOR, "_listing_monitor_task_handle", "商品监控", 60, True, self._listing_monitor_task.execute),
            TASK_CODE_SELLER_FILL: _TaskSpec(TASK_CODE_SELLER_FILL, "_seller_fill_task_handle", "采集商品卖家ID补全", 60, True, self._seller_fill_task.execute),
            TASK_CODE_DM_SEND: _TaskSpec(TASK_CODE_DM_SEND, "_dm_send_task_handle", "采集商品发送私信", 60, True, self._dm_send_task.execute),
            TASK_CODE_AUTO_ORDER: _TaskSpec(TASK_CODE_AUTO_ORDER, "_auto_order_task_handle", "采集商品自动下单", 60, True, self._auto_order_task.execute),
            TASK_CODE_IMAGE_CLEANUP: _TaskSpec(TASK_CODE_IMAGE_CLEANUP, "_image_cleanup_task_handle", "图片清理", 1200, True, self._image_cleanup_task.execute),
            TASK_CODE_AUTO_RELIST: _TaskSpec(TASK_CODE_AUTO_RELIST, "_auto_relist_task_handle", "商品自动续售", 30, True, loop_attr="_run_auto_relist_loop"),
            TASK_CODE_ITEM_AUTO_RELIST: _TaskSpec(TASK_CODE_ITEM_AUTO_RELIST, "_item_auto_relist_task_handle", "商品自动上架", 60, True, loop_attr="_run_item_auto_relist_loop"),
            TASK_CODE_SCHEDULED_PUBLISH: _TaskSpec(TASK_CODE_SCHEDULED_PUBLISH, "_scheduled_publish_task_handle", "商品定时发布", 60, True, self._scheduled_publish_task.execute),
            TASK_CODE_REMIND_CONFIRM: _TaskSpec(TASK_CODE_REMIND_CONFIRM, "_remind_confirm_task_handle", "提醒收货", 60, True, self._remind_confirm_task.execute),
        }
    
    @classmethod
    def get_instance(cls) -> "SchedulerService":
        """获取单例实例"""
        if cls._instance is None:
            cls._instance = cls()
        return cls._instance
    
    async def reload_task_config(self, task_code: str) -> None:
        """
        重新加载指定任务的配置（用于配置更新后刷新）
        
        Args:
            task_code: 任务代码
        """
        try:
            async with async_session_maker() as session:
                service = ScheduledTaskService(session)
                config = await service.load_task_config(task_code)
                logger.info(
                    f"[定时任务调度] 任务配置已更新 {task_code}: "
                    f"间隔={config['interval_seconds']}秒, 启用={config['enabled']}"
                )
        except Exception as e:
            logger.error(f"[定时任务调度] 重新加载任务配置失败 {task_code}: {e}")
    
    async def reload_all_configs(self) -> None:
        """重新加载所有任务配置（按任务注册表遍历，避免新增任务漏登记）"""
        for task_code in self._task_specs:
            await self.reload_task_config(task_code)
    
    def start(self) -> None:
        """启动定时任务"""
        if self._running:
            logger.warning("[定时任务调度] 任务已在运行中")
            return
        
        self._running = True
        # 按任务注册表启动全部循环，统一挂看门狗守护（循环意外退出自动重建）
        for task_code, spec in self._task_specs.items():
            loop_factory = (
                getattr(self, spec.loop_attr)
                if spec.loop_attr
                else functools.partial(self._run_task_loop, spec)
            )
            setattr(
                self,
                spec.handle_attr,
                asyncio.create_task(self._supervise_task_loop(task_code, loop_factory)),
            )
        logger.info("[定时任务调度] 已启动")
    
    def stop(self) -> None:
        """停止定时任务"""
        if not self._running:
            logger.warning("[定时任务调度] 任务未在运行")
            return
        
        self._running = False
        if self._redelivery_task_handle:
            self._redelivery_task_handle.cancel()
            self._redelivery_task_handle = None
        if self._rate_task_handle:
            self._rate_task_handle.cancel()
            self._rate_task_handle = None
        if self._polish_task_handle:
            self._polish_task_handle.cancel()
            self._polish_task_handle = None
        if self._day_switch_task_handle:
            self._day_switch_task_handle.cancel()
            self._day_switch_task_handle = None
        if self._cleanup_browser_data_task_handle:
            self._cleanup_browser_data_task_handle.cancel()
            self._cleanup_browser_data_task_handle = None
        if self._cleanup_unconfigured_browser_data_task_handle:
            self._cleanup_unconfigured_browser_data_task_handle.cancel()
            self._cleanup_unconfigured_browser_data_task_handle = None
        if self._fetch_orders_task_handle:
            self._fetch_orders_task_handle.cancel()
            self._fetch_orders_task_handle = None
        if self._fetch_pending_orders_task_handle:
            self._fetch_pending_orders_task_handle.cancel()
            self._fetch_pending_orders_task_handle = None
        if self._fetch_refund_orders_task_handle:
            self._fetch_refund_orders_task_handle.cancel()
            self._fetch_refund_orders_task_handle = None
        if self._fetch_items_task_handle:
            self._fetch_items_task_handle.cancel()
            self._fetch_items_task_handle = None
        if self._login_renew_task_handle:
            self._login_renew_task_handle.cancel()
            self._login_renew_task_handle = None
        if self._token_renewal_task_handle:
            self._token_renewal_task_handle.cancel()
            self._token_renewal_task_handle = None
        if self._cookies_refresh_task_handle:
            self._cookies_refresh_task_handle.cancel()
            self._cookies_refresh_task_handle = None
        if self._api_cookie_renew_task_handle:
            self._api_cookie_renew_task_handle.cancel()
            self._api_cookie_renew_task_handle = None
        if self._close_notice_task_handle:
            self._close_notice_task_handle.cancel()
            self._close_notice_task_handle = None
        if self._red_flower_task_handle:
            self._red_flower_task_handle.cancel()
            self._red_flower_task_handle = None
        if self._db_backup_task_handle:
            self._db_backup_task_handle.cancel()
            self._db_backup_task_handle = None
        if self._delivery_timeout_task_handle:
            self._delivery_timeout_task_handle.cancel()
            self._delivery_timeout_task_handle = None
        if self._listing_monitor_task_handle:
            self._listing_monitor_task_handle.cancel()
            self._listing_monitor_task_handle = None
        if self._seller_fill_task_handle:
            self._seller_fill_task_handle.cancel()
            self._seller_fill_task_handle = None
        if self._dm_send_task_handle:
            self._dm_send_task_handle.cancel()
            self._dm_send_task_handle = None
        if self._auto_order_task_handle:
            self._auto_order_task_handle.cancel()
            self._auto_order_task_handle = None
        if self._image_cleanup_task_handle:
            self._image_cleanup_task_handle.cancel()
            self._image_cleanup_task_handle = None
        if self._auto_relist_task_handle:
            self._auto_relist_task_handle.cancel()
            self._auto_relist_task_handle = None
        if self._item_auto_relist_task_handle:
            self._item_auto_relist_task_handle.cancel()
            self._item_auto_relist_task_handle = None
        if self._scheduled_publish_task_handle:
            self._scheduled_publish_task_handle.cancel()
            self._scheduled_publish_task_handle = None
        if self._remind_confirm_task_handle:
            self._remind_confirm_task_handle.cancel()
            self._remind_confirm_task_handle = None
        logger.info("[定时任务调度] 已停止")
    
    def get_task_status(self) -> dict:
        """获取所有任务的运行状态"""
        redelivery_config = ScheduledTaskService.get_cached_config(TASK_CODE_REDELIVERY)
        rate_config = ScheduledTaskService.get_cached_config(TASK_CODE_RATE)
        polish_config = ScheduledTaskService.get_cached_config(TASK_CODE_POLISH)
        day_switch_config = ScheduledTaskService.get_cached_config(TASK_CODE_DAY_SWITCH)
        cleanup_browser_data_config = ScheduledTaskService.get_cached_config(TASK_CODE_CLEANUP_BROWSER_DATA)
        cleanup_unconfigured_browser_data_config = ScheduledTaskService.get_cached_config(TASK_CODE_CLEANUP_UNCONFIGURED_BROWSER_DATA)
        fetch_orders_config = ScheduledTaskService.get_cached_config(TASK_CODE_FETCH_ORDERS)
        fetch_pending_orders_config = ScheduledTaskService.get_cached_config(TASK_CODE_FETCH_PENDING_ORDERS)
        fetch_refund_orders_config = ScheduledTaskService.get_cached_config(TASK_CODE_FETCH_REFUND_ORDERS)
        fetch_items_config = ScheduledTaskService.get_cached_config(TASK_CODE_FETCH_ITEMS)
        login_renew_config = ScheduledTaskService.get_cached_config(TASK_CODE_LOGIN_RENEW)
        token_renewal_config = ScheduledTaskService.get_cached_config(TASK_CODE_TOKEN_RENEWAL)
        cookies_refresh_config = ScheduledTaskService.get_cached_config(TASK_CODE_COOKIES_REFRESH)
        api_cookie_renew_config = ScheduledTaskService.get_cached_config(TASK_CODE_API_COOKIE_RENEW)
        close_notice_config = ScheduledTaskService.get_cached_config(TASK_CODE_CLOSE_NOTICE)
        red_flower_config = ScheduledTaskService.get_cached_config(TASK_CODE_RED_FLOWER)
        db_backup_config = ScheduledTaskService.get_cached_config(TASK_CODE_DB_BACKUP)
        delivery_timeout_config = ScheduledTaskService.get_cached_config(TASK_CODE_DELIVERY_TIMEOUT)
        listing_monitor_config = ScheduledTaskService.get_cached_config(TASK_CODE_LISTING_MONITOR)
        seller_fill_config = ScheduledTaskService.get_cached_config(TASK_CODE_SELLER_FILL)
        dm_send_config = ScheduledTaskService.get_cached_config(TASK_CODE_DM_SEND)
        auto_order_config = ScheduledTaskService.get_cached_config(TASK_CODE_AUTO_ORDER)
        image_cleanup_config = ScheduledTaskService.get_cached_config(TASK_CODE_IMAGE_CLEANUP)
        auto_relist_config = ScheduledTaskService.get_cached_config(TASK_CODE_AUTO_RELIST)
        item_auto_relist_config = ScheduledTaskService.get_cached_config(TASK_CODE_ITEM_AUTO_RELIST)
        scheduled_publish_config = ScheduledTaskService.get_cached_config(TASK_CODE_SCHEDULED_PUBLISH)
        remind_confirm_config = ScheduledTaskService.get_cached_config(TASK_CODE_REMIND_CONFIRM)
        
        return {
            "running": self._running,
            "tasks": {
                TASK_CODE_REDELIVERY: {
                    "config": redelivery_config or {"interval_seconds": 5, "enabled": True},
                    "task_running": (
                        self._redelivery_task_handle is not None 
                        and not self._redelivery_task_handle.done()
                    ),
                },
                TASK_CODE_RATE: {
                    "config": rate_config or {"interval_seconds": RATE_INTERVAL_SECONDS, "enabled": True},
                    "task_running": (
                        self._rate_task_handle is not None 
                        and not self._rate_task_handle.done()
                    ),
                },
                TASK_CODE_POLISH: {
                    "config": polish_config or {"interval_seconds": 60, "enabled": True},
                    "task_running": (
                        self._polish_task_handle is not None 
                        and not self._polish_task_handle.done()
                    ),
                },
                TASK_CODE_DAY_SWITCH: {
                    "config": day_switch_config or {"interval_seconds": 60, "enabled": True},
                    "task_running": (
                        self._day_switch_task_handle is not None 
                        and not self._day_switch_task_handle.done()
                    ),
                },
                TASK_CODE_CLEANUP_BROWSER_DATA: {
                    "config": cleanup_browser_data_config or {"interval_seconds": 600, "enabled": True},
                    "task_running": (
                        self._cleanup_browser_data_task_handle is not None
                        and not self._cleanup_browser_data_task_handle.done()
                    ),
                },
                TASK_CODE_CLEANUP_UNCONFIGURED_BROWSER_DATA: {
                    "config": cleanup_unconfigured_browser_data_config or {"interval_seconds": 10800, "enabled": False},
                    "task_running": (
                        self._cleanup_unconfigured_browser_data_task_handle is not None
                        and not self._cleanup_unconfigured_browser_data_task_handle.done()
                    ),
                },
                TASK_CODE_FETCH_ORDERS: {
                    "config": fetch_orders_config or {"interval_seconds": 600, "enabled": True},
                    "task_running": (
                        self._fetch_orders_task_handle is not None 
                        and not self._fetch_orders_task_handle.done()
                    ),
                },
                TASK_CODE_FETCH_PENDING_ORDERS: {
                    "config": fetch_pending_orders_config or {"interval_seconds": 60, "enabled": True},
                    "task_running": (
                        self._fetch_pending_orders_task_handle is not None
                        and not self._fetch_pending_orders_task_handle.done()
                    ),
                },
                TASK_CODE_FETCH_REFUND_ORDERS: {
                    "config": fetch_refund_orders_config or {"interval_seconds": 120, "enabled": True},
                    "task_running": (
                        self._fetch_refund_orders_task_handle is not None
                        and not self._fetch_refund_orders_task_handle.done()
                    ),
                },
                TASK_CODE_FETCH_ITEMS: {
                    "config": fetch_items_config or {"interval_seconds": 1200, "enabled": True},
                    "task_running": (
                        self._fetch_items_task_handle is not None
                        and not self._fetch_items_task_handle.done()
                    ),
                },
                TASK_CODE_LOGIN_RENEW: {
                    "config": login_renew_config or {"interval_seconds": 600, "enabled": True},
                    "task_running": (
                        self._login_renew_task_handle is not None 
                        and not self._login_renew_task_handle.done()
                    ),
                },
                TASK_CODE_TOKEN_RENEWAL: {
                    "config": token_renewal_config or {"interval_seconds": 20, "enabled": True},
                    "task_running": (
                        self._token_renewal_task_handle is not None
                        and not self._token_renewal_task_handle.done()
                    ),
                },
                TASK_CODE_COOKIES_REFRESH: {
                    "config": cookies_refresh_config or {"interval_seconds": 600, "enabled": True},
                    "task_running": (
                        self._cookies_refresh_task_handle is not None
                        and not self._cookies_refresh_task_handle.done()
                    ),
                },
                TASK_CODE_API_COOKIE_RENEW: {
                    "config": api_cookie_renew_config or {"interval_seconds": 600, "enabled": True},
                    "task_running": (
                        self._api_cookie_renew_task_handle is not None
                        and not self._api_cookie_renew_task_handle.done()
                    ),
                },
                TASK_CODE_CLOSE_NOTICE: {
                    "config": close_notice_config or {"interval_seconds": 600, "enabled": False},
                    "task_running": (
                        self._close_notice_task_handle is not None 
                        and not self._close_notice_task_handle.done()
                    ),
                },
                TASK_CODE_RED_FLOWER: {
                    "config": red_flower_config or {"interval_seconds": 300, "enabled": False},
                    "task_running": (
                        self._red_flower_task_handle is not None
                        and not self._red_flower_task_handle.done()
                    ),
                },
                TASK_CODE_DB_BACKUP: {
                    "config": db_backup_config or {"interval_seconds": 3600, "enabled": True},
                    "task_running": (
                        self._db_backup_task_handle is not None
                        and not self._db_backup_task_handle.done()
                    ),
                },
                TASK_CODE_DELIVERY_TIMEOUT: {
                    "config": delivery_timeout_config or {"interval_seconds": 60, "enabled": True},
                    "task_running": (
                        self._delivery_timeout_task_handle is not None
                        and not self._delivery_timeout_task_handle.done()
                    ),
                },
                TASK_CODE_LISTING_MONITOR: {
                    "config": listing_monitor_config or {"interval_seconds": 60, "enabled": True},
                    "task_running": (
                        self._listing_monitor_task_handle is not None
                        and not self._listing_monitor_task_handle.done()
                    ),
                },
                TASK_CODE_SELLER_FILL: {
                    "config": seller_fill_config or {"interval_seconds": 60, "enabled": True},
                    "task_running": (
                        self._seller_fill_task_handle is not None
                        and not self._seller_fill_task_handle.done()
                    ),
                },
                TASK_CODE_DM_SEND: {
                    "config": dm_send_config or {"interval_seconds": 60, "enabled": True},
                    "task_running": (
                        self._dm_send_task_handle is not None
                        and not self._dm_send_task_handle.done()
                    ),
                },
                TASK_CODE_AUTO_ORDER: {
                    "config": auto_order_config or {"interval_seconds": 60, "enabled": True},
                    "task_running": (
                        self._auto_order_task_handle is not None
                        and not self._auto_order_task_handle.done()
                    ),
                },
                TASK_CODE_IMAGE_CLEANUP: {
                    "config": image_cleanup_config or {"interval_seconds": 1200, "enabled": True},
                    "task_running": (
                        self._image_cleanup_task_handle is not None
                        and not self._image_cleanup_task_handle.done()
                    ),
                },
                TASK_CODE_AUTO_RELIST: {
                    "config": auto_relist_config or {"interval_seconds": 30, "enabled": True},
                    "task_running": (
                        self._auto_relist_task_handle is not None
                        and not self._auto_relist_task_handle.done()
                    ),
                },
                TASK_CODE_ITEM_AUTO_RELIST: {
                    "config": item_auto_relist_config or {"interval_seconds": 60, "enabled": True},
                    "task_running": (
                        self._item_auto_relist_task_handle is not None
                        and not self._item_auto_relist_task_handle.done()
                    ),
                },
                TASK_CODE_SCHEDULED_PUBLISH: {
                    "config": scheduled_publish_config or {"interval_seconds": 60, "enabled": True},
                    "task_running": (
                        self._scheduled_publish_task_handle is not None
                        and not self._scheduled_publish_task_handle.done()
                    ),
                },
                TASK_CODE_REMIND_CONFIRM: {
                    "config": remind_confirm_config or {"interval_seconds": 60, "enabled": True},
                    "task_running": (
                        self._remind_confirm_task_handle is not None
                        and not self._remind_confirm_task_handle.done()
                    ),
                },
            }
        }
    
    async def trigger_task(self, task_code: str) -> None:
        """
        手动触发任务执行
        
        Args:
            task_code: 任务代码
        """
        if task_code == TASK_CODE_REDELIVERY:
            logger.info("[定时任务调度] 手动触发补发货任务")
            await self._redelivery_task.execute()
        elif task_code == TASK_CODE_RATE:
            logger.info("[定时任务调度] 手动触发补评价任务")
            await self._rate_task.execute()
        elif task_code == TASK_CODE_POLISH:
            logger.info("[定时任务调度] 手动触发擦亮任务")
            await self._polish_task.execute()
        elif task_code == TASK_CODE_DAY_SWITCH:
            logger.info("[定时任务调度] 手动触发平台日切换任务")
            await self._day_switch_task.execute()
        elif task_code == TASK_CODE_CLEANUP_BROWSER_DATA:
            logger.info("[定时任务调度] 手动触发清理被禁用账号浏览器数据任务")
            await self._cleanup_browser_data_task.execute()
        elif task_code == TASK_CODE_CLEANUP_UNCONFIGURED_BROWSER_DATA:
            logger.info("[定时任务调度] 手动触发清理未配置账号密码的浏览器数据任务")
            await self._cleanup_unconfigured_browser_data_task.execute()
        elif task_code == TASK_CODE_FETCH_ORDERS:
            logger.info("[定时任务调度] 手动触发获取闲鱼订单任务")
            await self._fetch_orders_task.execute()
        elif task_code == TASK_CODE_FETCH_PENDING_ORDERS:
            logger.info("[定时任务调度] 手动触发获取待发货订单任务")
            await self._fetch_pending_orders_task.execute()
        elif task_code == TASK_CODE_FETCH_REFUND_ORDERS:
            logger.info("[定时任务调度] 手动触发获取退款订单任务")
            await self._fetch_refund_orders_task.execute()
        elif task_code == TASK_CODE_FETCH_ITEMS:
            logger.info("[定时任务调度] 手动触发获取闲鱼商品任务")
            await self._fetch_items_task.execute()
        elif task_code == TASK_CODE_LOGIN_RENEW:
            logger.info("[定时任务调度] 手动触发登录续期任务")
            await self._login_renew_task.execute()
        elif task_code == TASK_CODE_TOKEN_RENEWAL:
            logger.info("[定时任务调度] 手动触发Token续期任务")
            await self._token_renewal_task.execute()
        elif task_code == TASK_CODE_COOKIES_REFRESH:
            logger.info("[定时任务调度] 手动触发COOKIES续期任务")
            await self._cookies_refresh_task.execute()
        elif task_code == TASK_CODE_API_COOKIE_RENEW:
            logger.info("[定时任务调度] 手动触发接口续期Cookies任务")
            await self._api_cookie_renew_task.execute()
        elif task_code == TASK_CODE_CLOSE_NOTICE:
            logger.info("[定时任务调度] 手动触发关闭账号消息通知任务")
            await self._close_notice_task.execute()
        elif task_code == TASK_CODE_RED_FLOWER:
            logger.info("[定时任务调度] 手动触发求小红花任务")
            await self._red_flower_task.execute()
        elif task_code == TASK_CODE_DB_BACKUP:
            logger.info("[定时任务调度] 手动触发数据库备份任务")
            await self._db_backup_task.execute()
        elif task_code == TASK_CODE_DELIVERY_TIMEOUT:
            logger.info("[定时任务调度] 手动触发发货超时检测任务")
            await self._delivery_timeout_task.execute()
        elif task_code == TASK_CODE_LISTING_MONITOR:
            logger.info("[定时任务调度] 手动触发商品监控任务")
            await self._listing_monitor_task.execute(force=True, trigger_type="manual")
        elif task_code == TASK_CODE_SELLER_FILL:
            logger.info("[定时任务调度] 手动触发采集商品卖家ID补全任务")
            await self._seller_fill_task.execute()
        elif task_code == TASK_CODE_DM_SEND:
            logger.info("[定时任务调度] 手动触发采集商品发送私信任务")
            await self._dm_send_task.execute()
        elif task_code == TASK_CODE_AUTO_ORDER:
            logger.info("[定时任务调度] 手动触发采集商品自动下单任务")
            await self._auto_order_task.execute()
        elif task_code == TASK_CODE_IMAGE_CLEANUP:
            logger.info("[定时任务调度] 手动触发图片清理任务")
            await self._image_cleanup_task.execute()
        elif task_code == TASK_CODE_AUTO_RELIST:
            logger.info("[定时任务调度] [自动续售] 手动触发商品自动续售任务")
            try:
                await self._auto_relist_task.execute()
            finally:
                logger.info("[定时任务调度] [自动续售] 手动触发商品自动续售任务结束")
        elif task_code == TASK_CODE_ITEM_AUTO_RELIST:
            logger.info("[定时任务调度] 手动触发商品自动上架任务")
            await self._item_auto_relist_task.execute()
        elif task_code == TASK_CODE_SCHEDULED_PUBLISH:
            logger.info("[定时任务调度] 手动触发商品定时发布任务")
            await self._scheduled_publish_task.execute()
        elif task_code == TASK_CODE_REMIND_CONFIRM:
            logger.info("[定时任务调度] 手动触发提醒收货任务")
            await self._remind_confirm_task.execute()
        else:
            logger.warning(f"[定时任务调度] 未知的任务代码: {task_code}")
    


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


    async def _run_auto_relist_loop(self) -> None:
        """商品自动续售唯一 runner 循环。"""
        logger.info("[定时任务调度] [自动续售] 商品自动续售任务循环开始")
        await self.reload_task_config(TASK_CODE_AUTO_RELIST)
        while self._running:
            config = ScheduledTaskService.get_cached_config(TASK_CODE_AUTO_RELIST) or {
                "interval_seconds": 30,
                "enabled": True,
            }
            if config.get("enabled", True):
                logger.info("[定时任务调度] [自动续售] 商品自动续售任务本轮开始")
                try:
                    await self._execute_with_leader_lease(TASK_CODE_AUTO_RELIST, "商品自动续售", self._auto_relist_task.execute)
                except asyncio.CancelledError:
                    logger.info("[定时任务调度] [自动续售] 商品自动续售任务被取消")
                    break
                except Exception as exc:
                    logger.error(f"[定时任务调度] [自动续售] 商品自动续售任务执行异常: {exc}")
                finally:
                    logger.info("[定时任务调度] [自动续售] 商品自动续售任务本轮结束")
            try:
                await asyncio.sleep(max(5, int(config.get("interval_seconds", 30))))
            except asyncio.CancelledError:
                break
        logger.info("[定时任务调度] [自动续售] 商品自动续售任务循环结束")

    async def _run_item_auto_relist_loop(self) -> None:
        """商品自动上架任务执行循环。"""
        logger.info("[定时任务调度] [商品自动上架] 任务循环开始")
        await self.reload_task_config(TASK_CODE_ITEM_AUTO_RELIST)
        disabled_logged = False
        while self._running:
            config = ScheduledTaskService.get_cached_config(TASK_CODE_ITEM_AUTO_RELIST) or {
                "interval_seconds": 60,
                "enabled": True,
            }
            if config.get("enabled", True):
                disabled_logged = False
                try:
                    await self._execute_with_leader_lease(TASK_CODE_ITEM_AUTO_RELIST, "商品自动上架", self._item_auto_relist_task.execute)
                except asyncio.CancelledError:
                    logger.info("[定时任务调度] [商品自动上架] 任务被取消")
                    break
                except Exception as exc:
                    logger.error(f"[定时任务调度] [商品自动上架] 任务执行异常: {exc}")
            elif not disabled_logged:
                logger.warning(
                    "[定时任务调度] [商品自动上架] 定时任务已被禁用，自动上架不会执行"
                    "（可在定时任务列表中启用）"
                )
                disabled_logged = True
            try:
                # 有规则已到等待时间时提前唤醒，避免被固定扫描间隔拖慢
                wait_seconds = max(3, int(config.get("interval_seconds", 60)))
                due_in = await self._item_auto_relist_task.seconds_until_next_due()
                if due_in is not None:
                    wait_seconds = min(wait_seconds, max(3, int(due_in) + 1))
                await asyncio.sleep(wait_seconds)
            except asyncio.CancelledError:
                break
            except Exception as exc:  # noqa: BLE001
                logger.warning(f"[定时任务调度] [商品自动上架] 计算下次执行时间失败: {exc}")
                try:
                    await asyncio.sleep(max(3, int(config.get("interval_seconds", 60))))
                except asyncio.CancelledError:
                    break
        logger.info("[定时任务调度] [商品自动上架] 任务循环结束")


# 全局实例获取函数
def get_scheduler_service() -> SchedulerService:
    """获取定时任务调度服务实例"""
    return SchedulerService.get_instance()


