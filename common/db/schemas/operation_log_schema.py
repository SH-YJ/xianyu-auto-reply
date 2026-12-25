"""
操作审计日志的幂等启动自检。

功能：
1. 创建并补齐操作审计日志表（xy_operation_logs）
2. 缺表时阻止带病启动
"""
from __future__ import annotations

from loguru import logger
from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncConnection


TABLE_DDLS = {
    "xy_operation_logs": """
        CREATE TABLE IF NOT EXISTS xy_operation_logs (
            id BIGINT PRIMARY KEY AUTO_INCREMENT COMMENT '日志ID',
            owner_id BIGINT NULL COMMENT '操作者用户ID（未认证时为 NULL）',
            operator_name VARCHAR(64) NULL COMMENT '操作者用户名快照',
            module VARCHAR(64) NULL COMMENT '功能模块（权限点模块 code）',
            action VARCHAR(16) NOT NULL DEFAULT 'other' COMMENT '动作：create/update/delete/other',
            summary VARCHAR(255) NULL COMMENT '动作描述',
            http_method VARCHAR(8) NULL COMMENT 'HTTP 方法',
            request_path VARCHAR(512) NULL COMMENT '请求路径',
            target VARCHAR(255) NULL COMMENT '目标资源标识',
            success TINYINT(1) NOT NULL DEFAULT 0 COMMENT '是否成功',
            status_code INT NULL COMMENT 'HTTP 状态码',
            duration_ms INT NULL COMMENT '处理耗时（毫秒）',
            message VARCHAR(512) NULL COMMENT '结果说明或失败原因',
            detail TEXT NULL COMMENT '附加信息（JSON，仅非敏感摘要）',
            client_ip VARCHAR(64) NULL COMMENT '客户端IP',
            created_at DATETIME DEFAULT CURRENT_TIMESTAMP COMMENT '创建时间',
            INDEX idx_ol_owner_created (owner_id, created_at),
            INDEX idx_ol_created_at (created_at),
            INDEX idx_ol_module_action (module, action),
            INDEX idx_ol_success (success)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='操作审计日志表';
    """,
}

REQUIRED_COLUMNS = {
    "xy_operation_logs": (
        "id",
        "owner_id",
        "operator_name",
        "module",
        "action",
        "summary",
        "http_method",
        "request_path",
        "target",
        "success",
        "status_code",
        "duration_ms",
        "message",
        "detail",
        "client_ip",
        "created_at",
    ),
}


async def ensure_operation_log_schema(conn: AsyncConnection) -> None:
    """幂等创建操作审计日志表，失败时向启动入口抛出异常。

    Args:
        conn: 数据库初始化入口提供的异步连接。
    Returns:
        无返回值。
    """
    for table_name, ddl in TABLE_DDLS.items():
        await conn.execute(text(ddl))
        logger.info("✓ 审计表 {} 已就绪", table_name)

    missing: list[str] = []
    for table_name, columns in REQUIRED_COLUMNS.items():
        for column_name in columns:
            exists = await conn.scalar(
                text(
                    "SELECT COUNT(*) FROM information_schema.COLUMNS "
                    "WHERE TABLE_SCHEMA = DATABASE() "
                    "AND TABLE_NAME = :table_name AND COLUMN_NAME = :column_name"
                ),
                {"table_name": table_name, "column_name": column_name},
            )
            if not exists:
                missing.append(f"{table_name}.{column_name}")
    if missing:
        raise RuntimeError(f"审计日志关键字段缺失：{', '.join(missing)}")

    logger.info("操作审计日志表结构自检完成")


__all__ = ["ensure_operation_log_schema"]
