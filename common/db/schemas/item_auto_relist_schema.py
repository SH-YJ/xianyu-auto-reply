"""商品自动上架规则表的幂等建表与字段迁移。

商品自动上架指的是：商品成交并被平台下架后，调用闲鱼 PC 编辑接口把
同一个商品重新上架（参照 pyxianyu 的 reshelf_item 实现），不产生新商品。
"""
from __future__ import annotations

from loguru import logger
from sqlalchemy import text


ITEM_AUTO_RELIST_TABLE_DDL = """
    CREATE TABLE IF NOT EXISTS xy_item_auto_relist_rules (
        id BIGINT PRIMARY KEY AUTO_INCREMENT COMMENT '规则ID',
        owner_id BIGINT NOT NULL COMMENT '所属用户ID',
        account_pk BIGINT NOT NULL DEFAULT 0 COMMENT '关联账号主键',
        account_id VARCHAR(80) NOT NULL COMMENT '闲鱼账号ID',
        item_id VARCHAR(64) NOT NULL COMMENT '闲鱼商品ID',
        enabled TINYINT(1) NOT NULL DEFAULT 0 COMMENT '是否启用自动上架',
        delay_seconds INT NOT NULL DEFAULT 60 COMMENT '成交后等待秒数',
        status VARCHAR(24) NOT NULL DEFAULT 'disabled' COMMENT '规则状态',
        retry_count INT NOT NULL DEFAULT 0 COMMENT '连续失败次数',
        live_check_count INT NOT NULL DEFAULT 0 COMMENT '仍在售复查次数（用于退避）',
        next_retry_at DATETIME NULL COMMENT '下次检查时间',
        last_order_no VARCHAR(64) NULL COMMENT '最近触发订单号',
        last_order_id BIGINT NULL COMMENT '最近触发订单主键',
        last_order_updated_at DATETIME NULL COMMENT '最近触发订单更新时间（游标）',
        last_relisted_at DATETIME NULL COMMENT '最近自动上架成功时间',
        last_error TEXT NULL COMMENT '最近失败原因',
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT '创建时间（北京时间）',
        updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP COMMENT '更新时间（北京时间）',
        UNIQUE KEY uk_item_auto_relist (owner_id, account_id, item_id),
        KEY idx_item_auto_relist_due (enabled, status, next_retry_at),
        KEY idx_item_auto_relist_account_item (account_id, item_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='商品自动上架规则表'
"""

ITEM_AUTO_RELIST_COLUMNS = {
    "owner_id": "BIGINT NOT NULL DEFAULT 0 COMMENT '所属用户ID'",
    "account_pk": "BIGINT NOT NULL DEFAULT 0 COMMENT '关联账号主键'",
    "account_id": "VARCHAR(80) NOT NULL DEFAULT '' COMMENT '闲鱼账号ID'",
    "item_id": "VARCHAR(64) NOT NULL DEFAULT '' COMMENT '闲鱼商品ID'",
    "enabled": "TINYINT(1) NOT NULL DEFAULT 0 COMMENT '是否启用自动上架'",
    "delay_seconds": "INT NOT NULL DEFAULT 60 COMMENT '成交后等待秒数'",
    "status": "VARCHAR(24) NOT NULL DEFAULT 'disabled' COMMENT '规则状态'",
    "retry_count": "INT NOT NULL DEFAULT 0 COMMENT '连续失败次数'",
    "live_check_count": "INT NOT NULL DEFAULT 0 COMMENT '仍在售复查次数（用于退避）'",
    "next_retry_at": "DATETIME NULL COMMENT '下次检查时间'",
    "last_order_no": "VARCHAR(64) NULL COMMENT '最近触发订单号'",
    "last_order_id": "BIGINT NULL COMMENT '最近触发订单主键'",
    "last_order_updated_at": "DATETIME NULL COMMENT '最近触发订单更新时间（游标）'",
    "last_relisted_at": "DATETIME NULL COMMENT '最近自动上架成功时间'",
    "last_error": "TEXT NULL COMMENT '最近失败原因'",
    "created_at": "DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT '创建时间（北京时间）'",
    "updated_at": "DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP COMMENT '更新时间（北京时间）'",
}

ITEM_AUTO_RELIST_INDEXES = {
    "uk_item_auto_relist": "UNIQUE INDEX `uk_item_auto_relist` (owner_id, account_id, item_id)",
    "idx_item_auto_relist_due": "INDEX `idx_item_auto_relist_due` (enabled, status, next_retry_at)",
    "idx_item_auto_relist_account_item": "INDEX `idx_item_auto_relist_account_item` (account_id, item_id)",
}


async def _column_exists(conn, table_name: str, column_name: str) -> bool:
    result = await conn.execute(
        text(
            "SELECT COUNT(*) FROM information_schema.COLUMNS "
            "WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = :table_name "
            "AND COLUMN_NAME = :column_name"
        ),
        {"table_name": table_name, "column_name": column_name},
    )
    return bool(result.scalar())


async def _index_exists(conn, table_name: str, index_name: str) -> bool:
    result = await conn.execute(
        text(
            "SELECT COUNT(*) FROM information_schema.STATISTICS "
            "WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = :table_name "
            "AND INDEX_NAME = :index_name"
        ),
        {"table_name": table_name, "index_name": index_name},
    )
    return bool(result.scalar())


async def ensure_item_auto_relist_schema(conn) -> None:
    """创建商品自动上架规则表，并幂等补齐字段与索引。"""
    table_name = "xy_item_auto_relist_rules"
    await conn.execute(text(ITEM_AUTO_RELIST_TABLE_DDL))

    for column_name, definition in ITEM_AUTO_RELIST_COLUMNS.items():
        if not await _column_exists(conn, table_name, column_name):
            await conn.execute(
                text(f"ALTER TABLE `{table_name}` ADD COLUMN `{column_name}` {definition}")
            )
            logger.info("商品自动上架表补齐字段: {}.{}", table_name, column_name)

    for index_name, definition in ITEM_AUTO_RELIST_INDEXES.items():
        if not await _index_exists(conn, table_name, index_name):
            await conn.execute(text(f"ALTER TABLE `{table_name}` ADD {definition}"))
            logger.info("商品自动上架表补齐索引: {}", index_name)

    logger.info("商品自动上架规则表结构自检完成")
