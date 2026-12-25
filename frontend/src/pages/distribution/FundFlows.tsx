/**
 * 资金流水页面
 * 
 * 功能：展示当前用户的资金流水记录，管理员可查看所有用户的流水
 * 支持按类型、用户名、描述筛选和后端分页
 */
import { useState, useEffect, useCallback } from 'react'
import { Tag } from '@/components/common/display/Tag'
import { Button } from '@/components/common/form/Button'
import { Input } from '@/components/common/form/Input'
import { FUND_FLOW_TYPE_LABELS } from '@/constants/enums'
import { RefreshCw, Wallet } from 'lucide-react'
import { getFundFlows } from '@/api/cards/distribution'
import type { FundFlow } from '@/api/cards/distribution'
import { useUIStore } from '@/store/uiStore'
import { PageLoading } from '@/components/common/feedback/Loading'
import { DataTable, type DataTableColumn } from '@/components/common/display/DataTable'
import { Select } from '@/components/common/form/Select'
import { PermissionGate } from '@/components/common/feedback/PermissionGate'



interface FundFlowFilters {
  flowType: string
  username: string
  description: string
}

const EMPTY_FILTERS: FundFlowFilters = {
  flowType: '',
  username: '',
  description: '',
}

export function FundFlows() {
  const addToast = useUIStore((s) => s.addToast)
  const [loading, setLoading] = useState(true)
  const [flows, setFlows] = useState<FundFlow[]>([])
  const [total, setTotal] = useState(0)
  const [page, setPage] = useState(1)
  const [pageSize, setPageSize] = useState(20)
  const [totalPages, setTotalPages] = useState(0)
  const [flowType, setFlowType] = useState('')
  // 用户名查询草稿（仅管理员使用）
  const [username, setUsername] = useState('')
  const [description, setDescription] = useState('')
  const [appliedFilters, setAppliedFilters] = useState<FundFlowFilters>(EMPTY_FILTERS)

  // 加载数据
  const loadData = useCallback(async (
    p: number,
    ps: number,
    filters: FundFlowFilters,
  ) => {
    setLoading(true)
    try {
      const result = await getFundFlows(
        p,
        ps,
        filters.flowType,
        filters.username,
        filters.description,
      )
      setFlows(result.list)
      setTotal(result.total)
      setPage(result.page)
      setPageSize(result.page_size)
      setTotalPages(result.total_pages)
    } catch {
      addToast({ type: 'error', message: '加载资金流水失败' })
    } finally {
      setLoading(false)
    }
  }, [addToast])

  useEffect(() => {
    loadData(1, 20, EMPTY_FILTERS)
  }, [loadData])

  // 类型筛选变化：仅更新草稿，不即时查询
  const handleTypeChange = (type: string) => {
    setFlowType(type)
  }

  // 查询：以当前选中的条件回到第 1 页
  const handleSearch = () => {
    const filters = {
      flowType,
      username: username.trim(),
      description: description.trim(),
    }
    setAppliedFilters(filters)
    loadData(1, pageSize, filters)
  }

  // 重置：清空所有筛选并以空值重新查询第 1 页
  const handleReset = () => {
    setFlowType('')
    setUsername('')
    setDescription('')
    setAppliedFilters(EMPTY_FILTERS)
    loadData(1, pageSize, EMPTY_FILTERS)
  }

  // 分页切换
  const handlePageChange = (newPage: number) => {
    if (newPage < 1 || newPage > totalPages) return
    loadData(newPage, pageSize, appliedFilters)
  }

  const handlePageSizeChange = (newSize: number) => {
    setPageSize(newSize)
    loadData(1, newSize, appliedFilters)
  }

  const columns: DataTableColumn<FundFlow>[] = [
    {
      key: 'id',
      title: 'ID',
      render: (flow) => <span className="text-sm text-gray-500">{flow.id}</span>,
    },
    {
      key: 'username',
      title: '用户',
      render: (flow) => (
        <span className="text-sm text-gray-700 dark:text-gray-300 whitespace-nowrap">
          {flow.username || '-'}
        </span>
      ),
    },
    {
      key: 'type',
      title: '类型',
      render: (flow) => (
        <Tag color={flow.type === 'income'
            ? 'bg-green-100 text-green-700 dark:bg-green-900/30 dark:text-green-400'
            : flow.type === 'fee'
            ? 'bg-orange-100 text-orange-700 dark:bg-orange-900/30 dark:text-orange-400'
            : 'bg-red-100 text-red-700 dark:bg-red-900/30 dark:text-red-400'} >
          {FUND_FLOW_TYPE_LABELS[flow.type] || flow.type}
        </Tag>
      ),
    },
    {
      key: 'amount',
      title: '发生额',
      render: (flow) => (
        <span className={`text-sm font-medium ${flow.type === 'income' ? 'text-green-600' : flow.type === 'fee' ? 'text-orange-600' : 'text-red-600'}`}>
          {flow.type === 'income' ? '+' : '-'}{flow.amount}
        </span>
      ),
    },
    {
      key: 'balance_before',
      title: '发生前余额',
      render: (flow) => <span className="text-sm text-gray-600 dark:text-gray-400">¥{flow.balance_before}</span>,
    },
    {
      key: 'balance_after',
      title: '发生后余额',
      render: (flow) => <span className="text-sm text-gray-600 dark:text-gray-400">¥{flow.balance_after}</span>,
    },
    {
      key: 'order_id',
      title: '关联订单',
      render: (flow) => <span className="text-sm text-gray-500">{flow.order_id || '-'}</span>,
    },
    {
      key: 'dock_record_id',
      title: '关联对接记录',
      render: (flow) => <span className="text-sm text-gray-500">{flow.dock_record_id || '-'}</span>,
    },
    {
      key: 'description',
      title: '描述',
      className: 'max-w-[200px]',
      render: (flow) => (
        <span className="text-sm text-gray-500 truncate block" title={flow.description || ''}>
          {flow.description || '-'}
        </span>
      ),
    },
    {
      key: 'created_at',
      title: '发生时间',
      render: (flow) => (
        <span className="text-sm text-gray-500 whitespace-nowrap">
          {flow.created_at ? new Date(flow.created_at).toLocaleString('zh-CN') : '-'}
        </span>
      ),
    },
  ]

  return (
    // 页面整体锁定在可视区域内，表格卡片自适应撑满剩余高度，滚动交给表格内部
    <div className="flex h-[calc(100vh-144px)] min-h-0 flex-col gap-4 overflow-hidden">
      {/* 页头 */}
      <div className="page-header flex-between flex-wrap gap-4 flex-shrink-0">
        <div>
          <h1 className="page-title">资金流水</h1>
          <p className="page-description">查看资金变动明细记录</p>
        </div>
        <Button type="default" onClick={() => loadData(page, pageSize, appliedFilters)}>
          <RefreshCw className="w-4 h-4" />
          刷新
        </Button>
      </div>

      {/* 筛选 */}
      <div className="vben-card flex-shrink-0">
        <div className="vben-card-body">
          <div className="flex flex-wrap items-center gap-3">
            <div className="flex items-center gap-2">
              <span className="text-sm text-gray-600 dark:text-gray-400">流水类型：</span>
              <Select
                value={flowType}
                onChange={(value) => handleTypeChange(value)}
                className="w-36"
                options={[
                  { value: 'income', label: '收入' },
                  { value: 'expense', label: '支出' },
                  { value: 'fee', label: '手续费' },
                ]}
                placeholder="全部"
              />
            </div>
            <PermissionGate adminOnly>
              <div className="flex items-center gap-2">
                <span className="text-sm text-gray-600 dark:text-gray-400">用户名：</span>
                <Input
                  type="text"
                  value={username}
                  onChange={(e) => setUsername(e.target.value)}
                  onKeyDown={(e) => { if (e.key === 'Enter') handleSearch() }}
                  placeholder="按用户名筛选"
                  className="w-auto py-1.5 px-3 text-sm"
                />
              </div>
            </PermissionGate>
            <div className="flex items-center gap-2">
              <span className="text-sm text-gray-600 dark:text-gray-400">描述：</span>
              <Input
                type="text"
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                onKeyDown={(e) => { if (e.key === 'Enter') handleSearch() }}
                maxLength={500}
                placeholder="按描述模糊查询"
                className="w-auto py-1.5 px-3 text-sm"
              />
            </div>
            <span className="text-sm text-gray-500">
              共 {total} 条记录
            </span>
            <div className="ml-auto flex items-center gap-2">
              <Button type="primary" onClick={handleSearch}>
                查询
              </Button>
              {(flowType || username || description) && (
                <Button type="default" className="text-red-500" onClick={handleReset}>
                  重置
                </Button>
              )}
            </div>
          </div>
        </div>
      </div>

      {/* 表格 */}
      <div className="vben-card flex min-h-0 flex-1 flex-col">
        <div className="vben-card-body flex min-h-0 flex-1 flex-col p-0">
          {(loading && flows.length === 0) ? (
            <PageLoading />
          ) : (
            <DataTable
              columns={columns}
              dataSource={flows}
              rowKey="id"
              loading={loading}
              empty={{ icon: Wallet, text: '暂无资金流水记录' }}
              pagination={{
                page,
                pageSize,
                total,
                onPageChange: handlePageChange,
                onPageSizeChange: handlePageSizeChange,
              }}
            />
          )}
        </div>
      </div>
    </div>
  )
}
