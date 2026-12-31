"""
RBAC 权限点清单（树形：目录 -> 菜单 -> 按钮/子菜单）

功能：
1. 定义模块级权限点（code 与前端 navigation.ts 的导航 key 一一对应）
2. 由模块级自动派生操作级权限点（view/create/update/delete）
3. 定义子菜单权限点（控制二级菜单显隐）
4. 提供内置角色的默认权限集（种子数据与解析兜底共用）

树形结构（参照若依 目录/菜单/按钮）：
    分组（目录 group）
      └─ 模块（菜单 code）
           ├─ 操作（按钮 code.op：view/create/update/delete）
           └─ 子菜单（菜单 subMenu key，控制二级菜单显隐）

判定规则（见 service.has_permission）：
- 拥有模块级即拥有其全部操作级与子菜单
- 子菜单可单独授权：只给子菜单不授模块时，仅该子菜单可见
- 用户管理/角色管理/系统设置等超管功能不在此清单内，仅 ADMIN 角色可用
"""
from __future__ import annotations

from dataclasses import dataclass, field

# 操作类型：查看 / 新增 / 修改 / 删除
OP_VIEW = "view"
OP_CREATE = "create"
OP_UPDATE = "update"
OP_DELETE = "delete"

# 全部操作类型（顺序即前端展示顺序）
ALL_OPS: tuple[str, ...] = (OP_VIEW, OP_CREATE, OP_UPDATE, OP_DELETE)

OP_LABELS: dict[str, str] = {
    OP_VIEW: "查看",
    OP_CREATE: "新增",
    OP_UPDATE: "编辑",
    OP_DELETE: "删除",
}

# HTTP 方法 -> 操作类型（用于后端按请求方法自动映射操作级权限）
METHOD_TO_OP: dict[str, str] = {
    "GET": OP_VIEW,
    "HEAD": OP_VIEW,
    "OPTIONS": OP_VIEW,
    "POST": OP_CREATE,
    "PUT": OP_UPDATE,
    "PATCH": OP_UPDATE,
    "DELETE": OP_DELETE,
}


@dataclass(frozen=True)
class SubMenuDef:
    """子菜单定义（控制二级菜单显隐）"""
    key: str
    name: str
    path: str = ""
    icon: str = ""


@dataclass(frozen=True)
class PermissionDef:
    """单个模块级权限点定义"""
    code: str
    name: str
    group: str
    is_viewable: bool = False
    # 前端路由路径（单页菜单必填；有子菜单时可为空）
    path: str = ""
    # 前端图标名（对应 lucide-react 组件名）
    icon: str = ""
    # 是否在侧边栏显示
    visible: bool = True
    # 是否仅超管可见
    admin_only: bool = False
    # 该模块下的二级菜单（为空表示单页菜单）
    sub_menus: tuple[SubMenuDef, ...] = field(default_factory=tuple)


# 模块级权限点定义。
# 顺序即侧边栏一级菜单的默认顺序（sort = 序号 × 100）。
# 内置菜单平铺为一级，不再有目录层；group 仅作元数据保留（角色授权弹窗分组展示用）。
PERMISSION_DEFS: tuple[PermissionDef, ...] = (
    PermissionDef("dashboard", "仪表盘", "核心看板", is_viewable=True, path="/dashboard", icon="LayoutDashboard"),
    PermissionDef(
        "data-analysis",
        "数据分析",
        "核心看板",
        is_viewable=True,
        icon="BarChart3",
        sub_menus=(
            SubMenuDef("data-overview", "数据总览", "/data-analysis/overview", "LineChart"),
            SubMenuDef("item-data", "商品数据", "/data-analysis/items", "Package"),
        ),
    ),
    PermissionDef("accounts", "账号管理", "账号与商品", path="/accounts", icon="Users"),
    PermissionDef("online-chat-new", "在线聊天", "聊天与回复", path="/online-chat-new", icon="MessageSquare"),
    PermissionDef("items", "商品管理", "账号与商品", path="/items", icon="Package"),
    PermissionDef("group-buy-codes", "团购券码", "账号与商品", path="/group-buy-codes", icon="QrCode"),
    PermissionDef(
        "voucher-ai",
        "AI客服配置",
        "账号与商品",
        sub_menus=(
            SubMenuDef("voucher-configs", "团购券配置", "/voucher-configs", "SlidersHorizontal"),
            SubMenuDef("voucher-stores", "门店管理", "/voucher-stores", "Store"),
            SubMenuDef("voucher-faqs", "FAQ 管理", "/voucher-faqs", "MessageSquarePlus"),
        ),
    ),
    PermissionDef("cards", "卡券管理", "账号与商品", path="/cards", icon="Ticket"),
    PermissionDef("orders", "订单管理", "账号与商品", is_viewable=True, path="/orders", icon="ShoppingCart"),
    PermissionDef(
        "product-publish",
        "商品发布",
        "发布与监控",
        icon="Store",
        sub_menus=(
            SubMenuDef("product-publish-materials", "素材库", "/product-publish/materials", "Image"),
            SubMenuDef("product-publish-single", "单品发布", "/product-publish/single", "Send"),
            SubMenuDef("product-publish-batch", "批量发布", "/product-publish/batch", "Layers"),
            SubMenuDef("product-publish-scheduled", "定时发布", "/product-publish/scheduled", "Timer"),
            SubMenuDef("product-publish-addresses", "地址库", "/product-publish/addresses", "MapPin"),
            SubMenuDef("product-publish-logs", "发布日志", "/product-publish/logs", "ScrollText"),
        ),
    ),
    PermissionDef(
        "product-monitor",
        "商品监控",
        "发布与监控",
        icon="PackageSearch",
        sub_menus=(
            SubMenuDef("product-monitor-overview", "监控总览", "/product-monitor/overview", "LayoutDashboard"),
            SubMenuDef("product-monitor-categories", "监控分类", "/product-monitor/categories", "Tags"),
            SubMenuDef("product-monitor-listing", "商品监控", "/product-monitor/listing", "PackageSearch"),
            SubMenuDef("product-monitor-logs", "监控日志", "/product-monitor/logs", "ScrollText"),
            SubMenuDef("product-monitor-items", "采集商品", "/product-monitor/items", "Package"),
            SubMenuDef("product-monitor-order-fallback", "下单账号", "/product-monitor/order-fallback-accounts", "ShoppingCart"),
            SubMenuDef("product-monitor-collect-fallback", "采集账号", "/product-monitor/collect-fallback-accounts", "Users"),
        ),
    ),
    PermissionDef(
        "distribution",
        "分销管理",
        "分销与通知",
        icon="PackageSearch",
        sub_menus=(
            SubMenuDef("distribution-sources", "货源管理", "/distribution/sources", "Link2"),
            SubMenuDef("distribution-supply", "货源广场", "/distribution/supply", "PackageSearch"),
            SubMenuDef("distribution-card-pickup", "分销卡券", "/distribution/card-pickup", "Ticket"),
            SubMenuDef("distribution-docked", "对接的商品", "/distribution/docked", "PackageCheck"),
            SubMenuDef("distribution-agent-orders", "代理订单", "/distribution/agent-orders", "ShoppingCart"),
            SubMenuDef("distribution-dealers", "分销商管理", "/distribution/dealers", "Users"),
            SubMenuDef("distribution-sub-dealers", "下级分销商", "/distribution/sub-dealers", "Users"),
        ),
    ),
    PermissionDef("keywords", "关键词回复", "聊天与回复", path="/keywords", icon="MessageSquare"),
    PermissionDef("prompt-templates", "提示词模板", "聊天与回复", path="/prompt-templates", icon="FileText"),
    PermissionDef("notification-channels", "通知渠道", "分销与通知", path="/notification-channels", icon="Bell"),
    PermissionDef("message-notifications", "消息通知", "分销与通知", path="/message-notifications", icon="MessageCircle"),
    PermissionDef("message-logs", "消息日志", "日志查询", is_viewable=True, path="/message-logs", icon="ScrollText"),
    PermissionDef("risk-logs", "风控日志", "日志查询", is_viewable=True, path="/risk-logs", icon="Shield"),
    PermissionDef("message-filters", "消息过滤", "聊天与回复", path="/message-filters", icon="Filter"),
    PermissionDef("blacklist", "黑名单管理", "聊天与回复", path="/blacklist", icon="Ban"),
)

# 模块级 code -> 定义
PERMISSION_BY_CODE: dict[str, PermissionDef] = {p.code: p for p in PERMISSION_DEFS}

# 早期版本的内置目录分组名（key 为分组名，value 为当时的目录图标）。
# 内置菜单现在平铺为一级，不再创建这些目录；
# 这里保留常量仅用于启动迁移时识别并清理老库里的内置目录（dir:<分组名>）。
GROUP_ICONS: dict[str, str] = {
    "核心看板": "Gauge",
    "账号与商品": "Boxes",
    "聊天与回复": "MessagesSquare",
    "发布与监控": "Rocket",
    "分销与通知": "Network",
    "日志查询": "FileClock",
}

# 模块级权限点 code 集合
ALL_MODULE_CODES: frozenset[str] = frozenset(PERMISSION_BY_CODE.keys())

# 子菜单 key -> 所属模块 code（用于父模块授权时联动显示子菜单）
SUB_MENU_TO_MODULE: dict[str, str] = {
    sub.key: module.code for module in PERMISSION_DEFS for sub in module.sub_menus
}

# 全部子菜单 key 集合
ALL_SUB_MENU_KEYS: frozenset[str] = frozenset(SUB_MENU_TO_MODULE.keys())


def build_operation_code(module_code: str, op: str) -> str:
    """拼装操作级权限点编码，如 items + delete -> items.delete"""
    return f"{module_code}.{op}"


# 全部操作级权限点 code（每个模块 × 4 种操作）
ALL_OPERATION_CODES: frozenset[str] = frozenset(
    build_operation_code(module.code, op) for module in PERMISSION_DEFS for op in ALL_OPS
)

# 全部权限点 code（模块级 + 操作级 + 子菜单），ADMIN 硬编码拥有
ALL_PERMISSION_CODES: frozenset[str] = (
    ALL_MODULE_CODES | ALL_OPERATION_CODES | ALL_SUB_MENU_KEYS
)

# 只读角色的默认权限集：所有模块的「查看」操作 + 全部子菜单（否则看不到二级页）
VIEWER_DEFAULT_CODES: frozenset[str] = frozenset(
    {build_operation_code(module.code, OP_VIEW) for module in PERMISSION_DEFS}
    | {sub.key for module in PERMISSION_DEFS for sub in module.sub_menus}
)

# 兜底权限集：仅用于「用户未绑定任何角色」的历史脏数据/注册初期场景。
PRESET_ROLE_PERMISSIONS: dict[str, frozenset[str]] = {
    "MEMBER": ALL_MODULE_CODES,
    "VIEWER": VIEWER_DEFAULT_CODES,
}


__all__ = [
    "PermissionDef",
    "SubMenuDef",
    "PERMISSION_DEFS",
    "PERMISSION_BY_CODE",
    "GROUP_ICONS",
    "ALL_MODULE_CODES",
    "ALL_OPERATION_CODES",
    "ALL_SUB_MENU_KEYS",
    "ALL_PERMISSION_CODES",
    "SUB_MENU_TO_MODULE",
    "VIEWER_DEFAULT_CODES",
    "PRESET_ROLE_PERMISSIONS",
    "ALL_OPS",
    "OP_LABELS",
    "OP_VIEW",
    "OP_CREATE",
    "OP_UPDATE",
    "OP_DELETE",
    "METHOD_TO_OP",
    "build_operation_code",
]
