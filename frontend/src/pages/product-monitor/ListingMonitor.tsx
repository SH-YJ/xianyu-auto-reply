﻿﻿﻿﻿/**
 * 上新监控页面
 *
 * 功能：
 * 1. 分页查看上新监控任务
 * 2. 新建、编辑、启停、批量删除监控任务
 */
import { useEffect, useState } from 'react'
import { Tag } from '@/components/common/display/Tag'
import { Button } from '@/components/common/form/Button'
import { Input } from '@/components/common/form/Input'
import { Form } from '@/components/common/form/Form'
import {
  Loader2,
  MessageSquare,
  PackageSearch,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  Search,
  Tags,
  Trash2,
  Users,
  ShoppingCart,
} from 'lucide-react'
import {
  batchDeleteListingMonitorTasks,
  getListingMonitorTasks,
  runListingMonitorTask,
  updateListingMonitorTaskStatus,
  MONITOR_TYPE_LABELS,
  type ListingMonitorTask,
} from '@/api/monitor/listingMonitor'
import { getListingMonitorCategories } from '@/api/monitor/listingMonitorCategory'
import { ConfirmModal } from '@/components/common/feedback/ConfirmModal'
import { DataTable, type DataTableColumn } from '@/components/common/display/DataTable'
import { Select } from '@/components/common/form/Select'
import { PageLoading } from '@/components/common/feedback/Loading'
import { useUIStore } from '@/store/uiStore'
import { getApiErrorMessage } from '@/utils/apiError'
import { ListingMonitorFormModal } from './ListingMonitorFormModal'
import { BatchAccountsModal, type BatchAccountField } from './BatchAccountsModal'
import { BatchCategoryModal } from './BatchCategoryModal'
import { BatchDmContentModal } from './BatchDmContentModal'

const formatPriceRange = (task: ListingMonitorTask): string => {
  const min = task.price_min
  const max = task.price_max
  if (min == null && max == null) return '不限'
  if (min != null && max != null) return `${min} ~ ${max}`
  if (min != null) return `≥ ${min}`
  return `≤ ${max}`
}

export function ListingMonitor() {
  const addToast = useUIStore((s) => s.addToast)

  const [loading, setLoading] = useState(true)
  const [tableLoading, setTableLoading] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [tasks, setTasks] = useState<ListingMonitorTask[]>([])
  const [keyword, setKeyword] = useState('')
  const [categoryId, setCategoryId] = useState<number | undefined>(undefined)
  const [page, setPage] = useState(1)
  const [pageSize, setPageSize] = useState(20)
  const [total, setTotal] = useState(0)
  const [selectedIds, setSelectedIds] = useState<Set<number>>(new Set())
  const [showFormModal, setShowFormModal] = useState(false)
  const [editingTask, setEditingTask] = useState<ListingMonitorTask | null>(null)
  const [batchDeleteConfirmOpen, setBatchDeleteConfirmOpen] = useState(false)
  const [batchAccountsField, setBatchAccountsField] = useState<BatchAccountField | null>(null)
  const [showBatchCategory, setShowBatchCategory] = useState(false)
  const [showBatchDmContent, setShowBatchDmContent] = useState(false)
  const [categoryMap, setCategoryMap] = useState<Record<number, string>>({})
  const [statusUpdatingId, setStatusUpdatingId] = useState<number | null>(null)
  const [runningId, setRunningId] = useState<number | null>(null)

  // 加载分类映射（用于列表展示分类名与筛选下拉；普通用户仅见自己的分类，管理员见全部）
  useEffect(() => {
    const loadCategories = async () => {
      try {
        const result = await getListingMonitorCategories()
        if (result.success && result.data) {
          const map: Record<number, string> = {}
          result.data.forEach((c) => {
            map[c.id] = c.name
          })
          setCategoryMap(map)
        }
      } catch {
        // 分类加载失败不阻塞任务列表展示
      }
    }
    void loadCategories()
  }, [])

  const loadTasks = async (nextPage = page, nextPageSize = pageSize) => {
    try {
      setTableLoading(true)
      const result = await getListingMonitorTasks(nextPage, nextPageSize, {
        keyword: keyword.trim() || undefined,
        categoryId,
      })
      if (!result.success || !result.data) {
        setTasks([])
        setTotal(0)
        addToast({ type: 'error', message: result.message || '加载监控任务失败' })
        return
      }
      const currentList = result.data.list || []
      setTasks(currentList)
      setTotal(result.data.total || 0)
      const currentIdSet = new Set(currentList.map((item) => item.id))
      setSelectedIds((prev) => new Set(Array.from(prev).filter((id) => currentIdSet.has(id))))
    } catch (error) {
      addToast({ type: 'error', message: getApiErrorMessage(error, '加载监控任务失败') })
    } finally {
      setLoading(false)
      setTableLoading(false)
    }
  }

  useEffect(() => {
    loadTasks(page, pageSize)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [page, pageSize])

  const handleSearch = async () => {
    if (page === 1) {
      await loadTasks(1, pageSize)
      return
    }
    setPage(1)
  }

  const handleReset = async () => {
    setKeyword('')
    setCategoryId(undefined)
    if (page === 1) {
      try {
        setTableLoading(true)
        const result = await getListingMonitorTasks(1, pageSize)
        if (!result.success || !result.data) {
          addToast({ type: 'error', message: result.message || '重置筛选失败' })
          return
        }
        const currentList = result.data.list || []
        setTasks(currentList)
        setTotal(result.data.total || 0)
        const currentIdSet = new Set(currentList.map((item) => item.id))
        setSelectedIds((prev) => new Set(Array.from(prev).filter((id) => currentIdSet.has(id))))
      } catch (error) {
        addToast({ type: 'error', message: getApiErrorMessage(error, '重置筛选失败') })
      } finally {
        setLoading(false)
        setTableLoading(false)
      }
      return
    }
    setPage(1)
  }

  const handleOpenCreate = () => {
    setEditingTask(null)
    setShowFormModal(true)
  }

  const handleOpenEdit = (task: ListingMonitorTask) => {
    setEditingTask(task)
    setShowFormModal(true)
  }

  const handleSaved = async () => {
    setShowFormModal(false)
    setEditingTask(null)
    await loadTasks(page, pageSize)
  }

  const handleToggleStatus = async (task: ListingMonitorTask) => {
    setStatusUpdatingId(task.id)
    try {
      const result = await updateListingMonitorTaskStatus(task.id, !task.is_enabled)
      if (!result.success) {
        addToast({ type: 'error', message: result.message || '更新状态失败' })
        return
      }
      addToast({ type: 'success', message: result.message || '状态更新成功' })
      await loadTasks(page, pageSize)
    } catch (error) {
      addToast({ type: 'error', message: getApiErrorMessage(error, '更新状态失败') })
    } finally {
      setStatusUpdatingId(null)
    }
  }

  const handleRunNow = async (task: ListingMonitorTask) => {
    setRunningId(task.id)
    try {
      const result = await runListingMonitorTask(task.id)
      if (result.success) {
        addToast({ type: 'success', message: result.message || '已发起采集' })
        void loadTasks(page, pageSize)
      } else {
        addToast({ type: 'error', message: result.message || '采集执行失败' })
      }
    } catch (error) {
      addToast({ type: 'error', message: getApiErrorMessage(error, '采集执行失败') })
    } finally {
      setRunningId(null)
    }
  }

  const handleBatchDelete = async () => {
    const taskIds = Array.from(selectedIds)
    if (taskIds.length === 0) {
      addToast({ type: 'warning', message: '请先勾选要删除的监控任务' })
      return
    }
    setDeleting(true)
    try {
      const result = await batchDeleteListingMonitorTasks(taskIds)
      if (!result.success) {
        addToast({ type: 'error', message: result.message || '批量删除监控任务失败' })
        return
      }
      const successCount = result.data?.success_count ?? 0
      addToast({ type: 'success', message: result.message || `成功删除 ${successCount} 条监控任务` })
      setBatchDeleteConfirmOpen(false)
      setSelectedIds(new Set())
      if (page > 1 && successCount > 0 && successCount >= tasks.length) {
        setPage((prev) => Math.max(1, prev - 1))
        return
      }
      await loadTasks(page, pageSize)
    } catch (error) {
      addToast({ type: 'error', message: getApiErrorMessage(error, '批量删除监控任务失败') })
    } finally {
      setDeleting(false)
    }
  }

  if (loading) {
    return <PageLoading />
  }

  const columns: DataTableColumn<ListingMonitorTask>[] = [
    {
      key: 'id',
      title: '任务ID',
      className: 'whitespace-nowrap text-slate-500 dark:text-slate-400',
      render: (item) => <>#{item.id}</>,
    },
    {
      key: 'monitor_type',
      title: '监控类型',
      className: 'whitespace-nowrap',
      render: (item) => (
        <Tag color="blue" >
          {MONITOR_TYPE_LABELS[item.monitor_type] || item.monitor_type}
        </Tag>
      ),
    },
    {
      key: 'category_id',
      title: '所属分类',
      className: 'whitespace-nowrap text-slate-600 dark:text-slate-300',
      render: (item) =>
        item.category_id != null ? (categoryMap[item.category_id] || `#${item.category_id}`) : '-',
    },
    {
      key: 'owner_username',
      title: '所属用户',
      className: 'whitespace-nowrap text-slate-600 dark:text-slate-300',
      render: (item) => item.owner_username || '-',
    },
    {
      key: 'keyword',
      title: '商品关键字',
      className: 'max-w-[220px] font-medium text-slate-800 dark:text-slate-100',
      render: (item) => (
        <span className="truncate block" title={item.keyword}>
          {item.keyword}
        </span>
      ),
    },
    {
      key: 'price_range',
      title: '价格区间',
      className: 'whitespace-nowrap',
      render: (item) => formatPriceRange(item),
    },
    {
      key: 'publish_days',
      title: '监控天数',
      className: 'whitespace-nowrap',
      render: (item) =>
        item.monitor_type === 'price_drop' ? '-' : (item.publish_days ? `${item.publish_days}天内` : '最新'),
    },
    {
      key: 'interval_minutes',
      title: '间隔(分钟)',
      render: (item) => item.interval_minutes,
    },
    {
      key: 'collect_pages',
      title: '采集页数',
      render: (item) => item.collect_pages,
    },
    {
      key: 'dm_batch_size',
      title: '私信条数',
      render: (item) => item.dm_batch_size ?? 5,
    },
    {
      key: 'order_batch_size',
      title: '下单条数',
      render: (item) => item.order_batch_size ?? 5,
    },
    {
      key: 'dm_sent_count',
      title: '已私信数',
      className: 'text-green-600 dark:text-green-400',
      render: (item) => item.dm_sent_count ?? 0,
    },
    {
      key: 'ordered_count',
      title: '已下单数',
      className: 'text-blue-600 dark:text-blue-400',
      render: (item) => item.ordered_count ?? 0,
    },
    {
      key: 'duplicate_count',
      title: '重复跳过',
      className: 'text-purple-600 dark:text-purple-400',
      render: (item) => item.duplicate_count ?? 0,
    },
    {
      key: 'direct_order',
      title: '直接下单',
      className: 'whitespace-nowrap',
      render: (item) =>
        item.direct_order ? (
          <Tag color="green" >开启</Tag>
        ) : (
          <Tag color="slate" >关闭</Tag>
        ),
    },
    {
      key: 'account_ids',
      title: '关联账号',
      className: 'whitespace-nowrap',
      render: (item) =>
        item.account_ids && item.account_ids.length > 0 ? `${item.account_ids.length} 个账号` : '不限',
    },
    {
      key: 'is_enabled',
      title: '状态',
      className: 'whitespace-nowrap',
      render: (item) =>
        item.is_enabled ? (
          <Tag color="green" >启用中</Tag>
        ) : (
          <Tag color="slate" >已停用</Tag>
        ),
    },
    {
      key: 'updated_at',
      title: '更新时间',
      className: 'whitespace-nowrap text-slate-500 dark:text-slate-400',
      render: (item) => (item.updated_at ? new Date(item.updated_at).toLocaleString('zh-CN') : '-'),
    },
    {
      key: 'actions',
      title: '操作',
      className: 'whitespace-nowrap',
      render: (item) => (
        <div className="flex items-center gap-1">
          <Button type="ghost"
            onClick={() => handleOpenEdit(item)}
            className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg hover:bg-blue-50 dark:hover:bg-blue-900/20 text-blue-600 dark:text-blue-400 transition-colors"
          >
            <Pencil className="w-4 h-4" />编辑
          </Button>
          <Button type="ghost"
            onClick={() => void handleRunNow(item)}
            disabled={runningId === item.id || !item.is_enabled}
            title={item.is_enabled ? '立即执行一次采集' : '请先启用任务'}
            className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg hover:bg-green-50 dark:hover:bg-green-900/20 text-green-600 dark:text-green-400 transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
          >
            {runningId === item.id ? <Loader2 className="w-4 h-4 animate-spin" /> : <Play className="w-4 h-4" />}
            立即采集
          </Button>
          <Button type="ghost"
            onClick={() => void handleToggleStatus(item)}
            disabled={statusUpdatingId === item.id}
            className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-700 text-slate-600 dark:text-slate-300 transition-colors disabled:opacity-50"
          >
            {statusUpdatingId === item.id && <Loader2 className="w-4 h-4 animate-spin" />}
            {item.is_enabled ? '停用' : '启用'}
          </Button>
        </div>
      ),
    },
  ]

  return (
    // 页面整体锁定在可视区域内，列表卡片自适应收缩，避免整页上下滚动
    <div className="flex h-[calc(100vh-144px)] min-h-0 flex-col gap-4 overflow-hidden">
      <div className="flex-shrink-0 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
        <div>
          <h1 className="page-title">商品监控</h1>
          <p className="page-description">按关键字与价格区间监控闲鱼商品上新或降价，可设置任务间隔并关联指定账号。</p>
        </div>
        <div className="flex gap-3 flex-wrap">
          {selectedIds.size > 0 && (
            <>
              <Button type="default" onClick={() => setBatchAccountsField('account_ids')} disabled={tableLoading || deleting}>
                <Users className="w-4 h-4" />
                批量改采集账号 ({selectedIds.size})
              </Button>
              <Button type="default" onClick={() => setBatchAccountsField('order_account_ids')} disabled={tableLoading || deleting}>
                <ShoppingCart className="w-4 h-4" />
                批量改下单账号 ({selectedIds.size})
              </Button>
              <Button type="default" onClick={() => setShowBatchCategory(true)} disabled={tableLoading || deleting}>
                <Tags className="w-4 h-4" />
                批量改分类 ({selectedIds.size})
              </Button>
              <Button type="default" onClick={() => setShowBatchDmContent(true)} disabled={tableLoading || deleting}>
                <MessageSquare className="w-4 h-4" />
                批量改私信 ({selectedIds.size})
              </Button>
              <Button type="danger" onClick={() => setBatchDeleteConfirmOpen(true)} disabled={tableLoading || deleting}>
                <Trash2 className="w-4 h-4" />
                删除选中 ({selectedIds.size})
              </Button>
            </>
          )}
          <Button type="primary" onClick={handleOpenCreate}>
            <Plus className="w-4 h-4" />
            新建监控任务
          </Button>
          <Button type="default" onClick={() => loadTasks(page, pageSize)} disabled={tableLoading || deleting}>
            {tableLoading ? <Loader2 className="w-4 h-4 animate-spin" /> : <RefreshCw className="w-4 h-4" />}
            刷新
          </Button>
        </div>
      </div>

      <div className="vben-card flex-shrink-0">
        <div className="vben-card-body">
          <div className="grid grid-cols-1 md:grid-cols-[1fr_220px_auto] gap-3">
                        <Form.Item
              label="商品关键字"
            >
              <Input
                placeholder="输入商品关键字"
                value={keyword}
                onChange={(e) => setKeyword(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    void handleSearch()
                  }
                }}
              />
            </Form.Item>
                        <Form.Item
              label="分类" className="w-full">
              <Select
                value={categoryId === undefined ? '' : String(categoryId)}
                onChange={(value) => setCategoryId(value === '' ? undefined : Number(value))}
                options={[
                  ...Object.entries(categoryMap).map(([id, name]) => ({ value: id, label: name, key: id })),
                ]}
                placeholder="全部分类"
              />
            </Form.Item>
            <div className="flex items-end gap-2">
              <Button type="primary" className="flex-1" onClick={() => void handleSearch()}>
                <Search className="w-4 h-4" />查询
              </Button>
              <Button type="default" onClick={() => void handleReset()}>
                重置
              </Button>
            </div>
          </div>
        </div>
      </div>

      <div className="vben-card flex min-h-0 flex-1 flex-col">
        <div className="vben-card-header flex items-center justify-between">
          <h2 className="vben-card-title">
            <PackageSearch className="w-4 h-4" />
            监控任务列表
          </h2>
          <Tag color="blue" >共 {total} 条</Tag>
        </div>

        <DataTable
          columns={columns}
          dataSource={tasks}
          rowKey="id"
          loading={tableLoading}
          empty={{ icon: PackageSearch, text: '暂无监控任务，点击右上角新建' }}
          scrollX={900}
          rowSelection={{
            selectedKeys: Array.from(selectedIds),
            onChange: (keys) => setSelectedIds(new Set(keys as number[])),
          }}
          pagination={{
            page,
            pageSize,
            total,
            onPageChange: setPage,
            onPageSizeChange: (nextPageSize) => {
              setPageSize(nextPageSize)
              setPage(1)
            },
          }}
        />
      </div>

      {showFormModal && (
        <ListingMonitorFormModal
          initial={editingTask}
          onClose={() => {
            setShowFormModal(false)
            setEditingTask(null)
          }}
          onSaved={handleSaved}
        />
      )}

      {batchAccountsField && (
        <BatchAccountsModal
          field={batchAccountsField}
          taskIds={Array.from(selectedIds)}
          onClose={() => setBatchAccountsField(null)}
          onSaved={async () => {
            setBatchAccountsField(null)
            await loadTasks(page, pageSize)
          }}
        />
      )}

      {showBatchCategory && (
        <BatchCategoryModal
          taskIds={Array.from(selectedIds)}
          onClose={() => setShowBatchCategory(false)}
          onSaved={async () => {
            setShowBatchCategory(false)
            await loadTasks(page, pageSize)
          }}
        />
      )}

      {showBatchDmContent && (
        <BatchDmContentModal
          taskIds={Array.from(selectedIds)}
          onClose={() => setShowBatchDmContent(false)}
          onSaved={async () => {
            setShowBatchDmContent(false)
            await loadTasks(page, pageSize)
          }}
        />
      )}

      <ConfirmModal
        isOpen={batchDeleteConfirmOpen}
        title="批量删除确认"
        message={`确定要删除选中的 ${selectedIds.size} 条监控任务吗？删除后将不再执行监控。`}
        confirmText="删除"
        cancelText="取消"
        type="danger"
        loading={deleting}
        onConfirm={() => void handleBatchDelete()}
        onCancel={() => {
          if (!deleting) {
            setBatchDeleteConfirmOpen(false)
          }
        }}
      />
    </div>
  )
}

export default ListingMonitor
