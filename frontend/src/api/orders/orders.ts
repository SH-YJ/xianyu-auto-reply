import { get, del, post, put } from '@/utils/request'
import type { Order, ApiResponse } from '@/types'

const ORDER_PREFIX = '/api/v1/orders'

// 券码发货凭证：发码发券时发出的票夹图
export interface DeliveryProofImage {
  code_id: string
  code: string
  image_url: string
  delivered_at?: string | null
}

// 订单详情类型
export interface OrderDetail extends Order {
  spec_name?: string
  spec_value?: string
  receiver_name?: string
  receiver_phone?: string
  receiver_address?: string
  delivery_proof_images?: DeliveryProofImage[]
}

// 分页响应类型
export interface OrderListResponse {
  success: boolean
  data: Order[]
  total: number
  page: number
  page_size: number
  total_pages: number
}

// 手动发货响应类型
export interface ManualDeliveryResponse {
  success: boolean
  message: string
  data?: {
    order_no: string
    card_name: string
    card_type: string
  }
}

export interface FetchXianyuOrdersResponse {
  success: boolean
  message: string
  data?: {
    total_fetched: number
    new_inserted: number
    updated: number
    failed: number
    accounts_processed: number
    errors: string[]
  }
}

// 订单筛选参数
export interface OrderFilterParams {
  search?: string | null           // 搜索关键词（订单号、商品ID、买家ID）
  item_id?: string | null          // 按商品筛选
  delivery_method?: string | null  // 发货方式：manual/auto/scheduled/none
  is_bargain?: boolean | null      // 是否小刀
  is_rated?: boolean | null        // 是否已评价
  start_date?: string | null       // 开始日期：YYYY-MM-DD
  end_date?: string | null         // 结束日期：YYYY-MM-DD
  delivery_send_status?: string | null  // 关联消息日志发送状态：success/failed/unknown
}

// 更新订单成本价响应（cost_price 为整单口径；cost_unit_price 为单件成本价，多数量订单用于明细提示）
export interface UpdateOrderCostPriceResponse {
  success: boolean
  message: string
  data?: {
    cost_price: string
    cost_unit_price: string
    cost_price_source: 'order' | 'snapshot' | 'item' | 'none'
    fee_amount: string
    profit: string
  }
}

// 更新单条订单成本价：costPrice 为整单成本价（传 null 表示清除手工覆盖，回到下单快照成本价）
export const updateOrderCostPrice = (
  orderId: string,
  costPrice: number | null
): Promise<UpdateOrderCostPriceResponse> => {
  return put(`${ORDER_PREFIX}/${orderId}/cost-price`, { cost_price: costPrice })
}

// 获取订单列表（分页）
export const getOrders = (
  cookieId?: string,
  status?: string,
  page: number = 1,
  pageSize: number = 20,
  filters?: OrderFilterParams
): Promise<OrderListResponse> => {
  const params = new URLSearchParams()
  if (cookieId) params.append('cookie_id', cookieId)
  if (status) params.append('status', status)
  params.append('page', String(page))
  params.append('page_size', String(pageSize))
  
  if (filters) {
    if (filters.search) {
      params.append('search', filters.search)
    }
    if (filters.item_id) {
      params.append('item_id', filters.item_id)
    }
    if (filters.delivery_method !== null && filters.delivery_method !== undefined) {
      params.append('delivery_method', filters.delivery_method)
    }
    if (filters.is_bargain !== null && filters.is_bargain !== undefined) {
      params.append('is_bargain', String(filters.is_bargain))
    }
    if (filters.is_rated !== null && filters.is_rated !== undefined) {
      params.append('is_rated', String(filters.is_rated))
    }
    if (filters.start_date) {
      params.append('start_date', filters.start_date)
    }
    if (filters.end_date) {
      params.append('end_date', filters.end_date)
    }
    if (filters.delivery_send_status !== null && filters.delivery_send_status !== undefined && filters.delivery_send_status !== '') {
      params.append('delivery_send_status', filters.delivery_send_status)
    }
  }
  
  return get(`${ORDER_PREFIX}?${params.toString()}`)
}

// 获取订单详情
export const getOrderDetail = (orderNo: string, refresh = false): Promise<{ success: boolean; data: OrderDetail }> => {
  return get(`${ORDER_PREFIX}/${orderNo}?refresh=${refresh}`)
}

// 订单资金统计：未回款 / 退款中 / 马上回款
export interface OrderStatsItem {
  item_id: string
  item_title: string
  order_count: number
  unreceived_amount: string
  soon_settle_count: number
}

export interface OrderStats {
  unreceived_amount: string
  unreceived_count: number
  refunding_amount: string
  soon_settle_amount: string
  soon_settle_count: number
  by_item: OrderStatsItem[]
}

export const getOrderStats = (
  cookieId?: string,
  filters?: OrderFilterParams
): Promise<{ success: boolean; data?: OrderStats; message?: string }> => {
  const params = new URLSearchParams()
  if (cookieId) params.append('cookie_id', cookieId)
  if (filters?.item_id) params.append('item_id', filters.item_id)
  if (filters?.search) params.append('search', filters.search)
  if (filters?.start_date) params.append('start_date', filters.start_date)
  if (filters?.end_date) params.append('end_date', filters.end_date)
  return get(`${ORDER_PREFIX}/stats?${params.toString()}`)
}

// 删除订单
export const deleteOrder = (id: string): Promise<ApiResponse> => {
  return del(`${ORDER_PREFIX}/${id}`)
}

// 手动发货
export const manualDelivery = (orderNo: string): Promise<ManualDeliveryResponse> => {
  return post(`${ORDER_PREFIX}/manual-delivery`, { order_no: orderNo })
}

// 获取闲鱼订单并同步到数据库（单独设置10分钟超时）
export const noLogisticsDelivery = (orderNo: string): Promise<ManualDeliveryResponse> => {
  return post(`${ORDER_PREFIX}/no-logistics-delivery`, { order_no: orderNo })
}

export const cancelOrder = (orderNo: string): Promise<ApiResponse> => {
  return post(`${ORDER_PREFIX}/cancel`, { order_no: orderNo })
}

// 订单改价（仅待付款订单；newPrice 为元，后端换算成平台的分）
export const adjustOrderPrice = (orderNo: string, newPrice: string): Promise<ApiResponse> => {
  return post(`${ORDER_PREFIX}/adjust-price`, { order_no: orderNo, new_price: newPrice })
}

// 退款记录（退款理由/类型/状态/金额）
export interface RefundRecord {
  refundId: string
  reasonText: string
  refundType: string
  status: string
  statusDesc: string
  money: string
  applyTime: string
  endTime: string
}

// 查询订单退款记录
export const getRefundRecord = (orderNo: string): Promise<ApiResponse & { data?: { refunds: RefundRecord[] } }> => {
  return get(`${ORDER_PREFIX}/refund-record/${orderNo}`)
}

// 同意退款（真实资金操作；核身未通过时返回 data={authToken, verifyUrl}，需先在验证页输支付密码）
export const agreeRefund = (
  orderNo: string,
  refundId: string,
  authToken?: string,
): Promise<ApiResponse & { data?: { authToken?: string; verifyUrl?: string } }> => {
  return post(`${ORDER_PREFIX}/refund-agree`, { order_no: orderNo, refund_id: refundId, auth_token: authToken || null })
}

// 提醒买家确认收货（仅已发货、未完成的订单）
export const remindConfirm = (orderNo: string): Promise<ApiResponse> => {
  return post(`${ORDER_PREFIX}/remind-confirm`, { order_no: orderNo })
}

export const fetchXianyuOrders = (cookieId?: string): Promise<FetchXianyuOrdersResponse> => {
  return post(`${ORDER_PREFIX}/fetch-xianyu`, { cookie_id: cookieId || null }, { timeout: 600000 })
}

// 批量删除订单
export const batchDeleteOrders = (ids: number[]): Promise<ApiResponse> => {
  return post(`${ORDER_PREFIX}/batch-delete`, { ids })
}

// 更新订单状态 - 后端暂未实现
export const updateOrderStatus = async (_id: string, _status: string): Promise<ApiResponse> => {
  return { success: false, message: '后端暂未实现订单状态更新接口' }
}
