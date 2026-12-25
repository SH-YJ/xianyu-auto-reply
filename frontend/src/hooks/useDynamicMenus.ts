/**
 * 动态菜单 Hook
 *
 * 从后端 /admin/menu-tree 拉取当前用户可访问的菜单树，
 * 转换为前端 NavEntry 结构供 Sidebar 渲染。
 *
 * 层级映射（数据库三层 -> 前端嵌套 NavGroup）：
 * - directory（目录）      -> NavGroup（一级分组，如「核心看板」）
 * - menu 有子菜单           -> NavGroup（二级分组，如「数据分析」「商品发布」）
 * - menu 无子菜单、有 path  -> NavItem（可点击菜单，如「仪表盘」「商品管理」）
 * - button（按钮）          -> 忽略（仅权限点，不渲染）
 *
 * 兜底策略：接口失败或返回空时回退 navigation.ts 的静态菜单。
 */
import { useEffect, useMemo, useState } from 'react'
import * as icons from 'lucide-react'
import type { PermissionNode } from '@/api/system/admin'
import { getMyMenuTree } from '@/api/system/admin'
import {
  adminNavItems,
  bottomNavItems,
  mainNavItems,
  type NavEntry,
  type NavItem,
} from '@/config/navigation'

const FALLBACK_ICON = (icons as unknown as Record<string, React.ElementType>).Circle

/** 图标名 -> lucide 组件（未命中回退 Circle） */
function resolveIcon(name: string | null | undefined): React.ElementType {
  if (!name) return FALLBACK_ICON
  return (icons as unknown as Record<string, React.ElementType>)[name] || FALLBACK_ICON
}

/** 判断节点是否还有「非按钮」的后代（决定渲染成分组还是单项） */
function hasMenuDescendant(node: PermissionNode): boolean {
  return node.children.some(
    (child) => child.type !== 'button' && (!!child.path || hasMenuDescendant(child))
  )
}

/**
 * 后端节点 -> 前端 NavEntry（递归保留层级）
 *
 * - 有菜单后代 -> NavGroup（自身有 path 时也作为一项放进 children 首位）
 * - 无菜单后代但有 path -> NavItem
 * - 其他（纯按钮/空目录）-> null
 */
function toNavEntry(node: PermissionNode): NavEntry | null {
  if (node.type === 'button') return null

  const children: NavEntry[] = []

  // 自身可点击时，作为分组的第一个子项（如「数据分析」本身无 path，不生成）
  const selfAsItem: NavItem | null = node.path
    ? {
        key: node.code,
        icon: resolveIcon(node.icon),
        label: node.name,
        path: node.path,
        adminOnly: node.admin_only,
      }
    : null

  for (const child of node.children) {
    const entry = toNavEntry(child)
    if (entry) children.push(entry)
  }

  // 有菜单后代 -> 分组
  if (children.length > 0 && (node.type === 'directory' || hasMenuDescendant(node))) {
    if (selfAsItem) children.unshift(selfAsItem)
    return {
      key: node.code,
      icon: resolveIcon(node.icon),
      label: node.name,
      adminOnly: node.admin_only,
      children,
    }
  }

  // 无菜单后代：自身是叶子菜单
  if (selfAsItem) return selfAsItem
  return null
}

export interface DynamicMenus {
  /** 主菜单（普通用户可见的业务功能） */
  mainNav: NavEntry[]
  /** 管理菜单（超管区） */
  adminNav: NavEntry[]
  /** 是否来自数据库（false 表示回退静态菜单） */
  fromDatabase: boolean
  loading: boolean
  reload: () => void
}

/** 判断节点是否属于「管理区」 */
function isAdminNode(node: PermissionNode): boolean {
  if (node.admin_only) return true
  if (node.code.startsWith('admin-')) return true
  const hasAdminPath = (n: PermissionNode): boolean =>
    (n.path?.startsWith('/admin') ?? false) || n.children.some(hasAdminPath)
  return hasAdminPath(node)
}

export function useDynamicMenus(isAdmin: boolean): DynamicMenus {
  const [menus, setMenus] = useState<PermissionNode[]>([])
  const [loading, setLoading] = useState(true)
  const [fromDatabase, setFromDatabase] = useState(false)
  const [reloadKey, setReloadKey] = useState(0)

  useEffect(() => {
    let cancelled = false
    const load = async () => {
      setLoading(true)
      try {
        const result = await getMyMenuTree()
        if (cancelled) return
        if (result.success && result.data?.menus?.length) {
          setMenus(result.data.menus)
          setFromDatabase(true)
        } else {
          setMenus([])
          setFromDatabase(false)
        }
      } catch {
        if (!cancelled) {
          setMenus([])
          setFromDatabase(false)
        }
      } finally {
        if (!cancelled) setLoading(false)
      }
    }
    load()
    return () => {
      cancelled = true
    }
  }, [reloadKey])

  const result = useMemo<Omit<DynamicMenus, 'loading' | 'reload'>>(() => {
    const fallback = {
      mainNav: mainNavItems,
      adminNav: isAdmin ? adminNavItems : [],
      fromDatabase: false,
    }
    if (!fromDatabase || menus.length === 0) return fallback

    const mainNav: NavEntry[] = []
    const adminNav: NavEntry[] = []

    for (const node of menus) {
      const entry = toNavEntry(node)
      if (!entry) continue
      if (isAdminNode(node)) {
        if (isAdmin) adminNav.push(entry)
      } else {
        mainNav.push(entry)
      }
    }

    // 数据库菜单异常为空时回退，避免侧边栏空白
    if (mainNav.length === 0 && adminNav.length === 0) return fallback

    // 管理区菜单（用户/角色/权限/日志等）不在权限点清单内，始终使用静态定义补齐
    const finalAdminNav = isAdmin
      ? adminNav.length > 0
        ? adminNav
        : adminNavItems
      : []

    return { mainNav, adminNav: finalAdminNav, fromDatabase: true }
  }, [menus, fromDatabase, isAdmin])

  return {
    ...result,
    loading,
    reload: () => setReloadKey((k) => k + 1),
  }
}

export { bottomNavItems }
