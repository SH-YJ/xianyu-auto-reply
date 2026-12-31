import type React from 'react'
import {
  AlertTriangle,
  Ban,
  BarChart3,
  Bell,
  BellOff,
  BookOpen,
  Bot,
  Database,
  FileText,
  Filter,
  Flower2,
  Image,
  Info,
  Key,
  KeyRound,
  Layers,
  LayoutDashboard,
  LineChart,
  Link2,
  LogIn,
  Mail,
  MapPin,
  Megaphone,
  MessageCircle,
  MessageSquare,
  MessageSquarePlus,
  Package,
  PackageCheck,
  PackageSearch,
  QrCode,
  Repeat,
  ScrollText,
  Send,
  Settings,
  Settings2,
  Shield,
  ShoppingCart,
  SlidersHorizontal,
  Star,
  Store,
  Tags,
  Ticket,
  Timer,
  UserCog,
  Users,
  Wallet,
} from 'lucide-react'

export interface NavItem {
  key: string
  icon: React.ElementType
  label: string
  path: string
  adminOnly?: boolean
}

export interface NavGroup {
  key: string
  icon: React.ElementType
  label: string
  adminOnly?: boolean
  /** 子项：可以是普通菜单项，也可以是嵌套分组（三层结构：目录 -> 菜单 -> 子菜单） */
  children: NavEntry[]
}

export type NavEntry = NavItem | NavGroup

export interface FirstLevelMenuOption {
  key: string
  label: string
}

export const HIDDEN_MENU_SETTING_KEY = 'navigation.hidden_menu_keys'
export const EXE_FORCED_HIDDEN_MENU_KEYS = ['product-publish'] as const

const EXE_BLOCKED_PATH_PREFIXES = ['/accounts/shared-scan', '/shared-scan']

// ============== RBAC 模块级权限 ==============

/** 菜单权限列表：null/undefined 表示权限尚未加载（按可见处理，避免闪屏）；数组（含空数组）表示已加载。 */
export type MenuPermissions = string[] | null | undefined

/**
 * 不参与 RBAC 权限控制的菜单 key：
 * - personal-settings：所有登录用户的自助入口
 * - 底部导航（教程/反馈/免责声明/关于）：公共页面
 */
export const PERMISSION_EXEMPT_MENU_KEYS = [
  'personal-settings',
  'tutorial',
  'feedback',
  'disclaimer',
  'about',
] as const

/** 判断非管理员用户是否可见该菜单。permissions 未加载时放行（保持加载前旧行为）。 */
export function hasMenuPermission(permissions: MenuPermissions, key: string): boolean {
  if (!permissions) {
    return true
  }
  // 目录（dir:xxx）是纯分组容器，本身不承载权限；是否显示由子项过滤结果决定
  if (key.startsWith('dir:')) {
    return true
  }
  if ((PERMISSION_EXEMPT_MENU_KEYS as readonly string[]).includes(key)) {
    return true
  }
  if (permissions.includes(key)) {
    return true
  }
  // 子菜单单独授权时，父级菜单也应可见（否则进不去二级页面）
  const parentKey = SUB_MENU_PARENT_MAP[key]
  return parentKey ? permissions.includes(parentKey) : false
}

/**
 * 子菜单 key -> 父级模块 key。
 * 与后端 common/services/rbac/permissions.py 的 SUB_MENU_TO_MODULE 保持一致：
 * 后端只授权了子菜单时，前端需要显示父菜单才能进入二级页面。
 */
export const SUB_MENU_PARENT_MAP: Record<string, string> = {
  'data-overview': 'data-analysis',
  'item-data': 'data-analysis',
  'product-publish-materials': 'product-publish',
  'product-publish-single': 'product-publish',
  'product-publish-batch': 'product-publish',
  'product-publish-scheduled': 'product-publish',
  'product-publish-addresses': 'product-publish',
  'product-publish-logs': 'product-publish',
  'product-monitor-overview': 'product-monitor',
  'product-monitor-categories': 'product-monitor',
  'product-monitor-listing': 'product-monitor',
  'product-monitor-logs': 'product-monitor',
  'product-monitor-items': 'product-monitor',
  'product-monitor-order-fallback': 'product-monitor',
  'product-monitor-collect-fallback': 'product-monitor',
  'distribution-sources': 'distribution',
  'distribution-supply': 'distribution',
  'distribution-card-pickup': 'distribution',
  'distribution-docked': 'distribution',
  'distribution-agent-orders': 'distribution',
  'distribution-dealers': 'distribution',
  'distribution-sub-dealers': 'distribution',
  'voucher-configs': 'voucher-ai',
  'voucher-stores': 'voucher-ai',
  'voucher-faqs': 'voucher-ai',
}

/** 判断某个子菜单项是否可见（父模块授权时全部子菜单可见）。 */
export function hasSubMenuPermission(permissions: MenuPermissions, childKey: string): boolean {
  if (!permissions) {
    return true
  }
  if (permissions.includes(childKey)) {
    return true
  }
  const parentKey = SUB_MENU_PARENT_MAP[childKey]
  return parentKey ? permissions.includes(parentKey) : false
}

export function isNavGroup(entry: NavEntry): entry is NavGroup {
  return 'children' in entry
}

/** 递归判断分组（可嵌套）下是否包含匹配某路径的菜单项 */
function groupContainsPath(group: NavGroup, path: string): boolean {
  return group.children.some((child) =>
    isNavGroup(child) ? groupContainsPath(child, path) : matchesPath(path, child.path)
  )
}

/** 取分组下第一个可点击菜单项（深度优先），用于回退页计算 */
function firstItemPath(group: NavGroup): string | null {
  for (const child of group.children) {
    if (isNavGroup(child)) {
      const nested = firstItemPath(child)
      if (nested) return nested
    } else if (child.path) {
      return child.path
    }
  }
  return null
}

/** 按隐藏菜单与权限递归过滤子项（保留仍有可见子项的嵌套分组） */
function filterChildrenByPermission(
  children: NavEntry[],
  hiddenMenuKeys: string[],
  permissions: MenuPermissions
): NavEntry[] {
  const result: NavEntry[] = []
  for (const child of children) {
    if (isNavGroup(child)) {
      const nested = filterChildrenByPermission(child.children, hiddenMenuKeys, permissions)
      if (nested.length > 0) {
        result.push({ ...child, children: nested })
      }
    } else {
      if (hiddenMenuKeys.includes(child.key)) continue
      if (!hasSubMenuPermission(permissions, child.key)) continue
      result.push(child)
    }
  }
  return result
}

export const mainNavItems: NavEntry[] = [
  { key: 'dashboard', icon: LayoutDashboard, label: '仪表盘', path: '/dashboard' },
  {
    key: 'data-analysis',
    icon: BarChart3,
    label: '数据分析',
    children: [
      { key: 'data-overview', icon: LineChart, label: '数据总览', path: '/data-analysis/overview' },
      { key: 'item-data', icon: Package, label: '商品数据', path: '/data-analysis/items' },
    ],
  },
  { key: 'accounts', icon: Users, label: '账号管理', path: '/accounts' },
  { key: 'online-chat-new', icon: MessageSquare, label: '在线聊天', path: '/online-chat-new' },
  { key: 'items', icon: Package, label: '商品管理', path: '/items' },
  { key: 'group-buy-codes', icon: QrCode, label: '团购券码', path: '/group-buy-codes' },
  {
    key: 'voucher-ai',
    icon: Ticket,
    label: 'AI客服配置',
    children: [
      { key: 'voucher-configs', icon: SlidersHorizontal, label: '团购券配置', path: '/voucher-configs' },
      { key: 'voucher-stores', icon: Store, label: '门店管理', path: '/voucher-stores' },
      { key: 'voucher-faqs', icon: MessageSquarePlus, label: 'FAQ 管理', path: '/voucher-faqs' },
    ],
  },
  { key: 'cards', icon: Ticket, label: '卡券管理', path: '/cards' },
  { key: 'orders', icon: ShoppingCart, label: '订单管理', path: '/orders' },
  {
    key: 'distribution',
    icon: PackageSearch,
    label: '分销管理',
    children: [
      { key: 'distribution-sources', icon: Link2, label: '货源管理', path: '/distribution/sources' },
      { key: 'distribution-supply', icon: PackageSearch, label: '货源广场', path: '/distribution/supply' },
      { key: 'distribution-card-pickup', icon: Ticket, label: '分销卡券', path: '/distribution/card-pickup' },
      { key: 'distribution-docked', icon: PackageCheck, label: '对接的商品', path: '/distribution/docked' },
      { key: 'distribution-agent-orders', icon: ShoppingCart, label: '代理订单', path: '/distribution/agent-orders' },
      { key: 'distribution-dealers', icon: Users, label: '分销商管理', path: '/distribution/dealers' },
      { key: 'distribution-sub-dealers', icon: Users, label: '下级分销商', path: '/distribution/sub-dealers' },
    ],
  },
  {
    key: 'product-publish',
    icon: Store,
    label: '商品发布',
    children: [
      { key: 'product-publish-materials', icon: Image, label: '素材库', path: '/product-publish/materials' },
      { key: 'product-publish-single', icon: Send, label: '单品发布', path: '/product-publish/single' },
      { key: 'product-publish-batch', icon: Layers, label: '批量发布', path: '/product-publish/batch' },
      { key: 'product-publish-scheduled', icon: Timer, label: '定时发布', path: '/product-publish/scheduled' },
      { key: 'product-publish-addresses', icon: MapPin, label: '地址库', path: '/product-publish/addresses' },
      { key: 'product-publish-logs', icon: ScrollText, label: '发布日志', path: '/product-publish/logs' },
    ],
  },
  {
    key: 'product-monitor',
    icon: PackageSearch,
    label: '商品监控',
    children: [
      { key: 'product-monitor-overview', icon: LayoutDashboard, label: '监控总览', path: '/product-monitor/overview' },
      { key: 'product-monitor-categories', icon: Tags, label: '监控分类', path: '/product-monitor/categories' },
      { key: 'product-monitor-listing', icon: PackageSearch, label: '商品监控', path: '/product-monitor/listing' },
      { key: 'product-monitor-logs', icon: ScrollText, label: '监控日志', path: '/product-monitor/logs' },
      { key: 'product-monitor-items', icon: Package, label: '采集商品', path: '/product-monitor/items' },
      { key: 'product-monitor-order-fallback', icon: ShoppingCart, label: '下单账号', path: '/product-monitor/order-fallback-accounts' },
      { key: 'product-monitor-collect-fallback', icon: Users, label: '采集账号', path: '/product-monitor/collect-fallback-accounts' },
    ],
  },
  { key: 'keywords', icon: MessageSquare, label: '关键词回复', path: '/keywords' },
  { key: 'prompt-templates', icon: FileText, label: '提示词模板', path: '/prompt-templates' },
  { key: 'message-logs', icon: ScrollText, label: '消息日志', path: '/message-logs' },
  { key: 'risk-logs', icon: Shield, label: '风控日志', path: '/risk-logs' },
  { key: 'message-filters', icon: Filter, label: '消息过滤', path: '/message-filters' },
  { key: 'notification-channels', icon: Bell, label: '通知渠道', path: '/notification-channels' },
  { key: 'message-notifications', icon: MessageCircle, label: '消息通知', path: '/message-notifications' },
  { key: 'blacklist', icon: Ban, label: '黑名单管理', path: '/blacklist' },
  { key: 'personal-settings', icon: UserCog, label: '个人设置', path: '/personal-settings' },
]

export const adminNavItems: NavEntry[] = [
  { key: 'settings', icon: Settings, label: '系统设置', path: '/settings', adminOnly: true },
  { key: 'bots', icon: Bot, label: '应答机器人', path: '/bots', adminOnly: true },
  {
    key: 'admin-system',
    icon: Settings2,
    label: '系统管理',
    adminOnly: true,
    children: [
      { key: 'admin-users', icon: UserCog, label: '用户管理', path: '/admin/users', adminOnly: true },
      { key: 'admin-roles', icon: Shield, label: '角色管理', path: '/admin/roles', adminOnly: true },
      { key: 'admin-permissions', icon: KeyRound, label: '权限管理', path: '/admin/permissions', adminOnly: true },
    ],
  },
  {
    key: 'admin-logs',
    icon: ScrollText,
    label: '日志管理',
    adminOnly: true,
    children: [
      { key: 'admin-system-logs', icon: FileText, label: '系统日志', path: '/admin/logs', adminOnly: true },
      { key: 'admin-operation-logs', icon: ScrollText, label: '操作日志', path: '/admin/operation-logs', adminOnly: true },
      { key: 'admin-redelivery-batches', icon: Repeat, label: '补发货日志', path: '/admin/redelivery-batches', adminOnly: true },
      { key: 'admin-account-login-logs', icon: LogIn, label: '账号登录日志', path: '/admin/account-login-logs', adminOnly: true },
      { key: 'admin-user-login-logs', icon: LogIn, label: '用户登录日志', path: '/admin/user-login-logs', adminOnly: true },
      { key: 'admin-rate-batches', icon: Star, label: '补评价日志', path: '/admin/rate-batches', adminOnly: true },
      { key: 'admin-polish-batches', icon: Star, label: '擦亮日志', path: '/admin/polish-batches', adminOnly: true },
      { key: 'admin-login-renew-batches', icon: Key, label: '登录续期日志', path: '/admin/login-renew-batches', adminOnly: true },
      { key: 'admin-token-renewal-batches', icon: Key, label: 'Token续期日志', path: '/admin/token-renewal-batches', adminOnly: true },
      { key: 'admin-cookies-refresh-batches', icon: Key, label: 'COOKIES刷新日志', path: '/admin/cookies-refresh-batches', adminOnly: true },
      { key: 'admin-api-cookie-renew-batches', icon: Key, label: '接口续期Cookies日志', path: '/admin/api-cookie-renew-batches', adminOnly: true },
      { key: 'admin-close-notice-batches', icon: BellOff, label: '消息通知关闭日志', path: '/admin/close-notice-batches', adminOnly: true },
      { key: 'admin-red-flower-batches', icon: Flower2, label: '求小红花日志', path: '/admin/red-flower-batches', adminOnly: true },
      { key: 'admin-db-backup-logs', icon: Database, label: '数据库备份日志', path: '/admin/db-backup-logs', adminOnly: true },
      { key: 'admin-email-logs', icon: Mail, label: '邮件日志', path: '/admin/email-logs', adminOnly: true },
    ],
  },
  { key: 'admin-scheduled-tasks', icon: Timer, label: '定时任务', path: '/admin/scheduled-tasks', adminOnly: true },
  {
    key: 'admin-announcements',
    icon: Megaphone,
    label: '公告管理',
    adminOnly: true,
    children: [
      { key: 'admin-announcements-list', icon: Megaphone, label: '系统公告', path: '/admin/announcements', adminOnly: true },
      { key: 'admin-popup-announcements', icon: Megaphone, label: '弹窗公告', path: '/admin/popup-announcements', adminOnly: true },
    ],
  },
  { key: 'admin-fund-flows', icon: Wallet, label: '资金流水', path: '/admin/fund-flows', adminOnly: true },
]

export const bottomNavItems: NavItem[] = [
  { key: 'tutorial', icon: BookOpen, label: '使用教程', path: '/tutorial' },
  { key: 'feedback', icon: MessageSquarePlus, label: '意见反馈', path: '/feedback' },
  { key: 'disclaimer', icon: AlertTriangle, label: '免责声明', path: '/disclaimer' },
  { key: 'about', icon: Info, label: '关于', path: '/about' },
]

const hideableFirstLevelMenuOptions: FirstLevelMenuOption[] = [...mainNavItems, ...bottomNavItems]
  .filter((entry) => !('adminOnly' in entry && entry.adminOnly))
  .map((entry) => ({ key: entry.key, label: entry.label }))

function matchesPath(currentPath: string, targetPath: string): boolean {
  return currentPath === targetPath || currentPath.startsWith(`${targetPath}/`)
}

export function getExeForcedHiddenMenuKeys(isExeMode: boolean): string[] {
  return isExeMode ? Array.from(EXE_FORCED_HIDDEN_MENU_KEYS) : []
}

function isExeBlockedPath(path: string, isExeMode: boolean): boolean {
  if (!isExeMode) {
    return false
  }
  return EXE_BLOCKED_PATH_PREFIXES.some((targetPath) => matchesPath(path, targetPath))
}

export function getHideableFirstLevelMenuOptions(excludedMenuKeys: string[] = []): FirstLevelMenuOption[] {
  if (excludedMenuKeys.length === 0) {
    return hideableFirstLevelMenuOptions
  }
  return hideableFirstLevelMenuOptions.filter((option) => !excludedMenuKeys.includes(option.key))
}

export function getVisibleNavEntries(
  entries: NavEntry[],
  hiddenMenuKeys: string[],
  isAdmin: boolean,
  isExeMode: boolean = false,
  permissions: MenuPermissions = null
): NavEntry[] {
  const forcedHiddenMenuKeys = getExeForcedHiddenMenuKeys(isExeMode)
  return entries
    .filter((entry) => {
      if (forcedHiddenMenuKeys.includes(entry.key)) {
        return false
      }
      if (entry.adminOnly && !isAdmin) {
        return false
      }
      if (!isAdmin && hiddenMenuKeys.includes(entry.key)) {
        return false
      }
      // RBAC：非管理员按模块级权限点过滤（子菜单单独授权时父菜单也可见）
      if (!isAdmin && !hasMenuPermission(permissions, entry.key)) {
        return false
      }
      return true
    })
    .map((entry) => {
      // 非管理员的分组：按子菜单权限过滤 children，全被过滤掉则整组隐藏
      if (isAdmin || !isNavGroup(entry) || !permissions) {
        return entry
      }
      const visibleChildren = filterChildrenByPermission(
        entry.children,
        hiddenMenuKeys,
        permissions
      )
      return { ...entry, children: visibleChildren }
    })
    .filter((entry) => {
      // 分组下没有任何可见子菜单时整组不显示
      if (isAdmin || !isNavGroup(entry)) {
        return true
      }
      return entry.children.length > 0
    })
}

export function getVisibleBottomNavItems(items: NavItem[], hiddenMenuKeys: string[], isAdmin: boolean, isExeMode: boolean = false): NavItem[] {
  const forcedHiddenMenuKeys = getExeForcedHiddenMenuKeys(isExeMode)
  if (isAdmin) {
    return items.filter((item) => !forcedHiddenMenuKeys.includes(item.key))
  }
  return items.filter((item) => !hiddenMenuKeys.includes(item.key) && !forcedHiddenMenuKeys.includes(item.key))
}

const routeParentKeyMap: Record<string, string> = {
  '/accounts/shared-scan': 'accounts',
  '/shared-scan': 'accounts',
}

function getRouteParentEntry(path: string): NavEntry | NavItem | null {
  const parentKey = Object.entries(routeParentKeyMap).find(([routePath]) => matchesPath(path, routePath))?.[1]
  if (!parentKey) {
    return null
  }

  const allEntries: Array<NavEntry | NavItem> = [...mainNavItems, ...adminNavItems, ...bottomNavItems]
  return allEntries.find((entry) => entry.key === parentKey) || null
}

export function getTopLevelMenuEntryByPath(path: string): NavEntry | NavItem | null {
  const routeParentEntry = getRouteParentEntry(path)
  if (routeParentEntry) {
    return routeParentEntry
  }

  const allEntries: NavEntry[] = [...mainNavItems, ...adminNavItems]
  for (const entry of allEntries) {
    if (isNavGroup(entry)) {
      if (groupContainsPath(entry, path)) {
        return entry
      }
      continue
    }
    if (matchesPath(path, entry.path)) {
      return entry
    }
  }

  for (const item of bottomNavItems) {
    if (matchesPath(path, item.path)) {
      return item
    }
  }

  return null
}

export function findTopLevelMenuKeyByPath(path: string): string | null {
  return getTopLevelMenuEntryByPath(path)?.key || null
}

export function isPathBlockedForUser(
  path: string,
  hiddenMenuKeys: string[],
  isAdmin: boolean,
  isExeMode: boolean = false,
  permissions: MenuPermissions = null
): boolean {
  if (isExeBlockedPath(path, isExeMode)) {
    return true
  }

  const topLevelEntry = getTopLevelMenuEntryByPath(path)
  if (!topLevelEntry) {
    return false
  }

  const forcedHiddenMenuKeys = getExeForcedHiddenMenuKeys(isExeMode)
  if (forcedHiddenMenuKeys.includes(topLevelEntry.key)) {
    return true
  }

  if (topLevelEntry.adminOnly && !isAdmin) {
    return true
  }

  if (isAdmin) {
    return false
  }

  // RBAC：非管理员访问无权限模块的页面一律重定向回退页
  if (!hasMenuPermission(permissions, topLevelEntry.key)) {
    return true
  }

  return hiddenMenuKeys.includes(topLevelEntry.key)
}

export function getMenuAccessFallbackPath(
  hiddenMenuKeys: string[],
  isAdmin: boolean,
  isExeMode: boolean = false,
  permissions: MenuPermissions = null
): string {
  if (isAdmin) {
    return '/dashboard'
  }

  const forcedHiddenMenuKeys = getExeForcedHiddenMenuKeys(isExeMode)
  const visibleMain = mainNavItems.find(
    (entry) =>
      !hiddenMenuKeys.includes(entry.key) &&
      !forcedHiddenMenuKeys.includes(entry.key) &&
      !('adminOnly' in entry && entry.adminOnly) &&
      hasMenuPermission(permissions, entry.key)
  )
  if (visibleMain) {
    if (isNavGroup(visibleMain)) {
      return firstItemPath(visibleMain) || '/dashboard'
    }
    return visibleMain.path
  }

  const visibleBottom = bottomNavItems.find((item) => !hiddenMenuKeys.includes(item.key) && !forcedHiddenMenuKeys.includes(item.key))
  return visibleBottom?.path || '/dashboard'
}
