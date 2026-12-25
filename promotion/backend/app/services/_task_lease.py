"""
promotion 调度循环的 Redis 租约助手

六个自建调度循环（发布/选品/删除规则、素材短链回填、商品ID回写、卡券补偿）的
防重入此前只靠进程内存变量，一旦出现多实例并存（本机 launcher + 服务器部署）
同一轮任务就会双跑。这里提供与 scheduler 服务 `scheduler_task` 租约同一套
机制的轮次租约：抢到 Redis 锁的实例执行本轮，另一实例跳过本轮。

Redis 不可用时按 fail-closed 跳过本轮（与 scheduler/自动续售的既有策略一致），
下一轮重试。手动触发路径（manual_execute_*）不经过本租约，保持人工操作语义。
"""
from __future__ import annotations

import asyncio
from contextlib import asynccontextmanager

from loguru import logger

from common.db.redis_client import distributed_lock

_LEASE_EXPIRE_SECONDS = 60
_LEASE_HEARTBEAT_SECONDS = 20


async def _renew_heartbeat(lock, stop_event: asyncio.Event, label: str) -> None:
    """租约心跳：周期性续期，避免长轮次期间锁自然过期被其他实例抢占"""
    while True:
        try:
            await asyncio.wait_for(stop_event.wait(), timeout=_LEASE_HEARTBEAT_SECONDS)
            return  # 本轮执行结束，正常退出
        except asyncio.TimeoutError:
            pass
        except asyncio.CancelledError:
            raise
        try:
            extended = await lock.extend(_LEASE_EXPIRE_SECONDS)
        except Exception as e:
            logger.warning(f"[promotion:{label}] 租约续期异常: {e}")
            return
        if not extended:
            logger.warning(f"[promotion:{label}] 租约续期失败，本轮可能被其他实例接管")
            return


@asynccontextmanager
async def task_lease(task_code: str, label: str | None = None):
    """任务轮次租约：抢到 Redis 锁才执行本轮，抢不到（另一实例持锁）则跳过本轮。

    用法：
        while True:
            async with task_lease("publish_rule", "发布规则") as locked:
                if locked:
                    try:
                        await _execute_all_rules()
                    except Exception as e:
                        logger.error(f"...: {e}")
            await asyncio.sleep(interval)

    注意：循环体的异常会原样抛出（本助手只负责锁的获取/续期/释放，不吞异常）。
    """
    label = label or task_code
    try:
        # 阶段一：抢锁。此阶段的异常 = Redis 不可用 → fail-closed 跳过本轮。
        cm = distributed_lock(
            f"promotion_task:{task_code}",
            expire=_LEASE_EXPIRE_SECONDS,
            blocking=False,
        )
        lock = await cm.__aenter__()
    except asyncio.CancelledError:
        raise
    except Exception as e:
        logger.warning(f"[promotion:{label}] Redis 调度锁不可用，本轮跳过: {e}")
        yield False
        return

    stop_event = asyncio.Event()
    heartbeat = asyncio.create_task(_renew_heartbeat(lock, stop_event, label))
    try:
        if not lock.is_locked:
            logger.debug(f"[promotion:{label}] 本轮由其他实例持锁执行，跳过")
            yield False
        else:
            yield True
    finally:
        stop_event.set()
        heartbeat.cancel()
        try:
            await heartbeat
        except asyncio.CancelledError:
            pass
        try:
            await cm.__aexit__(None, None, None)
        except Exception as e:
            logger.warning(f"[promotion:{label}] 释放调度锁失败（等待 TTL 自动释放）: {e}")
