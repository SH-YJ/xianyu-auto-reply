/**
 * 团购券码 API
 *
 * 提供券码分页查询、批量导入、删除、可用券码查询，以及聊天工作台的测试发送。
 */
import { del, get, post } from '@/utils/request'

const PREFIX = '/api/v1/group-buy-codes'

export type GroupBuyCodeStatus = 'available' | 'sending' | 'delivered' | 'refund_pending' | 'voided' | 'exported'

export interface GroupBuyCode {
  id: number
  owner_id: number
  account_id: string
  item_id: string
  item_title: string
  spec_name: string
  spec_value: string
  code: string
  /** 券码平台简写（mt/dp/dy，空串=未指定） */
  platform: string
  /** 二维码实际编码内容（抖音等券码与二维码内容不一致的平台；空串=与券码相同） */
  qr_content: string
  status: GroupBuyCodeStatus
  remark: string
  order_no: string
  buyer_id: string
  image_url: string
  delivered_at: string | null
  created_at: string | null
  updated_at: string | null
}

export interface GroupBuyCodeQuery {
  page?: number
  page_size?: number
  account_id?: string
  item_id?: string
  status?: string
  search?: string
  /** 规格过滤：spec_name/spec_value 成对精确匹配 */
  spec_name?: string
  spec_value?: string
  /** 只取无规格券码 */
  unspec_only?: boolean
  /** 按券码平台精确筛选 */
  platform?: string
}

export interface GroupBuyCodePage {
  list: GroupBuyCode[]
  total: number
  page: number
  page_size: number
  total_pages: number
}

export interface BatchImportResult {
  added: number
  duplicated: number
  invalid: number
  invalid_details?: { code: string; reason: string }[]
}

export interface BatchDeleteResult {
  deleted: number
  skipped: number
}

export interface BatchImportPayload {
  account_id: string
  item_id: string
  item_title?: string
  remark?: string
  /** 券码平台简写（mt/dp/dy），必填 */
  platform: string
  /** 规格组合（多规格商品按规格分池导入，空=不区分规格） */
  spec_name?: string
  spec_value?: string
  codes: string
}

export interface SendCodeResultItem {
  id: number
  code: string
  success: boolean
  message: string
  image_url?: string
  message_id?: string
}

export interface SendCodesData {
  results: SendCodeResultItem[]
  success_count: number
  fail_count: number
}

/** 分页查询券码 */
export const getGroupBuyCodes = async (params?: GroupBuyCodeQuery): Promise<GroupBuyCodePage> => {
  const query = new URLSearchParams()
  if (params?.page) query.set('page', String(params.page))
  if (params?.page_size) query.set('page_size', String(params.page_size))
  if (params?.account_id) query.set('account_id', params.account_id)
  if (params?.item_id) query.set('item_id', params.item_id)
  if (params?.status) query.set('status', params.status)
  if (params?.search) query.set('search', params.search)
  if (params?.spec_name) query.set('spec_name', params.spec_name)
  if (params?.spec_value) query.set('spec_value', params.spec_value)
  if (params?.unspec_only) query.set('unspec_only', 'true')
  if (params?.platform) query.set('platform', params.platform)
  const qs = query.toString()
  const res = await get<{ success: boolean; message?: string; data?: GroupBuyCodePage }>(
    qs ? `${PREFIX}?${qs}` : PREFIX,
  )
  return res.data || { list: [], total: 0, page: 1, page_size: 20, total_pages: 0 }
}

/** 按账号 + 商品批量导入券码（一行一个） */
export const batchImportGroupBuyCodes = (
  payload: BatchImportPayload,
): Promise<{ success: boolean; message: string; data?: BatchImportResult }> => {
  return post(`${PREFIX}/batch-import`, payload)
}

/** 券码票夹图预览结果（base64 PNG，与发给买家的发货图一致） */
export interface GroupBuyCodePreviewResult {
  code: string
  image_base64: string
  width: number
  height: number
}

/**
 * 按券码 ID 预览票夹图：按券码绑定的账号+商品+规格渲染（不领码、不核销）
 * platformName 不传（undefined）时后端用券码自身的 platform；显式传字符串则临时覆盖预览
 */
export const previewGroupBuyCodeImage = (
  codeId: number,
  platformName?: string,
): Promise<{ success: boolean; message?: string; data?: GroupBuyCodePreviewResult }> => {
  return post(`${PREFIX}/${codeId}/preview-image`, platformName === undefined ? {} : { platform_name: platformName })
}

/** 批量设置券码平台（platform 为空串表示清空平台），用于给存量券码补设 */
export const batchUpdateGroupBuyCodePlatform = (
  ids: number[],
  platform: string,
): Promise<{ success: boolean; message: string; data?: { updated: number } }> => {
  return post(`${PREFIX}/batch-platform`, { ids, platform })
}

/** 券码图片被下载/复制后标记为已导出（不再参与自动发货和手动发码），仅待使用券码可标记 */
export const exportGroupBuyCode = (
  codeId: number,
): Promise<{ success: boolean; message?: string }> => {
  return post(`${PREFIX}/${codeId}/export`, {})
}

/** 删除券码 */
export const deleteGroupBuyCode = (id: number): Promise<{ success: boolean; message: string }> => {
  return del(`${PREFIX}/${id}`)
}

/** 批量删除券码（已核销自动跳过） */
export const batchDeleteGroupBuyCodes = (
  ids: number[],
): Promise<{ success: boolean; message: string; data?: BatchDeleteResult }> => {
  return post(`${PREFIX}/batch-delete`, { ids })
}

/** 查询指定商品当前可用的券码 */
export const getAvailableGroupBuyCodes = async (
  accountId: string,
  itemId: string,
): Promise<GroupBuyCode[]> => {
  const query = new URLSearchParams({ account_id: accountId, item_id: itemId })
  const res = await get<{ success: boolean; message?: string; data?: GroupBuyCode[] }>(
    `${PREFIX}/available?${query.toString()}`,
  )
  return res.data || []
}

/** 发码发券：按订单手动选择多张券码发送给买家，并绑定订单 */
export const sendGroupBuyCodes = (
  payload: {
    account_id: string
    cid: string
    to_user_id: string
    code_ids: number[]
    item_id?: string
    order_no?: string
  },
): Promise<{ success: boolean; message: string; data?: SendCodesData }> => {
  return post(`${PREFIX}/send`, payload)
}

/** 按商品统计各状态券码数量 */
export type GroupBuyCodeStats = Record<string, { available?: number; sending?: number; delivered?: number; refund_pending?: number; voided?: number; exported?: number }>

/** 按商品ID列表统计各状态券码数量（卡券管理-团购券码详情展示用） */
export const getGroupBuyCodeStats = async (itemIds: string[]): Promise<GroupBuyCodeStats> => {
  if (itemIds.length === 0) return {}
  const query = new URLSearchParams({ item_ids: itemIds.join(',') })
  const res = await get<{ success: boolean; message?: string; data?: GroupBuyCodeStats }>(
    `${PREFIX}/stats?${query.toString()}`,
  )
  return res.data || {}
}

/** 按 账号+商品+规格+状态 聚合行（券码页「按商品汇总」视图用） */
export interface GroupBuyCodeSummaryRow {
  account_id: string
  item_id: string
  item_title: string
  spec_name: string
  spec_value: string
  /** 券码平台（空串=未指定） */
  platform: string
  status: GroupBuyCodeStatus
  count: number
}

/** 按 账号+商品+规格+状态 聚合统计券码数量（按商品汇总视图用） */
export const getGroupBuyCodeSummary = async (accountId?: string): Promise<GroupBuyCodeSummaryRow[]> => {
  const query = new URLSearchParams()
  if (accountId) query.set('account_id', accountId)
  const qs = query.toString()
  const res = await get<{ success: boolean; message?: string; data?: GroupBuyCodeSummaryRow[] }>(
    qs ? `${PREFIX}/summary?${qs}` : `${PREFIX}/summary`,
  )
  return res.data || []
}

/** 人工审核退款待审核券码：approve-通过退回可用池，void-作废（保留发放记录） */
export const reviewRefundCode = (
  id: number,
  action: 'approve' | 'void',
): Promise<{ success: boolean; message: string }> => {
  return post(`${PREFIX}/${id}/refund-review`, { action })
}
