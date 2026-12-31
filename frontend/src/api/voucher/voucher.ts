/**
 * 团购券 AI 客服管理端 API
 *
 * 覆盖：团购券配置、门店库、配置-门店关系、套餐、使用规则、FAQ。
 * 与后端 backend-web/app/modules/items/routers/voucher/* 的 schema 字段一一对齐。
 */
import { del, get, post, put } from '@/utils/request'
import type { ApiResponse } from '@/types'

const PREFIX = '/api/v1/voucher'

// ==================== 团购券配置 ====================

export interface VoucherConfig {
  id: number
  name: string
  description?: string | null
  owner_id: number
  created_at?: string | null
  updated_at?: string | null
}

export interface VoucherConfigPayload {
  name: string
  description?: string | null
}

export interface VoucherConfigPage {
  list: VoucherConfig[]
  total: number
  page: number
  page_size: number
  total_pages: number
  has_more: boolean
}

export interface VoucherConfigFilter {
  page?: number
  page_size?: number
  keyword?: string
}

/** 分页查询团购券配置（关键词过滤） */
export const getVoucherConfigs = (params: VoucherConfigFilter = {}): Promise<ApiResponse<VoucherConfigPage>> => {
  const query = new URLSearchParams()
  query.append('page', String(params.page ?? 1))
  query.append('page_size', String(params.page_size ?? 20))
  if (params.keyword?.trim()) query.append('keyword', params.keyword.trim())
  return get(`${PREFIX}/configs?${query.toString()}`)
}

/** 新增团购券配置 */
export const createVoucherConfig = (payload: VoucherConfigPayload): Promise<ApiResponse<VoucherConfig>> => {
  return post(`${PREFIX}/configs`, payload)
}

/** 更新团购券配置 */
export const updateVoucherConfig = (id: number, payload: VoucherConfigPayload): Promise<ApiResponse<VoucherConfig>> => {
  return put(`${PREFIX}/configs/${id}`, payload)
}

/** 删除团购券配置（连带删除子数据并解除商品绑定） */
export const deleteVoucherConfig = (id: number): Promise<ApiResponse> => {
  return del(`${PREFIX}/configs/${id}`)
}

// ==================== 门店库 ====================

export interface VoucherStore {
  id: number
  brand: string
  city: string
  store_name: string
  aliases: string[]
  address?: string | null
  status: 'active' | 'inactive'
  owner_id: number
  created_at?: string | null
  updated_at?: string | null
}

export interface VoucherStoreUpsertPayload {
  brand: string
  city: string
  store_name: string
  aliases: string[]
  address?: string | null
  status: 'active' | 'inactive'
}

export interface VoucherStorePage {
  list: VoucherStore[]
  total: number
  page: number
  page_size: number
  total_pages: number
  has_more: boolean
}

export interface VoucherStoreFilter {
  page?: number
  page_size?: number
  city?: string
  brand?: string
  keyword?: string
  status?: '' | 'active' | 'inactive'
}

export interface VoucherStoreBrand {
  brand: string
  store_count: number
}

export interface VoucherStoreBrandFilter {
  keyword?: string
  city?: string
  status?: '' | 'active' | 'inactive'
}

/** 分页查询门店库（city/brand 精确过滤；keyword 模糊匹配门店名/品牌/城市/别名/地址；status 状态过滤） */
export const getVoucherStores = (params: VoucherStoreFilter = {}): Promise<ApiResponse<VoucherStorePage>> => {
  const query = new URLSearchParams()
  query.append('page', String(params.page ?? 1))
  query.append('page_size', String(params.page_size ?? 20))
  if (params.city?.trim()) query.append('city', params.city.trim())
  if (params.brand?.trim()) query.append('brand', params.brand.trim())
  if (params.keyword?.trim()) query.append('keyword', params.keyword.trim())
  if (params.status) query.append('status', params.status)
  return get(`${PREFIX}/stores?${query.toString()}`)
}

/** 当前用户作用域下的门店品牌聚合（可选 keyword 过滤品牌名，city/status 过滤门店范围） */
export const getVoucherStoreBrands = (
  params: VoucherStoreBrandFilter = {},
): Promise<ApiResponse<VoucherStoreBrand[]>> => {
  const query = new URLSearchParams()
  if (params.keyword?.trim()) query.append('keyword', params.keyword.trim())
  if (params.city?.trim()) query.append('city', params.city.trim())
  if (params.status) query.append('status', params.status)
  const qs = query.toString()
  return get(`${PREFIX}/stores/brands${qs ? `?${qs}` : ''}`)
}

/** 新增门店（归属当前用户） */
export const createVoucherStore = (payload: VoucherStoreUpsertPayload): Promise<ApiResponse<VoucherStore>> => {
  return post(`${PREFIX}/stores`, payload)
}

/** 更新门店（仅归属者/超管） */
export const updateVoucherStore = (id: number, payload: VoucherStoreUpsertPayload): Promise<ApiResponse<VoucherStore>> => {
  return put(`${PREFIX}/stores/${id}`, payload)
}

/** 删除门店（同时清理配置-门店关联） */
export const deleteVoucherStore = (id: number): Promise<ApiResponse> => {
  return del(`${PREFIX}/stores/${id}`)
}

// ==================== 配置-门店关系 ====================

export interface VoucherConfigStore {
  id: number
  config_id: number
  store_id: number
  usable: boolean
  created_at?: string | null
  updated_at?: string | null
  // JOIN 门店附带信息
  brand?: string
  city?: string
  store_name?: string
  address?: string | null
  status?: string
}

export interface ConfigStoreEntry {
  store_id: number
  usable: boolean
}

/** 按配置查询适用门店列表 */
export const getConfigStores = (configId: number): Promise<ApiResponse<VoucherConfigStore[]>> => {
  return get(`${PREFIX}/config-stores`, { params: { config_id: configId } })
}

/** 批量设置配置适用门店（全量替换） */
export const batchSetConfigStores = (
  configId: number,
  stores: ConfigStoreEntry[],
): Promise<ApiResponse<VoucherConfigStore[]>> => {
  return post(`${PREFIX}/config-stores/batch`, {
    config_id: configId,
    stores,
  })
}

/** 修改单条关联 usable */
export const updateConfigStore = (
  relationId: number,
  payload: { usable?: boolean },
): Promise<ApiResponse<VoucherConfigStore>> => {
  return put(`${PREFIX}/config-stores/${relationId}`, payload)
}

// ==================== 套餐 ====================

export interface VoucherPackage {
  id: number
  config_id: number
  package_name: string
  people_count?: number | null
  package_content?: string | null
  price?: string | null
  sort_order: number
  status: 'active' | 'inactive'
  created_at?: string | null
  updated_at?: string | null
}

export interface VoucherPackagePayload {
  package_name: string
  people_count?: number | null
  package_content?: string | null
  price?: string | null
  sort_order: number
  status: 'active' | 'inactive'
}

/** 按配置查询套餐列表 */
export const getVoucherPackages = (configId: number): Promise<ApiResponse<VoucherPackage[]>> => {
  return get(`${PREFIX}/packages`, { params: { config_id: configId } })
}

/** 新增套餐 */
export const createVoucherPackage = (payload: VoucherPackagePayload & { config_id: number }): Promise<ApiResponse<VoucherPackage>> => {
  return post(`${PREFIX}/packages`, payload)
}

/** 更新套餐 */
export const updateVoucherPackage = (id: number, payload: VoucherPackagePayload & { config_id: number }): Promise<ApiResponse<VoucherPackage>> => {
  return put(`${PREFIX}/packages/${id}`, payload)
}

/** 删除套餐 */
export const deleteVoucherPackage = (id: number): Promise<ApiResponse> => {
  return del(`${PREFIX}/packages/${id}`)
}

/** 批量保存套餐（同配置全量替换） */
export const batchSaveVoucherPackages = (
  configId: number,
  packages: VoucherPackagePayload[],
): Promise<ApiResponse<VoucherPackage[]>> => {
  return post(`${PREFIX}/packages/batch`, { config_id: configId, packages })
}

// ==================== 使用规则 ====================

export interface VoucherUsageRule {
  id: number
  config_id: number
  validity_start?: string | null
  validity_end?: string | null
  available_days: string[]
  time_slots: string[]
  holiday_limit?: string | null
  need_booking: boolean
  room_limit?: string | null
  stacking?: string | null
  redeem_method?: string | null
  refund_policy?: string | null
  source?: string | null
  confirmed_at?: string | null
  created_at?: string | null
  updated_at?: string | null
}

export interface VoucherUsageRulePayload {
  config_id: number
  validity_start?: string | null
  validity_end?: string | null
  available_days: string[]
  time_slots: string[]
  holiday_limit?: string | null
  need_booking: boolean
  room_limit?: string | null
  stacking?: string | null
  redeem_method?: string | null
  refund_policy?: string | null
  source?: string | null
}

/** 按配置查询使用规则（未配置时 data 为 null） */
export const getVoucherUsageRule = (configId: number): Promise<ApiResponse<VoucherUsageRule | null>> => {
  return get(`${PREFIX}/usage-rules`, { params: { config_id: configId } })
}

/** 保存使用规则（upsert，config_id 唯一） */
export const upsertVoucherUsageRule = (payload: VoucherUsageRulePayload): Promise<ApiResponse<VoucherUsageRule>> => {
  return post(`${PREFIX}/usage-rules`, payload)
}

/** 标记规则已确认（置 confirmed_at） */
export const confirmVoucherUsageRule = (configId: number): Promise<ApiResponse<VoucherUsageRule>> => {
  return post(`${PREFIX}/usage-rules/${configId}/confirm`, {})
}

// ==================== FAQ ====================

export const FAQ_INTENT_OPTIONS = [
  { value: 'STORE_QUERY', label: '门店查询' },
  { value: 'PRICE_QUERY', label: '价格查询' },
  { value: 'USAGE_RULE_QUERY', label: '使用规则' },
  { value: 'BOOKING_QUERY', label: '预约问题' },
  { value: 'REFUND_QUERY', label: '退款问题' },
  { value: 'PACKAGE_QUERY', label: '套餐咨询' },
  { value: 'VALIDITY_QUERY', label: '有效期问题' },
  { value: 'STACKING_QUERY', label: '叠加使用' },
  { value: 'REDEEM_QUERY', label: '核销方式' },
  { value: 'OTHER_QUERY', label: '其他' },
] as const

export interface VoucherFaq {
  id: number
  /** 所属用户ID；null 表示通用 FAQ（所有用户可用，仅管理员维护） */
  owner_id?: number | null
  /** 是否通用 FAQ（owner_id 为空） */
  is_general?: boolean
  intent_code: string
  canonical_question: string
  variants: string[]
  answer_template: string
  required_data?: string | null
  /** 已关联的商品ID（最多返回 50 个预览） */
  item_ids?: string[]
  /** 已关联的去重商品数量 */
  item_count?: number
  review_status: 'pending' | 'approved' | 'rejected'
  source_message_ids: unknown[]
  enabled: boolean
  created_at?: string | null
  updated_at?: string | null
}

export interface VoucherFaqPayload {
  intent_code: string
  canonical_question: string
  variants: string[]
  answer_template: string
  required_data?: string | null
  /** 是否设为通用 FAQ（仅管理员可设置） */
  is_general?: boolean
}

export interface VoucherFaqOption {
  id: number
  canonical_question: string
  intent_code: string
  review_status: 'pending' | 'approved' | 'rejected'
  enabled: boolean
  owner_id?: number | null
}

export interface VoucherFaqPage {
  list: VoucherFaq[]
  total: number
  page: number
  page_size: number
  total_pages: number
  has_more: boolean
}

export interface VoucherFaqFilter {
  page?: number
  page_size?: number
  intent_code?: string
  review_status?: '' | 'pending' | 'approved' | 'rejected'
  keyword?: string
  enabled?: boolean
}

/** 分页查询 FAQ 列表 */
export const getVoucherFaqs = (params: VoucherFaqFilter = {}): Promise<ApiResponse<VoucherFaqPage>> => {
  const query = new URLSearchParams()
  query.append('page', String(params.page ?? 1))
  query.append('page_size', String(params.page_size ?? 20))
  if (params.intent_code?.trim()) query.append('intent_code', params.intent_code.trim())
  if (params.review_status) query.append('review_status', params.review_status)
  if (params.keyword?.trim()) query.append('keyword', params.keyword.trim())
  if (params.enabled !== undefined && params.enabled !== null) query.append('enabled', String(params.enabled))
  return get(`${PREFIX}/faqs?${query.toString()}`)
}

/** 当前用户可见的 FAQ 选项（商品AI设置弹窗多选绑定用，最多 500 条） */
export const getVoucherFaqOptions = (): Promise<ApiResponse<{ list: VoucherFaqOption[] }>> => {
  return get(`${PREFIX}/faqs/options`)
}

/** 新增 FAQ（创建后为待审核状态） */
export const createVoucherFaq = (payload: VoucherFaqPayload): Promise<ApiResponse<VoucherFaq>> => {
  return post(`${PREFIX}/faqs`, payload)
}

/** 更新 FAQ（内容变更后重置为待审核） */
export const updateVoucherFaq = (id: number, payload: VoucherFaqPayload): Promise<ApiResponse<VoucherFaq>> => {
  return put(`${PREFIX}/faqs/${id}`, payload)
}

/** 删除 FAQ */
export const deleteVoucherFaq = (id: number): Promise<ApiResponse> => {
  return del(`${PREFIX}/faqs/${id}`)
}

/** 批量审核 FAQ（approve-通过 / reject-驳回） */
export const reviewVoucherFaqs = (ids: number[], action: 'approve' | 'reject'): Promise<ApiResponse<{ updated: number; skipped: number }>> => {
  return post(`${PREFIX}/faqs/review`, { ids, action })
}

/** 启用/停用 FAQ */
export const setVoucherFaqEnabled = (id: number, enabled: boolean): Promise<ApiResponse<VoucherFaq>> => {
  return post(`${PREFIX}/faqs/${id}/enable`, { enabled })
}
