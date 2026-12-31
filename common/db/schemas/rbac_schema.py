"""
RBAC 权限模块的幂等启动自检与种子数据。

功能：
1. 创建并补齐角色/权限点/关联表（xy_roles、xy_permissions、xy_role_permissions、xy_user_roles）
2. 迁移存量用户角色绑定，并在回填完成后删除废弃的 xy_users.role 列
3. 写入内置角色、模块级权限点、默认角色-权限映射与存量用户绑定种子

种子策略（INSERT IGNORE 幂等，可重复执行）：
- 内置角色 4 个：ADMIN（超管，硬编码全量）/ OPERATOR、MEMBER（默认全部业务模块，
  与 RBAC 上线前非 admin 用户的行为一致）/ VIEWER（只读查看类）
- 存量用户绑定：非 ADMIN 用户绑 MEMBER，ADMIN 用户绑 ADMIN
"""
from __future__ import annotations

from loguru import logger
from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncConnection


# 建表/改表时的锁等待上限（秒），与 init_database 保持一致。
# 在此独立定义而非从 init_database 导入，避免循环导入。
DDL_LOCK_WAIT_TIMEOUT_SECONDS = 30

# 内置角色默认权限只播种一次的标记键（存于 xy_system_settings）
# 不加这个闸门的话，管理员在「角色管理」里取消的内置角色权限会在每次重启后被种子补齐，
# 表现为「重启服务权限被重置」。
PRESET_ROLE_SEED_MARKER_KEY = "rbac.preset_role_permissions_seeded"

# 权限点结构字段（type/parent_code/path/icon/visible/sort）回填只做一次的标记键。
# 早期实现是无条件 UPDATE，每次启动都把管理员在权限页改过的 visible（侧边栏显隐）
# 和 sort（排序）覆盖回代码默认值，表现为「重新部署后菜单显隐与排序被重置」。
PERMISSION_LAYOUT_MARKER_KEY = "rbac.permission_layout_backfilled"

# 内置菜单顺序同步标记键。
# 内置菜单从「目录分组」改为「一级平铺」时，默认顺序整体变了，需要一次性把 sort
# 同步到 PERMISSION_DEFS 的新顺序。用独立标记保证只做一次，之后管理员在权限页
# 调整的顺序不会被覆盖。
BUILTIN_MENU_ORDER_MARKER_KEY = "rbac.builtin_menu_order_flattened"

# 团购券 AI 菜单名称与子菜单顺序一次性同步标记键。
# 存量库中 voucher-ai 行 name 仍为旧名「团购券AI客服」；且 voucher-stores 与
# voucher-configs 早期 sort 冲突（同 sort 按 id 排序导致门店管理排在团购券配置前）。
# 本同步一次性把名称改为「AI客服配置」并按 PERMISSION_DEFS 子菜单顺序重排 sort；
# 用独立标记做闸门，之后管理员在权限页调整的名称/顺序不会被覆盖。
VOUCHER_AI_MENU_SYNC_MARKER_KEY = "rbac.voucher_ai_menu_sync"

# 菜单动态化新增的列（老库升级时幂等补齐）
PERMISSION_COLUMN_MIGRATIONS: tuple[tuple[str, str], ...] = (
    ("type", "VARCHAR(16) NOT NULL DEFAULT 'menu' COMMENT '节点类型：directory/menu/button'"),
    ("parent_code", "VARCHAR(64) DEFAULT NULL COMMENT '父级 code（空表示顶级）'"),
    ("path", "VARCHAR(255) DEFAULT NULL COMMENT '前端路由路径'"),
    ("icon", "VARCHAR(64) DEFAULT NULL COMMENT '图标名'"),
    ("visible", "TINYINT(1) NOT NULL DEFAULT 1 COMMENT '是否在侧边栏显示'"),
    ("admin_only", "TINYINT(1) NOT NULL DEFAULT 0 COMMENT '是否仅超管可见'"),
    ("keep_alive", "TINYINT(1) NOT NULL DEFAULT 0 COMMENT '是否缓存页面（KeepAlive）'"),
)


TABLE_DDLS = {
    "xy_roles": """
        CREATE TABLE IF NOT EXISTS xy_roles (
            id BIGINT PRIMARY KEY AUTO_INCREMENT COMMENT '角色ID',
            code VARCHAR(64) NOT NULL COMMENT '角色编码',
            name VARCHAR(64) NOT NULL COMMENT '角色名称',
            description VARCHAR(255) DEFAULT NULL COMMENT '角色描述',
            is_system TINYINT(1) NOT NULL DEFAULT 0 COMMENT '是否内置角色：1-内置（不可删除）',
            status ENUM('ENABLED', 'DISABLED') NOT NULL DEFAULT 'ENABLED' COMMENT '角色状态',
            created_at DATETIME DEFAULT CURRENT_TIMESTAMP COMMENT '创建时间',
            updated_at DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP COMMENT '更新时间',
            UNIQUE KEY uk_roles_code (code),
            INDEX idx_role_status (status)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='RBAC角色表';
    """,
    "xy_permissions": """
        CREATE TABLE IF NOT EXISTS xy_permissions (
            id BIGINT PRIMARY KEY AUTO_INCREMENT COMMENT '权限点ID',
            code VARCHAR(64) NOT NULL COMMENT '权限点编码（与前端导航key一致）',
            name VARCHAR(64) NOT NULL COMMENT '权限点名称',
            sort INT NOT NULL DEFAULT 0 COMMENT '排序序号',
            is_viewable TINYINT(1) NOT NULL DEFAULT 0 COMMENT '是否只读查看类权限点',
            enabled TINYINT(1) NOT NULL DEFAULT 1 COMMENT '是否启用：1-启用，0-停用',
            type VARCHAR(16) NOT NULL DEFAULT 'menu' COMMENT '节点类型：directory/menu/button',
            parent_code VARCHAR(64) DEFAULT NULL COMMENT '父级 code（空表示顶级）',
            path VARCHAR(255) DEFAULT NULL COMMENT '前端路由路径',
            icon VARCHAR(64) DEFAULT NULL COMMENT '图标名',
            visible TINYINT(1) NOT NULL DEFAULT 1 COMMENT '是否在侧边栏显示',
            admin_only TINYINT(1) NOT NULL DEFAULT 0 COMMENT '是否仅超管可见',
            keep_alive TINYINT(1) NOT NULL DEFAULT 0 COMMENT '是否缓存页面（KeepAlive）',
            created_at DATETIME DEFAULT CURRENT_TIMESTAMP COMMENT '创建时间',
            updated_at DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP COMMENT '更新时间',
            UNIQUE KEY uk_permissions_code (code),
            INDEX idx_perm_parent (parent_code),
            INDEX idx_perm_type (type)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='RBAC权限点表';
    """,
    "xy_role_permissions": """
        CREATE TABLE IF NOT EXISTS xy_role_permissions (
            id BIGINT PRIMARY KEY AUTO_INCREMENT COMMENT '主键ID',
            role_id BIGINT NOT NULL COMMENT '角色ID',
            permission_id BIGINT NOT NULL COMMENT '权限点ID',
            created_at DATETIME DEFAULT CURRENT_TIMESTAMP COMMENT '创建时间',
            updated_at DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP COMMENT '更新时间',
            UNIQUE KEY uk_role_permission (role_id, permission_id),
            INDEX idx_rp_role (role_id),
            INDEX idx_rp_permission (permission_id)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='RBAC角色权限关联表';
    """,
    "xy_user_roles": """
        CREATE TABLE IF NOT EXISTS xy_user_roles (
            id BIGINT PRIMARY KEY AUTO_INCREMENT COMMENT '主键ID',
            user_id BIGINT NOT NULL COMMENT '用户ID',
            role_id BIGINT NOT NULL COMMENT '角色ID',
            created_at DATETIME DEFAULT CURRENT_TIMESTAMP COMMENT '创建时间',
            updated_at DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP COMMENT '更新时间',
            UNIQUE KEY uk_user_role (user_id, role_id),
            INDEX idx_ur_user (user_id),
            INDEX idx_ur_role (role_id)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='RBAC用户角色关联表';
    """,
}

# 建表后必须复核存在的关键列（缺列说明建表被截断，阻止带病启动）
REQUIRED_COLUMNS = {
    "xy_roles": ("id", "code", "name", "description", "is_system", "status"),
    "xy_permissions": (
        "id", "code", "name", "sort", "is_viewable", "enabled",
        "type", "parent_code", "path", "icon", "visible", "admin_only", "keep_alive",
    ),
    "xy_role_permissions": ("id", "role_id", "permission_id"),
    "xy_user_roles": ("id", "user_id", "role_id"),
}


async def ensure_rbac_schema(conn: AsyncConnection) -> None:
    """幂等创建 RBAC 相关表并为用户角色枚举补齐 VIEWER，失败时向启动入口抛出异常。

    Args:
        conn: 数据库初始化入口提供的异步连接。
    Returns:
        无返回值。
    """
    for table_name, ddl in TABLE_DDLS.items():
        await conn.execute(text(ddl))
        logger.info("✓ RBAC 表 {} 已就绪", table_name)

    # 存量表补列：菜单动态化新增字段（CREATE TABLE IF NOT EXISTS 对已有表不加列）
    for column_name, definition in PERMISSION_COLUMN_MIGRATIONS:
        exists = await conn.scalar(
            text(
                "SELECT COUNT(*) FROM information_schema.COLUMNS "
                "WHERE TABLE_SCHEMA = DATABASE() "
                "AND TABLE_NAME = 'xy_permissions' AND COLUMN_NAME = :column_name"
            ),
            {"column_name": column_name},
        )
        if not exists:
            # 列名与定义均为本模块固定常量，不接收外部输入
            await conn.execute(
                text(f"ALTER TABLE `xy_permissions` ADD COLUMN `{column_name}` {definition}")
            )
            logger.info("✓ xy_permissions 已补齐列 {}", column_name)

    # 复核关键列，缺列直接阻止启动（与通知/支付模块的自检口径一致）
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
        raise RuntimeError(f"RBAC 关键字段缺失：{', '.join(missing)}")

    # 注意：xy_users.role 列已随 RBAC 改造废弃，此处不再做枚举补齐；
    # 存量数据回填与删列见 init_rbac_defaults / drop_user_role_column。

    logger.info("RBAC 数据库结构自检完成")


async def init_rbac_defaults() -> None:
    """写入 RBAC 种子数据（INSERT IGNORE 幂等）。

    在 init_all() 中于建表自检之后调用；依赖 ensure_rbac_schema 已完成的表结构。
    """
    from common.services.rbac.permissions import (
        ALL_OPS,
        GROUP_ICONS,
        OP_LABELS,
        PERMISSION_DEFS,
        build_operation_code,
    )

    try:
        from common.db.session import async_session_maker

        async with async_session_maker() as session:
            # 1. 内置权限点不再建「目录」层：模块菜单直接作为侧边栏一级菜单平铺。
            #    早期版本会先建 dir:<分组> 目录再挂菜单，侧边栏多出一层无意义折叠。
            #    目录节点（dir:xxx）现在只在管理员手动新建时才存在。
            #
            # 1.1 菜单级权限点（模块，含 path/icon，parent_code 为空 = 顶级）
            for module_index, perm in enumerate(PERMISSION_DEFS, start=1):
                await session.execute(
                    text(
                        "INSERT IGNORE INTO xy_permissions "
                        "(code, name, sort, is_viewable, enabled, type, parent_code, path, icon, visible, admin_only)"
                        " VALUES (:code, :name, :sort, :is_viewable, 1, 'menu', NULL, :path, :icon, 1, :admin_only)"
                    ),
                    {
                        "code": perm.code,
                        "name": perm.name,
                        "sort": module_index * 100,
                        "is_viewable": 1 if perm.is_viewable else 0,
                        "path": perm.path or None,
                        "icon": perm.icon or None,
                        "admin_only": 1 if perm.admin_only else 0,
                    },
                )

            # 1.2 按钮级权限点（操作，无路由）
            for module_index, perm in enumerate(PERMISSION_DEFS, start=1):
                for op_index, op in enumerate(ALL_OPS):
                    await session.execute(
                        text(
                            "INSERT IGNORE INTO xy_permissions "
                            "(code, name, sort, is_viewable, enabled, type, parent_code, path, icon, visible, admin_only)"
                            " VALUES (:code, :name, :sort, :is_viewable, 1, 'button', :parent_code, NULL, NULL, 0, 0)"
                        ),
                        {
                            "code": build_operation_code(perm.code, op),
                            "name": f"{perm.name}-{OP_LABELS[op]}",
                            "sort": module_index * 100 + op_index + 1,
                            "is_viewable": 1 if (perm.is_viewable and op == "view") else 0,
                            "parent_code": perm.code,
                        },
                    )

            # 1.3 子菜单权限点（menu 类型，挂在模块下）
            for module_index, perm in enumerate(PERMISSION_DEFS, start=1):
                for sub_index, sub in enumerate(perm.sub_menus):
                    await session.execute(
                        text(
                            "INSERT IGNORE INTO xy_permissions "
                            "(code, name, sort, is_viewable, enabled, type, parent_code, path, icon, visible, admin_only)"
                            " VALUES (:code, :name, :sort, :is_viewable, 1, 'menu', :parent_code, :path, :icon, 1, 0)"
                        ),
                        {
                            "code": sub.key,
                            "name": sub.name,
                            "sort": module_index * 100 + 50 + sub_index,
                            "is_viewable": 1 if perm.is_viewable else 0,
                            "parent_code": perm.code,
                            "path": sub.path or None,
                            "icon": sub.icon or None,
                        },
                    )

            # 1.4 菜单结构回填：历史数据曾以 INSERT IGNORE 写入，type/parent_code/path/icon 为空；
            #     更早的版本还把内置菜单挂在 dir:<分组> 目录下（侧边栏多一层折叠）。
            #     这里做一次性迁移：补齐结构字段，并把内置菜单提升为顶级、删除内置目录。
            #
            #     注意：这段 UPDATE 会写入 visible 与 sort，而这两个字段是管理员在「权限管理」
            #     页可编辑的业务配置（侧边栏显隐、排序）。早期实现每次启动无条件执行，
            #     导致每次重新部署都把用户改过的显隐/排序覆盖回代码默认值。
            #     因此这里加双重保护：
            #       1) 一次性闸门：标记已存在则整段跳过；
            #       2) 结构探测：结构本来就完好的库（新库或已升级过的库）不回填，避免无谓覆盖。
            layout_backfilled = (
                await session.execute(
                    text("SELECT value FROM xy_system_settings WHERE `key` = :k"),
                    {"k": PERMISSION_LAYOUT_MARKER_KEY},
                )
            ).scalar()

            needs_layout_backfill = False
            if not layout_backfilled:
                # 结构残缺判定：内置菜单仍挂在 dir:* 目录下（老库标志），
                # 或菜单行缺 path/icon（早期 INSERT IGNORE 只写了 code/name）。
                # 注意：带子菜单的父级菜单（如「数据分析」）本身没有 path，属正常情况，
                # 因此只在「有子节点的菜单」之外判断 path/icon 缺失。
                broken = (
                    await session.execute(
                        text(
                            "SELECT COUNT(*) FROM xy_permissions p "
                            "WHERE p.type = 'menu' AND ("
                            "  p.parent_code LIKE 'dir:%' "
                            "  OR (p.icon IS NULL AND NOT EXISTS ("
                            "        SELECT 1 FROM xy_permissions c WHERE c.parent_code = p.code"
                            "      ))"
                            ")"
                        )
                    )
                ).scalar() or 0
                needs_layout_backfill = bool(broken)
                if not needs_layout_backfill:
                    logger.debug("✓ 权限点结构完整，跳过结构回填（保留显隐与排序配置）")

            if needs_layout_backfill:
                for module_index, perm in enumerate(PERMISSION_DEFS, start=1):
                    # 内置菜单提升为顶级（parent_code = NULL），不再挂目录
                    await session.execute(
                        text(
                            "UPDATE xy_permissions SET type = 'menu', parent_code = NULL, "
                            "path = :path, icon = :icon, visible = 1, admin_only = :admin_only, "
                            "sort = :sort WHERE code = :code"
                        ),
                        {
                            "code": perm.code,
                            "path": perm.path or None,
                            "icon": perm.icon or None,
                            "admin_only": 1 if perm.admin_only else 0,
                            "sort": module_index * 100,
                        },
                    )
                    for op_index, op in enumerate(ALL_OPS):
                        await session.execute(
                            text(
                                "UPDATE xy_permissions SET type = 'button', parent_code = :parent_code, "
                                "path = NULL, icon = NULL, visible = 0, admin_only = 0, sort = :sort "
                                "WHERE code = :code"
                            ),
                            {
                                "code": build_operation_code(perm.code, op),
                                "parent_code": perm.code,
                                "sort": module_index * 100 + op_index + 1,
                            },
                        )
                    for sub_index, sub in enumerate(perm.sub_menus):
                        await session.execute(
                            text(
                                "UPDATE xy_permissions SET type = 'menu', parent_code = :parent_code, "
                                "path = :path, icon = :icon, visible = 1, admin_only = 0, sort = :sort "
                                "WHERE code = :code"
                            ),
                            {
                                "code": sub.key,
                                "parent_code": perm.code,
                                "path": sub.path or None,
                                "icon": sub.icon or None,
                                "sort": module_index * 100 + 50 + sub_index,
                            },
                        )
                        # 早期种子把子菜单名写成「模块名-子菜单名」，菜单里会多出冗余前缀。
                        # 仅当名字仍是那种旧格式时才纠正，避免覆盖用户在权限页的自定义改名。
                        await session.execute(
                            text(
                                "UPDATE xy_permissions SET name = :name "
                                "WHERE code = :code AND name LIKE :legacy_prefix AND name <> :name"
                            ),
                            {
                                "code": sub.key,
                                "name": sub.name,
                                "legacy_prefix": f"{perm.name}-%",
                            },
                        )

                # 删除内置目录：这些目录只是早期分组容器，菜单已提升为顶级，
                # 保留会变成侧边栏里的空折叠节点。仅删内置分组名，管理员自建目录不动。
                builtin_dir_codes = [f"dir:{group}" for group in GROUP_ICONS]
                if builtin_dir_codes:
                    placeholders = ", ".join(f":c{i}" for i in range(len(builtin_dir_codes)))
                    params = {f"c{i}": code for i, code in enumerate(builtin_dir_codes)}
                    # 先清掉可能残留的角色授权（目录不参与权限判定，属于死数据）
                    await session.execute(
                        text(
                            f"DELETE rp FROM xy_role_permissions rp "
                            f"JOIN xy_permissions p ON p.id = rp.permission_id "
                            f"WHERE p.code IN ({placeholders})"
                        ),
                        params,
                    )
                    removed = (
                        await session.execute(
                            text(f"DELETE FROM xy_permissions WHERE code IN ({placeholders})"),
                            params,
                        )
                    ).rowcount or 0
                    if removed:
                        logger.info("✓ 已移除 {} 个内置目录（菜单已平铺为一级）", removed)

                logger.info("✓ 权限点结构已回填（首次升级）")

            # 1.5 内置菜单顺序同步（仅一次）：内置菜单从「目录分组」改为「一级平铺」后，
            #     默认顺序整体变化（原先是「组内顺序 + 目录 sort」，现在是 PERMISSION_DEFS 顺序）。
            #     用独立标记保证只做一次；之后管理员在权限页调的顺序不会被覆盖。
            order_synced = (
                await session.execute(
                    text("SELECT value FROM xy_system_settings WHERE `key` = :k"),
                    {"k": BUILTIN_MENU_ORDER_MARKER_KEY},
                )
            ).scalar()
            if not order_synced:
                for module_index, perm in enumerate(PERMISSION_DEFS, start=1):
                    # 只改 sort，不动 visible：显隐是管理员配置，不能被顺序同步波及
                    await session.execute(
                        text(
                            "UPDATE xy_permissions SET sort = :sort "
                            "WHERE code = :code AND type = 'menu' AND parent_code IS NULL"
                        ),
                        {"code": perm.code, "sort": module_index * 100},
                    )
                    for sub_index, sub in enumerate(perm.sub_menus):
                        await session.execute(
                            text(
                                "UPDATE xy_permissions SET sort = :sort "
                                "WHERE code = :code AND type = 'menu'"
                            ),
                            {"code": sub.key, "sort": module_index * 100 + 50 + sub_index},
                        )
                await session.execute(
                    text(
                        "INSERT INTO xy_system_settings (`key`, value, description) "
                        "VALUES (:k, '1', '内置菜单已平铺为一级并同步默认顺序（一次性闸门，勿删）') "
                        "ON DUPLICATE KEY UPDATE value = '1'"
                    ),
                    {"k": BUILTIN_MENU_ORDER_MARKER_KEY},
                )
                logger.info("✓ 内置菜单顺序已同步为一级平铺顺序")

            # 1.6 团购券 AI 菜单名称与子菜单顺序同步（仅一次）：
            #     - 一级标题「团购券AI客服」→「AI客服配置」（仅在仍是旧默认名时改，避免覆盖管理员自定义改名）
            #     - 早期 voucher-stores 与 voucher-configs 的 sort 冲突，同 sort 按 id 排序会让门店管理排第一；
            #       按 PERMISSION_DEFS 中 voucher-ai 的 sub_menus 顺序重算 sort，使 configs→stores→faqs 稳定生效
            #     - 用独立标记闸门保证只做一次，之后管理员在权限页调整的顺序不会被覆盖
            voucher_ai_menu_synced = (
                await session.execute(
                    text("SELECT value FROM xy_system_settings WHERE `key` = :k"),
                    {"k": VOUCHER_AI_MENU_SYNC_MARKER_KEY},
                )
            ).scalar()
            if not voucher_ai_menu_synced:
                voucher_ai_perm = next(
                    (perm for perm in PERMISSION_DEFS if perm.code == "voucher-ai"), None
                )
                voucher_ai_module_index = next(
                    (
                        idx
                        for idx, perm in enumerate(PERMISSION_DEFS, start=1)
                        if perm.code == "voucher-ai"
                    ),
                    None,
                )
                renamed = (
                    await session.execute(
                        text(
                            "UPDATE xy_permissions SET name = :name "
                            "WHERE code = 'voucher-ai' AND name = :legacy_name"
                        ),
                        {"name": "AI客服配置", "legacy_name": "团购券AI客服"},
                    )
                ).rowcount or 0
                if voucher_ai_perm is not None and voucher_ai_module_index is not None:
                    for sub_index, sub in enumerate(voucher_ai_perm.sub_menus):
                        await session.execute(
                            text(
                                "UPDATE xy_permissions SET sort = :sort "
                                "WHERE code = :code AND parent_code = 'voucher-ai' AND type = 'menu'"
                            ),
                            {
                                "code": sub.key,
                                "sort": voucher_ai_module_index * 100 + 50 + sub_index,
                            },
                        )
                await session.execute(
                    text(
                        "INSERT INTO xy_system_settings (`key`, value, description) "
                        "VALUES (:k, '1', '团购券AI菜单名称与子菜单顺序已同步（一次性闸门，勿删）') "
                        "ON DUPLICATE KEY UPDATE value = '1'"
                    ),
                    {"k": VOUCHER_AI_MENU_SYNC_MARKER_KEY},
                )
                logger.info(
                    "✓ 团购券AI菜单已同步为「AI客服配置」并重排子菜单顺序（重命名 {} 条）",
                    renamed,
                )

            # 2. 内置角色（code 唯一键幂等）
            system_roles = (
                ("ADMIN", "超级管理员", "拥有系统全部功能，权限硬编码不依赖本表", 1),
                ("OPERATOR", "运营人员", "业务模块运营角色，默认开放全部业务模块", 1),
                ("MEMBER", "普通用户", "注册默认角色，默认开放全部业务模块", 1),
                ("VIEWER", "只读访客", "仅可查看看板与日志类只读页面", 1),
            )
            for code, name, description, is_system in system_roles:
                await session.execute(
                    text(
                        "INSERT IGNORE INTO xy_roles (code, name, description, is_system, status)"
                        " VALUES (:code, :name, :description, :is_system, 'ENABLED')"
                    ),
                    {"code": code, "name": name, "description": description, "is_system": is_system},
                )

            # 3. 默认角色-权限映射（仅首次播种，之后以角色管理页的配置为准）
            #    用 xy_system_settings 标记做一次性闸门：否则每次重启都会把管理员
            #    在内置角色上取消的权限重新补回来（表现为「重启后权限被重置」）。
            seeded = (
                await session.execute(
                    text("SELECT value FROM xy_system_settings WHERE `key` = :k"),
                    {"k": PRESET_ROLE_SEED_MARKER_KEY},
                )
            ).scalar()

            # 老库升级时没有标记，但内置角色早已有权限：视为已播种，直接补标记不再写入，
            # 避免最后一次覆盖掉管理员已经调整过的配置。只有内置角色权限为空（全新库）
            # 才真正播种。
            preset_granted = (
                await session.execute(
                    text(
                        "SELECT COUNT(*) FROM xy_role_permissions rp "
                        "JOIN xy_roles r ON r.id = rp.role_id "
                        "WHERE r.code IN ('ADMIN', 'OPERATOR', 'MEMBER', 'VIEWER')"
                    )
                )
            ).scalar() or 0

            if not seeded and preset_granted == 0:
                # ADMIN 也建全量映射：运行时虽按超管短路返回全量，但这里补齐后
                # 「仅绑定 ADMIN 角色而主角色非超管」也不会得到空权限集（防御性兜底）
                #
                # 排除 directory：目录（dir:xxx）只是侧边栏分组容器，不承载任何权限判定。
                # 授予角色只会留下死数据，并让目录节点因为「仍被 N 个角色使用」而无法删除。
                await session.execute(
                    text(
                        "INSERT IGNORE INTO xy_role_permissions (role_id, permission_id) "
                        "SELECT r.id, p.id FROM xy_roles r CROSS JOIN xy_permissions p "
                        "WHERE r.code IN ('ADMIN', 'OPERATOR', 'MEMBER') "
                        "AND p.type <> 'directory'"
                    )
                )
                # VIEWER 只读：全部菜单（能看到页面）+ 所有「查看」按钮；同样不含目录
                await session.execute(
                    text(
                        "INSERT IGNORE INTO xy_role_permissions (role_id, permission_id) "
                        "SELECT r.id, p.id FROM xy_roles r JOIN xy_permissions p "
                        "ON p.type = 'menu' OR p.code LIKE '%.view' "
                        "WHERE r.code = 'VIEWER'"
                    )
                )
                logger.info("✓ 内置角色默认权限已播种（后续重启不再覆盖）")
            else:
                logger.debug("✓ 内置角色权限已存在，跳过播种（保留角色管理页的配置）")

            # 3.1 清理历史遗留：早期种子把目录（dir:xxx）也授予了内置角色。
            #     目录是纯分组容器，不参与权限判定，这类关联是死数据，
            #     还会让目录节点因为「仍被 N 个角色使用」而删不掉。
            #     幂等：每次启动清理一遍，已是空的库不会产生写入。
            cleaned = (
                await session.execute(
                    text(
                        "DELETE rp FROM xy_role_permissions rp "
                        "JOIN xy_permissions p ON p.id = rp.permission_id "
                        "WHERE p.type = 'directory'"
                    )
                )
            ).rowcount or 0
            if cleaned:
                logger.info("✓ 已清理 {} 条指向目录的历史角色授权记录", cleaned)

            if not seeded:
                await session.execute(
                    text(
                        "INSERT INTO xy_system_settings (`key`, value, description) "
                        "VALUES (:k, '1', '内置角色默认权限已播种（一次性闸门，勿删）') "
                        "ON DUPLICATE KEY UPDATE value = '1'"
                    ),
                    {"k": PRESET_ROLE_SEED_MARKER_KEY},
                )

            # 3.2 结构回填闸门：无论本次是否真的回填，都落标记。
            #     结构完好的库直接标记，之后永不回填，保证权限页改的显隐/排序不被覆盖。
            if not layout_backfilled:
                await session.execute(
                    text(
                        "INSERT INTO xy_system_settings (`key`, value, description) "
                        "VALUES (:k, '1', '权限点结构回填已完成（一次性闸门，勿删）') "
                        "ON DUPLICATE KEY UPDATE value = '1'"
                    ),
                    {"k": PERMISSION_LAYOUT_MARKER_KEY},
                )

            # 4. 存量用户绑定回填（迁移期：仅在 xy_users.role 列仍存在时执行）
            #    ADMIN → ADMIN 角色，其余 → MEMBER 角色；唯一键幂等。
            #    列一旦被 drop_user_role_column() 删除，本段自动跳过。
            if await _user_role_column_exists(session):
                await session.execute(
                    text(
                        "INSERT IGNORE INTO xy_user_roles (user_id, role_id) "
                        "SELECT u.id, r.id FROM xy_users u JOIN xy_roles r ON r.code = 'MEMBER' "
                        "WHERE u.role <> 'ADMIN'"
                    )
                )
                await session.execute(
                    text(
                        "INSERT IGNORE INTO xy_user_roles (user_id, role_id) "
                        "SELECT u.id, r.id FROM xy_users u JOIN xy_roles r ON r.code = 'ADMIN' "
                        "WHERE u.role = 'ADMIN'"
                    )
                )

            await session.commit()

        logger.info("✓ RBAC 种子数据初始化完成")
    except Exception as e:
        logger.error(f"✗ RBAC 种子数据初始化失败: {e}")
        raise


async def _user_role_column_exists(session) -> bool:
    """检查 xy_users.role 列是否仍存在（迁移完成后会被删除）。"""
    result = await session.scalar(
        text(
            "SELECT COUNT(*) FROM information_schema.COLUMNS "
            "WHERE TABLE_SCHEMA = DATABASE() "
            "AND TABLE_NAME = 'xy_users' AND COLUMN_NAME = 'role'"
        )
    )
    return bool(result)


async def drop_user_role_column() -> None:
    """删除已废弃的 xy_users.role 列（RBAC 改造完成后调用，幂等）。

    前置条件：存量用户已按旧 role 回填到 xy_user_roles（见 init_rbac_defaults）。
    删除后「是否超管」统一由 xy_user_roles 是否绑定 ADMIN 角色决定。

    注意：这里不复用 init_database.ddl_connection（会循环导入），
    直接用 async_engine 开事务连接，并同样设置锁等待上限。
    """
    from common.db.session import async_engine

    try:
        async with async_engine.begin() as conn:
            try:
                await conn.execute(
                    text(f"SET SESSION innodb_lock_wait_timeout = {DDL_LOCK_WAIT_TIMEOUT_SECONDS}")
                )
            except Exception as exc:  # noqa: BLE001 - 非 MySQL 或权限不足时沿用默认超时
                logger.warning(f"设置锁等待上限失败，沿用数据库默认超时: {exc}")

            exists = await conn.scalar(
                text(
                    "SELECT COUNT(*) FROM information_schema.COLUMNS "
                    "WHERE TABLE_SCHEMA = DATABASE() "
                    "AND TABLE_NAME = 'xy_users' AND COLUMN_NAME = 'role'"
                )
            )
            if not exists:
                logger.info("✓ xy_users.role 列已不存在，跳过删除")
                return

            # 删除前做最后一次安全校验：确认每个用户至少有一个角色绑定，
            # 避免删列后出现「无任何角色」导致权限全空。
            unbound = await conn.scalar(
                text(
                    "SELECT COUNT(*) FROM xy_users u "
                    "LEFT JOIN xy_user_roles ur ON ur.user_id = u.id "
                    "WHERE ur.id IS NULL"
                )
            )
            if unbound:
                raise RuntimeError(
                    f"仍有 {unbound} 个用户未绑定任何 RBAC 角色，"
                    "为安全起见拒绝删除 xy_users.role 列；请先确认种子回填成功"
                )

            await conn.execute(text("ALTER TABLE `xy_users` DROP COLUMN `role`"))
            logger.info("✓ 已删除废弃列 xy_users.role（超管身份改由角色绑定决定）")
    except RuntimeError:
        raise
    except Exception as e:
        logger.error(f"✗ 删除 xy_users.role 列失败: {e}")
        raise


async def drop_permission_group_name_column() -> None:
    """删除已废弃的 xy_permissions.group_name 列（幂等）。

    该列是权限点还是平铺列表时的展示用标签，真实层级已由 parent_code 决定，
    保留只会让「所属目录」与「父级」两个概念混淆。删除后不影响任何层级计算。

    与 drop_user_role_column 一样直接用 async_engine 开事务连接，避免循环导入。
    """
    from common.db.session import async_engine

    try:
        async with async_engine.begin() as conn:
            try:
                await conn.execute(
                    text(f"SET SESSION innodb_lock_wait_timeout = {DDL_LOCK_WAIT_TIMEOUT_SECONDS}")
                )
            except Exception as exc:  # noqa: BLE001 - 非 MySQL 或权限不足时沿用默认超时
                logger.warning(f"设置锁等待上限失败，沿用数据库默认超时: {exc}")

            exists = await conn.scalar(
                text(
                    "SELECT COUNT(*) FROM information_schema.COLUMNS "
                    "WHERE TABLE_SCHEMA = DATABASE() "
                    "AND TABLE_NAME = 'xy_permissions' AND COLUMN_NAME = 'group_name'"
                )
            )
            if not exists:
                logger.info("✓ xy_permissions.group_name 列已不存在，跳过删除")
                return

            await conn.execute(text("ALTER TABLE `xy_permissions` DROP COLUMN `group_name`"))
            logger.info("✓ 已删除废弃列 xy_permissions.group_name（层级改由 parent_code 决定）")
    except Exception as e:
        logger.error(f"✗ 删除 xy_permissions.group_name 列失败: {e}")
        raise


__all__ = [
    "ensure_rbac_schema",
    "init_rbac_defaults",
    "drop_user_role_column",
    "drop_permission_group_name_column",
]
