/**
 * 权限 / 角色门禁组件
 *
 * 无权限时不渲染子节点。权限点（permissions）与角色（role_codes）两套判定都支持：
 *
 * 1. 单权限点
 *    <PermissionGate code="items.delete"><Button /></PermissionGate>
 *
 * 2. 满足任一权限点
 *    <PermissionGate any={['items.update', 'items.delete']}>...</PermissionGate>
 *
 * 3. 必须全部权限点
 *    <PermissionGate all={['items.update', 'items.delete']}>...</PermissionGate>
 *
 * 4. 仅超管可见
 *    <PermissionGate adminOnly>...</PermissionGate>
 *
 * 5. 按角色判定（绑定任意一个即可）
 *    <PermissionGate roles={['ADMIN', 'OPERATOR']}>...</PermissionGate>
 *
 * 6. 必须绑定全部角色
 *    <PermissionGate allRoles={['ADMIN', 'OPERATOR']}>...</PermissionGate>
 *
 * 多个条件同时给出时为「与」关系（全部满足才渲染）。
 * fallback 可指定无权限时的替代内容（默认不渲染任何东西）。
 */
import type { ReactNode } from 'react'
import { usePermission } from '@/hooks/usePermission'
import { useRole } from '@/hooks/useRole'

interface PermissionGateProps {
  /** 单个权限点 code */
  code?: string
  /** 满足任意一个权限点即可 */
  any?: string[]
  /** 必须全部满足的权限点 */
  all?: string[]
  /** 仅超管可见（等价于 roles=['ADMIN']） */
  adminOnly?: boolean
  /** 满足任意一个角色即可，如 ['ADMIN', 'OPERATOR'] */
  roles?: string[]
  /** 必须绑定全部角色 */
  allRoles?: string[]
  /** 无权限时渲染的内容，默认 null */
  fallback?: ReactNode
  children: ReactNode
}

export function PermissionGate({
  code,
  any,
  all,
  adminOnly = false,
  roles,
  allRoles,
  fallback = null,
  children,
}: PermissionGateProps) {
  const { isAdmin, has, hasAny, hasAll } = usePermission()
  const { hasAnyRole, hasAllRoles } = useRole()

  // 权限点判定
  if (adminOnly && !isAdmin) return <>{fallback}</>
  if (code && !has(code)) return <>{fallback}</>
  if (any && any.length > 0 && !hasAny(any)) return <>{fallback}</>
  if (all && all.length > 0 && !hasAll(all)) return <>{fallback}</>

  // 角色判定
  if (roles && roles.length > 0 && !hasAnyRole(roles)) return <>{fallback}</>
  if (allRoles && allRoles.length > 0 && !hasAllRoles(allRoles)) return <>{fallback}</>

  return <>{children}</>
}

export default PermissionGate
