import { Modal } from '@/components/common/feedback/Modal'
import { Tag } from '@/components/common/display/Tag'
import { Button } from '@/components/common/form/Button'
import { Input } from '@/components/common/form/Input'
import { Form } from '@/components/common/form/Form'
/**
 * 商品监控 - 监控分类 页面
 *
 * 功能：
 * 1. 查看监控分类列表（普通用户仅见自己的分类，管理员可见全部）
 * 2. 新建、修改分类（名称全局唯一）
 * 3. 删除分类（软删除；有关联任务/兜底配置时禁止删除）
 */
import { useEffect, useState } from 'react'
import { Loader2, Pencil, Plus, RefreshCw, Tags, Trash2 } from 'lucide-react'
import {
  createListingMonitorCategory,
  deleteListingMonitorCategory,
  getListingMonitorCategories,
  updateListingMonitorCategory,
  type ListingMonitorCategory,
} from '@/api/monitor/listingMonitorCategory'
import { ConfirmModal } from '@/components/common/feedback/ConfirmModal'
import FieldHint from '@/components/common/form/FieldHint'
import { DataTable, type DataTableColumn } from '@/components/common/display/DataTable'
import { PageLoading, Loading } from '@/components/common/feedback/Loading'
import { useUIStore } from '@/store/uiStore'
import { getApiErrorMessage } from '@/utils/apiError'

export function MonitorCategory() {
  const addToast = useUIStore((s) => s.addToast)

  const [loading, setLoading] = useState(true)
  const [tableLoading, setTableLoading] = useState(false)
  const [categories, setCategories] = useState<ListingMonitorCategory[]>([])

  const [showFormModal, setShowFormModal] = useState(false)
  const [editing, setEditing] = useState<ListingMonitorCategory | null>(null)
  const [name, setName] = useState('')
  const [saving, setSaving] = useState(false)

  const [deleteTarget, setDeleteTarget] = useState<ListingMonitorCategory | null>(null)
  const [deleting, setDeleting] = useState(false)

  const loadCategories = async () => {
    try {
      setTableLoading(true)
      const result = await getListingMonitorCategories()
      if (!result.success || !result.data) {
        setCategories([])
        addToast({ type: 'error', message: result.message || '加载分类列表失败' })
        return
      }
      setCategories(result.data)
    } catch (error) {
      addToast({ type: 'error', message: getApiErrorMessage(error, '加载分类列表失败') })
    } finally {
      setLoading(false)
      setTableLoading(false)
    }
  }

  useEffect(() => {
    void loadCategories()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const handleOpenCreate = () => {
    setEditing(null)
    setName('')
    setShowFormModal(true)
  }

  const handleOpenEdit = (category: ListingMonitorCategory) => {
    setEditing(category)
    setName(category.name)
    setShowFormModal(true)
  }

  const handleSubmit = async () => {
    const trimmed = name.trim()
    if (!trimmed) {
      addToast({ type: 'warning', message: '请填写分类名称' })
      return
    }
    setSaving(true)
    try {
      const result = editing
        ? await updateListingMonitorCategory(editing.id, trimmed)
        : await createListingMonitorCategory(trimmed)
      if (!result.success) {
        addToast({ type: 'error', message: result.message || (editing ? '修改分类失败' : '新建分类失败') })
        return
      }
      addToast({ type: 'success', message: result.message || (editing ? '修改成功' : '创建成功') })
      setShowFormModal(false)
      setEditing(null)
      setName('')
      await loadCategories()
    } catch (error) {
      addToast({ type: 'error', message: getApiErrorMessage(error, editing ? '修改分类失败' : '新建分类失败') })
    } finally {
      setSaving(false)
    }
  }

  const handleDelete = async () => {
    if (!deleteTarget) return
    setDeleting(true)
    try {
      const result = await deleteListingMonitorCategory(deleteTarget.id)
      if (!result.success) {
        addToast({ type: 'error', message: result.message || '删除分类失败' })
        return
      }
      addToast({ type: 'success', message: result.message || '删除成功' })
      setDeleteTarget(null)
      await loadCategories()
    } catch (error) {
      addToast({ type: 'error', message: getApiErrorMessage(error, '删除分类失败') })
    } finally {
      setDeleting(false)
    }
  }

  if (loading) {
    return <PageLoading />
  }

  const columns: DataTableColumn<ListingMonitorCategory>[] = [
    {
      key: 'id',
      title: '分类ID',
      className: 'whitespace-nowrap text-slate-500 dark:text-slate-400',
      render: (item) => <>#{item.id}</>,
    },
    {
      key: 'name',
      title: '分类名称',
      className: 'font-medium text-slate-800 dark:text-slate-100',
      render: (item) => item.name,
    },
    {
      key: 'created_at',
      title: '创建时间',
      className: 'whitespace-nowrap text-slate-500 dark:text-slate-400',
      render: (item) => (item.created_at ? new Date(item.created_at).toLocaleString('zh-CN') : '-'),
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
            onClick={() => setDeleteTarget(item)}
            className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg hover:bg-red-50 dark:hover:bg-red-900/20 text-red-600 dark:text-red-400 transition-colors"
          >
            <Trash2 className="w-4 h-4" />删除
          </Button>
        </div>
      ),
    },
  ]

  return (
    // 页面整体锁定在可视区域内，列表卡片自适应收缩，避免整页上下滚动
    <div className="flex h-[calc(100vh-144px)] min-h-0 flex-col gap-4 overflow-hidden">
      {saving && <Loading fullScreen text={editing ? '正在保存分类...' : '正在创建分类...'} />}

      <div className="flex-shrink-0 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
        <div>
          <h1 className="page-title">监控分类</h1>
          <p className="page-description">
            管理商品监控分类（个人仅见自己的分类，名称全局唯一）。新建监控任务、配置下单/采集兜底账号时按分类归类。
          </p>
        </div>
        <div className="flex gap-3 flex-wrap">
          <Button type="primary" onClick={handleOpenCreate}>
            <Plus className="w-4 h-4" />
            新建分类
          </Button>
          <Button type="default" onClick={() => void loadCategories()} disabled={tableLoading}>
            {tableLoading ? <Loader2 className="w-4 h-4 animate-spin" /> : <RefreshCw className="w-4 h-4" />}
            刷新
          </Button>
        </div>
      </div>

      <div className="vben-card flex min-h-0 flex-1 flex-col">
        <div className="vben-card-header flex items-center justify-between">
          <h2 className="vben-card-title">
            <Tags className="w-4 h-4" />
            分类列表
          </h2>
          <Tag color="blue" >共 {categories.length} 个</Tag>
        </div>

        <DataTable
          columns={columns}
          dataSource={categories}
          rowKey="id"
          loading={tableLoading}
          empty={{ icon: Tags, text: '暂无分类，点击右上角新建' }}
          scrollX={600}
        />
      </div>

      {showFormModal && (
                <Modal
          open
          title={<>{editing ? '编辑分类' : '新建分类'}</>}
          onCancel={() => setShowFormModal(false)}
          className="max-w-md"
          footer={
            <>
              <Button type="default" onClick={() => setShowFormModal(false)} disabled={saving}>取消</Button>
              <Button type="primary" onClick={() => void handleSubmit()} disabled={saving}>
                {saving && <Loader2 className="w-4 h-4 animate-spin" />}
                {editing ? '保存修改' : '确认新建'}
              </Button>
            </>
          }
        >
                    <Form.Item
            label={<>分类名称</>}
            required
          >
            <Input
              placeholder="如：数码产品"
              value={name}
              maxLength={100}
              autoFocus
              onChange={(e) => setName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') void handleSubmit()
              }}
            />
            <FieldHint>名称全局唯一；ID 自动生成。</FieldHint>
          </Form.Item>
        </Modal>
      )}

      <ConfirmModal
        isOpen={Boolean(deleteTarget)}
        title="删除分类确认"
        message={`确定要删除分类「${deleteTarget?.name ?? ''}」吗？若该分类下仍有监控任务或兜底账号配置将无法删除。`}
        confirmText="删除"
        cancelText="取消"
        type="danger"
        loading={deleting}
        onConfirm={() => void handleDelete()}
        onCancel={() => {
          if (!deleting) setDeleteTarget(null)
        }}
      />
    </div>
  )
}

export default MonitorCategory
