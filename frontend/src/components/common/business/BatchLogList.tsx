/**
 * 批次日志列表通用组件
 *
 * 功能：
 * 1. 统一批次日志列表页的日期筛选、分页、刷新和详情跳转交互
 * 2. 统一清空日志确认弹窗，弹窗只能通过按钮关闭
 * 3. 支持不同日志类型通过列配置展示差异字段
 */
import { useEffect, useState, type ReactNode } from 'react'
import { Tag } from '@/components/common/display/Tag'
import { Button } from '@/components/common/form/Button'
import { Form } from '@/components/common/form/Form'
import { useNavigate } from 'react-router-dom'
import { Calendar, CheckCircle, Clock, RefreshCw, Trash2, XCircle, type LucideIcon } from 'lucide-react'
import { DatePicker } from '@/components/common/form/DatePicker'
import { PageLoading } from '@/components/common/feedback/Loading'
import { DataTable, type DataTableColumn } from '@/components/common/display/DataTable'
import { useUIStore } from '@/store/uiStore'
import { formatDateTime, getBeijingDateInputValue } from '@/utils/date'

export interface BatchListQuery {
  start_date?: string
  end_date?: string
  page?: number
  page_size?: number
}

export interface BatchListResponse<T> {
  success: boolean
  message?: string
  data: T[]
  total: number
  page: number
  page_size: number
  total_pages: number
}

export interface BatchLogBase {
  batch_id: string
  executed_at: string
}

export interface BatchLogColumn<T> {
  title: string
  render: (batch: T) => ReactNode
  className?: string
}

interface PaginationState {
  page: number
  pageSize: number
  total: number
  totalPages: number
}

export interface BatchLogListProps<T extends BatchLogBase> {
  title: string
  description: string
  fetchBatches: (params: BatchListQuery) => Promise<BatchListResponse<T>>
  columns: BatchLogColumn<T>[]
  detailPath: (batchId: string) => string
  clearLogs?: () => Promise<{ success: boolean; message?: string }>
  clearConfirmMessage?: string
  loadErrorMessage?: string
  emptyText?: string
  showPageSizeSelector?: boolean
}

const PAGE_SIZE_OPTIONS = [10, 20, 50, 100]

export function renderPlainCount(value: number) {
  return <span className="font-medium">{value}</span>
}

export function renderIconCount(value: number, Icon: LucideIcon, colorClass: string) {
  return (
    <span className={`inline-flex items-center gap-1 ${colorClass}`}>
      <Icon className="w-3.5 h-3.5" />
      {value}
    </span>
  )
}

export function renderSuccessCount(value: number) {
  return renderIconCount(value, CheckCircle, 'text-green-600 dark:text-green-400')
}

export function renderFailedCount(value: number) {
  return renderIconCount(value, XCircle, 'text-red-600 dark:text-red-400')
}

export function renderRateCell(successCount: number, failedCount: number, totalCount: number) {
  if (totalCount <= 0) {
    return <span className="text-slate-400">-</span>
  }

  const colorClass = successCount === totalCount
    ? 'text-green-600 dark:text-green-400'
    : failedCount === totalCount
      ? 'text-red-600 dark:text-red-400'
      : 'text-amber-600 dark:text-amber-400'

  return (
    <span className={`font-medium ${colorClass}`}>
      {((successCount / totalCount) * 100).toFixed(1)}%
    </span>
  )
}

export function BatchLogList<T extends BatchLogBase>({
  title,
  description,
  fetchBatches,
  columns,
  detailPath,
  clearLogs,
  clearConfirmMessage = '此操作将清空10天前的日志数据，最近10天的日志将被保留。确定要继续吗？',
  loadErrorMessage = '加载数据失败',
  emptyText = '暂无执行记录',
  showPageSizeSelector = true,
}: BatchLogListProps<T>) {
  const navigate = useNavigate()
  const addToast = useUIStore((s) => s.addToast)
  const [loading, setLoading] = useState(true)
  const [batches, setBatches] = useState<T[]>([])
  const [pagination, setPagination] = useState<PaginationState>({
    page: 1,
    pageSize: 20,
    total: 0,
    totalPages: 0,
  })
  const [startDate, setStartDate] = useState(getBeijingDateInputValue())
  const [endDate, setEndDate] = useState(getBeijingDateInputValue())
  const [showClearConfirm, setShowClearConfirm] = useState(false)
  const [clearing, setClearing] = useState(false)

  const loadBatches = async (page: number = pagination.page, pageSize: number = pagination.pageSize) => {
    try {
      setLoading(true)
      const result = await fetchBatches({
        start_date: startDate || undefined,
        end_date: endDate || undefined,
        page,
        page_size: pageSize,
      })

      if (result.success) {
        setBatches(result.data)
        setPagination({
          page: result.page,
          pageSize: result.page_size,
          total: result.total,
          totalPages: result.total_pages,
        })
      } else {
        addToast({ type: 'error', message: result.message || loadErrorMessage })
      }
    } catch (error) {
      addToast({ type: 'error', message: error instanceof Error ? error.message : loadErrorMessage })
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    loadBatches(1, pagination.pageSize)
  }, [])

  const handleClearLogs = async () => {
    if (!clearLogs) return

    try {
      setClearing(true)
      const result = await clearLogs()
      if (result.success) {
        addToast({ type: 'success', message: result.message || '清空成功' })
        setShowClearConfirm(false)
        loadBatches(1, pagination.pageSize)
      } else {
        addToast({ type: 'error', message: result.message || '清空失败' })
      }
    } catch (error) {
      addToast({ type: 'error', message: error instanceof Error ? error.message : '清空失败' })
    } finally {
      setClearing(false)
    }
  }

  if (loading && batches.length === 0) {
    return <PageLoading />
  }

  const dataTableColumns: DataTableColumn<T>[] = [
    {
      key: 'executed_at',
      title: '执行时间',
      render: (batch) => (
        <span className="inline-flex items-center gap-1.5">
          <Clock className="w-3.5 h-3.5 text-slate-400" />
          {formatDateTime(batch.executed_at)}
        </span>
      ),
    },
    ...columns.map((column, idx) => ({
      key: String(idx),
      title: column.title,
      className: column.className,
      render: (batch: T) => column.render(batch),
    })),
  ]

  return (
    // 页面整体锁定在可视区域内，列表卡片自适应收缩，避免整页上下滚动
    <div className="flex h-[calc(100vh-144px)] min-h-0 flex-col gap-4">
      <div className="page-header flex-between flex-shrink-0">
        <div>
          <h1 className="page-title">{title}</h1>
          <p className="page-description">{description}</p>
        </div>
        <div className="flex gap-2">
          {clearLogs && (
            <Button type="danger"
              onClick={() => setShowClearConfirm(true)}
              title="清空10天前的日志"
            >
              <Trash2 className="w-4 h-4" />
              清空日志
            </Button>
          )}
          <Button type="default" onClick={() => loadBatches()}>
            <RefreshCw className="w-4 h-4" />
            刷新
          </Button>
        </div>
      </div>

      <div className="vben-card flex-shrink-0">
        <div className="vben-card-body">
                    <Form layout="vertical" className="items-end flex-wrap flex gap-4">
                        <Form.Item
              label="开始日期"
            >
              <DatePicker value={startDate} onChange={setStartDate} />
            </Form.Item>
                        <Form.Item
              label="结束日期"
            >
              <DatePicker value={endDate} onChange={setEndDate} />
            </Form.Item>
            <Button type="primary" onClick={() => loadBatches(1, pagination.pageSize)}>
              <Calendar className="w-4 h-4" />
              查询
            </Button>
                    </Form>
        </div>
      </div>

      <div className="vben-card flex min-h-0 flex-1 flex-col">
        <div className="vben-card-header flex-shrink-0 flex-between">
          <h2 className="vben-card-title">执行记录</h2>
          <Tag color="blue" >{pagination.total} 条记录</Tag>
        </div>
        <DataTable
          columns={dataTableColumns}
          dataSource={batches}
          rowKey={(batch) => batch.batch_id}
          loading={loading}
          empty={{ text: emptyText }}
          onRow={(batch) => ({
            onClick: () => navigate(detailPath(batch.batch_id)),
            className: 'cursor-pointer hover:bg-blue-50 dark:hover:bg-blue-900/20',
          })}
          pagination={{
            page: pagination.page,
            pageSize: pagination.pageSize,
            total: pagination.total,
            pageSizeOptions: showPageSizeSelector ? PAGE_SIZE_OPTIONS : [pagination.pageSize],
            onPageChange: (nextPage) => loadBatches(nextPage, pagination.pageSize),
            onPageSizeChange: showPageSizeSelector
              ? (nextPageSize) => loadBatches(1, nextPageSize)
              : undefined,
          }}
        />
      </div>

      {showClearConfirm && clearLogs && (
        <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-4">
          <div className="bg-white dark:bg-slate-800 rounded-lg shadow-xl max-w-md w-full p-6">
            <h3 className="text-lg font-semibold mb-4">确认清空日志</h3>
            <p className="text-slate-600 dark:text-slate-400 mb-6">{clearConfirmMessage}</p>
            <div className="flex justify-end gap-3">
              <Button type="default" onClick={() => setShowClearConfirm(false)} disabled={clearing}>
                取消
              </Button>
              <Button type="danger" onClick={handleClearLogs} disabled={clearing}>
                {clearing ? (
                  <>
                    <span className="flex items-center gap-2">
                      <RefreshCw className="w-4 h-4 animate-spin" />
                      清空中...
                    </span>
                  </>
                ) : (
                  <>
                    <Trash2 className="w-4 h-4" />
                    确认清空
                  </>
                )}
              </Button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
