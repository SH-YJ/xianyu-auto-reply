/**
 * 权限判定 Hook
 *
 * 与后端 common/services/rbac/service.py 的 has_permission 保持同一套继承规则：
 * - 模块级 code（如 items）：直接判断该模块是否被授权
 * - 操作级 code（如 items.delete）：拥有模块级即视为拥有其全部操作级
 * - 子菜单 key（如 product-publish-batch）：拥有父模块即视为可见
 *
 * 超管（is_admin）短路返回 true，与后端一致。
 * permissions 尚未加载（null/undefined）时按「放行」处理，避免刷新瞬间闪隐。
 */
import { useCallback, useMemo } from 'react'
import { useAuthStore } from '@/store/authStore'
import { SUB_MENU_PARENT_MAP } from '@/config/navigation'

export interface PermissionChecker {
  /** 当前用户是否超管 */
  isAdmin: boolean
  /** 权限列表是否已加载（null 表示未加载） */
  loaded: boolean
  /** 判断单个权限点 */
  has: (code: string) => boolean
  /** 判断任意一个权限点（满足其一即可） */
  hasAny: (codes: string[]) => boolean
  /** 判断全部权限点（必须全部满足） */
  hasAll: (codes: string[]) => boolean
}

/**
 * 判断权限列表是否包含某个 code（含模块级 -> 操作级/子菜单的继承）
 */
export function checkPermission(
  permissions: string[] | null | undefined,
  isAdmin: boolean,
  code: string
): boolean {
  if (isAdmin) return true
  // 权限未加载：放行，避免刷新瞬间菜单/按钮闪隐
  if (!permissions) return true
  if (!code) return true
  if (permissions.includes(code)) return true

  // 操作级：模块级授权即覆盖其全部操作（items.delete <- items）
  if (code.includes('.')) {
    const moduleCode = code.split('.')[0]
    return permissions.includes(moduleCode)
  }

  // 子菜单：父模块授权即覆盖其全部子菜单
  const parentKey = SUB_MENU_PARENT_MAP[code]
  return parentKey ? permissions.includes(parentKey) : false
}

export function usePermission(): PermissionChecker {
  const user = useAuthStore((s) => s.user)
  const isAdmin = Boolean(user?.is_admin)
  const permissions = user?.permissions

  const has = useCallback(
    (code: string) => checkPermission(permissions, isAdmin, code),
    [permissions, isAdmin]
  )

  const hasAny = useCallback(
    (codes: string[]) => codes.some((code) => checkPermission(permissions, isAdmin, code)),
    [permissions, isAdmin]
  )

  const hasAll = useCallback(
    (codes: string[]) => codes.every((code) => checkPermission(permissions, isAdmin, code)),
    [permissions, isAdmin]
  )

  return useMemo(
    () => ({
      isAdmin,
      loaded: Array.isArray(permissions),
      has,
      hasAny,
      hasAll,
    }),
    [isAdmin, permissions, has, hasAny, hasAll]
  )
}

export default usePermission
