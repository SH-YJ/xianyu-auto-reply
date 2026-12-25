/**
 * 代理订单页面
 * 
 * 两个TAB：
 * 1. 我的代理订单 - 我作为分销商，使用对接卡券发货产生的订单
 * 2. 代理我的订单 - 别人使用我的卡券发货产生的订单
 */
import { useState, useEffect, useCallback } from 'react'
import { Tag } from '@/components/common/display/Tag'
import { Button } from '@/components/common/form/Button'
import { RefreshCw, ShoppingCart, Eye } from 'lucide-react'
import { getMyAgentOrders, getUpstreamAgentOrders } from '@/api/cards/distribution'
import type { AgentOrder } from '@/api/cards/distribution'
import { useUIStore } from '@/store/uiStore'
import { useAuthStore } from '@/store/authStore'
import { DataTable, type DataTableColumn } from '@/components/common/display/DataTable'
import { Select } from '@/components/common/form/Select'
import { AGENT_ORDER_STATUS_META, AGENT_ORDER_SOURCE_META, DOCK_LEVEL_LABELS } from '@/constants/enums'
import { AgentOrderDetailModal } from './AgentOrderDetailModal'







type TabKey = 'my' | 'upstream'

export function AgentOrders() {
  const addToast = useUIStore((s) => s.addToast)
  const [activeTab, setActiveTab] = useState<TabKey>('my')
  const [loading, setLoading] = useState(true)
  const [orders, setOrders] = useState<AgentOrder[]>([])
  const [total, setTotal] = useState(0)
  const [page, setPage] = useState(1)
  const [pageSize, setPageSize] = useState(20)
  const [totalPages, setTotalPages] = useState(0)
  const [statusFilter, setStatusFilter] = useState('')
  const [detailOrderId, setDetailOrderId] = useState<number | null>(null)

  // 加载数据
  const loadData = useCallback(async (
    tab: TabKey = activeTab,
    p: number = page,
    ps: number = pageSize,
    status: string = statusFilter,
  ) => {
    setLoading(true)
    try {
      const fetcher = tab === 'my' ? getMyAgentOrders : getUpstreamAgentOrders
      const result = await fetcher(p, ps, status)
      if (result.success && result.data) {
        setOrders(result.data.list)
        setTotal(result.data.total)
        setPage(result.data.page)
        setPageSize(result.data.page_size)
        setTotalPages(result.data.total_pages)
      }
    } catch {
      addToast({ type: 'error', message: '加载代理订单失败' })
    } finally {
      setLoading(false)
    }
  }, [activeTab, page, pageSize, statusFilter, addToast])

  useEffect(() => {
    loadData(activeTab, 1, pageSize, statusFilter)
  }, [])

  // 切换TAB
  const handleTabChange = (tab: TabKey) => {
    setActiveTab(tab)
    setPage(1)
    setStatusFilter('')
    loadData(tab, 1, pageSize, '')
  }

  // 状态筛选：仅更新草稿，不立即查询（点「查询」按钮后才生效）
  const handleStatusChange = (status: string) => {
    setStatusFilter(status)
  }

  // 点击查询：带当前状态草稿回到第1页
  const handleSearch = () => {
    loadData(activeTab, 1, pageSize, statusFilter)
  }

  // 重置筛选：清空状态并以空值查询
  const handleReset = () => {
    setStatusFilter('')
    loadData(activeTab, 1, pageSize, '')
  }

  // 分页
  const handlePageChange = (newPage: number) => {
    if (newPage < 1 || newPage > totalPages) return
    loadData(activeTab, newPage, pageSize, statusFilter)
  }

  const handlePageSizeChange = (newSize: number) => {
    setPageSize(newSize)
    loadData(activeTab, 1, newSize, statusFilter)
  }


  // 利润颜色
  const profitColor = (profit: string) => {
    const val = parseFloat(profit)
    if (val > 0) return 'text-green-600 dark:text-green-400'
    if (val < 0) return 'text-red-600 dark:text-red-400'
    return 'text-gray-500'
  }

  const isAdmin = Boolean(useAuthStore((s) => s.user?.is_admin))

  const columns: DataTableColumn<AgentOrder>[] = [
    {
      key: 'id',
      title: 'ID',
      className: 'whitespace-nowrap text-sm text-slate-500 dark:text-slate-400',
      render: (order) => order.id,
    },
    ...(isAdmin
      ? [{
          key: 'owner',
          title: '所属用户',
          className: 'whitespace-nowrap text-sm text-slate-600 dark:text-slate-300 max-w-[160px] truncate',
          onCell: (order: AgentOrder) => ({ title: (activeTab === 'my' ? order.user_name : order.dealer_name) || '' }),
          render: (order: AgentOrder) => (activeTab === 'my' ? (order.user_name || '-') : (order.dealer_name || '-')),
        }]
      : []),
    {
      key: 'order_no',
      title: '订单号',
      className: 'whitespace-nowrap text-sm font-mono text-slate-600 dark:text-slate-300',
      render: (order) => order.order_no,
    },
    {
      key: 'source',
      title: '来源',
      className: 'whitespace-nowrap',
      render: (order) => (
        <span className={`inline-block px-2 py-0.5 rounded text-xs font-medium ${
          AGENT_ORDER_SOURCE_META[order.source || 'order']?.className || AGENT_ORDER_SOURCE_META.order.className
        }`}>
          {AGENT_ORDER_SOURCE_META[order.source || 'order']?.label || '闲鱼订单'}
        </span>
      ),
    },
    {
      key: 'card_name',
      title: '卡券',
      className: 'whitespace-nowrap text-sm text-slate-700 dark:text-slate-200 max-w-[220px] truncate',
      onCell: (order) => ({ title: order.card_name || '' }),
      render: (order) => order.card_name || '-',
    },
    {
      key: 'dock_name',
      title: '对接名称',
      className: 'whitespace-nowrap text-sm text-slate-700 dark:text-slate-200 max-w-[220px] truncate',
      onCell: (order) => ({ title: order.dock_name || '' }),
      render: (order) => order.dock_name || '-',
    },
    {
      key: 'dock_level',
      title: '层级',
      className: 'whitespace-nowrap',
      render: (order) => (
        <Tag color={order.dock_level === 1
            ? 'bg-purple-100 text-purple-700 dark:bg-purple-900/30 dark:text-purple-400'
            : 'bg-orange-100 text-orange-700 dark:bg-orange-900/30 dark:text-orange-400'} >
          {DOCK_LEVEL_LABELS[order.dock_level] || `L${order.dock_level}`}
        </Tag>
      ),
    },
    ...(activeTab === 'upstream'
      ? [{
          key: 'dealer_name',
          title: '分销商',
          className: 'whitespace-nowrap text-sm text-slate-600 dark:text-slate-300 max-w-[160px] truncate',
          onCell: (order: AgentOrder) => ({ title: order.dealer_name || '' }),
          render: (order: AgentOrder) => order.dealer_name || '-',
        }]
      : []),
    {
      key: 'sale_price',
      title: '售价',
      className: 'whitespace-nowrap text-sm font-medium text-slate-800 dark:text-slate-100',
      render: (order) => `¥${order.sale_price}`,
    },
    {
      key: 'dock_price',
      title: '对接价',
      className: 'whitespace-nowrap text-sm text-slate-600 dark:text-slate-300',
      render: (order) => `¥${order.dock_price}`,
    },
    {
      key: 'fee_amount',
      title: '手续费',
      className: 'whitespace-nowrap text-sm text-orange-600 dark:text-orange-400',
      render: (order) => (order.fee_amount && order.fee_amount !== '0' ? `¥${order.fee_amount}` : '-'),
    },
    {
      key: 'fee_payer',
      title: '承担方',
      className: 'whitespace-nowrap text-sm',
      render: (order) => (
        order.fee_payer === 'dealer'
          ? <span className="text-blue-600 dark:text-blue-400">分销商</span>
          : order.fee_payer === 'distributor'
            ? <span className="text-purple-600 dark:text-purple-400">货主</span>
            : <span className="text-slate-400">-</span>
      ),
    },
    {
      key: 'profit',
      title: '利润',
      className: 'whitespace-nowrap text-sm font-medium',
      render: (order) => <span className={profitColor(order.profit)}>¥{order.profit}</span>,
    },
    {
      key: 'status',
      title: '状态',
      className: 'whitespace-nowrap',
      render: (order) => (
        <Tag color={AGENT_ORDER_STATUS_META[order.status]?.className || 'bg-gray-100 text-gray-600'} >
          {AGENT_ORDER_STATUS_META[order.status]?.label || order.status}
        </Tag>
      ),
    },
    {
      key: 'delivery_content',
      title: '发货内容',
      className: 'whitespace-nowrap text-sm text-slate-500 max-w-[220px] truncate',
      onCell: (order) => ({ title: order.delivery_content || '' }),
      render: (order) => order.delivery_content || '-',
    },
    {
      key: 'created_at',
      title: '时间',
      className: 'whitespace-nowrap text-xs text-slate-500',
      render: (order) => (order.created_at ? new Date(order.created_at).toLocaleString('zh-CN') : '-'),
    },
    {
      key: 'actions',
      title: '操作',
      fixed: 'right',
      className: 'whitespace-nowrap',
      render: (order) => (
        <Button type="ghost"
          onClick={() => setDetailOrderId(order.id)}
          className="inline-flex items-center gap-1 px-2 py-1 text-xs font-medium text-blue-600 dark:text-blue-400 hover:bg-blue-50 dark:hover:bg-blue-900/20 rounded transition-colors"
          title="查看明细"
        >
          <Eye className="w-3.5 h-3.5" />
          明细
        </Button>
      ),
    },
  ]

  return (
    // 页面整体锁定在可视区域内，列表卡片自适应收缩，避免整页上下滚动
    <div className="flex h-[calc(100vh-144px)] min-h-0 flex-col gap-4">
      {/* 页头 */}
      <div className="page-header flex-between flex-wrap gap-4 flex-shrink-0">
        <div>
          <h1 className="page-title">代理订单</h1>
          <p className="page-description">查看通过对接卡券发货产生的订单记录</p>
        </div>
        <Button type="default" onClick={() => loadData(activeTab, page, pageSize, statusFilter)}>
          <RefreshCw className="w-4 h-4" />
          刷新
        </Button>
      </div>

      {/* 列表卡片：TAB + 筛选 + 表格 + 分页，参照账号管理布局 */}
      <div
        className="vben-card flex min-h-0 flex-1 flex-col"
      >
        {/* 卡片头：左侧 TAB 切换 + 总数；右侧状态筛选 */}
        <div className="vben-card-header flex-shrink-0 flex-wrap gap-3">
          <div className="flex items-center gap-4 flex-wrap">
            <div className="flex items-center gap-1 p-1 rounded-lg bg-slate-100 dark:bg-slate-700/60">
              <Button type="ghost"
                onClick={() => handleTabChange('my')}
                className={`px-3 py-1.5 rounded-md text-sm font-medium transition-colors ${
                  activeTab === 'my'
                    ? 'bg-white dark:bg-slate-800 text-blue-600 dark:text-blue-400 shadow-sm'
                    : 'text-slate-600 dark:text-slate-300 hover:text-slate-800 dark:hover:text-slate-100'
                }`}
              >
                我代理的订单
              </Button>
              <Button type="ghost"
                onClick={() => handleTabChange('upstream')}
                className={`px-3 py-1.5 rounded-md text-sm font-medium transition-colors ${
                  activeTab === 'upstream'
                    ? 'bg-white dark:bg-slate-800 text-blue-600 dark:text-blue-400 shadow-sm'
                    : 'text-slate-600 dark:text-slate-300 hover:text-slate-800 dark:hover:text-slate-100'
                }`}
              >
                代理我的订单
              </Button>
            </div>
            <Tag color="blue" >{total} 条记录</Tag>
          </div>
          <div className="flex items-center gap-2 flex-wrap justify-end">
            <div className="flex items-center gap-2">
              <span className="text-sm text-slate-600 dark:text-slate-300">状态</span>
              <Select
                value={statusFilter}
                onChange={(value) => handleStatusChange(value)}
                className="w-36"
                options={[
                  { value: 'delivered', label: '已发货' },
                  { value: 'settled', label: '已结算' },
                  { value: 'failed', label: '失败' },
                ]}
                placeholder="全部"
              />
            </div>
            {/* 查询/重置按钮组，右对齐 */}
            <div className="flex items-center gap-2 ml-auto">
              <Button type="primary" size="sm" onClick={handleSearch}>
                查询
              </Button>
              {statusFilter && (
                <Button type="default" size="sm" className="text-red-500" onClick={handleReset}>
                  重置
                </Button>
              )}
            </div>
          </div>
        </div>

        {/* 表格主体：横向 + 纵向滚动，粘性表头 */}
        <DataTable
          columns={columns}
          dataSource={orders}
          rowKey="id"
          loading={loading}
          empty={{ icon: ShoppingCart, text: activeTab === 'my' ? '暂无代理订单' : '暂无被代理订单' }}
          scrollX={1600}
          pagination={{
            page,
            pageSize,
            total,
            onPageChange: handlePageChange,
            onPageSizeChange: handlePageSizeChange,
          }}
        />
      </div>
      {/* 明细弹窗 */}
      {detailOrderId !== null && (
        <AgentOrderDetailModal
          orderId={detailOrderId}
          onClose={() => setDetailOrderId(null)}
        />
      )}
    </div>
  )
}
