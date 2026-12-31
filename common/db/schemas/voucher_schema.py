"""团购券配置相关表的幂等建表与结构迁移。

功能：
1. 创建团购券配置主表 xy_voucher_configs
2. 为 xy_catalog_items 补齐 voucher_config_id 绑定列与索引
3. 将旧版挂在 item_id 上的团购券子表（配置-门店/套餐/使用规则）迁移为 config_id 结构：
   - 空表直接重建为新结构
   - 有数据时按 distinct item_id（及多 owner 场景按 item_id+owner_id）建立配置并回填，
     多 owner 时把同一份旧数据复制到每个 owner 的配置，各自回填自己的目录行，不丢数据
   - 孤儿 item_id（目录表无对应行）仍建配置（owner_id=0，仅超管可见）并打 warning 列出
4. 重跑幂等：迁移已有配置同时参考目录绑定与子表已有 config_id，避免半迁移状态产生重复配置
5. 补齐新增索引/唯一键
6. FAQ 共享库迁移：xy_faq 增加 owner_id、创建商品关联表 xy_faq_items，
   旧 item_id 维度 FAQ 幂等迁移为 owner_id + 关联关系（多 owner 复制 FAQ，孤儿归属 owner_id=0）
"""
from __future__ import annotations

from loguru import logger
from sqlalchemy import bindparam, text

VOUCHER_TABLES_DDL = {
    "xy_voucher_configs": """
        CREATE TABLE IF NOT EXISTS xy_voucher_configs (
            id BIGINT PRIMARY KEY AUTO_INCREMENT COMMENT '配置ID',
            owner_id BIGINT NOT NULL COMMENT '所属用户ID',
            name VARCHAR(100) NOT NULL COMMENT '配置名称',
            description VARCHAR(500) DEFAULT NULL COMMENT '配置说明',
            created_at DATETIME DEFAULT CURRENT_TIMESTAMP COMMENT '创建时间',
            updated_at DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP COMMENT '更新时间',
            INDEX idx_voucher_config_owner_id (owner_id)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='团购券配置表';
    """,
    "xy_voucher_product_stores": """
        CREATE TABLE IF NOT EXISTS xy_voucher_product_stores (
            id BIGINT PRIMARY KEY AUTO_INCREMENT COMMENT '关联ID',
            config_id BIGINT NOT NULL COMMENT '团购券配置ID（关联 xy_voucher_configs.id）',
            store_id BIGINT NOT NULL COMMENT '门店ID（关联 xy_voucher_stores.id）',
            usable TINYINT(1) NOT NULL DEFAULT 1 COMMENT '该配置券在此门店是否可用',
            created_at DATETIME DEFAULT CURRENT_TIMESTAMP COMMENT '创建时间',
            updated_at DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP COMMENT '更新时间',
            INDEX idx_vps_store_id (store_id),
            UNIQUE KEY uk_vps_config_store (config_id, store_id)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='团购券配置-门店关联表';
    """,
    "xy_voucher_packages": """
        CREATE TABLE IF NOT EXISTS xy_voucher_packages (
            id BIGINT PRIMARY KEY AUTO_INCREMENT COMMENT '套餐ID',
            config_id BIGINT NOT NULL COMMENT '团购券配置ID（关联 xy_voucher_configs.id）',
            package_name VARCHAR(200) NOT NULL COMMENT '套餐名称',
            people_count INT DEFAULT NULL COMMENT '适用人数（可空）',
            package_content TEXT DEFAULT NULL COMMENT '套餐内容明细',
            price DECIMAL(10,2) DEFAULT NULL COMMENT '套餐价格（元）',
            sort_order INT NOT NULL DEFAULT 0 COMMENT '排序序号（越小越靠前）',
            status VARCHAR(20) NOT NULL DEFAULT 'active' COMMENT '状态：active-生效，inactive-停用',
            created_at DATETIME DEFAULT CURRENT_TIMESTAMP COMMENT '创建时间',
            updated_at DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP COMMENT '更新时间',
            INDEX idx_voucher_package_config_id (config_id)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='团购券套餐表';
    """,
    "xy_voucher_usage_rules": """
        CREATE TABLE IF NOT EXISTS xy_voucher_usage_rules (
            id BIGINT PRIMARY KEY AUTO_INCREMENT COMMENT '规则ID',
            config_id BIGINT NOT NULL COMMENT '团购券配置ID（关联 xy_voucher_configs.id）',
            validity_start DATETIME DEFAULT NULL COMMENT '有效期开始时间',
            validity_end DATETIME DEFAULT NULL COMMENT '有效期结束时间',
            available_days JSON DEFAULT NULL COMMENT '可用日期，如 [\"周一\"..\"周日\"] 或说明文本数组',
            time_slots JSON DEFAULT NULL COMMENT '可用时段（JSON 数组，如 [\"11:00-14:00\"]）',
            holiday_limit TEXT DEFAULT NULL COMMENT '节假日使用限制说明',
            need_booking TINYINT(1) NOT NULL DEFAULT 0 COMMENT '是否需要提前预约',
            room_limit TEXT DEFAULT NULL COMMENT '房间/包间限制说明',
            stacking TEXT DEFAULT NULL COMMENT '叠加使用规则说明',
            redeem_method TEXT DEFAULT NULL COMMENT '核销方式说明',
            refund_policy TEXT DEFAULT NULL COMMENT '退款政策说明',
            source VARCHAR(120) DEFAULT NULL COMMENT '数据来源说明（如 商家确认/商品页）',
            confirmed_at DATETIME DEFAULT NULL COMMENT '规则确认时间',
            created_at DATETIME DEFAULT CURRENT_TIMESTAMP COMMENT '创建时间',
            updated_at DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP COMMENT '更新时间',
            UNIQUE KEY uk_vur_config_id (config_id)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='团购券使用规则表';
    """,
}

# FAQ 共享库新增表 DDL（fresh install 与存量迁移共用同一份定义）
FAQ_TABLES_DDL = {
    "xy_faq_items": """
        CREATE TABLE IF NOT EXISTS xy_faq_items (
            id BIGINT PRIMARY KEY AUTO_INCREMENT COMMENT '关联ID',
            owner_id BIGINT NOT NULL COMMENT '商品所属用户ID（xy_catalog_items.owner_id）',
            item_id VARCHAR(64) NOT NULL COMMENT '闲鱼商品ID',
            faq_id BIGINT NOT NULL COMMENT 'FAQ ID（关联 xy_faq.id）',
            created_at DATETIME DEFAULT CURRENT_TIMESTAMP COMMENT '创建时间',
            updated_at DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP COMMENT '更新时间',
            UNIQUE KEY uk_faq_item (faq_id, owner_id, item_id),
            INDEX idx_faq_item_owner_item (owner_id, item_id),
            INDEX idx_faq_item_faq_id (faq_id)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='团购券FAQ-商品关联表';
    """,
}

_CHILD_TABLES = (
    "xy_voucher_product_stores",
    "xy_voucher_packages",
    "xy_voucher_usage_rules",
)

# 旧结构索引名（迁移时需删除，避免旧 item_id 唯一约束阻塞多 owner 复制与结构切换）
_LEGACY_INDEXES = {
    "xy_voucher_product_stores": ("uk_vps_item_store",),
    "xy_voucher_packages": ("idx_voucher_package_item_id",),
    "xy_voucher_usage_rules": ("uk_vur_item_id",),
}

# 新结构需补齐的索引/唯一键（DDL 中已有，存量表迁移后补齐）
_NEW_INDEXES = {
    "xy_voucher_configs": {
        "idx_voucher_config_owner_id": "INDEX `idx_voucher_config_owner_id` (`owner_id`)",
    },
    "xy_catalog_items": {
        "idx_cat_voucher_config_id": "INDEX `idx_cat_voucher_config_id` (`voucher_config_id`)",
    },
    "xy_voucher_product_stores": {
        "idx_vps_store_id": "INDEX `idx_vps_store_id` (`store_id`)",
        "uk_vps_config_store": "UNIQUE KEY `uk_vps_config_store` (`config_id`, `store_id`)",
    },
    "xy_voucher_packages": {
        "idx_voucher_package_config_id": "INDEX `idx_voucher_package_config_id` (`config_id`)",
    },
    "xy_voucher_usage_rules": {
        "uk_vur_config_id": "UNIQUE KEY `uk_vur_config_id` (`config_id`)",
    },
}

# 多 owner 复制旧数据时需原样复制的业务字段（不含 id/config_id，item_id 单独随复制写入）
_COPY_COLUMNS = {
    "xy_voucher_product_stores": (
        "store_id", "usable", "created_at", "updated_at",
    ),
    "xy_voucher_packages": (
        "package_name", "people_count", "package_content", "price",
        "sort_order", "status", "created_at", "updated_at",
    ),
    "xy_voucher_usage_rules": (
        "validity_start", "validity_end", "available_days", "time_slots",
        "holiday_limit", "need_booking", "room_limit", "stacking",
        "redeem_method", "refund_policy", "source", "confirmed_at",
        "created_at", "updated_at",
    ),
}


async def _table_exists(conn, table_name: str) -> bool:
    result = await conn.execute(
        text(
            "SELECT COUNT(*) FROM information_schema.TABLES "
            "WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = :table_name"
        ),
        {"table_name": table_name},
    )
    return bool(result.scalar())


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


async def _load_catalog_info(
    conn, item_ids: list[str]
) -> tuple[dict[str, set[int]], dict[tuple[str, int], int]]:
    """查询 item_id 关联的目录 owner 集合及各 (item_id, owner_id) 已绑定的配置ID"""
    owners: dict[str, set[int]] = {}
    bindings: dict[tuple[str, int], int] = {}
    if not item_ids:
        return owners, bindings
    catalog_stmt = text(
        "SELECT item_id, owner_id, voucher_config_id FROM xy_catalog_items "
        "WHERE item_id IN :item_ids ORDER BY id ASC"
    ).bindparams(bindparam("item_ids", expanding=True))
    for start in range(0, len(item_ids), 500):
        chunk = item_ids[start:start + 500]
        rows = (await conn.execute(catalog_stmt, {"item_ids": chunk})).all()
        for item_id_value, owner_id_value, voucher_config_id_value in rows:
            if item_id_value is None or owner_id_value is None:
                continue
            item_id_text = str(item_id_value)
            owner_id = int(owner_id_value)
            owners.setdefault(item_id_text, set()).add(owner_id)
            if voucher_config_id_value is not None:
                bindings.setdefault((item_id_text, owner_id), int(voucher_config_id_value))
    return owners, bindings


async def _load_config_owners(conn, config_ids: set[int]) -> dict[int, int]:
    """查询配置ID -> owner_id（用于识别子表已有 config_id 的归属与复用）"""
    owner_map: dict[int, int] = {}
    sorted_ids = sorted(config_ids)
    if not sorted_ids:
        return owner_map
    config_stmt = text(
        "SELECT id, owner_id FROM xy_voucher_configs WHERE id IN :config_ids"
    ).bindparams(bindparam("config_ids", expanding=True))
    for start in range(0, len(sorted_ids), 500):
        chunk = sorted_ids[start:start + 500]
        rows = (await conn.execute(config_stmt, {"config_ids": chunk})).all()
        for config_id_value, owner_id_value in rows:
            if config_id_value is not None and owner_id_value is not None:
                owner_map[int(config_id_value)] = int(owner_id_value)
    return owner_map


async def _collect_child_config_refs(
    conn, pending_tables: list[str]
) -> dict[str, set[int]]:
    """收集子表中已存在的 item_id -> config_id 引用（半迁移状态重跑时复用）"""
    refs: dict[str, set[int]] = {}
    for table_name in pending_tables:
        rows = (
            await conn.execute(
                text(
                    f"SELECT DISTINCT item_id, config_id FROM `{table_name}` "
                    "WHERE item_id IS NOT NULL AND config_id IS NOT NULL"
                )
            )
        ).all()
        for item_id_value, config_id_value in rows:
            if item_id_value is None or config_id_value is None:
                continue
            refs.setdefault(str(item_id_value), set()).add(int(config_id_value))
    return refs


async def _create_migrated_config(conn, owner_id: int, item_id: str) -> int:
    """为旧版 item_id 创建迁移配置，返回新配置ID"""
    result = await conn.execute(
        text(
            "INSERT INTO xy_voucher_configs (owner_id, name, description) "
            "VALUES (:owner_id, :name, :description)"
        ),
        {
            "owner_id": owner_id,
            "name": f"自动迁移配置-{item_id}"[:100],
            "description": "由旧版商品维度团购券数据自动迁移创建",
        },
    )
    return int(result.lastrowid)


async def _migrate_legacy_child_tables(conn) -> None:
    """把旧版 item_id 子表迁移为 config_id 结构（幂等，多 owner 复制数据，绝不静默丢数据）"""
    rebuild_empty_tables: list[str] = []
    pending_add_column: list[str] = []
    pending: list[str] = []
    for table_name in _CHILD_TABLES:
        if not await _table_exists(conn, table_name):
            continue
        has_item_id = await _column_exists(conn, table_name, "item_id")
        has_config_id = await _column_exists(conn, table_name, "config_id")
        if not has_item_id and not has_config_id:
            raise RuntimeError(
                f"团购券子表 {table_name} 缺少 item_id/config_id 列，结构异常，已中止自动迁移"
            )
        if not has_item_id:
            continue  # 已是新结构
        if has_config_id:
            # 部分迁移状态：仍有待回填行时必须保证 item_id 可映射（预检失败不改旧结构/旧索引）
            unmappable_count = int(
                (
                    await conn.execute(
                        text(
                            f"SELECT COUNT(*) FROM `{table_name}` "
                            "WHERE config_id IS NULL AND item_id IS NULL"
                        )
                    )
                ).scalar()
                or 0
            )
            if unmappable_count:
                raise RuntimeError(
                    f"团购券配置迁移预检失败：{table_name} 有 {unmappable_count} 行"
                    " config_id 为空且缺少 item_id，无法映射到配置；"
                    "已保留旧表结构与索引，请人工核查后重试"
                )
            pending.append(table_name)
            continue
        row_count = int(
            (await conn.execute(text(f"SELECT COUNT(*) FROM `{table_name}`"))).scalar() or 0
        )
        if row_count == 0:
            rebuild_empty_tables.append(table_name)
            continue
        # 旧结构可直接校验待回填行都具备 item_id；任一不可映射则中止，保留旧 schema 可重试
        unmappable_count = int(
            (
                await conn.execute(
                    text(f"SELECT COUNT(*) FROM `{table_name}` WHERE item_id IS NULL")
                )
            ).scalar()
            or 0
        )
        if unmappable_count:
            raise RuntimeError(
                f"团购券配置迁移预检失败：{table_name} 有 {unmappable_count} 行缺少 item_id，"
                "无法映射到配置；已保留旧表结构与索引，请人工核查后重试"
            )
        pending_add_column.append(table_name)
        pending.append(table_name)

    # 所有表预检通过后再执行结构变更（空表重建 / 新增可空 config_id 列）与删除旧索引；
    # 预检失败时旧 schema、旧数据与旧唯一索引均保持原样，修复数据后可直接重试
    for table_name in rebuild_empty_tables:
        # 空表没有数据需要保留，直接重建为新结构
        await conn.execute(text(f"DROP TABLE `{table_name}`"))
        await conn.execute(text(VOUCHER_TABLES_DDL[table_name]))
        logger.info("团购券配置迁移：{} 为空表，已重建为新结构", table_name)
    for table_name in pending_add_column:
        # 先加可空列用于回填，校验全部映射成功后再收紧为 NOT NULL
        await conn.execute(
            text(
                f"ALTER TABLE `{table_name}` ADD COLUMN `config_id` BIGINT DEFAULT NULL "
                "COMMENT '团购券配置ID（关联 xy_voucher_configs.id）' AFTER `id`"
            )
        )

    if not pending:
        return

    original_counts: dict[str, int] = {}
    item_ids_set: set[str] = set()
    for table_name in pending:
        original_counts[table_name] = int(
            (await conn.execute(text(f"SELECT COUNT(*) FROM `{table_name}`"))).scalar() or 0
        )
        rows = (
            await conn.execute(
                text(f"SELECT DISTINCT item_id FROM `{table_name}` WHERE item_id IS NOT NULL")
            )
        ).all()
        item_ids_set.update(str(row[0]) for row in rows if row[0] is not None)
    item_ids = sorted(item_ids_set)

    # 旧 item_id 唯一约束会阻塞多 owner 数据复制，先删除旧索引，新唯一键在结构自检阶段补齐
    for table_name in pending:
        for legacy_index in _LEGACY_INDEXES.get(table_name, ()):
            if await _index_exists(conn, table_name, legacy_index):
                await conn.execute(
                    text(f"ALTER TABLE `{table_name}` DROP INDEX `{legacy_index}`")
                )
                logger.info("团购券配置迁移：{} 删除旧索引 {}", table_name, legacy_index)

    targets_by_item: dict[str, list[tuple[int, int]]] = {}
    if item_ids:
        catalog_owners, catalog_bindings = await _load_catalog_info(conn, item_ids)
        child_refs = await _collect_child_config_refs(conn, pending)
        candidate_config_ids: set[int] = set(catalog_bindings.values())
        for config_ids in child_refs.values():
            candidate_config_ids.update(config_ids)
        config_owners = await _load_config_owners(conn, candidate_config_ids)

        # 已有配置映射：同时参考子表已有 config_id 与目录已绑定 voucher_config_id
        existing_map: dict[tuple[str, int], set[int]] = {}
        for item_id_text, config_ids in child_refs.items():
            for config_id in config_ids:
                owner_id = config_owners.get(config_id)
                if owner_id is not None:
                    existing_map.setdefault((item_id_text, owner_id), set()).add(config_id)
        for (item_id_text, owner_id), config_id in catalog_bindings.items():
            if config_owners.get(config_id) == owner_id:
                existing_map.setdefault((item_id_text, owner_id), set()).add(config_id)

        created_configs = 0
        reused_configs = 0
        orphan_ids: list[str] = []
        for item_id_text in item_ids:
            owners = sorted(catalog_owners.get(item_id_text, set()))
            if not owners:
                # 孤儿 item_id：目录表无归属行，建/复用 owner_id=0 配置（仅超管可见）
                orphan_ids.append(item_id_text)
                candidates = sorted(
                    {
                        config_id
                        for (mapped_item_id, _), config_ids in existing_map.items()
                        if mapped_item_id == item_id_text
                        for config_id in config_ids
                    }
                )
                zero_owner_candidates = [
                    config_id
                    for config_id in candidates
                    if config_owners.get(config_id) == 0
                ]
                if zero_owner_candidates:
                    chosen = zero_owner_candidates[0]
                elif candidates:
                    chosen = candidates[0]
                else:
                    chosen = await _create_migrated_config(conn, 0, item_id_text)
                    created_configs += 1
                if zero_owner_candidates or candidates:
                    reused_configs += 1
                targets_by_item[item_id_text] = [(config_owners.get(chosen, 0), chosen)]
                continue

            targets: list[tuple[int, int]] = []
            for owner_id in owners:
                existing_config_ids = sorted(existing_map.get((item_id_text, owner_id), set()))
                bound_config_id = catalog_bindings.get((item_id_text, owner_id))
                if bound_config_id is not None and config_owners.get(bound_config_id) == owner_id:
                    chosen = bound_config_id
                elif existing_config_ids:
                    chosen = existing_config_ids[0]
                else:
                    chosen = None
                if chosen is None:
                    chosen = await _create_migrated_config(conn, owner_id, item_id_text)
                    created_configs += 1
                else:
                    reused_configs += 1
                targets.append((owner_id, chosen))
            targets_by_item[item_id_text] = targets

        if orphan_ids:
            logger.warning(
                "团购券配置迁移：以下 item_id 在 xy_catalog_items 中无归属记录，"
                "已创建/复用仅超管可见的配置（新配置 owner_id=0），请人工核对归属：{}",
                ", ".join(orphan_ids),
            )
        logger.info(
            "团购券配置迁移：处理 item_id {} 个，新建配置 {} 个，复用已有配置 {} 个",
            len(item_ids), created_configs, reused_configs,
        )

        for table_name in pending:
            columns = _COPY_COLUMNS[table_name]
            cols_sql = ", ".join(f"`{col}`" for col in columns)
            src_cols = ", ".join(f"src.`{col}`" for col in columns)
            for item_id_text in item_ids:
                targets = targets_by_item[item_id_text]
                target_config_ids = [config_id for _, config_id in targets]
                existing_rows = (
                    await conn.execute(
                        text(
                            f"SELECT DISTINCT config_id FROM `{table_name}` "
                            "WHERE item_id = :item_id AND config_id IS NOT NULL"
                        ),
                        {"item_id": item_id_text},
                    )
                ).all()
                existing_config_ids = {
                    int(row[0]) for row in existing_rows if row[0] is not None
                }
                primary_config_id = next(
                    (cid for cid in target_config_ids if cid in existing_config_ids),
                    target_config_ids[0],
                )
                # 把 NULL 或游离配置行收敛到主配置（多 owner 时保留已归属其他目标配置的行）
                target_ids_sql = ", ".join(str(int(cid)) for cid in target_config_ids)
                await conn.execute(
                    text(
                        f"UPDATE `{table_name}` SET config_id = :primary_config_id "
                        "WHERE item_id = :item_id AND (config_id IS NULL "
                        f"OR config_id NOT IN ({target_ids_sql}))"
                    ),
                    {"primary_config_id": primary_config_id, "item_id": item_id_text},
                )
                # 多 owner：同一份旧数据复制到每个 owner 自己的配置
                for _, target_config_id in targets:
                    if target_config_id == primary_config_id:
                        continue
                    existing_target_count = int(
                        (
                            await conn.execute(
                                text(
                                    f"SELECT COUNT(*) FROM `{table_name}` "
                                    "WHERE item_id = :item_id AND config_id = :config_id"
                                ),
                                {"item_id": item_id_text, "config_id": target_config_id},
                            )
                        ).scalar()
                        or 0
                    )
                    if existing_target_count:
                        continue
                    await conn.execute(
                        text(
                            f"INSERT INTO `{table_name}` (`config_id`, `item_id`, {cols_sql}) "
                            f"SELECT :config_id, :item_id, {src_cols} FROM `{table_name}` src "
                            "WHERE src.item_id = :item_id AND src.config_id = :primary_config_id"
                        ),
                        {
                            "config_id": target_config_id,
                            "item_id": item_id_text,
                            "primary_config_id": primary_config_id,
                        },
                    )

        # 回填目录绑定：每个 owner 的目录行绑定自己的配置（含纠正半迁移状态的不一致绑定）
        for item_id_text in item_ids:
            for owner_id, config_id in targets_by_item[item_id_text]:
                await conn.execute(
                    text(
                        "UPDATE xy_catalog_items SET voucher_config_id = :config_id "
                        "WHERE item_id = :item_id AND owner_id = :owner_id "
                        "AND (voucher_config_id IS NULL OR voucher_config_id <> :config_id)"
                    ),
                    {
                        "config_id": config_id,
                        "item_id": item_id_text,
                        "owner_id": owner_id,
                    },
                )

    for table_name in pending:
        null_count = int(
            (
                await conn.execute(
                    text(f"SELECT COUNT(*) FROM `{table_name}` WHERE config_id IS NULL")
                )
            ).scalar()
            or 0
        )
        if null_count:
            raise RuntimeError(
                f"团购券配置迁移失败：{table_name} 仍有 {null_count} 行无法映射到配置"
                "（item_id 为空或缺失），已保留旧列与数据，请人工核查后重启"
            )
        nullable = (
            await conn.execute(
                text(
                    "SELECT IS_NULLABLE FROM information_schema.COLUMNS "
                    "WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = :table_name "
                    "AND COLUMN_NAME = 'config_id'"
                ),
                {"table_name": table_name},
            )
        ).scalar()
        if nullable == "YES":
            await conn.execute(
                text(
                    f"ALTER TABLE `{table_name}` MODIFY COLUMN `config_id` BIGINT NOT NULL "
                    "COMMENT '团购券配置ID（关联 xy_voucher_configs.id）'"
                )
            )
        for legacy_index in _LEGACY_INDEXES.get(table_name, ()):
            if await _index_exists(conn, table_name, legacy_index):
                await conn.execute(
                    text(f"ALTER TABLE `{table_name}` DROP INDEX `{legacy_index}`")
                )
                logger.info("团购券配置迁移：{} 删除旧索引 {}", table_name, legacy_index)
        if await _column_exists(conn, table_name, "item_id"):
            await conn.execute(text(f"ALTER TABLE `{table_name}` DROP COLUMN `item_id`"))
            logger.info("团购券配置迁移：{} 删除旧列 item_id", table_name)
        final_count = int(
            (await conn.execute(text(f"SELECT COUNT(*) FROM `{table_name}`"))).scalar() or 0
        )
        logger.info(
            "团购券配置迁移：{} 完成（原 {} 行，迁移后 {} 行）",
            table_name, original_counts.get(table_name, 0), final_count,
        )


async def _load_item_owners(conn, item_id: str) -> list[int]:
    """查询 item_id 在商品目录中的所有者列表（去重、升序）"""
    rows = (
        await conn.execute(
            text(
                "SELECT DISTINCT owner_id FROM xy_catalog_items "
                "WHERE item_id = :item_id AND owner_id IS NOT NULL "
                "ORDER BY owner_id ASC"
            ),
            {"item_id": item_id},
        )
    ).all()
    return [int(row[0]) for row in rows if row[0] is not None]


async def _insert_faq_item_mapping(
    conn, owner_id: int, item_id: str, faq_id: int
) -> None:
    """并发安全写入 FAQ-商品关联（仅迁移使用）。

    依赖 uk_faq_item 唯一键 + INSERT IGNORE：重复/并发写入时静默跳过冲突行。
    """
    await conn.execute(
        text(
            "INSERT IGNORE INTO xy_faq_items (owner_id, item_id, faq_id) "
            "VALUES (:owner_id, :item_id, :faq_id)"
        ),
        {"owner_id": owner_id, "item_id": item_id, "faq_id": faq_id},
    )


async def _migrate_faq_schema(conn) -> None:
    """FAQ 共享库结构迁移（幂等）：xy_faq 增加 owner_id + 创建 xy_faq_items，
    并把旧版 item_id 维度 FAQ 迁移为 owner_id + 商品关联关系。

    旧数据迁移规则：
    - item_id 为 NULL：保留 owner_id=NULL，作为旧版通用 FAQ（日志输出数量）；
    - item_id 为空串/纯空白：视为无效 item 绑定，归属 owner_id=0（仅管理员可见），
      不建商品关联并 warning 列出 FAQ id；
    - item_id 非空且目录有归属：首个 owner 承接原 FAQ（owner_id=首 owner）并建立关联；
      其他 owner 复制一份 FAQ 并建立各自关联（复制前按 owner+item+问题+意图码+答案模板
      做幂等检查，避免同问题不同答案被误判重复）；
    - item_id 非空但目录无归属（孤儿）：FAQ 归属 owner_id=0（仅管理员可见），建立关联并 warning。
    删旧索引/旧列前校验旧 item_id 非空行的 owner_id 均非 NULL，否则中止迁移保留原结构；
    删旧索引/旧列对并发已删除场景做容忍（复查对象确已不存在则跳过）。
    """
    if not await _table_exists(conn, "xy_faq"):
        return
    if not await _column_exists(conn, "xy_faq", "owner_id"):
        try:
            await conn.execute(
                text(
                    "ALTER TABLE `xy_faq` ADD COLUMN `owner_id` BIGINT DEFAULT NULL "
                    "COMMENT '所属用户ID（NULL=通用FAQ，所有用户可用，仅管理员维护）' AFTER `id`"
                )
            )
            logger.info("FAQ 共享库迁移：xy_faq 新增 owner_id 列")
        except Exception as exc:
            # 并发启动且命名锁未取得时，其他实例可能已先添加该列；复查不存在则原样抛出
            if not await _column_exists(conn, "xy_faq", "owner_id"):
                raise
            logger.info(
                "FAQ 共享库迁移：xy_faq.owner_id 已由其他实例添加，跳过（{}）", exc
            )
    if not await _table_exists(conn, "xy_faq_items"):
        await conn.execute(text(FAQ_TABLES_DDL["xy_faq_items"]))
        logger.info("FAQ 共享库迁移：创建表 xy_faq_items")

    if await _column_exists(conn, "xy_faq", "item_id"):
        null_item_count = int(
            (
                await conn.execute(
                    text("SELECT COUNT(*) FROM xy_faq WHERE item_id IS NULL")
                )
            ).scalar()
            or 0
        )
        rows = (
            await conn.execute(
                text(
                    "SELECT id, item_id, intent_code, canonical_question, answer_template "
                    "FROM xy_faq WHERE item_id IS NOT NULL ORDER BY id ASC"
                )
            )
        ).all()
        orphan_item_ids: set[str] = set()
        blank_faq_ids: list[int] = []
        migrated_rows = 0
        copied_faqs = 0
        for (
            faq_id_value,
            raw_item_id,
            intent_code,
            canonical_question,
            answer_template,
        ) in rows:
            faq_id = int(faq_id_value)
            item_id = str(raw_item_id).strip() if raw_item_id is not None else ""
            if not item_id:
                # 空串/纯空白：无效 item 绑定，归属 owner_id=0（仅管理员可见），不建 mapping，
                # 避免默默变为所有用户可用的全局通用 FAQ
                blank_faq_ids.append(faq_id)
                await conn.execute(
                    text("UPDATE xy_faq SET owner_id = 0 WHERE id = :faq_id"),
                    {"faq_id": faq_id},
                )
                continue

            owners = await _load_item_owners(conn, item_id)
            if not owners:
                # 孤儿 item_id：FAQ 归属 owner_id=0，仅管理员可见，不向普通用户泄漏
                orphan_item_ids.add(item_id)
                await conn.execute(
                    text("UPDATE xy_faq SET owner_id = 0 WHERE id = :faq_id"),
                    {"faq_id": faq_id},
                )
                await _insert_faq_item_mapping(conn, 0, item_id, faq_id)
                migrated_rows += 1
                continue

            primary_owner = owners[0]
            await conn.execute(
                text("UPDATE xy_faq SET owner_id = :owner_id WHERE id = :faq_id"),
                {"owner_id": primary_owner, "faq_id": faq_id},
            )
            await _insert_faq_item_mapping(conn, primary_owner, item_id, faq_id)
            migrated_rows += 1

            for owner_id in owners[1:]:
                existing_faq_id = (
                    await conn.execute(
                        text(
                            "SELECT m.faq_id FROM xy_faq_items m "
                            "JOIN xy_faq f ON f.id = m.faq_id "
                            "WHERE m.owner_id = :owner_id AND m.item_id = :item_id "
                            "AND f.owner_id = :owner_id AND f.intent_code = :intent_code "
                            "AND f.canonical_question = :canonical_question "
                            "AND f.answer_template = :answer_template LIMIT 1"
                        ),
                        {
                            "owner_id": owner_id,
                            "item_id": item_id,
                            "intent_code": intent_code,
                            "canonical_question": canonical_question,
                            "answer_template": answer_template,
                        },
                    )
                ).scalar()
                if existing_faq_id is not None:
                    continue
                copy_result = await conn.execute(
                    text(
                        "INSERT INTO xy_faq (owner_id, intent_code, canonical_question, variants, "
                        "answer_template, required_data, review_status, source_message_ids, "
                        "enabled, created_at, updated_at) "
                        "SELECT :owner_id, intent_code, canonical_question, variants, "
                        "answer_template, required_data, review_status, source_message_ids, "
                        "enabled, created_at, updated_at "
                        "FROM xy_faq WHERE id = :source_id"
                    ),
                    {"owner_id": owner_id, "source_id": faq_id},
                )
                new_faq_id = int(copy_result.lastrowid)
                await _insert_faq_item_mapping(conn, owner_id, item_id, new_faq_id)
                copied_faqs += 1

        # 完整性校验：所有旧 item_id 非空行必须已设置 owner_id（NULL 仅允许旧通用 FAQ）
        unmigrated_count = int(
            (
                await conn.execute(
                    text(
                        "SELECT COUNT(*) FROM xy_faq "
                        "WHERE item_id IS NOT NULL AND owner_id IS NULL"
                    )
                )
            ).scalar()
            or 0
        )
        if unmigrated_count:
            raise RuntimeError(
                f"FAQ 共享库迁移失败：仍有 {unmigrated_count} 条旧 item_id FAQ 未设置 owner_id，"
                "已保留旧列与旧数据，请人工核查后重试"
            )

        if await _index_exists(conn, "xy_faq", "idx_faq_item_id"):
            try:
                await conn.execute(text("ALTER TABLE `xy_faq` DROP INDEX `idx_faq_item_id`"))
                logger.info("FAQ 共享库迁移：删除旧索引 xy_faq.idx_faq_item_id")
            except Exception as exc:
                if await _index_exists(conn, "xy_faq", "idx_faq_item_id"):
                    raise
                logger.info(
                    "FAQ 共享库迁移：xy_faq.idx_faq_item_id 已由其他实例删除，跳过（{}）", exc
                )
        try:
            await conn.execute(text("ALTER TABLE `xy_faq` DROP COLUMN `item_id`"))
        except Exception as exc:
            if await _column_exists(conn, "xy_faq", "item_id"):
                raise
            logger.info(
                "FAQ 共享库迁移：xy_faq.item_id 已由其他实例删除，跳过（{}）", exc
            )
        logger.info(
            "FAQ 共享库迁移：处理旧 item_id FAQ {} 条，复制多归属 FAQ {} 条，"
            "保留旧通用 FAQ（item_id IS NULL）{} 条，已删除旧列 item_id",
            migrated_rows, copied_faqs, null_item_count,
        )
        if blank_faq_ids:
            logger.warning(
                "FAQ 共享库迁移：以下 FAQ 的 item_id 为空串/纯空白，已归属 owner_id=0"
                "（仅管理员可见，不建商品关联），请人工核对：{}",
                ", ".join(str(fid) for fid in blank_faq_ids),
            )
        if orphan_item_ids:
            logger.warning(
                "FAQ 共享库迁移：以下 item_id 在 xy_catalog_items 中无归属记录，"
                "FAQ 已归属 owner_id=0（仅管理员可见），请人工核对归属：{}",
                ", ".join(sorted(orphan_item_ids)),
            )

    if not await _index_exists(conn, "xy_faq", "idx_faq_owner_id"):
        await conn.execute(
            text("ALTER TABLE `xy_faq` ADD INDEX `idx_faq_owner_id` (`owner_id`)")
        )
        logger.info("FAQ 共享库迁移：补齐索引 xy_faq.idx_faq_owner_id")


async def ensure_voucher_schema(conn) -> None:
    """创建团购券配置表并幂等迁移旧版 item_id 子表结构与索引。"""
    await conn.execute(text(VOUCHER_TABLES_DDL["xy_voucher_configs"]))

    if not await _table_exists(conn, "xy_catalog_items"):
        raise RuntimeError("xy_catalog_items 表不存在，无法补齐团购券配置绑定字段")
    if not await _column_exists(conn, "xy_catalog_items", "voucher_config_id"):
        await conn.execute(
            text(
                "ALTER TABLE `xy_catalog_items` ADD COLUMN `voucher_config_id` BIGINT DEFAULT NULL "
                "COMMENT '绑定的团购券配置ID（xy_voucher_configs.id）'"
            )
        )
        logger.info("团购券配置：xy_catalog_items 补齐字段 voucher_config_id")

    await _migrate_legacy_child_tables(conn)

    for table_name in _CHILD_TABLES:
        if not await _table_exists(conn, table_name):
            await conn.execute(text(VOUCHER_TABLES_DDL[table_name]))
            logger.info("团购券配置：创建表 {}", table_name)

    # 废弃字段清理：门店限制备注 usage_note 已下线，存量表存在该列时幂等删除
    if await _column_exists(conn, "xy_voucher_product_stores", "usage_note"):
        try:
            await conn.execute(
                text("ALTER TABLE `xy_voucher_product_stores` DROP COLUMN `usage_note`")
            )
            logger.info("团购券配置：xy_voucher_product_stores 删除废弃字段 usage_note")
        except Exception as exc:
            # 并发启动且命名锁未取得时，其他实例可能已先删除该列（MySQL 1091）；
            # 复查列确已不存在则视为幂等成功，否则原样抛出
            if await _column_exists(conn, "xy_voucher_product_stores", "usage_note"):
                raise
            logger.info(
                "团购券配置：xy_voucher_product_stores 的 usage_note 已由其他实例删除，跳过（{}）",
                exc,
            )

    for table_name, indexes in _NEW_INDEXES.items():
        if not await _table_exists(conn, table_name):
            continue
        for index_name, definition in indexes.items():
            if not await _index_exists(conn, table_name, index_name):
                await conn.execute(text(f"ALTER TABLE `{table_name}` ADD {definition}"))
                logger.info("团购券配置：补齐索引 {}.{}", table_name, index_name)

    await _migrate_faq_schema(conn)

    logger.info("团购券配置表结构自检完成")


__all__ = ["VOUCHER_TABLES_DDL", "FAQ_TABLES_DDL", "ensure_voucher_schema"]
