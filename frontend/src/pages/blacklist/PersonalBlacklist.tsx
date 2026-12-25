/**
 * 个人黑名单Tab页
 */
import { useState, useEffect, useCallback, useRef, type MutableRefObject } from 'react'
import { Tag } from '@/components/common/display/Tag'
import { Plus, Trash2, ToggleLeft, ToggleRight, Download, Upload } from 'lucide-react'
import { getPersonalBlacklist, deletePersonalBlacklist, batchDeletePersonalBlacklist, togglePersonalBlacklist, exportPersonalBlacklist, importPersonalBlacklist, type PersonalBlacklistItem } from '@/api/chat/blacklist'
import { useUIStore } from '@/store/uiStore'
import { useAuthStore } from '@/store/authStore'
import { PageLoading } from '@/components/common/feedback/Loading'
import { ConfirmModal } from '@/components/common/feedback/ConfirmModal'
import { DataTable, type DataTableColumn } from '@/components/common/display/DataTable'
import { Form } from '@/components/common/form/Form'
import { Input } from '@/components/common/form/Input'
import { Button } from '@/components/common/form/Button'
import { getApiErrorMessage } from '@/utils/request'
import { PersonalBlacklistFormModal } from './PersonalBlacklistFormModal'

interface Props {
  onRefreshRef: MutableRefObject<() => void>
}

export function PersonalBlacklist({ onRefreshRef }: Props) {
  const addToast = useUIStore((s) => s.addToast)
  const _hasHydrated = useAuthStore((s) => s._hasHydrated)
  const isAuthenticated = useAuthStore((s) => s.isAuthenticated)
  const token = useAuthStore((s) => s.token)
  const [loading, setLoading] = useState(true)
  const [items, setItems] = useState<PersonalBlacklistItem[]>([])
  const [total, setTotal] = useState(0)
  const [page, setPage] = useState(1)
  const [pageSize, setPageSize] = useState(20)

  // 筛选输入
  const [filterBuyerId, setFilterBuyerId] = useState('')
  const [filterBuyerNick, setFilterBuyerNick] = useState('')

  // 已提交的筛选条件（点击搜索后才更新）
  const [appliedBuyerId, setAppliedBuyerId] = useState('')
  const [appliedBuyerNick, setAppliedBuyerNick] = useState('')

  // 新建弹窗
  const [showCreateModal, setShowCreateModal] = useState(false)

  // 勾选状态
  const [selectedIds, setSelectedIds] = useState<Set<number>>(new Set())

  // 删除确认
  const [deleteConfirm, setDeleteConfirm] = useState<{ open: boolean; item: PersonalBlacklistItem | null }>({ open: false, item: null })
  const [batchDeleteConfirm, setBatchDeleteConfirm] = useState(false)

  // 导入文件输入
  const fileInputRef = useRef<HTMLInputElement>(null)


  const loadData = useCallback(async () => {
    if (!_hasHydrated || !isAuthenticated || !token) return
    setLoading(true)
    try {
      const res = await getPersonalBlacklist({
        buyer_id: appliedBuyerId || undefined,
        buyer_nick: appliedBuyerNick || undefined,
        page,
        page_size: pageSize,
      })
      if (res.success) {
        setItems(res.data)
        setTotal(res.total)
        setSelectedIds(new Set())
      }
    } catch (error) {
      addToast({ type: 'error', message: getApiErrorMessage(error, '加载黑名单失败') })
    } finally {
      setLoading(false)
    }
  }, [_hasHydrated, isAuthenticated, token, appliedBuyerId, appliedBuyerNick, page, pageSize, addToast])

  useEffect(() => {
    loadData()
  }, [loadData])

  // 暴露刷新方法
  useEffect(() => {
    onRefreshRef.current = loadData
  }, [onRefreshRef, loadData])

  const handleSearch = () => {
    setAppliedBuyerId(filterBuyerId)
    setAppliedBuyerNick(filterBuyerNick)
    setPage(1)
  }

  const handleDelete = async () => {
    if (!deleteConfirm.item) return
    try {
      const res = await deletePersonalBlacklist(deleteConfirm.item.id)
      if (res.success) {
        addToast({ type: 'success', message: '删除成功' })
        loadData()
      }
    } catch (error) {
      addToast({ type: 'error', message: getApiErrorMessage(error, '删除失败') })
    } finally {
      setDeleteConfirm({ open: false, item: null })
    }
  }

  const handleBatchDelete = async () => {
    const ids = Array.from(selectedIds)
    try {
      const res = await batchDeletePersonalBlacklist(ids)
      if (res.success) {
        addToast({ type: 'success', message: res.message || `成功删除 ${ids.length} 条` })
        setSelectedIds(new Set())
        loadData()
      }
    } catch (error) {
      addToast({ type: 'error', message: getApiErrorMessage(error, '批量删除失败') })
    } finally {
      setBatchDeleteConfirm(false)
    }
  }

  const handleToggle = async (item: PersonalBlacklistItem) => {
    try {
      const res = await togglePersonalBlacklist(item.id, !item.is_enabled)
      if (res.success) {
        addToast({ type: 'success', message: item.is_enabled ? '已禁用' : '已启用' })
        loadData()
      }
    } catch (error) {
      addToast({ type: 'error', message: getApiErrorMessage(error, '操作失败') })
    }
  }

  const handleCreateSuccess = () => {
    setShowCreateModal(false)
    loadData()
  }

  const handleExport = async () => {
    try {
      const blob = await exportPersonalBlacklist()
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url
      a.download = `个人黑名单_${new Date().toLocaleDateString()}.xlsx`
      document.body.appendChild(a)
      a.click()
      document.body.removeChild(a)
      URL.revokeObjectURL(url)
      addToast({ type: 'success', message: '导出成功' })
    } catch (error) {
      addToast({ type: 'error', message: getApiErrorMessage(error, '导出失败') })
    }
  }

  const handleImport = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0]
    if (!file) return
    try {
      const res = await importPersonalBlacklist(file)
      if (res.success) {
        addToast({ type: 'success', message: res.message || '导入成功' })
        loadData()
      }
    } catch (error) {
      addToast({ type: 'error', message: getApiErrorMessage(error, '导入失败') })
    } finally {
      // 清空文件输入，允许重复选择同一文件
      if (fileInputRef.current) fileInputRef.current.value = ''
    }
  }

  if (loading && items.length === 0) {
    return <PageLoading />
  }

  const columns: DataTableColumn<PersonalBlacklistItem>[] = [
    {
      key: 'id',
      title: 'ID',
      headerClassName: 'px-3 py-2 font-medium text-slate-600 dark:text-slate-300',
      className: 'px-3 py-2 text-slate-700 dark:text-slate-300',
      render: (item) => item.id,
    },
    {
      key: 'owner_id',
      title: '用户ID',
      headerClassName: 'px-3 py-2 font-medium text-slate-600 dark:text-slate-300',
      className: 'px-3 py-2 text-slate-700 dark:text-slate-300',
      render: (item) => item.owner_id,
    },
    {
      key: 'account_id',
      title: '账号ID',
      headerClassName: 'px-3 py-2 font-medium text-slate-600 dark:text-slate-300',
      className: 'px-3 py-2 text-slate-700 dark:text-slate-300',
      render: (item) => item.account_id || '-',
    },
    {
      key: 'buyer_id',
      title: '买家ID',
      headerClassName: 'px-3 py-2 font-medium text-slate-600 dark:text-slate-300',
      className: 'px-3 py-2 text-slate-700 dark:text-slate-300',
      render: (item) => item.buyer_id,
    },
    {
      key: 'buyer_nick',
      title: '买家昵称',
      headerClassName: 'px-3 py-2 font-medium text-slate-600 dark:text-slate-300',
      className: 'px-3 py-2 text-slate-700 dark:text-slate-300',
      render: (item) => item.buyer_nick || '-',
    },
    {
      key: 'item_id',
      title: '商品ID',
      headerClassName: 'px-3 py-2 font-medium text-slate-600 dark:text-slate-300',
      className: 'px-3 py-2 text-slate-700 dark:text-slate-300',
      render: (item) => item.item_id || '-',
    },
    {
      key: 'reason',
      title: '拉黑原因',
      headerClassName: 'px-3 py-2 font-medium text-slate-600 dark:text-slate-300',
      className: 'px-3 py-2 text-slate-700 dark:text-slate-300 max-w-[200px] truncate',
      render: (item) => <span title={item.reason || ''}>{item.reason || '-'}</span>,
    },
    {
      key: 'created_at',
      title: '创建时间',
      headerClassName: 'px-3 py-2 font-medium text-slate-600 dark:text-slate-300',
      className: 'px-3 py-2 text-slate-500 dark:text-slate-400 text-xs whitespace-nowrap',
      render: (item) => (item.created_at ? new Date(item.created_at).toLocaleString() : '-'),
    },
    {
      key: 'updated_at',
      title: '更新时间',
      headerClassName: 'px-3 py-2 font-medium text-slate-600 dark:text-slate-300',
      className: 'px-3 py-2 text-slate-500 dark:text-slate-400 text-xs whitespace-nowrap',
      render: (item) => (item.updated_at ? new Date(item.updated_at).toLocaleString() : '-'),
    },
    {
      key: 'is_enabled',
      title: '状态',
      headerClassName: 'px-3 py-2 font-medium text-slate-600 dark:text-slate-300',
      className: 'px-3 py-2',
      render: (item) => (
        <Tag color={item.is_enabled
            ? 'bg-green-100 text-green-700 dark:bg-green-900/30 dark:text-green-400'
            : 'bg-slate-100 text-slate-500 dark:bg-slate-700 dark:text-slate-400'} >
          {item.is_enabled ? '启用' : '禁用'}
        </Tag>
      ),
    },
    {
      key: 'actions',
      title: '操作',
      headerClassName: 'px-3 py-2 font-medium text-slate-600 dark:text-slate-300',
      className: 'px-3 py-2',
      render: (item) => (
        <div className="flex items-center gap-2">
          <Button type="ghost"
            onClick={() => handleToggle(item)}
            className={`!p-1 rounded transition-colors ${
              item.is_enabled
                ? 'text-orange-500 hover:bg-orange-50 dark:hover:bg-orange-900/20'
                : 'text-green-500 hover:bg-green-50 dark:hover:bg-green-900/20'
            }`}
            title={item.is_enabled ? '禁用' : '启用'}
          >
            {item.is_enabled ? <ToggleRight className="w-4 h-4" /> : <ToggleLeft className="w-4 h-4" />}
          </Button>
          <Button type="ghost"
            onClick={() => setDeleteConfirm({ open: true, item })}
            className="!p-1 text-red-500 hover:bg-red-50 dark:hover:bg-red-900/20 rounded transition-colors"
            title="删除"
          >
            <Trash2 className="w-4 h-4" />
          </Button>
        </div>
      ),
    },
  ]

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-4">
      {/* 筛选栏 */}
      <Form layout="vertical" className="flex flex-wrap items-center gap-3 flex-shrink-0">
        <Form.Item>
          <Input
            className="w-44"
            placeholder="买家ID"
            value={filterBuyerId}
            onChange={(e) => setFilterBuyerId(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter') handleSearch() }}
          />
        </Form.Item>
        <Form.Item>
          <Input
            className="w-44"
            placeholder="买家昵称"
            value={filterBuyerNick}
            onChange={(e) => setFilterBuyerNick(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter') handleSearch() }}
          />
        </Form.Item>
        <Button type="primary" size="sm" htmlType="button" onClick={handleSearch}>搜索</Button>
        {selectedIds.size > 0 && (
          <Button
            type="danger"
            size="sm"
            icon={<Trash2 className="w-4 h-4" />}
            onClick={() => setBatchDeleteConfirm(true)}
          >
            删除选中({selectedIds.size})
          </Button>
        )}
        <div className="ml-auto flex items-center gap-2">
          <Button size="sm" icon={<Download className="w-4 h-4" />} onClick={handleExport}>导出</Button>
          <Button size="sm" icon={<Upload className="w-4 h-4" />} onClick={() => fileInputRef.current?.click()}>导入</Button>
          <input
            ref={fileInputRef}
            type="file"
            accept=".xlsx,.xls"
            onChange={handleImport}
            className="hidden"
          />
          <Button type="success" size="sm" icon={<Plus className="w-4 h-4" />} onClick={() => setShowCreateModal(true)}>新建</Button>
        </div>
      </Form>

      {/* 表格 */}
      <DataTable
        className="bg-white dark:bg-slate-800 rounded-lg border border-slate-200 dark:border-slate-700"
        columns={columns}
        dataSource={items}
        rowKey="id"
        loading={loading}
        empty={{ text: '暂无数据' }}
        rowClassName={(item) =>
          `hover:bg-slate-50 dark:hover:bg-slate-700/30 ${
            selectedIds.has(item.id) ? 'bg-blue-50 dark:bg-blue-900/10' : ''
          }`
        }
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

      {/* 新建弹窗 */}
      {showCreateModal && (
        <PersonalBlacklistFormModal
          onClose={() => setShowCreateModal(false)}
          onSuccess={handleCreateSuccess}
        />
      )}

      {/* 单条删除确认 */}
      <ConfirmModal
        isOpen={deleteConfirm.open}
        title="确认删除"
        message={`确定要删除买家 ${deleteConfirm.item?.buyer_id || ''} 的黑名单记录吗？`}
        onConfirm={handleDelete}
        onCancel={() => setDeleteConfirm({ open: false, item: null })}
      />

      {/* 批量删除确认 */}
      <ConfirmModal
        isOpen={batchDeleteConfirm}
        title="批量删除确认"
        message={`确定要删除选中的 ${selectedIds.size} 条黑名单记录吗？删除后无法恢复。`}
        type="danger"
        onConfirm={handleBatchDelete}
        onCancel={() => setBatchDeleteConfirm(false)}
      />
    </div>
  )
}
