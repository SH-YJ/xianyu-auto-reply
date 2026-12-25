/**
 * 在线聊天工作台 - 右侧客户订单面板
 *
 * 展示当前会话对方买家的近期订单，并提供查看详情、取消订单、无物流发货、发卡发货等操作。
 * 仅负责渲染与回调透传，数据与业务逻辑由父组件 ChatNew 维护。
 */
import type { ReactNode } from 'react'
import { Tag } from '@/components/common/display/Tag'
import { AlertTriangle, BellRing, CreditCard, Eye, Inbox, Loader2, Package, PencilLine, QrCode, RefreshCw, Truck, X } from 'lucide-react'
import type { CustomerOrder } from '@/api/chat/chatNew'
import type { RefundRecord } from '@/api/orders/orders'
import { CANCELLABLE_STATUSES, SHIPPABLE_STATUSES, getOrderStatusMeta } from './orderStatus'

interface CustomerOrdersPanelProps {
  /** 当前选中的会话ID，为空时展示占位提示 */
  activeCid: string
  /** 客户订单列表 */
  orders: CustomerOrder[]
  /** 订单列表加载中 */
  loading: boolean
  /** 正在发卡发货的订单号 */
  deliveringOrderNo: string
  /** 正在无物流发货的订单号 */
  confirmingOrderNo: string
  /** 正在取消的订单号 */
  cancellingOrderNo: string
  /** 正在提醒收货的订单号 */
  remindingOrderNo: string
  /** 提醒买家确认收货（仅已发货订单可提醒） */
  onRemind: (orderNo: string) => void
  /** 订单改价：打开改价弹窗（仅待付款订单） */
  onAdjustPrice: (order: CustomerOrder) => void
  /** 退款中订单的退款记录（订单号 -> 记录），用于展示退款理由与同意退款 */
  refundInfos: Record<string, RefundRecord | undefined>
  /** 正在同意退款的订单号 */
  agreeingRefundNo: string
  /** 同意退款（仅待卖家处理的退款单） */
  onAgreeRefund: (order: CustomerOrder) => void
  /** 订单详情加载中 */
  loadingOrderDetail: boolean
  /** 同步并刷新订单 */
  onSync: () => void
  /** 查看订单详情 */
  onViewDetail: (orderNo: string) => void
  /** 取消订单 */
  onCancel: (orderNo: string) => void
  /** 无物流发货 */
  onNoLogistics: (orderNo: string) => void
  /** 发卡发货 */
  onDeliver: (orderNo: string) => void
  /** 发码发券：打开该订单的券码选择弹窗（可多选发送并绑定订单） */
  onSendCouponCodes: (order: CustomerOrder) => void
}

/** 订单操作按钮通用样式：紧凑、单行、禁用态统一 */
const ACTION_BTN = 'flex items-center justify-center gap-1 rounded-md py-1.5 text-[11px] font-medium transition-colors disabled:opacity-40 disabled:cursor-not-allowed'

/** 下单时间：当年只显示「MM-DD HH:mm」，跨年补年份，无法解析时不展示 */
function formatPlacedAt(value: string): string {
  if (!value) return ''
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return ''
  const pad = (n: number) => String(n).padStart(2, '0')
  const monthDay = `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
  return date.getFullYear() === new Date().getFullYear() ? monthDay : `${date.getFullYear()}-${monthDay}`
}

/**
 * 订单单价：xy_orders.amount 是「订单总额」（单价×数量），面板按闲鱼样式展示「单价 ×数量」，
 * 因此这里用 总额/数量 反推单价；数量非法时按 1 件处理（直接显示总额）。
 */
function formatUnitPrice(amount: string, quantity: number): string {
  const qty = quantity > 0 ? quantity : 1
  const total = Number(amount)
  if (!Number.isFinite(total)) return ''
  return (total / qty).toFixed(2)
}

/** 面板空态：统一图标 + 主文案 + 辅助文案 */
function EmptyState({ icon, title, hint }: { icon: ReactNode; title: string; hint?: string }) {
  return (
    <div className="flex flex-col items-center justify-center gap-2 py-10 text-center">
      <div className="flex h-10 w-10 items-center justify-center rounded-full bg-gray-50 dark:bg-gray-700/50">{icon}</div>
      <div>
        <p className="text-xs font-medium text-gray-500 dark:text-gray-400">{title}</p>
        {hint && <p className="mt-0.5 text-[11px] text-gray-400 dark:text-gray-500">{hint}</p>}
      </div>
    </div>
  )
}

export function CustomerOrdersPanel({
  activeCid,
  orders,
  loading,
  deliveringOrderNo,
  confirmingOrderNo,
  cancellingOrderNo,
  remindingOrderNo,
  onRemind,
  onAdjustPrice,
  refundInfos,
  agreeingRefundNo,
  onAgreeRefund,
  loadingOrderDetail,
  onSync,
  onViewDetail,
  onCancel,
  onNoLogistics,
  onDeliver,
  onSendCouponCodes,
}: CustomerOrdersPanelProps) {
  const anyActionRunning = !!deliveringOrderNo || !!confirmingOrderNo
  return (
    <div className="basis-3/5 min-h-0 flex flex-col rounded-lg border border-gray-200 bg-white shadow-sm dark:border-gray-700 dark:bg-gray-800">
      {/* 面板头部：图标 + 标题 + 数量 + 同步 */}
      <div className="flex items-center justify-between border-b border-gray-200 px-3 py-2.5 dark:border-gray-700">
        <div className="flex min-w-0 items-center gap-2">
          <span className="flex h-6 w-6 flex-shrink-0 items-center justify-center rounded-md bg-blue-50 text-blue-500 dark:bg-blue-900/30 dark:text-blue-300">
            <Package className="h-3.5 w-3.5" />
          </span>
          <span className="text-sm font-medium text-gray-700 dark:text-gray-300">客户订单</span>
          {orders.length > 0 && (
            <Tag color="gray" >
              {orders.length}
            </Tag>
          )}
        </div>
        <button
          onClick={onSync}
          disabled={!activeCid || loading}
          className="rounded-md p-1 text-gray-500 hover:bg-gray-100 hover:text-gray-700 disabled:opacity-40 dark:text-gray-400 dark:hover:bg-gray-700 dark:hover:text-gray-200"
          title="同步并刷新订单"
        >
          <RefreshCw className={`h-4 w-4 ${loading ? 'animate-spin' : ''}`} />
        </button>
      </div>
      <div className="flex-1 space-y-2 overflow-y-auto p-2">
        {!activeCid ? (
          <EmptyState icon={<Package className="h-5 w-5 text-gray-300 dark:text-gray-500" />} title="选择会话后查看该客户订单" />
        ) : loading && orders.length === 0 ? (
          <div className="space-y-2">
            {[0, 1].map((i) => (
              <div key={i} className="animate-pulse rounded-lg border border-gray-200 p-2.5 dark:border-gray-700">
                <div className="flex items-center justify-between">
                  <div className="h-4 w-14 rounded bg-gray-100 dark:bg-gray-700" />
                  <div className="h-4 w-16 rounded bg-gray-100 dark:bg-gray-700" />
                </div>
                <div className="mt-2 h-3 w-full rounded bg-gray-100 dark:bg-gray-700" />
                <div className="mt-1.5 h-3 w-2/3 rounded bg-gray-100 dark:bg-gray-700" />
                <div className="mt-2.5 h-7 rounded bg-gray-50 dark:bg-gray-700/60" />
              </div>
            ))}
          </div>
        ) : orders.length === 0 ? (
          <EmptyState
            icon={<Inbox className="h-5 w-5 text-gray-300 dark:text-gray-500" />}
            title="暂无该客户订单"
            hint="点击右上角刷新或同步订单"
          />
        ) : orders.map((order) => {
          const meta = getOrderStatusMeta(order.status)
          const shippable = SHIPPABLE_STATUSES.includes(order.status)
          const cancellable = CANCELLABLE_STATUSES.includes(order.status)
          const refundInfo = refundInfos[order.order_no]
          const placedAt = formatPlacedAt(order.placed_at)
          return (
            <div key={order.order_no} className="rounded-lg border border-gray-200 p-2.5 dark:border-gray-700">
              {/* 状态 + 金额 */}
              <div className="flex items-center justify-between gap-2">
                <span className={`inline-flex flex-shrink-0 items-center gap-1 rounded-full px-1.5 py-0.5 text-[11px] ${meta.className}`}>
                  <span className="h-1.5 w-1.5 rounded-full bg-current" />
                  {meta.label}
                </span>
                <span className="min-w-0 text-sm font-semibold text-gray-800 dark:text-gray-100">
                  {order.amount ? `¥${formatUnitPrice(order.amount, order.quantity) || order.amount}` : '--'}
                  <span className="ml-1 text-[11px] font-normal text-gray-400">×{order.quantity}</span>
                </span>
              </div>
              {/* 商品标题 */}
              <div className="mt-1.5 line-clamp-2 text-xs leading-relaxed text-gray-700 dark:text-gray-200">
                {order.item_title || '未获取商品标题'}
              </div>
              {/* 买家所购规格（多规格订单） */}
              {(order.spec_name || order.spec_value) && (
                <div className="mt-1">
                  <Tag color="purple" >
                    {order.spec_name}:{order.spec_value}
                  </Tag>
                </div>
              )}
              {/* 下单时间 + 订单号 */}
              <div className="mt-1 flex items-center justify-between gap-2 text-[11px] text-gray-400 dark:text-gray-500">
                <span className="flex-shrink-0">{placedAt || '时间未获取'}</span>
                <span className="truncate font-mono" title={`订单号：${order.order_no}`}>
                  #{order.order_no}
                </span>
              </div>
              {/* 发货失败原因 */}
              {order.delivery_fail_reason && (
                <div className="mt-1.5 flex items-start gap-1 rounded-md bg-red-50 px-2 py-1 text-[11px] leading-relaxed text-red-500 dark:bg-red-900/20 dark:text-red-300">
                  <AlertTriangle className="mt-0.5 h-3 w-3 flex-shrink-0" />
                  <span className="line-clamp-2">{order.delivery_fail_reason}</span>
                </div>
              )}
              {/* 退款信息：退款中订单展示理由/金额/状态，待卖家处理的显示同意退款按钮 */}
              {order.status === 'refunding' && (
                <div className="mt-1.5 rounded-md bg-red-50 px-2 py-1.5 dark:bg-red-900/20">
                  {refundInfo ? (
                    <>
                      <p className="text-[11px] leading-relaxed text-red-500 dark:text-red-300">
                        买家申请{refundInfo.refundType || '仅退款'}：<span className="font-medium">{refundInfo.reasonText || '未获取退款理由'}</span>
                        {refundInfo.money && `（¥${refundInfo.money}）`}
                      </p>
                      <p className="mt-0.5 text-[10px] text-red-400 dark:text-red-400">
                        申请时间：{refundInfo.applyTime || '未获取'}
                        {refundInfo.statusDesc && ` · 状态：${refundInfo.statusDesc}`}
                      </p>
                      {refundInfo.status.includes('WAIT') ? (
                        <button
                          onClick={() => onAgreeRefund(order)}
                          disabled={agreeingRefundNo === order.order_no || anyActionRunning}
                          title="同意后将立即原路退款给买家"
                          className={`${ACTION_BTN} mt-1.5 w-full bg-red-500 text-white hover:bg-red-600 disabled:bg-gray-200 disabled:text-gray-400 dark:disabled:bg-gray-700 dark:disabled:text-gray-500`}
                        >
                          {agreeingRefundNo === order.order_no ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <AlertTriangle className="h-3.5 w-3.5" />}
                          同意退款
                        </button>
                      ) : (
                        <p className="mt-1 text-[10px] text-gray-500 dark:text-gray-400">
                          该退款{refundInfo.statusDesc || '已处理'}，无需操作
                        </p>
                      )}
                    </>
                  ) : (
                    <p className="text-[11px] text-red-500 dark:text-red-300">买家申请退款，退款信息获取中…</p>
                  )}
                </div>
              )}
              <div className="mt-2 space-y-1.5">
                {/* 第一行：详情 / 取消 */}
                <div className="flex gap-1.5">
                  <button
                    onClick={() => onViewDetail(order.order_no)}
                    disabled={loadingOrderDetail}
                    className={`${ACTION_BTN} flex-1 border border-gray-200 text-gray-600 hover:bg-gray-50 dark:border-gray-600 dark:text-gray-300 dark:hover:bg-gray-700`}
                  >
                    {loadingOrderDetail ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Eye className="h-3.5 w-3.5" />}
                    详情
                  </button>
                  {cancellable && (
                    <button
                      onClick={() => onCancel(order.order_no)}
                      disabled={!!cancellingOrderNo || anyActionRunning}
                      className={`${ACTION_BTN} flex-1 border border-red-200 text-red-500 hover:bg-red-50 dark:border-red-900/50 dark:text-red-400 dark:hover:bg-red-900/20`}
                    >
                      {cancellingOrderNo === order.order_no ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <X className="h-3.5 w-3.5" />}
                      取消订单
                    </button>
                  )}
                  {/* 提醒收货：仅已发货（shipped）、未完成的订单可提醒；当天已提醒过的禁用，次日恢复（平台按天限一次） */}
                  {order.status === 'shipped' && (() => {
                    const remindAt = order.remind_confirm_at ? new Date(order.remind_confirm_at) : null
                    const remindedToday = !!remindAt && !Number.isNaN(remindAt.getTime()) && remindAt.toDateString() === new Date().toDateString()
                    return (
                      <button
                        onClick={() => onRemind(order.order_no)}
                        disabled={remindingOrderNo === order.order_no || anyActionRunning || remindedToday}
                        title={remindedToday ? `今日已于 ${remindAt!.toLocaleTimeString('zh-CN')} 提醒过收货，明天可再提醒` : '提醒买家确认收货（平台同一订单每天仅支持提醒一次）'}
                        className={`${ACTION_BTN} flex-1 border border-amber-200 text-amber-600 hover:bg-amber-50 dark:border-amber-900/50 dark:text-amber-400 dark:hover:bg-amber-900/20 ${
                          remindedToday ? 'opacity-50 cursor-not-allowed' : ''
                        }`}
                      >
                        {remindingOrderNo === order.order_no ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <BellRing className="h-3.5 w-3.5" />}
                        提醒收货
                      </button>
                    )
                  })()}
                  {/* 改价：仅待付款订单，点击打开改价弹窗 */}
                  {order.status === 'pending_payment' && (
                    <button
                      onClick={() => onAdjustPrice(order)}
                      title="修改订单价格（自提订单会自动适配）"
                      className={`${ACTION_BTN} flex-1 border border-blue-200 text-blue-600 hover:bg-blue-50 dark:border-blue-900/50 dark:text-blue-400 dark:hover:bg-blue-900/20`}
                    >
                      <PencilLine className="h-3.5 w-3.5" />
                      改价
                    </button>
                  )}
                </div>
                {/* 第二行：三种发货方式并排 */}
                {shippable && (
                  <div className="grid grid-cols-3 gap-1.5">
                    <button
                      onClick={() => onNoLogistics(order.order_no)}
                      disabled={anyActionRunning}
                      title="无物流发货"
                      className={`${ACTION_BTN} bg-blue-500 text-white hover:bg-blue-600 disabled:bg-gray-200 disabled:text-gray-400 dark:disabled:bg-gray-700 dark:disabled:text-gray-500`}
                    >
                      {confirmingOrderNo === order.order_no ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Truck className="h-3.5 w-3.5" />}
                      无物流
                    </button>
                    <button
                      onClick={() => onDeliver(order.order_no)}
                      disabled={anyActionRunning || order.card_only_delivered}
                      title={order.card_only_delivered ? '卡券已发送' : '发卡发货'}
                      className={`${ACTION_BTN} border border-blue-300 text-blue-600 hover:bg-blue-50 dark:border-blue-800 dark:text-blue-300 dark:hover:bg-blue-900/20`}
                    >
                      {deliveringOrderNo === order.order_no ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <CreditCard className="h-3.5 w-3.5" />}
                      {order.card_only_delivered ? '已发卡' : '发卡'}
                    </button>
                    <button
                      onClick={() => onSendCouponCodes(order)}
                      disabled={anyActionRunning}
                      title="发码发券"
                      className={`${ACTION_BTN} border border-amber-300 text-amber-600 hover:bg-amber-50 dark:border-amber-800 dark:text-amber-300 dark:hover:bg-amber-900/20`}
                    >
                      <QrCode className="h-3.5 w-3.5" />
                      发码
                    </button>
                  </div>
                )}
              </div>
            </div>
          )
        })}
      </div>
    </div>
  )
}
