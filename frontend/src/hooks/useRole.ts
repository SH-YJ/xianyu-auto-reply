/**
 * 角色判定 Hook
 *
 * 与权限点（permissions）不同，这里判定的是「用户绑定了哪些角色」，
 * 适合「仅超管可见」「仅运营可操作」这类按角色而非按功能点控制的场景。
 *
 * 数据来源：登录 / verify / refresh 返回的 user.role_codes（仅启用中的角色）。
 *
 * 用法：
 *   const { isAdmin, hasRole, hasAnyRole } = useRole()
 *   hasRole('ADMIN')                    // 是否绑定超管角色
 *   hasAnyRole(['ADMIN', 'OPERATOR'])   // 绑定其中任一即可
 *
 * role_codes 尚未加载（undefined）时按「放行」处理，与 usePermission 保持一致，
 * 避免刷新瞬间界面闪隐。
 */
import { useCallback, useMemo } from 'react'
import { useAuthStore } from '@/store/authStore'

/** 超管角色编码 */
export const ADMIN_ROLE_CODE = 'ADMIN'

export interface RoleChecker {
  /** 当前用户是否超管（等价于绑定 ADMIN 角色） */
  isAdmin: boolean
  /** 角色列表是否已加载（undefined 表示未加载） */
  loaded: boolean
  /** 绑定的角色编码列表 */
  roles: string[]
  /** 是否绑定指定角色 */
  hasRole: (code: string) => boolean
  /** 是否绑定其中任意一个角色 */
  hasAnyRole: (codes: string[]) => boolean
  /** 是否同时绑定全部角色 */
  hasAllRoles: (codes: string[]) => boolean
}

export function useRole(): RoleChecker {
  const user = useAuthStore((s) => s.user)
  const roles = user?.role_codes
  // is_admin 由后端按 ADMIN 角色绑定回填，二者语义一致；role_codes 缺失时以它兜底
  const isAdmin = Boolean(user?.is_admin)

  const roleList = useMemo(() => roles ?? [], [roles])

  const hasRole = useCallback(
    (code: string) => {
      if (!roles) return true // 未加载：放行
      if (code === ADMIN_ROLE_CODE && isAdmin) return true
      return roles.includes(code)
    },
    [roles, isAdmin]
  )

  const hasAnyRole = useCallback(
    (codes: string[]) => {
      if (!roles) return true
      return codes.some((code) => (code === ADMIN_ROLE_CODE && isAdmin) || roles.includes(code))
    },
    [roles, isAdmin]
  )

  const hasAllRoles = useCallback(
    (codes: string[]) => {
      if (!roles) return true
      return codes.every((code) => (code === ADMIN_ROLE_CODE && isAdmin) || roles.includes(code))
    },
    [roles, isAdmin]
  )

  return useMemo(
    () => ({
      isAdmin,
      loaded: Array.isArray(roles),
      roles: roleList,
      hasRole,
      hasAnyRole,
      hasAllRoles,
    }),
    [isAdmin, roles, roleList, hasRole, hasAnyRole, hasAllRoles]
  )
}

export default useRole
