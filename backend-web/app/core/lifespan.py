"""应用生命周期：数据库与 Redis 初始化、后台任务启停、优雅关闭。"""
from __future__ import annotations

import asyncio
import sys
from contextlib import asynccontextmanager
from pathlib import Path

from fastapi import FastAPI
from loguru import logger

from app.core.config import get_settings
from app.modules.system.services.db_backup_log import DbBackupLogService
from common.db.init_database import init_database
from common.db.redis_client import close_redis_client, initialize_redis_client
from common.db.session import async_session_maker

settings = get_settings()


async def check_database_connection():
    """
    检查数据库连接
    
    如果连接失败，记录错误并退出服务
    """
    try:
        from common.db.session import async_engine
        from sqlalchemy import text
        
        logger.info("正在检查数据库连接...")
        async with async_engine.connect() as conn:
            await conn.execute(text("SELECT 1"))
        logger.info("数据库连接成功")
        return True
    except Exception as e:
        logger.error(f"数据库连接失败: {str(e)}")
        logger.error("请检查数据库配置和网络连接")
        logger.error(f"数据库地址: {settings.mysql_host}:{settings.mysql_port}/{settings.mysql_database}")
        return False


@asynccontextmanager
async def lifespan(app: FastAPI):
    """应用生命周期管理"""
    logger.info(f"{settings.project_name} 启动中...")

    # 低内存机器：定期 malloc_trim 归还堆内存给 OS
    from common.core.low_mem import run_malloc_trim_loop
    malloc_trim_task = asyncio.create_task(run_malloc_trim_loop())
    logger.info(f"服务端口: {settings.service_port}")
    logger.info(f"数据库: {settings.mysql_host}:{settings.mysql_port}/{settings.mysql_database}")
    
    # 检查数据库连接
    if not await check_database_connection():
        logger.error("数据库连接失败，服务退出")
        sys.exit(1)

    # 初始化 Redis 健康连接池；失败时按指数退避重试，最终失败则停止启动。
    try:
        await initialize_redis_client()
    except Exception:
        logger.exception("Redis连接初始化失败，服务退出")
        raise
    
    # 初始化数据库（创建表、默认数据等）
    try:
        await init_database()
    except Exception:
        logger.exception("数据库初始化失败，服务退出")
        try:
            await close_redis_client()
        except Exception:
            logger.exception("数据库初始化失败后关闭Redis连接失败")
        raise

    # 删除备份日志时会暂存文件，启动时检查进程退出前是否留下未完成的暂存文件。
    try:
        async with async_session_maker() as session:
            await DbBackupLogService(session).recover_staged_files()
    except Exception:
        logger.exception("恢复数据库备份删除中断时遗留的暂存文件失败")
    
    # 自检 JWT 密钥：从数据库加载或生成强随机密钥并写回配置。
    # 失败时必须阻止启动：不能退回配置默认值签发/验签（空或弱密钥可被用于伪造任意用户令牌）。
    try:
        from app.modules.auth.services.jwt_secret import ensure_jwt_secret_key
        await ensure_jwt_secret_key(settings)
    except Exception as e:
        logger.error(f"JWT 密钥初始化失败，服务退出: {e}")
        raise

    # 初始化服务间 API 令牌，多个服务通过数据库共享同一令牌。
    try:
        from common.utils.crypto.internal_token_service import ensure_internal_api_token
        await ensure_internal_api_token(settings)
    except Exception as e:
        logger.error(f"内部 API 令牌初始化失败: {e}")
        raise

    # 自检 AI 铺货任务：把重启前遗留的进行中任务标记为失败，避免状态永远停在执行中
    try:
        from app.modules.publish.services.ai_listing_task import mark_stale_running_failed
        await mark_stale_running_failed()
    except Exception as e:
        logger.error(f"AI铺货任务自检失败: {e}")

    # 清理重启前遗留的聊天记录导出临时文件（含买家个人数据，超保留期即删）
    try:
        from app.modules.chat.services.chat_new.chat_export_service import _cleanup_stale_files
        _cleanup_stale_files()
    except Exception as e:
        logger.error(f"清理聊天导出临时文件失败: {e}")

    # 从数据库加载日志保留天数配置
    from common.utils.system.logging_utils import apply_db_log_retention, run_db_log_retention_sync
    await apply_db_log_retention()
    log_retention_sync_task = asyncio.create_task(run_db_log_retention_sync())
    
    # 确保上传目录存在
    static_path = Path(settings.static_dir)
    upload_dirs = [
        static_path / "uploads",
        static_path / "uploads" / "face",
        static_path / "uploads" / "default_reply",
        static_path / "uploads" / "item_reply",
        static_path / "uploads" / "keywords",
        static_path / "uploads" / "confirm_receipt",
        static_path / "uploads" / "images",
        static_path / "uploads" / "files",
    ]
    for upload_dir in upload_dirs:
        upload_dir.mkdir(parents=True, exist_ok=True)
    
    logger.info(f"静态文件目录: {static_path.absolute()}")
    logger.info("所有上传子目录已创建")
    
    # 启动 Goofish 定时采集任务（可通过配置禁用）
    if settings.auto_start_crawl_jobs:
        try:
            await start_goofish_crawl_jobs()
        except Exception as e:
            logger.error(f"启动 Goofish 定时采集任务失败: {e}")
    else:
        logger.info("已禁用自动启动Goofish定时采集任务（AUTO_START_CRAWL_JOBS=false）")

    # 启动飞书长连接守护任务（按系统设置自动启停长连接；请求地址模式空转，30 秒一次配置检查）
    feishu_ws_supervisor_task = None
    try:
        from app.modules.notifications.services.feishu_ws_client import run_feishu_ws_supervisor_forever
        feishu_ws_supervisor_task = asyncio.create_task(run_feishu_ws_supervisor_forever())
    except Exception as e:
        logger.error(f"飞书长连接守护任务启动失败（请确认已安装 lark-oapi 依赖）: {e}")

    yield
    
    logger.info(f"{settings.project_name} 关闭中...")
    malloc_trim_task.cancel()
    try:
        await malloc_trim_task
    except asyncio.CancelledError:
        pass
    
    # 停止所有在线聊天IM会话
    try:
        from app.modules.chat.services.chat_new import get_im_session_manager
        chat_manager = get_im_session_manager()
        await chat_manager.disconnect_all()
        logger.info("所有在线聊天IM会话已停止")
    except Exception as e:
        logger.error(f"停止在线聊天IM会话失败: {e}")
    
    # 停止 Goofish 定时采集任务
    try:
        await stop_goofish_crawl_jobs()
    except Exception as e:
        logger.error(f"停止 Goofish 定时采集任务失败: {e}")

    # 停止飞书长连接守护任务（连接线程为 daemon，随进程退出）
    if feishu_ws_supervisor_task is not None:
        feishu_ws_supervisor_task.cancel()
        try:
            await feishu_ws_supervisor_task
        except asyncio.CancelledError:
            pass

    # 关闭HTTP客户端
    from app.core.http_client import close_http_client
    await close_http_client()
    logger.info("HTTP客户端已关闭")

    # 关闭进程级共享 HTTP 会话（通知/AI/数据罗盘等）
    from common.utils.net.shared_http import close_shared_http_sessions
    await close_shared_http_sessions()
    logger.info("共享 HTTP 会话已关闭")

    # 关闭复用的 goofish API 连接池
    from common.services.orders.order_service import close_goofish_connector
    await close_goofish_connector()
    logger.info("goofish API 连接池已关闭")

    # 先释放Redis客户端，再断开全局连接池
    try:
        await close_redis_client()
    except Exception:
        logger.exception("关闭Redis连接失败")

    log_retention_sync_task.cancel()
    try:
        await log_retention_sync_task
    except asyncio.CancelledError:
        pass


async def start_goofish_crawl_jobs():
    """启动所有启用的 Goofish 定时采集任务"""
    from app.modules.monitor.services.crawler import get_goofish_crawl_manager
    from common.db.session import async_session_maker
    from sqlalchemy import select
    from common.models.goofish_crawl_job import GoofishCrawlJob
    
    logger.info("开始加载 Goofish 定时采集任务...")
    
    manager = get_goofish_crawl_manager()
    
    async with async_session_maker() as session:
        # 查询所有启用的任务
        result = await session.execute(
            select(GoofishCrawlJob).where(GoofishCrawlJob.enabled == True)
        )
        jobs = result.scalars().all()
        
        started_count = 0
        for job in jobs:
            try:
                manager.start_job(job_id=job.id)
                started_count += 1
                logger.info(f"已启动 Goofish 采集任务: job_id={job.id}, keyword={job.keyword}")
            except Exception as e:
                logger.error(f"启动 Goofish 采集任务失败: job_id={job.id}, error={e}")
        
        logger.info(f"Goofish 定时采集任务启动完成，共启动 {started_count} 个任务")


async def stop_goofish_crawl_jobs():
    """停止所有 Goofish 定时采集任务"""
    from app.modules.monitor.services.crawler import get_goofish_crawl_manager
    
    try:
        manager = get_goofish_crawl_manager()
        await manager.stop_all()
        logger.info("所有 Goofish 定时采集任务已停止")
    except Exception as e:
        logger.error(f"停止 Goofish 定时采集任务失败: {e}")
