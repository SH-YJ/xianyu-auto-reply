import { useState, useEffect, useMemo, useRef } from 'react'
import { Tag } from '@/components/common/display/Tag'
import { Checkbox } from '@/components/common/form/Checkbox'
import { Button } from '@/components/common/form/Button'
import { Input } from '@/components/common/form/Input'
import { Form } from '@/components/common/form/Form'
import type { ReactNode } from 'react'
import { motion } from 'framer-motion'
import { ShoppingCart, RefreshCw, Search, Trash2, Eye, X, Send, Loader2, Settings, Filter, Ban, BellRing } from 'lucide-react'
import { fetchXianyuOrders, getOrders, deleteOrder, batchDeleteOrders, manualDelivery, remindConfirm, type OrderFilterParams, type UpdateOrderCostPriceResponse } from '@/api/orders/orders'
import { getAccountDetails } from '@/api/accounts/accounts'
import { getItemsPaginated } from '@/api/items/items'
import { useUIStore } from '@/store/uiStore'
import { useAuthStore } from '@/store/authStore'
import { DatePicker } from '@/components/common/form/DatePicker'
import { PageLoading } from '@/components/common/feedback/Loading'
import { DataTable, type DataTableColumn } from '@/components/common/display/DataTable'
import { Select } from '@/components/common/form/Select'
import { ConfirmModal } from '@/components/common/feedback/ConfirmModal'
import { BlacklistLevelModal } from './BlacklistLevelModal'
import { CostPriceCell } from './CostPriceCell'
import { OrderDetailModal, statusMap } from './OrderDetailModal'
import type { Order, Account } from '@/types'

// 订单状态默认筛选：待付款、处理中、待发货、已发货、已完成 五个状态一起查询
const DEFAULT_ORDER_STATUS_FILTER = 'pending_payment,processing,pending_ship,shipped,completed'

// 列配置类型
type ColumnKey = 'cookie_id' | 'order_id' | 'receiver' | 'item_id' | 'sku_info' | 'buyer_id' | 'buyer_fish_nick' | 'chat_id' | 'quantity' | 'amount' | 'fee_amount' | 'cost_price' | 'profit' | 'status' | 'delivery_method' | 'delivery_send_status' | 'delivery_fail_reason' | 'is_bargain' | 'is_rated' | 'is_red_flower' | 'is_unregistered' | 'unregister_error_reason' | 'is_agent_order' | 'source' | 'placed_at' | 'created_at'

interface ColumnConfig {
  key: ColumnKey
  label: string
  visible: boolean
  fixed?: boolean // 固定列，不可隐藏
}

// 默认列配置
const defaultColumns: ColumnConfig[] = [
  { key: 'cookie_id', label: '账号ID', visible: true, fixed: true },
  { key: 'order_id', label: '订单ID', visible: true, fixed: true },
  { key: 'receiver', label: '收货人', visible: false },
  { key: 'item_id', label: '商品ID', visible: true, fixed: true },
  { key: 'sku_info', label: '规格', visible: true, fixed: true },
  { key: 'buyer_id', label: '买家ID', visible: true, fixed: true },
  { key: 'buyer_fish_nick', label: '买家昵称', visible: true, fixed: true },
  { key: 'chat_id', label: '会话ID', visible: false },
  { key: 'quantity', label: '数量', visible: true, fixed: true },
  { key: 'amount', label: '售价', visible: true, fixed: true },
  { key: 'fee_amount', label: '手续费', visible: true },
  { key: 'cost_price', label: '成本价', visible: true },
  { key: 'profit', label: '利润', visible: true },
  { key: 'status', label: '状态', visible: true, fixed: true },
  { key: 'delivery_method', label: '发货方式', visible: true, fixed: true },
  { key: 'delivery_send_status', label: '发送状态', visible: true },
  { key: 'delivery_fail_reason', label: '发货失败原因', visible: true },
  { key: 'is_bargain', label: '小刀', visible: true, fixed: true },
  { key: 'is_rated', label: '已评价', visible: true, fixed: true },
  { key: 'is_red_flower', label: '小红花', visible: true, fixed: true },
  { key: 'is_unregistered', label: '已注销', visible: true, fixed: true },
  { key: 'unregister_error_reason', label: '注销错误', visible: true, fixed: true },
  { key: 'is_agent_order', label: '代销', visible: true, fixed: true },
  { key: 'source', label: '数据来源', visible: true },
  { key: 'placed_at', label: '订单时间', visible: true, fixed: true },
  { key: 'created_at', label: '创建时间', visible: false },
]

// 订单状态映射 statusMap 定义在 OrderDetailModal.tsx 中并导出，此处复用，保证列表与详情口径一致

// 利润汇总只计入「已完成 / 已发货」的订单。
// 状态值来自后端同步时 xy_orders.status 的实际枚举：
// 待付款 pending_payment、待发货 pending_ship、已发货 shipped、交易成功 completed、
// 交易关闭/退款关闭 cancelled、退款中 refunding、退款成功 refunded、未知 unknown。
// 这里只取 shipped（已发货）与 completed（已完成，对应闲鱼「交易成功」）。
const SUMMARY_INCLUDED_STATUSES = new Set(['shipped', 'completed'])

export function Orders() {
  const addToast = useUIStore((s) => s.addToast)
  const isAuthenticated = useAuthStore((s) => s.isAuthenticated)
  const token = useAuthStore((s) => s.token)
  const _hasHydrated = useAuthStore((s) => s._hasHydrated)
  const [loading, setLoading] = useState(true)
  const [orders, setOrders] = useState<Order[]>([])
  // 利润列排序：仅对当前页做客户端排序，不改变后端分页结果
  const [profitSort, setProfitSort] = useState<'none' | 'asc' | 'desc'>('none')
  const [accounts, setAccounts] = useState<Account[]>([])
  const [selectedAccount, setSelectedAccount] = useState('')
  const [selectedStatus, setSelectedStatus] = useState(DEFAULT_ORDER_STATUS_FILTER)
  // 当前查看详情的订单号（null 表示详情弹窗关闭，详情数据在 OrderDetailModal 内加载）
  const [detailOrderNo, setDetailOrderNo] = useState<string | null>(null)
  const [deliveringOrderId, setDeliveringOrderId] = useState<string | null>(null)
  // 分页状态
  const [currentPage, setCurrentPage] = useState(1)
  const [pageSize, setPageSize] = useState(100)
  const [total, setTotal] = useState(0)
  const [ordersLoading, setOrdersLoading] = useState(false)
  const [fetchingXianyuOrders, setFetchingXianyuOrders] = useState(false)
  // 商品筛选下拉数据：选中账号后从其本地商品列表加载
  const [itemOptions, setItemOptions] = useState<Array<{ value: string; label: string }>>([])

  const displayOrders = useMemo(() => {
    if (profitSort === 'none') return orders
    const direction = profitSort === 'asc' ? 1 : -1
    return [...orders].sort(
      (a, b) => (Number(a.profit || 0) - Number(b.profit || 0)) * direction
    )
  }, [orders, profitSort])

  // 本页汇总：只统计当前页中「已完成 / 已发货」的订单。列表每行已由后端算好
  // profit / fee_amount / 整单成本价 cost_price，这里只做加总，
  // 与「利润」列同源，不会口径漂移。被排除的状态不计入任何一项金额。
  const pageSummary = useMemo(() => {
    let totalAmount = 0
    let totalFee = 0
    let totalCost = 0
    let totalProfit = 0
    let includedCount = 0
    orders.forEach((order) => {
      if (!SUMMARY_INCLUDED_STATUSES.has(order.status)) return
      includedCount += 1
      totalAmount += Number(order.amount || 0)
      totalFee += Number(order.fee_amount || 0)
      totalCost += Number(order.cost_price || 0)
      totalProfit += Number(order.profit || 0)
    })
    return {
      pageCount: orders.length,
      includedCount,
      totalAmount,
      totalFee,
      totalCost,
      totalProfit,
    }
  }, [orders])
  
  // 筛选状态
  const [filters, setFilters] = useState<OrderFilterParams>({
    search: null,
    item_id: null,
    delivery_method: null,
    is_bargain: null,
    is_rated: null,
    start_date: null,
    end_date: null,
    delivery_send_status: null,
  })

  // 勾选状态
  const [selectedOrderIds, setSelectedOrderIds] = useState<Set<string>>(new Set())

  // 确认弹窗状态
  const [deleteConfirm, setDeleteConfirm] = useState<{ open: boolean; id: string | null }>({ open: false, id: null })
  const [batchDeleteConfirm, setBatchDeleteConfirm] = useState(false)
  const [deliveryConfirm, setDeliveryConfirm] = useState<{ open: boolean; orderNo: string | null }>({ open: false, orderNo: null })
  const [deleting, setDeleting] = useState(false)
  const [batchReminding, setBatchReminding] = useState(false)

  // 筛选面板展开状态
  const [showFilters, setShowFilters] = useState(false)

  // 拉黑弹窗状态
  const [blacklistModal, setBlacklistModal] = useState<{ open: boolean; orders: Array<{ buyer_id: string; cookie_id: string; item_id: string }> }>({ open: false, orders: [] })

  // 列配置状态
  const [columns, setColumns] = useState<ColumnConfig[]>(() => {
    const saved = localStorage.getItem('order-columns-config')
    if (saved) {
      const parsed: ColumnConfig[] = JSON.parse(saved)
      // 如果缓存的列数量与默认不一致（新增/删除了列），重置为默认
      if (parsed.length !== defaultColumns.length) {
        localStorage.removeItem('order-columns-config')
        return defaultColumns
      }
      return parsed
    }
    return defaultColumns
  })
  const [columnSettingsOpen, setColumnSettingsOpen] = useState(false)

  // 列表请求序号：过期响应不覆盖最新列表、不提前复位 loading
  const ordersRequestSeqRef = useRef(0)

  const loadOrders = async (
    page: number = currentPage,
    size: number = pageSize,
    currentFilters: OrderFilterParams = filters,
    account: string = selectedAccount,
    status: string = selectedStatus,
  ) => {
    if (!_hasHydrated || !isAuthenticated || !token) return
    const seq = ++ordersRequestSeqRef.current
    try {
      setOrdersLoading(true)
      setSelectedOrderIds(new Set())
      const result = await getOrders(account || undefined, status || undefined, page, size, currentFilters)
      if (seq !== ordersRequestSeqRef.current) return
      if (result.success) {
        setOrders(result.data || [])
        setTotal(result.total || 0)
        setCurrentPage(page)
      }
    } catch {
      if (seq !== ordersRequestSeqRef.current) return
      addToast({ type: 'error', message: '加载订单列表失败' })
    } finally {
      if (seq === ordersRequestSeqRef.current) {
        setOrdersLoading(false)
        setLoading(false)
      }
    }
  }

  // 成本价保存成功后就地更新这一行（成本价 / 手续费 / 利润）。
  // 编辑态、输入草稿与保存状态都在 CostPriceCell 内部，不经过这里的 state：
  // 否则每次点击/输入都会让整张订单表（默认 100 行）重渲染
  const handleCostPriceSaved = (orderId: string, patch: NonNullable<UpdateOrderCostPriceResponse['data']>) => {
    setOrders((prev) =>
      prev.map((row) =>
        row.id === orderId
          ? {
              ...row,
              cost_price: patch.cost_price,
              cost_unit_price: patch.cost_unit_price,
              cost_price_source: patch.cost_price_source,
              fee_amount: patch.fee_amount,
              profit: patch.profit,
            }
          : row,
      ),
    )
  }

  // 每页条数切换
  const handlePageSizeChange = (newPageSize: number) => {
    setPageSize(newPageSize)
    loadOrders(1, newPageSize, filters)
  }
  
  // 筛选条件变更：仅更新草稿状态，不立即加载（改由「查询」按钮 / 回车触发）
  const handleFilterChange = (key: keyof OrderFilterParams, value: string | boolean | null) => {
    const newFilters = { ...filters, [key]: value }
    setFilters(newFilters)
  }

  // 点击「查询」：带当前全部条件（账号/状态/各筛选值）回第 1 页
  const handleSearch = () => {
    loadOrders(1, pageSize, filters)
  }
  
  // 重置筛选条件
  const handleResetFilters = () => {
    const emptyFilters: OrderFilterParams = {
      search: null,
      item_id: null,
      delivery_method: null,
      is_bargain: null,
      is_rated: null,
      start_date: null,
      end_date: null,
      delivery_send_status: null,
    }
    setFilters(emptyFilters)
    setSelectedAccount('')
    setSelectedStatus(DEFAULT_ORDER_STATUS_FILTER)
    // 显式传入已清空的账号/状态，避免 setState 异步导致读到旧值
    loadOrders(1, pageSize, emptyFilters, '', DEFAULT_ORDER_STATUS_FILTER)
  }
  
  // 检查是否有筛选条件（默认的五个状态组合不算主动筛选）
  const hasActiveFilters = Boolean(selectedAccount) || selectedStatus !== DEFAULT_ORDER_STATUS_FILTER || Object.entries(filters).some(([key, v]) => {
    if (key === 'search') return !!v
    return v !== null
  })

  const loadAccounts = async () => {
    if (!_hasHydrated || !isAuthenticated || !token) return
    try {
      const data = await getAccountDetails()
      setAccounts(data)
    } catch {
      // ignore
    }
  }

  // 列配置处理
  const toggleColumn = (key: ColumnKey) => {
    const newColumns = columns.map(col => 
      col.key === key ? { ...col, visible: !col.visible } : col
    )
    setColumns(newColumns)
    localStorage.setItem('order-columns-config', JSON.stringify(newColumns))
  }

  const resetColumns = () => {
    setColumns(defaultColumns)
    localStorage.setItem('order-columns-config', JSON.stringify(defaultColumns))
    addToast({ type: 'success', message: '已恢复默认列设置' })
  }

  const visibleColumns = columns.filter(col => col.visible)

  // 单元格内容（不含 <td>；td 的类名/title 由列配置与 onCell 提供）
  const renderOrderCell = (order: Order, key: ColumnKey): ReactNode => {
    const status = statusMap[order.status] || statusMap.unknown
    switch (key) {
      case 'cookie_id': {
        const account = accounts.find(acc => acc.id === order.cookie_id)
        return account?.note ? `${order.cookie_id} (${account.note})` : order.cookie_id
      }
      case 'order_id':
        return order.order_id
      case 'receiver':
        return (
          <div className="flex flex-col group relative cursor-pointer">
            <span>{order.receiver_name || '-'}</span>
            <span className="text-gray-400 text-xs">{order.receiver_phone || ''}</span>
            {order.receiver_address && (
              <div className="absolute left-0 top-full mt-1 z-50 hidden group-hover:block bg-gray-800 text-white text-xs rounded-lg px-3 py-2 max-w-xs whitespace-normal shadow-lg">
                {order.receiver_address}
              </div>
            )}
          </div>
        )
      case 'item_id':
        return (
          <div className="group relative cursor-pointer">
            <span>{order.item_id}</span>
            {order.item_title && (
              <div className="absolute left-0 top-full mt-1 z-50 hidden group-hover:block bg-gray-800 text-white text-xs rounded-lg px-3 py-2 max-w-xs whitespace-normal shadow-lg">
                {order.item_title}
              </div>
            )}
          </div>
        )
      case 'sku_info':
        return order.sku_info || '-'
      case 'buyer_id':
        return order.buyer_id
      case 'buyer_fish_nick':
        return order.buyer_fish_nick || '-'
      case 'chat_id':
        return order.chat_id || '-'
      case 'quantity':
        return order.quantity
      case 'amount':
        return `¥${order.amount}`
      case 'fee_amount':
        return `¥${order.fee_amount || '0.00'}`
      case 'cost_price':
        // 编辑态与草稿都在单元格内部：点击/输入只重渲染这一个格子，不带着整张表重渲染
        return <CostPriceCell order={order} onSaved={handleCostPriceSaved} onToast={addToast} />
      case 'profit': {
        const profit = Number(order.profit || 0)
        return (
          <span
            className={`whitespace-nowrap text-sm font-medium ${
              profit >= 0
                ? 'text-emerald-600 dark:text-emerald-400'
                : 'text-red-600 dark:text-red-400'
            }`}
          >
            ¥{order.profit || '0.00'}
          </span>
        )
      }
      case 'status':
        return (
          <>
            <span className={status.className}>{status.label}</span>
            {order.soon_settle && (
              <Tag color="amber" className="ml-2" title="自动确认收货时间 ≤24 小时，即将回款">
                马上回款
              </Tag>
            )}
          </>
        )
      case 'delivery_method':
        return order.delivery_method ? (
          <Tag color={
            order.delivery_method === 'manual' ? 'badge-info' :
            order.delivery_method === 'auto' ? 'badge-success' :
            order.delivery_method === 'scheduled' ? 'badge-warning' :
            'badge-gray'
          }>
            {order.delivery_method === 'manual' ? '手动' :
             order.delivery_method === 'auto' ? '自动' :
             order.delivery_method === 'scheduled' ? '定时' :
             order.delivery_method}
          </Tag>
        ) : (
          <span className="text-gray-400">-</span>
        )
      case 'delivery_send_status':
        return order.delivery_send_status ? (
          <div className="group relative cursor-pointer">
            <Tag color={
              order.delivery_send_status === 'success' ? 'badge-success' :
              order.delivery_send_status === 'failed' ? 'badge-danger' :
              order.delivery_send_status === 'timeout' ? 'badge-warning' :
              'badge-gray'
            }>
              {order.delivery_send_status === 'success' ? '发送成功' :
               order.delivery_send_status === 'failed' ? '发送失败' :
               order.delivery_send_status === 'timeout' ? '超时' :
               '待确认'}
            </Tag>
            {order.delivery_send_fail_reason ? (
              <div className="absolute left-0 top-full mt-1 z-50 hidden group-hover:block bg-gray-800 text-white text-xs rounded-lg px-3 py-2 max-w-sm whitespace-normal shadow-lg break-words">
                {order.delivery_send_fail_reason}
              </div>
            ) : null}
          </div>
        ) : (
          <span className="text-gray-400">-</span>
        )
      case 'delivery_fail_reason':
        return order.delivery_fail_reason ? (
          <div className="group relative cursor-pointer max-w-[160px]">
            <span className="block truncate text-red-500">{order.delivery_fail_reason}</span>
            <div className="absolute left-0 top-full mt-1 z-50 hidden group-hover:block bg-gray-800 text-white text-xs rounded-lg px-3 py-2 max-w-sm whitespace-normal shadow-lg break-words">
              {order.delivery_fail_reason}
            </div>
          </div>
        ) : (
          <span className="text-gray-400">-</span>
        )
      case 'is_bargain':
        return order.is_bargain ? <Tag color="amber" >是</Tag> : <Tag color="slate" >否</Tag>
      case 'is_rated':
        return order.is_rated ? <Tag color="green" >是</Tag> : <Tag color="slate" >否</Tag>
      case 'is_red_flower':
        return order.is_red_flower ? <Tag color="green" >是</Tag> : <Tag color="slate" >否</Tag>
      case 'is_unregistered':
        return order.is_unregistered ? <Tag color="green" >是</Tag> : <Tag color="slate" >否</Tag>
      case 'unregister_error_reason':
        return order.unregister_error_reason
          ? <span className="text-red-500 text-xs">{order.unregister_error_reason}</span>
          : <span className="text-slate-400">-</span>
      case 'is_agent_order':
        return order.is_agent_order ? <Tag color="blue" >代销</Tag> : <Tag color="slate" >自营</Tag>
      case 'source':
        return order.source ? (
          <Tag color={order.source === 'fetch_xianyu' ? 'badge-info' : 'badge-gray'}>
            {order.source === 'fetch_xianyu' ? '手动获取' : order.source}
          </Tag>
        ) : (
          <Tag color="slate" >自动</Tag>
        )
      case 'placed_at':
        return order.placed_at ? new Date(order.placed_at).toLocaleString('zh-CN') : '-'
      case 'created_at':
        return order.created_at ? new Date(order.created_at).toLocaleString('zh-CN') : '-'
      default:
        return '-'
    }
  }

  // 单元格的类名 / title 等属性
  const getOrderCellProps = (order: Order, key: ColumnKey) => {
    switch (key) {
      case 'cookie_id': {
        const account = accounts.find(acc => acc.id === order.cookie_id)
        return {
          className: 'whitespace-nowrap font-medium text-blue-600 dark:text-blue-400 max-w-[180px] truncate',
          title: account?.note ? `${order.cookie_id} (${account.note})` : order.cookie_id,
        }
      }
      case 'order_id':
        return { className: 'whitespace-nowrap font-mono text-sm text-slate-600 dark:text-slate-300' }
      case 'receiver':
        return { className: 'whitespace-nowrap text-sm' }
      case 'item_id':
        return { className: 'whitespace-nowrap text-sm text-slate-700 dark:text-slate-200' }
      case 'sku_info':
        return { className: 'whitespace-nowrap text-sm text-slate-500 dark:text-slate-400 max-w-[180px] truncate', title: order.sku_info || '' }
      case 'buyer_id':
      case 'buyer_fish_nick':
        return { className: 'whitespace-nowrap text-sm text-slate-700 dark:text-slate-200' }
      case 'chat_id':
        return { className: 'whitespace-nowrap text-sm text-slate-500 dark:text-slate-400' }
      case 'quantity':
        return { className: 'whitespace-nowrap text-sm text-slate-700 dark:text-slate-200' }
      case 'amount':
        return { className: 'whitespace-nowrap text-sm text-amber-600 dark:text-amber-400 font-medium' }
      case 'fee_amount':
        return {
          className: 'whitespace-nowrap text-sm text-slate-600 dark:text-slate-300',
          title: `手续费率 ${(Number(order.fee_rate || 0) * 100).toFixed(1)}%`,
        }
      case 'cost_price':
        return { className: 'relative whitespace-nowrap text-sm' }
      case 'profit': {
        return {
          className: 'whitespace-nowrap text-sm font-medium',
          title: (order.quantity || 0) > 1
            ? `利润 = 售价 - 手续费 - 成本价（整单，单件 ¥${order.cost_unit_price || '0.00'} × ${order.quantity}）`
            : '利润 = 售价 - 手续费 - 成本价',
        }
      }
      case 'status':
        return { className: 'whitespace-nowrap' }
      case 'delivery_method':
        return { className: 'whitespace-nowrap' }
      case 'delivery_send_status':
        return { className: 'whitespace-nowrap text-sm' }
      case 'delivery_fail_reason':
        return { className: 'whitespace-nowrap text-sm' }
      case 'is_bargain':
      case 'is_rated':
      case 'is_red_flower':
      case 'is_unregistered':
      case 'is_agent_order':
        return { className: 'whitespace-nowrap' }
      case 'unregister_error_reason':
        return { className: 'max-w-[200px] truncate', title: order.unregister_error_reason || '' }
      case 'source':
        return { className: 'whitespace-nowrap text-sm' }
      case 'placed_at':
      case 'created_at':
        return { className: 'whitespace-nowrap text-xs text-slate-500 dark:text-slate-400' }
      default:
        return { className: 'whitespace-nowrap' }
    }
  }

  const tableColumns: DataTableColumn<Order>[] = [
    ...visibleColumns.map((col) => ({
      key: col.key,
      title: col.key === 'profit' ? (
        <Button type="ghost"
          className="inline-flex items-center gap-1 hover:text-blue-600 dark:hover:text-blue-400"
          title="按利润排序（仅当前页）"
          onClick={() => setProfitSort(prev => (prev === 'desc' ? 'asc' : prev === 'asc' ? 'none' : 'desc'))}
        >
          利润
          <span className="text-xs">{profitSort === 'desc' ? '↓' : profitSort === 'asc' ? '↑' : '⇅'}</span>
        </Button>
      ) : col.label,
      onCell: (order: Order) => getOrderCellProps(order, col.key),
      render: (order: Order) => renderOrderCell(order, col.key),
    })),
    {
      key: 'actions',
      title: '操作',
      fixed: 'right',
      width: 180,
      minWidth: 180,
      className: 'whitespace-nowrap',
      render: (order) => (
        <div className="flex items-center gap-1">
          <Button type="ghost"
            onClick={() => setDetailOrderNo(order.order_id)}
            className="!p-2 rounded-lg hover:bg-blue-50 dark:hover:bg-blue-900/20 transition-colors"
            title="查看详情"
          >
            <Eye className="w-4 h-4 text-blue-500" />
          </Button>
          <Button type="ghost"
            onClick={() => setDeliveryConfirm({ open: true, orderNo: order.order_id })}
            disabled={deliveringOrderId === order.order_id || order.status === 'shipped' || order.status === 'completed' || order.card_only_delivered}
            className={`!p-2 rounded-lg transition-colors ${
              order.status === 'shipped' || order.status === 'completed' || order.card_only_delivered
                ? 'opacity-50 cursor-not-allowed'
                : 'hover:bg-green-50 dark:hover:bg-green-900/20'
            }`}
            title={order.card_only_delivered ? '卡券已发送' : (order.status === 'shipped' || order.status === 'completed' ? '已发货' : '手动发货')}
          >
            {deliveringOrderId === order.order_id ? (
              <Loader2 className="w-4 h-4 text-green-500 animate-spin" />
            ) : (
              <Send className="w-4 h-4 text-green-500" />
            )}
          </Button>
          <Button type="ghost"
            onClick={() => setBlacklistModal({ open: true, orders: [{ buyer_id: order.buyer_id, cookie_id: order.cookie_id, item_id: order.item_id }] })}
            className="!p-2 rounded-lg hover:bg-orange-50 dark:hover:bg-orange-900/20 transition-colors"
            title="一键拉黑"
          >
            <Ban className="w-4 h-4 text-orange-500" />
          </Button>
          <Button type="ghost"
            onClick={() => setDeleteConfirm({ open: true, id: order.id })}
            className="!p-2 rounded-lg hover:bg-red-50 dark:hover:bg-red-900/20 transition-colors"
            title="删除"
          >
            <Trash2 className="w-4 h-4 text-red-500" />
          </Button>
        </div>
      ),
    },
  ]

  // 利润汇总：仅统计当前页展示的订单，翻页后随本页数据变化
  const profitSummary = orders.length > 0 ? (
    <div className="flex flex-wrap items-center gap-x-6 gap-y-2 px-4 py-3 border-t border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800/40 text-sm">
      <div className="flex items-baseline gap-2">
        <span className="text-slate-500 dark:text-slate-400">总利润</span>
        <span
          className="text-base font-semibold text-red-600 dark:text-red-400"
          title="总利润 = 本页「已完成 / 已发货」订单的利润之和（售价 - 手续费 - 成本价，均为整单口径）"
        >
          ¥{pageSummary.totalProfit.toFixed(2)}
        </span>
        <span className="text-xs text-slate-400 dark:text-slate-500">
          {pageSummary.includedCount === pageSummary.pageCount
            ? `（本页 ${pageSummary.pageCount} 单）`
            : `（本页 ${pageSummary.pageCount} 单，仅计入已完成/已发货的 ${pageSummary.includedCount} 单）`}
        </span>
      </div>
      <div className="flex flex-wrap items-center gap-x-6 gap-y-1 text-slate-500 dark:text-slate-400">
        <span>
          总售价 <span className="text-slate-700 dark:text-slate-200">¥{pageSummary.totalAmount.toFixed(2)}</span>
        </span>
        <span>
          总手续费 <span className="text-orange-600 dark:text-orange-400">¥{pageSummary.totalFee.toFixed(2)}</span>
        </span>
        <span>
          总成本价 <span className="text-slate-700 dark:text-slate-200">¥{pageSummary.totalCost.toFixed(2)}</span>
        </span>
      </div>
    </div>
  ) : null

  // 首次挂载（登录态就绪后）加载账号与订单，各筛选条件改由「查询」按钮 / 回车触发
  useEffect(() => {
    if (!_hasHydrated || !isAuthenticated || !token) return
    loadAccounts()
    loadOrders(1, pageSize, filters)
  }, [_hasHydrated, isAuthenticated, token])

  // 选中账号后加载该账号的商品列表，用于「按商品筛选」
  useEffect(() => {
    if (!selectedAccount) {
      setItemOptions([])
      return
    }
    let cancelled = false
    getItemsPaginated(1, 500, selectedAccount)
      .then((result) => {
        if (cancelled) return
        const options = (result.data || []).map((item) => ({
          value: item.item_id,
          label: item.title || item.item_title || item.item_id,
        }))
        setItemOptions(options)
      })
      .catch(() => {
        if (!cancelled) setItemOptions([])
      })
    return () => {
      cancelled = true
    }
  }, [selectedAccount])

  const handleDelete = async (id: string) => {
    setDeleting(true)
    try {
      const result = await deleteOrder(id)
      if (result.success) {
        addToast({ type: 'success', message: '删除成功' })
        setDeleteConfirm({ open: false, id: null })
        loadOrders()
      } else {
        addToast({ type: 'error', message: result.message || '删除失败' })
      }
    } catch {
      addToast({ type: 'error', message: '删除失败' })
    } finally {
      setDeleting(false)
    }
  }

  const handleManualDelivery = async (orderNo: string) => {
    setDeliveringOrderId(orderNo)
    setDeliveryConfirm({ open: false, orderNo: null })
    try {
      const result = await manualDelivery(orderNo)
      if (result.success) {
        addToast({ type: 'success', message: `发货成功: ${result.data?.card_name || ''}` })
      } else {
        addToast({ type: 'error', message: result.message || '发货失败' })
      }
    } catch (error: unknown) {
      const axiosError = error as { response?: { data?: { detail?: string } } }
      const errorMessage = axiosError.response?.data?.detail || '发货失败'
      addToast({ type: 'error', message: errorMessage })
    } finally {
      loadOrders(currentPage, pageSize, filters)
      setDeliveringOrderId(null)
    }
  }

  /** 判断提醒时间是否为当天（平台同一订单每天仅支持提醒一次，次日可再提醒）；空值/无法解析视为未提醒 */
  const isRemindedToday = (remindAt?: string | null): boolean => {
    if (!remindAt) return false
    const date = new Date(remindAt)
    return !Number.isNaN(date.getTime()) && date.toDateString() === new Date().toDateString()
  }

  const handleFetchXianyuOrders = async () => {
    // 未选择账号时给出提示，不再默认禁用按钮
    if (!selectedAccount) {
      addToast({ type: 'warning', message: '请先选择账号' })
      return
    }
    setFetchingXianyuOrders(true)
    try {
      const result = await fetchXianyuOrders(selectedAccount || undefined)
      if (result.success) {
        const syncData = result.data
        addToast({
          type: 'success',
          message: result.message || `同步完成：获取${syncData?.total_fetched || 0}条，新增${syncData?.new_inserted || 0}条，更新${syncData?.updated || 0}条`,
        })
        if (syncData?.errors?.length) {
          addToast({ type: 'error', message: `部分账号同步失败：${syncData.errors.slice(0, 2).join('；')}` })
        }
        loadOrders(1, pageSize, filters)
      } else {
        addToast({ type: 'error', message: result.message || '获取闲鱼订单失败' })
      }
    } catch (error: unknown) {
      const axiosError = error as { response?: { data?: { detail?: string } } }
      const errorMessage = axiosError.response?.data?.detail || '获取闲鱼订单失败'
      addToast({ type: 'error', message: errorMessage })
    } finally {
      setFetchingXianyuOrders(false)
    }
  }

  // 勾选由公共 DataTable 统一处理（全选仅作用于当前页数据）

  const handleBatchDelete = async () => {
    const ids = Array.from(selectedOrderIds).map(id => Number(id))
    setDeleting(true)
    setBatchDeleteConfirm(false)
    try {
      const result = await batchDeleteOrders(ids)
      if (result.success) {
        addToast({ type: 'success', message: result.message || `删除成功${ids.length}条` })
        setSelectedOrderIds(new Set())
        loadOrders(currentPage, pageSize, filters)
      } else {
        addToast({ type: 'error', message: result.message || '批量删除失败' })
      }
    } catch {
      addToast({ type: 'error', message: '批量删除失败' })
    } finally {
      setDeleting(false)
    }
  }

  // 勾选中可批量提醒的订单：已发货、今天未提醒过（每页数据范围内判断）
  const selectedRemindable = orders.filter(
    o => selectedOrderIds.has(o.id) && o.status === 'shipped' && !isRemindedToday(o.remind_confirm_at)
  )

  // 批量提醒收货：逐笔调用，笔间 2 秒间隔防风控；平台同一订单每天仅支持一次
  const handleBatchRemindConfirm = async () => {
    if (selectedRemindable.length === 0) {
      addToast({ type: 'warning', message: '勾选中没有可提醒的订单（仅已发货、今天未提醒过的订单可提醒）' })
      return
    }
    setBatchReminding(true)
    let success = 0
    let firstFail = ''
    try {
      for (let i = 0; i < selectedRemindable.length; i++) {
        if (i > 0) await new Promise(resolve => setTimeout(resolve, 2000))
        try {
          const result = await remindConfirm(selectedRemindable[i].order_id)
          if (result.success) {
            success++
          } else if (!firstFail) {
            firstFail = `${selectedRemindable[i].order_id}：${result.message || '提醒失败'}`
          }
        } catch (error: unknown) {
          const axiosError = error as { response?: { data?: { detail?: string } } }
          if (!firstFail) firstFail = `${selectedRemindable[i].order_id}：${axiosError.response?.data?.detail || '提醒失败'}`
        }
      }
      addToast({
        type: success > 0 ? 'success' : 'error',
        message: `批量提醒完成：成功 ${success}/${selectedRemindable.length}${firstFail ? `，首条失败 ${firstFail}` : ''}`,
      })
      // 刷新列表：成功后已写提醒标记，按钮自动进入禁用态
      loadOrders(currentPage, pageSize, filters)
    } finally {
      setBatchReminding(false)
    }
  }

  if (loading) {
    return <PageLoading />
  }

  return (
    // 页面整体锁定在可视区域内，列表卡片自适应收缩，避免整页上下滚动
    <div className="flex h-[calc(100vh-144px)] min-h-0 flex-col gap-4">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 sm:gap-4 flex-shrink-0">
        <div>
          <h1 className="page-title">订单管理</h1>
          <p className="page-description">查看和管理所有订单信息</p>
        </div>
        <div className="flex flex-col sm:flex-row gap-3 w-full sm:w-auto">
          <Button type="primary" className="w-full sm:w-auto" onClick={handleFetchXianyuOrders} disabled={fetchingXianyuOrders} title="只能获取近3个月内的订单">
            {fetchingXianyuOrders ? (
              <Loader2 className="w-4 h-4 animate-spin" />
            ) : (
              <ShoppingCart className="w-4 h-4" />
            )}
            获取闲鱼订单
            <span className="text-xs opacity-70">（近3个月）</span>
          </Button>
          <Button type="default" className="w-full sm:w-auto" onClick={() => loadOrders(currentPage)} disabled={ordersLoading}>
            {ordersLoading ? (
              <Loader2 className="w-4 h-4 animate-spin" />
            ) : (
              <RefreshCw className="w-4 h-4" />
            )}
            刷新
          </Button>
        </div>
      </div>

      {/* Orders List：筛选 + 表格 + 分页合卡，参照账号管理布局 */}
      <motion.div
        initial={{ opacity: 0, y: 20 }}
        animate={{ opacity: 1, y: 0 }}
        className="vben-card flex min-h-0 flex-1 flex-col"
      >
        {/* 卡片头：标题 + 总数 + 操作按钮组 */}
        <div className="vben-card-header flex-shrink-0 flex items-center justify-between flex-wrap gap-3">
          <div className="flex items-center gap-2 flex-wrap">
            <h2 className="vben-card-title">
              <ShoppingCart className="w-4 h-4" />
              订单列表
            </h2>
            <Tag color="blue" >共 {total} 个订单</Tag>
          </div>
          <div className="flex items-center gap-2 flex-wrap justify-end">
            {selectedOrderIds.size > 0 && (
              <>
                <Button type="default" size="sm" className="flex items-center gap-1 text-orange-600 border-orange-300 hover:bg-orange-50 dark:hover:bg-orange-900/20"
                  onClick={() => {
                    const selectedOrders = orders
                      .filter((o) => selectedOrderIds.has(o.id))
                      .map((o) => ({ buyer_id: o.buyer_id, cookie_id: o.cookie_id, item_id: o.item_id }))
                    setBlacklistModal({ open: true, orders: selectedOrders })
                  }}
                >
                  <Ban className="w-3.5 h-3.5" />
                  批量拉黑({selectedOrderIds.size})
                </Button>
                <Button type="default" size="sm" className="flex items-center gap-1 text-amber-600 border-amber-300 hover:bg-amber-50 dark:hover:bg-amber-900/20"
                  onClick={handleBatchRemindConfirm}
                  disabled={batchReminding}
                  title="对勾选中已发货、今天未提醒过的订单逐笔提醒收货"
                >
                  {batchReminding ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <BellRing className="w-3.5 h-3.5" />}
                  批量提醒收货({selectedRemindable.length})
                </Button>
                <Button type="danger" size="sm"
                  onClick={() => setBatchDeleteConfirm(true)}
                  disabled={deleting}
                >
                  {deleting ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Trash2 className="w-3.5 h-3.5" />}
                  删除选中({selectedOrderIds.size})
                </Button>
              </>
            )}
            <Button
              type="default"
              size="sm"
              onClick={() => setShowFilters(!showFilters)}
              className={`flex items-center gap-1 ${hasActiveFilters ? 'text-blue-600 border-blue-300' : ''}`}
            >
              <Filter className="w-4 h-4" />
              筛选
              {hasActiveFilters && <Tag color="blue" className="ml-1">已启用</Tag>}
            </Button>
            {hasActiveFilters && (
              <Button type="default" size="sm" className="text-red-500" onClick={handleResetFilters}>
                重置
              </Button>
            )}
            <Button type="ghost"
              onClick={() => setColumnSettingsOpen(!columnSettingsOpen)}
              className="btn-icon"
              title="列设置"
            >
              <Settings className="w-4 h-4" />
            </Button>
          </div>
        </div>

        {/* 筛选面板：可折叠 */}
        {showFilters && (
          <div className="flex-shrink-0 px-4 py-3 border-b border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800/50">
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 xl:grid-cols-8 gap-3">
                            <Form.Item
                label="筛选账号" className="w-full">
                <Select
                  value={selectedAccount}
                  onChange={(value) => {
                    setSelectedAccount(value)
                    // 切换账号后商品筛选失效，清空已选商品
                    setFilters((prev) => ({ ...prev, item_id: null }))
                  }}
                  options={[
                    ...accounts.map((account) => ({
                      value: account.id,
                      label: account.note ? `${account.id} (${account.note})` : account.id,
                      key: account.pk?.toString() || account.id,
                    })),
                  ]}
                  placeholder="所有账号"
                  allowClear
                />
              </Form.Item>
                            <Form.Item
                label="商品" className="w-full">
                <Select
                  showSearch
                  searchPlaceholder="搜索商品"
                  value={filters.item_id || ''}
                  onChange={(value) => handleFilterChange('item_id', value || null)}
                  options={itemOptions}
                  placeholder={selectedAccount ? '全部商品' : '请先选择账号'}
                />
              </Form.Item>
                            <Form.Item
                label="订单状态" className="w-full">
                <Select
                  value={selectedStatus}
                  onChange={setSelectedStatus}
                  options={[
                    {
                      value: DEFAULT_ORDER_STATUS_FILTER,
                      label: '待付款/处理中/待发货/已发货/已完成',
                    },
                    
                    { value: 'pending_payment', label: '待付款' },
                    { value: 'processing', label: '处理中' },
                    { value: 'pending_ship', label: '待发货' },
                    { value: 'shipped', label: '已发货' },
                    { value: 'completed', label: '已完成' },
                    { value: 'refunding', label: '退款中' },
                    { value: 'refunded', label: '已退款' },
                    { value: 'cancelled', label: '已关闭' },
                  ]}
                  placeholder="所有状态"
                />
              </Form.Item>
                            <Form.Item
                label="发货方式" className="w-full">
                <Select
                  value={filters.delivery_method || ''}
                  onChange={(value) => handleFilterChange('delivery_method', value || null)}
                  options={[
                    { value: 'none', label: '未发货' },
                    { value: 'manual', label: '手动发货' },
                    { value: 'auto', label: '自动发货' },
                    { value: 'scheduled', label: '定时发货' },
                  ]}
                  placeholder="全部"
                />
              </Form.Item>
                            <Form.Item
                label="发送状态" className="w-full">
                <Select
                  value={filters.delivery_send_status || ''}
                  onChange={(value) => handleFilterChange('delivery_send_status', value || null)}
                  options={[
                    { value: 'success', label: '发送成功' },
                    { value: 'failed', label: '发送失败' },
                    { value: 'unknown', label: '待确认' },
                    { value: 'timeout', label: '超时' },
                  ]}
                  placeholder="全部"
                />
              </Form.Item>
                            <Form.Item
                label="小刀" className="w-full">
                <Select
                  value={filters.is_bargain === null ? '' : String(filters.is_bargain)}
                  onChange={(value) => handleFilterChange('is_bargain', value === '' ? null : value === 'true')}
                  options={[
                    { value: 'true', label: '是' },
                    { value: 'false', label: '否' },
                  ]}
                  placeholder="全部"
                />
              </Form.Item>
                            <Form.Item
                label="已评价" className="w-full">
                <Select
                  value={filters.is_rated === null ? '' : String(filters.is_rated)}
                  onChange={(value) => handleFilterChange('is_rated', value === '' ? null : value === 'true')}
                  options={[
                    { value: 'true', label: '是' },
                    { value: 'false', label: '否' },
                  ]}
                  placeholder="全部"
                />
              </Form.Item>
                            <Form.Item
                label="开始日期"
              >
                <DatePicker
                  value={filters.start_date || ''}
                  onChange={(v) => handleFilterChange('start_date', v || null)}
                />
              </Form.Item>
                            <Form.Item
                label="结束日期"
              >
                <DatePicker
                  value={filters.end_date || ''}
                  onChange={(v) => handleFilterChange('end_date', v || null)}
                />
              </Form.Item>
                            <Form.Item
                label="搜索订单"
              >
                <div className="relative">
                  <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-gray-400" />
                  <Input
                    type="text"
                    value={filters.search || ''}
                    onChange={(e) => setFilters(prev => ({ ...prev, search: e.target.value || null }))}
                    onKeyDown={(e) => { if (e.key === 'Enter') handleSearch() }}
                    placeholder="搜索订单ID或商品ID..."
                    className="pl-9"
                  />
                </div>
              </Form.Item>
            </div>
            {/* 筛选操作按钮：查询 / 重置，靠右对齐 */}
            <div className="mt-3 flex justify-end gap-2">
              <Button type="primary" size="sm" onClick={handleSearch} disabled={ordersLoading}>
                {ordersLoading ? <Loader2 className="w-4 h-4 animate-spin" /> : <Search className="w-4 h-4" />}
                查询
              </Button>
              <Button type="default" size="sm" className="text-red-500" onClick={handleResetFilters}>
                重置
              </Button>
            </div>
          </div>
        )}
        <DataTable
          columns={tableColumns}
          dataSource={displayOrders}
          rowKey="id"
          loading={ordersLoading}
          empty={{ icon: ShoppingCart, text: '暂无订单数据' }}
          scrollX={1800}
          rowClassName={(order) => `group ${selectedOrderIds.has(order.id) ? 'bg-blue-50 dark:bg-blue-900/10' : ''}`}
          rowSelection={{
            selectedKeys: Array.from(selectedOrderIds),
            onChange: (keys) => setSelectedOrderIds(new Set(keys as string[])),
          }}
          footer={profitSummary}
          pagination={{
            page: currentPage,
            pageSize,
            total,
            pageSizeOptions: [10, 20, 50, 100, 500, 1000],
            onPageChange: (nextPage) => loadOrders(nextPage),
            onPageSizeChange: handlePageSizeChange,
          }}
        />
      </motion.div>

      {/* 订单详情弹窗（详情加载、发货凭证预览均在组件内部处理） */}
      {detailOrderNo && (
        <OrderDetailModal
          orderNo={detailOrderNo}
          accounts={accounts}
          onClose={() => setDetailOrderNo(null)}
        />
      )}

      {/* 删除确认弹窗 */}
      <ConfirmModal
        isOpen={deleteConfirm.open}
        title="删除确认"
        message="确定要删除这个订单吗？删除后无法恢复。"
        confirmText="删除"
        cancelText="取消"
        type="danger"
        loading={deleting}
        onConfirm={() => deleteConfirm.id && handleDelete(deleteConfirm.id)}
        onCancel={() => setDeleteConfirm({ open: false, id: null })}
      />

      {/* 批量删除确认弹窗 */}
      <ConfirmModal
        isOpen={batchDeleteConfirm}
        title="批量删除确认"
        message={`确定要删除选中的 ${selectedOrderIds.size} 个订单吗？删除后无法恢复。`}
        confirmText="删除"
        cancelText="取消"
        type="danger"
        loading={deleting}
        onConfirm={handleBatchDelete}
        onCancel={() => setBatchDeleteConfirm(false)}
      />

      {/* 发货确认弹窗 */}
      <ConfirmModal
        isOpen={deliveryConfirm.open}
        title="发货确认"
        message="确定要手动发货吗？"
        confirmText="确定发货"
        cancelText="取消"
        type="warning"
        onConfirm={() => deliveryConfirm.orderNo && handleManualDelivery(deliveryConfirm.orderNo)}
        onCancel={() => setDeliveryConfirm({ open: false, orderNo: null })}
      />

      {/* 列设置面板 */}
      {columnSettingsOpen && (
        <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50" onClick={() => setColumnSettingsOpen(false)}>
          <div className="bg-white dark:bg-slate-800 rounded-xl shadow-xl w-full max-w-md mx-4" onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <h3 className="modal-title">列显示设置</h3>
              <Button type="ghost" onClick={() => setColumnSettingsOpen(false)} className="modal-close">
                <X className="w-5 h-5" />
              </Button>
            </div>
            <div className="modal-body max-h-[60vh] overflow-y-auto">
              <div className="space-y-2">
                {columns.map(col => (
                  <label
                    key={col.key}
                    className={`flex items-center justify-between p-3 rounded-lg border transition-colors cursor-pointer ${
                      col.visible
                        ? 'border-blue-200 bg-blue-50 dark:border-blue-800 dark:bg-blue-900/20'
                        : 'border-gray-200 dark:border-gray-700 hover:bg-gray-50 dark:hover:bg-gray-700/50'
                    } ${col.fixed ? 'opacity-100' : ''}`}
                  >
                    <div className="flex items-center gap-3">
                      <Checkbox
                        checked={col.visible}
                        onChange={() => !col.fixed && toggleColumn(col.key)}
                        disabled={col.fixed}
                        className="disabled:opacity-50 disabled:cursor-not-allowed"
                      />
                      <span className={`text-sm ${col.fixed ? 'font-medium' : ''}`}>
                        {col.label}
                        {col.fixed && <span className="ml-2 text-xs text-gray-400">(固定)</span>}
                      </span>
                    </div>
                  </label>
                ))}
              </div>
            </div>
            <div className="modal-footer flex justify-between">
              <Button type="default" onClick={resetColumns}>
                恢复默认
              </Button>
              <Button type="primary" onClick={() => setColumnSettingsOpen(false)}>
                确定
              </Button>
            </div>
          </div>
        </div>
      )}

      {/* 拉黑级别选择弹窗 */}
      {blacklistModal.open && (
        <BlacklistLevelModal
          orders={blacklistModal.orders}
          onClose={() => setBlacklistModal({ open: false, orders: [] })}
          onSuccess={() => {
            setBlacklistModal({ open: false, orders: [] })
            setSelectedOrderIds(new Set())
          }}
        />
      )}
    </div>
  )
}
