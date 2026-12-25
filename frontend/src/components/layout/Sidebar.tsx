/**
 * 侧边栏导航组件
 * 
 * 功能：
 * 1. 主导航菜单
 * 2. 管理员菜单（支持二级菜单）
 * 3. 响应式设计（移动端抽屉模式）
 * 4. 侧边栏收缩/展开
 */
import { useEffect, useMemo, useRef, useState } from 'react'
import { NavLink, useLocation } from 'react-router-dom'
import {
  Menu,
  MessageSquare,
  X,
  PanelLeftClose,
  PanelLeft,
  ChevronDown,
} from 'lucide-react'
import { useAuthStore } from '@/store/authStore'
import {
  bottomNavItems,
  getVisibleBottomNavItems,
  getVisibleNavEntries,
  isNavGroup,
  type NavEntry,
  type NavGroup,
  type NavItem,
} from '@/config/navigation'
import { useDynamicMenus } from '@/hooks/useDynamicMenus'
import { useMenuVisibilityStore } from '@/store/menuVisibilityStore'
import { useUIStore } from '@/store/uiStore'
import { useVersionStore } from '@/store/versionStore'
import { cn } from '@/utils/cn'

/**
 * 把嵌套的分组结构拍平为可点击的菜单项列表（供收缩模式悬浮菜单使用）。
 */
function flattenNavItems(entries: NavEntry[]): NavItem[] {
  const result: NavItem[] = []
  for (const entry of entries) {
    if (isNavGroup(entry)) {
      result.push(...flattenNavItems(entry.children))
    } else {
      result.push(entry)
    }
  }
  return result
}

interface SidebarProps {
  systemName?: string
}

export function Sidebar({ systemName = '闲鱼管理系统' }: SidebarProps) {
  const user = useAuthStore((s) => s.user)
  const hiddenMenuKeys = useMenuVisibilityStore((s) => s.hiddenMenuKeys)
  const isExeMode = useMenuVisibilityStore((s) => s.isExeMode)
  const sidebarCollapsed = useUIStore((s) => s.sidebarCollapsed)
  const sidebarMobileOpen = useUIStore((s) => s.sidebarMobileOpen)
  const setSidebarMobileOpen = useUIStore((s) => s.setSidebarMobileOpen)
  const setSidebarCollapsed = useUIStore((s) => s.setSidebarCollapsed)
  const { currentVersion, fetchCurrentVersion } = useVersionStore()
  const location = useLocation()
  const navRef = useRef<HTMLElement>(null)
  const isAdmin = Boolean(user?.is_admin)
  const permissions = user?.permissions
  // 动态菜单：优先使用数据库配置的菜单，失败时自动回退静态菜单
  const { mainNav: dynamicMainNav, adminNav: dynamicAdminNav } = useDynamicMenus(isAdmin)
  const visibleMainNavItems = useMemo(
    () => getVisibleNavEntries(dynamicMainNav, hiddenMenuKeys, isAdmin, isExeMode, permissions),
    [dynamicMainNav, hiddenMenuKeys, isAdmin, isExeMode, permissions]
  )
  const visibleAdminNavItems = useMemo(
    () => getVisibleNavEntries(dynamicAdminNav, hiddenMenuKeys, isAdmin, isExeMode),
    [dynamicAdminNav, hiddenMenuKeys, isAdmin, isExeMode]
  )
  const visibleBottomNavItems = useMemo(
    () => getVisibleBottomNavItems(bottomNavItems, hiddenMenuKeys, isAdmin, isExeMode),
    [hiddenMenuKeys, isAdmin, isExeMode]
  )

  // 展开的分组菜单 - 使用 Set 来避免重复添加触发重渲染
  const [expandedGroups, setExpandedGroups] = useState<Set<string>>(() => {
    // 默认折叠所有分组
    return new Set<string>()
  })

  // 加载系统版本号（与「关于」页同源：GET /api/v1/version/current，store 内已做缓存与并发去重）
  useEffect(() => {
    fetchCurrentVersion()
  }, [fetchCurrentVersion])

  // 监听窗口大小变化
  useEffect(() => {
    const handleResize = () => {
      const width = window.innerWidth
      if (width >= 640 && width < 1024) {
        setSidebarCollapsed(true)
      } else if (width >= 1024) {
        setSidebarCollapsed(false)
      }
    }

    handleResize()
    window.addEventListener('resize', handleResize)
    return () => window.removeEventListener('resize', handleResize)
  }, [setSidebarCollapsed])

  // 路由变化时自动展开匹配的分组（递归处理嵌套分组）
  useEffect(() => {
    /** 收集所有命中路径的祖先分组 key，返回该分组下是否有命中项 */
    const collectMatched = (group: NavGroup, acc: string[]): boolean => {
      let hit = false
      for (const child of group.children) {
        if (isNavGroup(child)) {
          const childAcc: string[] = []
          const childHit = collectMatched(child, childAcc)
          if (childHit) {
            hit = true
            acc.push(...childAcc)
          }
        } else if (location.pathname.startsWith(child.path)) {
          hit = true
        }
      }
      if (hit) acc.push(group.key)
      return hit
    }

    const allEntries: NavEntry[] = [...visibleMainNavItems, ...visibleAdminNavItems]
    const matchedKeys: string[] = []
    for (const entry of allEntries) {
      if (isNavGroup(entry)) {
        collectMatched(entry, matchedKeys)
      }
    }
    if (matchedKeys.length === 0) return
    setExpandedGroups((prev) => {
      const next = new Set(prev)
      let changed = false
      for (const key of matchedKeys) {
        if (!next.has(key)) {
          next.add(key)
          changed = true
        }
      }
      return changed ? next : prev
    })
  }, [location.pathname, visibleMainNavItems, visibleAdminNavItems])

  const closeMobileSidebar = () => {
    setSidebarMobileOpen(false)
  }

  const preserveSidebarScroll = () => {
    const nav = navRef.current
    if (!nav) return

    const scrollTop = nav.scrollTop
    window.requestAnimationFrame(() => {
      nav.scrollTop = scrollTop
      window.requestAnimationFrame(() => {
        nav.scrollTop = scrollTop
      })
    })
  }

  const handleNavLinkClick = () => {
    preserveSidebarScroll()
    closeMobileSidebar()
  }

  const toggleGroup = (groupKey: string) => {
    setExpandedGroups((prev) => {
      const newSet = new Set(prev)
      if (newSet.has(groupKey)) {
        newSet.delete(groupKey)
      } else {
        newSet.add(groupKey)
      }
      return newSet
    })
  }

  const showLabel = sidebarMobileOpen || !sidebarCollapsed

  // 统一的层级缩进：每深一级 +12px，顶层与分组按钮的 px-3 对齐
  const indentOf = (depth: number) => 12 + depth * 12

  // 单个菜单项组件
  const NavItemComponent = ({ item, depth = 0 }: { item: NavItem; depth?: number }) => {
    const Icon = item.icon
    return (
      <NavLink
        to={item.path}
        onClick={handleNavLinkClick}
        title={!showLabel ? item.label : undefined}
        style={showLabel ? { paddingLeft: indentOf(depth) } : undefined}
        className={({ isActive }) =>
          cn(
            'flex items-center gap-3 pr-3 py-2.5 rounded-md text-sm transition-all duration-150',
            !showLabel && 'justify-center px-2',
            isActive
              ? 'bg-blue-600 text-white dark:text-white hover:text-white hover:bg-blue-700 shadow-sm'
              : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white hover:bg-slate-100 dark:hover:bg-white/10'
          )
        }
      >
        <Icon className="w-4 h-4 flex-shrink-0" />
        {showLabel && <span className="truncate">{item.label}</span>}
      </NavLink>
    )
  }

  // 嵌套分组组件：用于「目录 -> 菜单 -> 子菜单」三层结构中的二级分组
  const NestedGroupComponent = ({ group, depth }: { group: NavGroup; depth: number }) => {
    const Icon = group.icon
    const isExpanded = expandedGroups.has(group.key)
    const currentPath = location.pathname

    /** 递归判断该分组下是否有匹配当前路径的菜单项 */
    const groupHasActive = (g: NavGroup): boolean =>
      g.children.some((child) =>
        isNavGroup(child) ? groupHasActive(child) : currentPath.startsWith(child.path)
      )
    const isChildActive = groupHasActive(group)

    return (
      <div>
        <button
          onClick={() => toggleGroup(group.key)}
          className={cn(
            'flex items-center gap-3 w-full pr-2 rounded-md text-sm transition-all duration-150',
            'py-2.5',
            isChildActive
              ? 'text-blue-600 dark:text-blue-400'
              : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white hover:bg-slate-100 dark:hover:bg-white/10'
          )}
          style={{ paddingLeft: indentOf(depth) }}
        >
          <Icon className="w-4 h-4 flex-shrink-0" />
          <span className="truncate flex-1 text-left">{group.label}</span>
          <ChevronDown
            className={cn('w-4 h-4 transition-transform duration-300', isExpanded && 'rotate-180')}
          />
        </button>
        <div
          className={cn(
            'grid overflow-hidden transition-[grid-template-rows] duration-300 ease-in-out',
            isExpanded ? 'grid-rows-[1fr]' : 'grid-rows-[0fr]'
          )}
        >
          <div className="min-h-0">
            <div className="space-y-0.5">
              {group.children.map((child) =>
                isNavGroup(child) ? (
                  <NestedGroupComponent key={child.key} group={child} depth={depth + 1} />
                ) : (
                  <NavItemComponent key={child.path} item={child} depth={depth + 1} />
                )
              )}
            </div>
          </div>
        </div>
      </div>
    )
  }

  // 分组菜单组件
  const NavGroupComponent = ({ group }: { group: NavGroup }) => {
    const Icon = group.icon
    const isExpanded = expandedGroups.has(group.key)
    const currentPath = location.pathname
    /** 递归判断分组下是否有匹配当前路径的菜单项 */
    const groupHasActive = (g: NavGroup): boolean =>
      g.children.some((child) =>
        isNavGroup(child) ? groupHasActive(child) : currentPath.startsWith(child.path)
      )
    const isChildActive = groupHasActive(group)

    // 收缩模式下，点击图标展开子菜单或跳转到第一个子菜单
    if (!showLabel) {
      return (
        <div className="relative group">
          <button
            onClick={() => toggleGroup(group.key)}
            title={group.label}
            className={cn(
              'flex items-center justify-center w-full px-2 py-2.5 rounded-md text-sm transition-all duration-150',
              isChildActive
                ? 'bg-blue-600 text-white'
                : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white hover:bg-slate-100 dark:hover:bg-white/10'
            )}
          >
            <Icon className="w-4 h-4 flex-shrink-0" />
          </button>
          {/* 悬浮子菜单 */}
          <div className="absolute left-full top-0 ml-2 hidden group-hover:block z-50">
            <div className="bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg shadow-lg py-1 min-w-[140px]">
              <div className="px-3 py-2 text-xs font-medium text-slate-400 border-b border-slate-100 dark:border-slate-700">
                {group.label}
              </div>
              {flattenNavItems(group.children).map((child) => (
                <NavLink
                  key={child.path}
                  to={child.path}
                  onClick={handleNavLinkClick}
                  className={({ isActive }) =>
                    cn(
                      'flex items-center gap-2 px-3 py-2 text-sm transition-colors',
                      isActive
                        ? 'bg-blue-50 text-blue-600 dark:bg-blue-900/20 dark:text-blue-400'
                        : 'text-slate-600 dark:text-slate-400 hover:bg-slate-50 dark:hover:bg-slate-700'
                    )
                  }
                >
                  <child.icon className="w-4 h-4" />
                  {child.label}
                </NavLink>
              ))}
            </div>
          </div>
        </div>
      )
    }

    return (
      <div>
        <button
          onClick={() => toggleGroup(group.key)}
          className={cn(
            'flex items-center gap-3 w-full px-3 py-2.5 rounded-md text-sm transition-all duration-150',
            isChildActive
              ? 'text-blue-600 dark:text-blue-400'
              : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white hover:bg-slate-100 dark:hover:bg-white/10'
          )}
        >
          <Icon className="w-4 h-4 flex-shrink-0" />
          <span className="truncate flex-1 text-left">{group.label}</span>
          <ChevronDown
            className={cn(
              'w-4 h-4 transition-transform duration-500',
              isExpanded && 'rotate-180'
            )}
          />
        </button>
        {/* 分组展开/收起：CSS grid-rows 过渡（原 framer-motion height 动画的等价实现） */}
        <div
          className={cn(
            'grid overflow-hidden transition-[grid-template-rows] duration-300 ease-in-out',
            isExpanded ? 'grid-rows-[1fr]' : 'grid-rows-[0fr]'
          )}
        >
          <div className="min-h-0">
            <div className="py-1 space-y-0.5">
              {group.children.map((child) =>
                isNavGroup(child) ? (
                  <NestedGroupComponent key={child.key} group={child} depth={1} />
                ) : (
                  <NavItemComponent key={child.path} item={child} depth={1} />
                )
              )}
            </div>
          </div>
        </div>
      </div>
    )
  }

  return (
    <>
      {/* Mobile overlay */}
      <div
        className={cn(
          'fixed inset-0 bg-black/60 z-40 sm:hidden',
          'transition-opacity duration-200',
          sidebarMobileOpen ? 'opacity-100 pointer-events-auto' : 'opacity-0 pointer-events-none'
        )}
        onClick={handleNavLinkClick}
      />

      {/* Sidebar */}
      <aside
        className={cn(
          'fixed top-0 left-0 h-screen z-50',
          'bg-white dark:bg-[#001529]',
          'flex flex-col',
          'transition-transform duration-200 ease-out',
          'border-r border-slate-200 dark:border-slate-700',
          sidebarMobileOpen ? 'translate-x-0' : '-translate-x-full sm:translate-x-0',
          sidebarMobileOpen ? 'w-72' : sidebarCollapsed ? 'w-16' : 'w-56'
        )}
      >
        {/* Header */}
        <div
          className={cn(
            'h-14 flex items-center border-b border-slate-200 dark:border-slate-700',
            !showLabel ? 'justify-center px-2' : 'justify-between px-4'
          )}
        >
          <div className="flex items-center gap-2 min-w-0">
            <div className="w-8 h-8 rounded-lg bg-blue-500 flex items-center justify-center flex-shrink-0">
              <MessageSquare className="w-4 h-4 text-white" />
            </div>
            {showLabel && (
              <>
                <span className="font-semibold text-sm text-slate-900 dark:text-white truncate min-w-0">
                  {systemName}
                </span>
                {/* 版本号：取值与「关于」页面完全一致（后端 /api/v1/version/current），未取到时不展示 */}
                {currentVersion && (
                  <span
                    className="flex-shrink-0 text-[11px] leading-none text-slate-500 dark:text-slate-400 whitespace-nowrap"
                    title={`当前版本 v${currentVersion}`}
                  >
                    v{currentVersion}
                  </span>
                )}
              </>
            )}
          </div>
          {sidebarMobileOpen && (
            <button
              onClick={handleNavLinkClick}
              className="sm:hidden p-1.5 hover:bg-slate-100 dark:hover:bg-white/10 rounded transition-colors text-slate-400 hover:text-slate-900 dark:hover:text-white"
            >
              <X className="w-4 h-4" />
            </button>
          )}
        </div>

        {/* Navigation */}
        <nav
          ref={navRef}
          style={{ overflowAnchor: 'none' }}
          className={cn(
            'flex-1 overflow-y-auto py-3 space-y-0.5 sidebar-scrollbar',
            !showLabel ? 'px-1.5' : 'px-2'
          )}
        >
          {visibleMainNavItems.map((entry) =>
              isNavGroup(entry) ? (
                <NavGroupComponent key={entry.key} group={entry} />
              ) : (
                <NavItemComponent key={entry.path} item={entry} />
              )
            )}

          {/* Admin section */}
          {isAdmin && visibleAdminNavItems.length > 0 && (
            <>
              {showLabel && (
                <div className="pt-4 pb-2 px-3">
                  <p className="text-xs font-medium text-slate-400 dark:text-gray-500 uppercase tracking-wider">
                    管理员
                  </p>
                </div>
              )}
              {!showLabel && (
                <div className="pt-2 border-t border-slate-200 dark:border-slate-700 mt-2" />
              )}
              {visibleAdminNavItems.map((entry) =>
                isNavGroup(entry) ? (
                  <NavGroupComponent key={entry.key} group={entry} />
                ) : (
                  <NavItemComponent key={entry.path} item={entry} />
                )
              )}
            </>
          )}

          {visibleBottomNavItems.length > 0 && (
            <>
              {showLabel && (
                <div className="pt-4 pb-2 px-3">
                  <p className="text-xs font-medium text-gray-500 uppercase tracking-wider">其他</p>
                </div>
              )}
              {!showLabel && (
                <div className="pt-2 border-t border-slate-200 dark:border-slate-700 mt-2" />
              )}
              {visibleBottomNavItems.map((item) => (
                <NavItemComponent key={item.path} item={item} />
              ))}
            </>
          )}
        </nav>

        {/* Collapse toggle button */}
        <div className="hidden lg:flex items-center justify-center p-2 border-t border-slate-200 dark:border-slate-700">
          <button
            onClick={() => setSidebarCollapsed(!sidebarCollapsed)}
            className="p-2 rounded-lg hover:bg-slate-100 dark:hover:bg-white/10 transition-colors text-slate-400 hover:text-slate-600 dark:hover:text-white"
            title={sidebarCollapsed ? '展开侧边栏' : '收起侧边栏'}
          >
            {sidebarCollapsed ? (
              <PanelLeft className="w-4 h-4" />
            ) : (
              <PanelLeftClose className="w-4 h-4" />
            )}
          </button>
        </div>
      </aside>

      {/* Mobile toggle button */}
      <button
        onClick={() => setSidebarMobileOpen(true)}
        className={cn(
          'fixed top-2.5 left-2.5 z-50 sm:hidden',
          'w-8 h-8 rounded-md',
          'bg-blue-500 text-white shadow-md',
          'flex items-center justify-center',
          'hover:bg-blue-600 active:scale-95 transition-all duration-150',
          sidebarMobileOpen
            ? 'opacity-0 scale-90 pointer-events-none'
            : 'opacity-100 scale-100'
        )}
      >
        <Menu className="w-4 h-4" />
      </button>
    </>
  )
}

