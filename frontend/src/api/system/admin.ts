import { del, get, post, put } from '@/utils/request'
import type { ApiResponse, User, UserStatus } from '@/types'

// API前缀
const ADMIN_PREFIX = '/api/v1/admin'
const API_PREFIX = '/api/v1'

// ========== 用户管理 ==========

export interface AdminUserApiItem {
  id: number
  username: string
  email?: string
  phone?: string
  status?: UserStatus
  is_admin: boolean
  role_codes?: string[]
  account_limit?: number | null
  cookie_count?: number
  card_count?: number
  balance?: string | null
  expire_at?: string | null
  // RBAC：绑定的角色列表
  roles?: AdminRoleSummary[]
}

export interface AdminRoleSummary {
  id: number
  code: string
  name: string
  is_system: boolean
}

export interface CreateAdminUserPayload {
  username: string
  email: string
  phone?: string
  password: string
  status: UserStatus
  account_limit: number | null
  // RBAC：附加角色ID列表；不传则按主角色绑定默认内置角色
  role_ids?: number[] | null
  // 到期日（北京时间，格式 'YYYY-MM-DDTHH:MM:SS'）。null 表示永不过期。
  expire_at?: string | null
}

export interface UpdateAdminUserPayload {
  username?: string
  email?: string
  phone?: string
  password?: string
  status?: UserStatus
  account_limit?: number | null
  // RBAC：附加角色ID列表；显式传 null/[] 清空全部绑定，不传则不修改。
  role_ids?: number[] | null
  // 到期日（北京时间，格式 'YYYY-MM-DDTHH:MM:SS'）。显式传 null 表示清空到期日。
  expire_at?: string | null
}

const mapAdminUser = (user: AdminUserApiItem): User => ({
  user_id: user.id,
  username: user.username,
  email: user.email,
  phone: user.phone,
  status: user.status,
  role_codes: user.role_codes,
  is_admin: user.is_admin,
  account_limit: user.account_limit,
  balance: user.balance,
  expire_at: user.expire_at,
  roles: user.roles,
})

// 获取用户列表
export const getUsers = async (params?: { page?: number; pageSize?: number; username?: string }): Promise<{ success: boolean; data?: User[]; total?: number; message?: string }> => {
  const query = new URLSearchParams()
  const page = params?.page || 1
  const pageSize = params?.pageSize || 20
  const offset = (page - 1) * pageSize
  query.set('limit', String(pageSize))
  query.set('offset', String(offset))
  // 用户名筛选条件，仅在有值时附加
  const username = params?.username?.trim()
  if (username) {
    query.set('username', username)
  }

  const result = await get<{ success: boolean; message?: string; users?: AdminUserApiItem[]; total?: number }>(`${ADMIN_PREFIX}/users?${query.toString()}`)
  if (!result.success) {
    return { success: false, data: [], total: result.total, message: result.message }
  }
  const users: User[] = (result.users || []).map(mapAdminUser)
  return { success: true, data: users, total: result.total, message: result.message }
}

export const addUser = (payload: CreateAdminUserPayload): Promise<ApiResponse<{ user: AdminUserApiItem }>> => {
  return post(`${ADMIN_PREFIX}/users`, payload)
}

export const updateUser = (userId: number, payload: UpdateAdminUserPayload): Promise<ApiResponse<{ user: AdminUserApiItem }>> => {
  return put(`${ADMIN_PREFIX}/users/${userId}`, payload)
}

// 停用用户
export const deleteUser = (userId: number): Promise<ApiResponse> => {
  return del(`${ADMIN_PREFIX}/users/${userId}`)
}

// 管理员手动调整用户余额（正数充值 / 负数扣减）
export interface AdminRechargeResult {
  balance_before: string
  balance_after: string
  amount: string
}

export const rechargeUser = (
  userId: number,
  payload: { amount: string; remark?: string },
): Promise<ApiResponse<AdminRechargeResult>> => {
  return post(`${ADMIN_PREFIX}/users/${userId}/recharge`, payload)
}

// ========== RBAC 角色与权限管理 ==========

export interface RbacPermissionOperation {
  /** 操作级权限点编码，如 items.delete */
  code: string
  /** 操作类型：view/create/update/delete */
  op: 'view' | 'create' | 'update' | 'delete'
  /** 操作中文名 */
  name: string
}

export interface RbacSubMenu {
  /** 子菜单权限点编码，与前端导航 key 一致 */
  code: string
  /** 子菜单名称 */
  name: string
}

export interface RbacPermissionDef {
  code: string
  name: string
  group: string
  is_viewable: boolean
  /** 该模块下的操作级权限点 */
  operations: RbacPermissionOperation[]
  /** 该模块下的二级菜单（控制菜单显隐），空数组表示单页菜单 */
  sub_menus: RbacSubMenu[]
}

export interface RbacRole {
  id: number
  code: string
  name: string
  description: string
  is_system: boolean
  status: 'ENABLED' | 'DISABLED'
  permissions: string[]
  user_count: number
}

export interface CreateRolePayload {
  code: string
  name: string
  description?: string
  /** 权限点编码列表；不传表示创建后到「权限管理」页单独配置 */
  permission_codes?: string[]
  status?: 'ENABLED' | 'DISABLED'
}

export interface UpdateRolePayload {
  name?: string
  description?: string
  permission_codes?: string[]
  status?: 'ENABLED' | 'DISABLED'
}

// 代码内定义的权限点清单（只读参考；实际授权树用 getPermissionTree）
export const getRbacPermissions = (): Promise<ApiResponse<{ permissions: RbacPermissionDef[] }>> => {
  return get(`${ADMIN_PREFIX}/permission-defs`)
}

// 角色列表（含各自权限点与用户数）
export const getRoles = (): Promise<ApiResponse<{ roles: RbacRole[] }>> => {
  return get(`${ADMIN_PREFIX}/roles`)
}

export const createRole = (payload: CreateRolePayload): Promise<ApiResponse<RbacRole>> => {
  return post(`${ADMIN_PREFIX}/roles`, payload)
}

export const updateRole = (roleId: number, payload: UpdateRolePayload): Promise<ApiResponse<RbacRole>> => {
  return put(`${ADMIN_PREFIX}/roles/${roleId}`, payload)
}

export const deleteRole = (roleId: number): Promise<ApiResponse> => {
  return del(`${ADMIN_PREFIX}/roles/${roleId}`)
}

// ========== 权限点管理（目录/菜单/按钮） ==========

export type PermissionNodeType = 'directory' | 'menu' | 'button'

export interface PermissionNode {
  id: number
  code: string
  name: string
  type: PermissionNodeType
  parent_code: string | null
  path: string | null
  icon: string | null
  sort: number
  visible: boolean
  admin_only: boolean
  is_viewable: boolean
  enabled: boolean
  /** 是否缓存页面（KeepAlive）：仅菜单类型有效，默认 false */
  keep_alive: boolean
  role_count?: number
  children: PermissionNode[]
}

export interface PermissionPayload {
  code: string
  name: string
  type: PermissionNodeType
  parent_code?: string | null
  path?: string | null
  icon?: string | null
  sort?: number
  visible?: boolean
  admin_only?: boolean
  is_viewable?: boolean
  enabled?: boolean
  /** 是否缓存页面（KeepAlive，仅菜单类型生效，默认不开启） */
  keep_alive?: boolean
}

// 当前用户的动态菜单树（侧边栏数据源）
export const getMyMenuTree = (): Promise<ApiResponse<{ menus: PermissionNode[] }>> => {
  return get(`${ADMIN_PREFIX}/menu-tree`)
}

// 完整权限树（角色授权 Modal 数据源）
export const getPermissionTree = (): Promise<ApiResponse<{ tree: PermissionNode[] }>> => {
  return get(`${ADMIN_PREFIX}/permissions/tree`)
}

// 权限点平铺列表（权限管理页表格）
export const listPermissions = (params?: {
  keyword?: string
  type?: PermissionNodeType
}): Promise<ApiResponse<{ permissions: PermissionNode[] }>> => {
  const query = new URLSearchParams()
  if (params?.keyword?.trim()) query.set('keyword', params.keyword.trim())
  if (params?.type) query.set('type', params.type)
  const qs = query.toString()
  return get(`${ADMIN_PREFIX}/permissions${qs ? `?${qs}` : ''}`)
}

export const createPermission = (payload: PermissionPayload): Promise<ApiResponse<PermissionNode>> => {
  return post(`${ADMIN_PREFIX}/permissions`, payload)
}

export const updatePermission = (
  permissionId: number,
  payload: Partial<Omit<PermissionPayload, 'code'>>,
): Promise<ApiResponse<PermissionNode>> => {
  return put(`${ADMIN_PREFIX}/permissions/${permissionId}`, payload)
}

export const deletePermission = (permissionId: number): Promise<ApiResponse> => {
  return del(`${ADMIN_PREFIX}/permissions/${permissionId}`)
}

/** 拖拽重排的单个节点（只改层级与排序） */
export interface PermissionReorderItem {
  code: string
  parent_code: string | null
  sort: number
}

/** 批量调整权限点层级与排序（拖拽编辑） */
export const reorderPermissions = (items: PermissionReorderItem[]): Promise<ApiResponse> => {
  return put(`${ADMIN_PREFIX}/permissions/reorder`, { items })
}

// ========== 操作审计日志 ==========

export interface OperationLogItem {
  id: number
  owner_id: number | null
  operator_name: string | null
  module: string | null
  action: string
  summary: string | null
  http_method: string | null
  request_path: string | null
  target: string | null
  success: boolean
  status_code: number | null
  duration_ms: number | null
  message: string | null
  client_ip: string | null
  created_at: string | null
}

export const getOperationLogs = (params?: {
  page?: number
  pageSize?: number
  module?: string
  action?: string
  success?: boolean
  keyword?: string
}): Promise<ApiResponse<{ logs: OperationLogItem[]; total: number }>> => {
  const query = new URLSearchParams()
  const page = params?.page || 1
  const pageSize = params?.pageSize || 20
  query.set('limit', String(pageSize))
  query.set('offset', String((page - 1) * pageSize))
  if (params?.module) query.set('module', params.module)
  if (params?.action) query.set('action', params.action)
  if (typeof params?.success === 'boolean') query.set('success', String(params.success))
  if (params?.keyword?.trim()) query.set('keyword', params.keyword.trim())
  return get(`${ADMIN_PREFIX}/operation-logs?${query.toString()}`)
}

// ========== 系统日志 ==========

export interface SystemLog {
  id: string
  level: 'info' | 'warning' | 'error'
  message: string
  module: string
  created_at: string
}

/** 后端 /admin/logs 返回的结构化条目（字段由日志格式解析得出） */
interface SystemLogApiItem {
  id?: number
  level: 'info' | 'warning' | 'error'
  message?: string
  module?: string
  created_at?: string | null
}

// 日志文件行格式：2026-12-02 13:35:05 | INFO     | module:function:line - message
const RAW_LOG_LINE_RE = /^(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2})\s*\|\s*([A-Za-z]+)\s*\|\s*([^\s|]+)\s*-\s*([\s\S]*)$/

/** 把日志级别名称归一化为三分类，与后端 _LOG_LEVEL_MAP 保持一致 */
const normalizeLogLevel = (rawLevel: string): SystemLog['level'] => {
  const level = rawLevel.trim().toUpperCase()
  if (level === 'WARNING' || level === 'WARN') return 'warning'
  if (level === 'ERROR' || level === 'CRITICAL' || level === 'FATAL') return 'error'
  return 'info'
}

/** 解析单行原始日志文本，用于后端返回旧格式时的兜底展示 */
const parseRawLogLine = (line: string): Omit<SystemLog, 'id'> => {
  const matched = line.match(RAW_LOG_LINE_RE)
  if (matched) {
    return {
      level: normalizeLogLevel(matched[2]),
      module: matched[3] || 'system',
      message: matched[4],
      created_at: matched[1].replace(' ', 'T'),
    }
  }
  return { level: 'info', module: 'system', message: line, created_at: '' }
}

// 获取系统日志
export const getSystemLogs = async (params?: { page?: number; limit?: number; level?: string }): Promise<{ success: boolean; data?: SystemLog[]; total?: number }> => {
  const query = new URLSearchParams()
  if (params?.page) query.set('page', String(params.page))
  if (params?.limit) query.set('lines', String(params.limit))  // 后端用 lines 参数
  if (params?.level) query.set('level', params.level.toUpperCase())
  const result = await get<{ logs?: string[]; data?: SystemLogApiItem[]; total?: number }>(`${ADMIN_PREFIX}/logs?${query.toString()}`)

  // 优先消费后端解析好的结构化条目（时间/级别/模块均来自日志格式本身）
  if (Array.isArray(result.data)) {
    const logs: SystemLog[] = result.data.map((item, index) => ({
      id: String(item.id ?? index),
      level: item.level ?? 'info',
      message: item.message ?? '',
      module: item.module || 'system',
      created_at: item.created_at ?? '',
    }))
    return { success: true, data: logs, total: result.total ?? logs.length }
  }

  // 兜底：后端返回旧格式（纯文本行）时按行解析，避免伪造时间戳
  const logs: SystemLog[] = (result.logs || []).map((log, index) => ({
    id: String(index),
    ...parseRawLogLine(log),
  }))
  return { success: true, data: logs, total: result.total }
}

// 清空系统日志
export const clearSystemLogs = (): Promise<ApiResponse> => {
  return post(`${ADMIN_PREFIX}/logs/clear`)
}

// 测试远程过滑块服务连通性（服务端代理，规避跨域）
export const testRemoteSliderSolve = async (
  url: string,
  secret_key: string,
): Promise<ApiResponse> => {
  return post(`${API_PREFIX}/captcha/slider-solve/test`, { url, secret_key })
}

// 读取远程过滑块全局配置（仅管理员）
export const getRemoteCaptchaConfig = async (): Promise<ApiResponse<{
  url: string
  secret_key: string
  pass_cookies: boolean
  block_remote_calls: boolean
  local_weight: number
  remote_weight: number
  remote_processing_max: number
  remote_cooldown_seconds: number
}>> => {
  return get(`${API_PREFIX}/captcha/remote-config`)
}

// 保存远程过滑块全局配置（仅管理员）
// local_weight / remote_weight：real_mouse 过滑块本地/远程排队权重（>=0），多来源同时排队时按比例放行
export const saveRemoteCaptchaConfig = async (
  url: string,
  secret_key: string,
  pass_cookies: boolean,
  block_remote_calls: boolean,
  local_weight: number,
  remote_weight: number,
  remote_processing_max: number,
  remote_cooldown_seconds: number,
): Promise<ApiResponse> => {
  return put(`${API_PREFIX}/captcha/remote-config`, {
    url,
    secret_key,
    pass_cookies,
    block_remote_calls,
    local_weight,
    remote_weight,
    remote_processing_max,
    remote_cooldown_seconds,
  })
}

// ========== 风控日志 ==========

export interface RiskLog {
  id: string
  cookie_id: string
  risk_type: string
  message: string
  processing_result: string
  processing_status: string
  captcha_engine: string | null
  call_type: string | null
  call_user: string | null
  error_message: string | null
  created_at: string
  updated_at: string
}

// 获取风控日志
export const getRiskLogs = async (params?: {
  page?: number
  pageSize?: number
  cookie_id?: string
  start_date?: string
  end_date?: string
  processing_status?: string
  call_type?: string
  call_user?: string
}): Promise<{ success: boolean; data?: RiskLog[]; total?: number; message?: string }> => {
  const query = new URLSearchParams()
  const page = params?.page || 1
  const pageSize = params?.pageSize || 20
  const offset = (page - 1) * pageSize
  query.set('limit', String(pageSize))
  query.set('offset', String(offset))
  if (params?.cookie_id) query.set('cookie_id', params.cookie_id)
  if (params?.start_date) query.set('start_date', params.start_date)
  if (params?.end_date) query.set('end_date', params.end_date)
  if (params?.processing_status) query.set('processing_status', params.processing_status)
  if (params?.call_type) query.set('call_type', params.call_type)
  if (params?.call_user) query.set('call_user', params.call_user)
  const result = await get<{ success: boolean; message?: string; data?: Array<{
    id: number
    cookie_id: string
    event_type: string
    event_description: string
    processing_result: string
    processing_status: string
    captcha_engine: string | null
    call_type: string | null
    call_user: string | null
    error_message: string | null
    created_at: string
    updated_at: string
    cookie_name: string
  }>; total?: number }>(`${API_PREFIX}/risk-control-logs?${query.toString()}`)
  // 转换后端格式为前端格式
  const logs: RiskLog[] = (result.data || []).map(item => ({
    id: String(item.id),
    cookie_id: item.cookie_id || item.cookie_name,
    risk_type: item.event_type,
    message: item.event_description || '',
    processing_result: item.processing_result || '',
    processing_status: item.processing_status || '',
    captcha_engine: item.captcha_engine ?? null,
    call_type: item.call_type ?? null,
    call_user: item.call_user ?? null,
    error_message: item.error_message,
    created_at: item.created_at,
    updated_at: item.updated_at,
  }))
  return { success: Boolean(result.success), data: logs, total: result.total, message: result.message }
}

export interface LocalSliderConfig {
  enabled: boolean
}

// 读取“本机滑块不处理”开关（仅管理员）
export const getLocalSliderConfig = async (): Promise<ApiResponse<LocalSliderConfig>> => {
  return get(`${API_PREFIX}/risk-control-logs/local-slider-config`)
}

// 实时更新“本机滑块不处理”开关（仅管理员）
export const updateLocalSliderConfig = async (enabled: boolean): Promise<ApiResponse<LocalSliderConfig>> => {
  return put(`${API_PREFIX}/risk-control-logs/local-slider-config`, { enabled })
}

// 清空风控日志
export const clearRiskLogs = async (cookieId?: string): Promise<ApiResponse> => {
  const query = cookieId ? `?cookie_id=${cookieId}` : ''
  return del(`${ADMIN_PREFIX}/risk-control-logs${query}`)
}

// 清空处理中的风控日志（仅删除 processing_status=processing 的记录）
export const clearProcessingRiskLogs = async (): Promise<ApiResponse> => {
  return del(`${ADMIN_PREFIX}/risk-control-logs?processing_status=processing`)
}

// 当日风控成功率（含总体 / 本机 / 远程三个维度）
export interface RiskTodaySuccessRate {
  date: string
  total: number
  success: number
  rate: number
  local_total: number
  local_success: number
  local_rate: number
  remote_total: number
  remote_success: number
  remote_rate: number
  processing: number
  local_processing: number
  remote_processing: number
}

// 获取当日风控成功率（当日成功记录数 / 当日总记录数）
export const getRiskTodaySuccessRate = async (): Promise<{ success: boolean; data?: RiskTodaySuccessRate; message?: string }> => {
  return get<{ success: boolean; data?: RiskTodaySuccessRate; message?: string }>(`${API_PREFIX}/risk-control-logs/today-success-rate`)
}

// ========== 账号登录日志 ==========

export interface AccountLoginLog {
  id: number
  cookie_id: string
  username: string | null
  trigger_reason: string | null
  login_status: string
  failure_reason: string | null
  error_message: string | null
  updated_cookie_names: string | null
  duration_ms: number | null
  account_status: string
  disable_reason: string | null
  created_at: string
}

// 获取账号登录日志
export const getAccountLoginLogs = async (params?: {
  page?: number
  pageSize?: number
  cookie_id?: string
  start_date?: string
  end_date?: string
  login_status?: string
}): Promise<{ success: boolean; data?: AccountLoginLog[]; total?: number; message?: string }> => {
  const query = new URLSearchParams()
  const page = params?.page || 1
  const pageSize = params?.pageSize || 20
  const offset = (page - 1) * pageSize
  query.set('limit', String(pageSize))
  query.set('offset', String(offset))
  if (params?.cookie_id) query.set('cookie_id', params.cookie_id)
  if (params?.start_date) query.set('start_date', params.start_date)
  if (params?.end_date) query.set('end_date', params.end_date)
  if (params?.login_status) query.set('login_status', params.login_status)
  const result = await get<{
    success: boolean
    message?: string
    data?: AccountLoginLog[]
    total?: number
  }>(`${API_PREFIX}/account-login-logs?${query.toString()}`)
  return {
    success: Boolean(result.success),
    data: result.data || [],
    total: result.total,
    message: result.message,
  }
}

// 清理账号登录日志
// - 不传 days  => 清空全部
// - 传 days=10 => 仅删除 10 天前的日志（保留近 10 天）
// - cookieId   => 仅清理该账号的日志
export const clearAccountLoginLogs = async (params?: {
  days?: number
  cookieId?: string
}): Promise<ApiResponse> => {
  const query = new URLSearchParams()
  if (params?.days !== undefined && params.days !== null) query.set('days', String(params.days))
  if (params?.cookieId) query.set('cookie_id', params.cookieId)
  const qs = query.toString()
  return del(`${ADMIN_PREFIX}/account-login-logs${qs ? `?${qs}` : ''}`)
}

// ========== 数据管理 ==========

// 获取表数据
export interface TableData {
  success: boolean
  data: Record<string, unknown>[]
  columns: string[]
  count: number
}

export const getTableData = async (tableName: string): Promise<TableData> => {
  return get<TableData>(`${ADMIN_PREFIX}/data/${tableName}`)
}

// 清空表数据
export const clearTableData = (tableName: string): Promise<ApiResponse> => {
  return del(`${ADMIN_PREFIX}/data/${tableName}`)
}

// ========== 管理员统计 ==========

export interface AdminStats {
  total_users: number
  total_cookies: number
  total_cards: number
  total_keywords: number
  total_orders: number
  today_reply_count: number
  yesterday_reply_count: number
  active_cookies: number
  online_cookies: number  // 真实 WebSocket 在线账号数
  password_configured: number  // 已配置账号密码数
  current_user_account_limit: number | null
  current_user_used_account_count: number
  current_user_remaining_account_count: number | null
}

export interface TodayStats {
  today_users: number
  today_accounts: number
  today_orders: number
  today_shipped: number
  today_pending: number
  today_amount: number
  today_profit: number
}

// 获取管理员统计数据
export const getAdminStats = async (): Promise<{ success: boolean; data?: AdminStats }> => {
  try {
    const data = await get<AdminStats & { success: boolean }>(`${ADMIN_PREFIX}/stats`)
    return { success: true, data }
  } catch {
    return { success: false }
  }
}

// 获取今日统计数据（管理员专用）
export const getTodayStats = async (accountId?: string): Promise<{ success: boolean; data?: TodayStats }> => {
  try {
    const query = accountId ? `?account_id=${encodeURIComponent(accountId)}` : ''
    const data = await get<TodayStats & { success: boolean }>(`${ADMIN_PREFIX}/stats/today${query}`)
    return { success: true, data }
  } catch {
    return { success: false }
  }
}
