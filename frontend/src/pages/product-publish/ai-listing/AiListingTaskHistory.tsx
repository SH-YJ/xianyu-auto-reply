/**
 * AI 铺货历史任务
 *
 * 功能：
 * 1. 分页查询历史任务（按状态筛选，查询/重置按钮在筛选行最右）
 * 2. 查看单个任务的失败明细，便于排查生成失败原因
 */
import { useCallback, useEffect, useState } from 'react'
import { Button } from '@/components/common/form/Button'
import { Form } from '@/components/common/form/Form'
import { AI_LISTING_TASK_STATUS_META } from '@/constants/enums'
import { Eye, Loader2, Search, X } from 'lucide-react'
import {
  getAiListingTask,
  getAiListingTasks,
  type AiListingTask,
  type AiListingTaskDetail,
} from '@/api/publish/aiListing'
import { useUIStore } from '@/store/uiStore'
import { Pager } from '@/components/common/display/Pager'
import { Select } from '@/components/common/form/Select'
import { formatDateTime } from '@/utils/date'
import { getApiErrorMessage } from '@/utils/apiError'

/** 状态筛选选项 */
const STATUS_OPTIONS = [
  { value: 'running', label: '生成中' },
  { value: 'success', label: '已完成' },
  { value: 'partial', label: '部分成功' },
  { value: 'failed', label: '失败' },
  { value: 'canceled', label: '已取消' },
]



export function AiListingTaskHistory() {
  const addToast = useUIStore((s) => s.addToast)

  const [tasks, setTasks] = useState<AiListingTask[]>([])
  const [total, setTotal] = useState(0)
  const [page, setPage] = useState(1)
  const [pageSize, setPageSize] = useState(10)
  const [loading, setLoading] = useState(false)

  // 筛选：改下拉不立即查询，点「查询」才生效
  const [statusInput, setStatusInput] = useState('')
  const [statusFilter, setStatusFilter] = useState('')

  const [detail, setDetail] = useState<AiListingTaskDetail | null>(null)
  const [detailLoadingId, setDetailLoadingId] = useState<string | null>(null)

  const load = useCallback(async (targetPage: number, size: number, status: string) => {
    setLoading(true)
    try {
      const res = await getAiListingTasks(targetPage, size, status || undefined)
      if (!res.success) {
        addToast({ type: 'error', message: res.message || '加载任务历史失败' })
        return
      }
      setTasks(res.data.list)
      setTotal(res.data.total)
    } catch (error) {
      addToast({ type: 'error', message: getApiErrorMessage(error, '加载任务历史失败') })
    } finally {
      setLoading(false)
    }
  }, [addToast])

  useEffect(() => {
    void load(page, pageSize, statusFilter)
  }, [load, page, pageSize, statusFilter])

  const handleViewDetail = async (task: AiListingTask) => {
    if (detail?.task_id === task.task_id) {
      setDetail(null)
      return
    }
    setDetailLoadingId(task.task_id)
    try {
      const res = await getAiListingTask(task.task_id)
      if (!res.success || !res.data) {
        addToast({ type: 'error', message: res.message || '加载任务明细失败' })
        return
      }
      setDetail(res.data)
    } catch (error) {
      addToast({ type: 'error', message: getApiErrorMessage(error, '加载任务明细失败') })
    } finally {
      setDetailLoadingId(null)
    }
  }

  const failedItems = (detail?.items || []).filter(item => item.status === 'failed')

  return (
    <div className="space-y-3">
            <Form layout="vertical" className="items-end flex-wrap flex gap-4">
                <Form.Item
          label="任务状态" className="w-[144px] shrink-0">
          <Select
            className="w-36"
            value={statusInput}
            onChange={setStatusInput}
            options={STATUS_OPTIONS}
            placeholder="全部状态"
          />
        </Form.Item>
        <div className="flex items-center gap-2 ml-auto">
          <Button type="primary" size="sm"
            onClick={() => { setPage(1); setStatusFilter(statusInput) }}
            disabled={loading}
          >
            <Search className="w-3.5 h-3.5" />查询
          </Button>
          {statusFilter && (
            <Button type="default" size="sm"
              onClick={() => { setStatusInput(''); setStatusFilter(''); setPage(1) }}
              disabled={loading}
            >
              <X className="w-3.5 h-3.5" />重置
            </Button>
          )}
        </div>
            </Form>

      <div className="table-scroll max-h-72 border border-slate-200 dark:border-slate-700 rounded-lg">
        <table className="table-ios">
          <thead>
            <tr>
              <th>生成主题</th>
              <th>使用配置</th>
              <th>结果</th>
              <th>状态</th>
              <th>创建时间</th>
              <th>明细</th>
            </tr>
          </thead>
          <tbody>
            {(loading && tasks.length === 0) ? (
              <tr><td colSpan={6} className="text-center py-8 text-slate-400">
                <Loader2 className="w-4 h-4 animate-spin inline mr-2" />加载中...
              </td></tr>
            ) : tasks.length === 0 ? (
              <tr><td colSpan={6} className="text-center py-8 text-slate-400">
                {statusFilter ? '没有符合条件的任务' : '暂无任务记录'}
              </td></tr>
            ) : tasks.map(task => {
              const meta = AI_LISTING_TASK_STATUS_META[task.status] || AI_LISTING_TASK_STATUS_META.pending
              return (
                <tr key={task.task_id}>
                  <td className="max-w-[180px]">
                    <div className="truncate text-slate-900 dark:text-slate-100" title={task.keyword}>
                      {task.keyword}
                    </div>
                    {task.error_message && (
                      <div className="text-xs text-red-500 truncate" title={task.error_message}>
                        {task.error_message}
                      </div>
                    )}
                  </td>
                  <td className="text-slate-600 dark:text-slate-300">{task.config_name || '-'}</td>
                  <td className="text-slate-600 dark:text-slate-300">
                    成功 {task.success} / 失败 {task.failed} / 共 {task.total}
                  </td>
                  <td><span className={meta.className}>{meta.label}</span></td>
                  <td className="text-slate-500 dark:text-slate-400">{formatDateTime(task.created_at)}</td>
                  <td>
                    <div className="table-actions">
                      <Button type="ghost"
                        className="table-action-btn"
                        title={detail?.task_id === task.task_id ? '收起明细' : '查看明细'}
                        onClick={() => handleViewDetail(task)}
                        disabled={detailLoadingId === task.task_id}
                      >
                        {detailLoadingId === task.task_id
                          ? <Loader2 className="w-4 h-4 animate-spin text-blue-500" />
                          : <Eye className="w-4 h-4" />}
                      </Button>
                    </div>
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>

      {detail && (
        <div className="rounded-lg border border-slate-200 dark:border-slate-700 p-3 space-y-2">
          <div className="flex items-center justify-between">
            <span className="text-sm font-medium text-slate-900 dark:text-slate-100">
              任务明细：{detail.keyword}
            </span>
            <Button type="default" size="sm" onClick={() => setDetail(null)}>
              <X className="w-3.5 h-3.5" />收起
            </Button>
          </div>
          {failedItems.length === 0 ? (
            <div className="text-xs text-slate-500 dark:text-slate-400">
              这次任务没有失败的条目（共成功 {detail.success} 条）。
            </div>
          ) : (
            <div className="max-h-40 overflow-y-auto space-y-1">
              {failedItems.map(item => (
                <div key={item.seq} className="text-xs text-slate-500 dark:text-slate-400">
                  第 {item.seq} 条失败：{item.error_message || '未知原因'}
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {total > 0 && (
        <Pager
          page={page}
          pageSize={pageSize}
          total={total}
          loading={loading}
          onPageChange={setPage}
          onPageSizeChange={(nextPageSize) => {
            setPageSize(nextPageSize)
            setPage(1)
          }}
        />
      )}
    </div>
  )
}

export default AiListingTaskHistory



