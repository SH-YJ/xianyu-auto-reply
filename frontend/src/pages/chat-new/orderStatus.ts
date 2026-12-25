import { CHAT_ORDER_STATUS_META, DELIVERY_METHOD_LABELS as DELIVERY_METHOD_LABELS_MAP } from '@/constants/enums'

/**
 * 在线聊天工作台 - 订单状态展示映射
 *
 * 集中维护订单状态码到中文标签与样式的映射，供订单面板与详情弹窗共用，避免重复实现。
 */

/** 订单状态 -> 中文标签与色块样式（统一维护在 constants/enums） */
export const ORDER_STATUS_META = CHAT_ORDER_STATUS_META

/** 取订单状态的展示信息，未知状态回退为灰色标签 */
export const getOrderStatusMeta = (status: string) =>
  ORDER_STATUS_META[status] || { label: status || '未知状态', className: 'bg-gray-100 text-gray-500 dark:bg-gray-700 dark:text-gray-300' }

/** 处于「待发货」语义、可执行发货/取消操作的状态集合 */
export const SHIPPABLE_STATUSES = ['pending_ship', 'pending', 'paid', '待发货']

/** 可执行取消的状态集合（含待付款） */
export const CANCELLABLE_STATUSES = ['pending_payment', 'pending_ship', 'pending', 'paid', '待付款', '待发货']

/** 发货方式 -> 中文标签（统一维护在 constants/enums） */
export const DELIVERY_METHOD_LABELS = DELIVERY_METHOD_LABELS_MAP

/** 取发货方式中文标签；未查询到发货方式时返回空字符串（不显示「未发货」） */
export const getDeliveryMethodLabel = (method?: string | null): string =>
  method ? (DELIVERY_METHOD_LABELS[method] || method) : ''
