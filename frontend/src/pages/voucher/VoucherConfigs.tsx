/**
 * 团购券配置管理页面
 *
 * 功能：团购券配置 CRUD + 分页 + 关键词过滤。
 * 每个配置维护独立的适用门店 / 套餐 / 使用规则，可被多个商品复用（在商品 AI 设置中绑定）。
 * 菜单入口：侧边栏「团购券配置」（key: voucher-configs）。
 */
import { useEffect, useState } from 'react'
import { Button } from '@/components/common/form/Button'
import { Input } from '@/components/common/form/Input'
import { Form } from '@/components/common/form/Form'
import { Modal } from '@/components/common/feedback/Modal'
import { ConfirmModal } from '@/components/common/feedback/ConfirmModal'
import { DataTable, type DataTableColumn } from '@/components/common/display/DataTable'
import { Tag } from '@/components/common/display/Tag'
import {
  SlidersHorizontal,
  Plus,
  Search,
  Loader2,
  Pencil,
  Trash2,
  Settings2,
} from 'lucide-react'
import {
  createVoucherConfig,
  deleteVoucherConfig,
  getVoucherConfigs,
  updateVoucherConfig,
  type VoucherConfig,
  type VoucherConfigPayload,
} from '@/api/voucher/voucher'
import { VoucherConfigModal } from './VoucherConfigModal'
import { useUIStore } from '@/store/uiStore'
import { formatDateTime } from '@/utils/date'

interface ConfigFilter {
  keyword: string
}

const EMPTY_FILTER: ConfigFilter = { keyword: '' }

interface ConfigEditor {
  editingId: number | null
  name: string
  description: string
}

const EMPTY_EDITOR: ConfigEditor = {
  editingId: null,
  name: '',
  description: '',
}

export function VoucherConfigs() {
  const addToast = useUIStore((s) => s.addToast)
  const [configs, setConfigs] = useState<VoucherConfig[]>([])
  const [total, setTotal] = useState(0)
  const [page, setPage] = useState(1)
  const [pageSize, setPageSize] = useState(20)
  const [loading, setLoading] = useState(true)
  const [filter, setFilter] = useState<ConfigFilter>({ ...EMPTY_FILTER })

  const [editor, setEditor] = useState<ConfigEditor | null>(null)
  const [saving, setSaving] = useState(false)
  const [deleteTarget, setDeleteTarget] = useState<VoucherConfig | null>(null)
  const [deleting, setDeleting] = useState(false)
  const [contentTarget, setContentTarget] = useState<VoucherConfig | null>(null)

  // 计算删除后加载页码：当前页只剩这一条时回退一页（与 VoucherStores 一致）
  const pageAfterRemove = () => {
    const remaining = total - 1
    if (remaining > 0 && page > 1 && (page - 1) * pageSize >= remaining) {
      return page - 1
    }
    return page
  }

  const loadConfigs = async (targetPage = page, targetPageSize = pageSize, filterOverride?: ConfigFilter) => {
    setLoading(true)
    try {
      const f = filterOverride ?? filter
      const result = await getVoucherConfigs({
        page: targetPage,
        page_size: targetPageSize,
        keyword: f.keyword,
      })
      if (!result.success) {
        addToast({ type: 'error', message: result.message || '加载配置列表失败' })
        return
      }
      setConfigs(result.data?.list ?? [])
      setTotal(result.data?.total ?? 0)
      setPage(result.data?.page ?? targetPage)
      setPageSize(result.data?.page_size ?? targetPageSize)
    } catch (error) {
      addToast({ type: 'error', message: (error as Error).message || '加载配置列表失败' })
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    loadConfigs(1, pageSize, { ...EMPTY_FILTER })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const handleSearch = () => {
    loadConfigs(1, pageSize)
  }

  const handleResetFilters = () => {
    const next = { ...EMPTY_FILTER }
    setFilter(next)
    loadConfigs(1, pageSize, next)
  }

  const handleSaveEditor = async () => {
    if (!editor) return
    const name = editor.name.trim()
    const description = editor.description.trim()
    if (!name) {
      addToast({ type: 'warning', message: '配置名称不能为空' })
      return
    }
    if (name.length > 100) {
      addToast({ type: 'warning', message: '配置名称不能超过 100 个字符' })
      return
    }
    if (description.length > 500) {
      addToast({ type: 'warning', message: '说明不能超过 500 个字符' })
      return
    }
    const payload: VoucherConfigPayload = {
      name,
      description: description || null,
    }
    setSaving(true)
    try {
      if (editor.editingId !== null) {
        const result = await updateVoucherConfig(editor.editingId, payload)
        if (!result.success) {
          addToast({ type: 'error', message: result.message || '保存配置失败' })
          return
        }
        addToast({ type: 'success', message: '配置已更新' })
        setEditor(null)
        await loadConfigs()
      } else {
        const result = await createVoucherConfig(payload)
        if (!result.success) {
          addToast({ type: 'error', message: result.message || '保存配置失败' })
          return
        }
        const created = result.data
        addToast({ type: 'success', message: '配置已创建' })
        setEditor(null)
        await loadConfigs()
        // 新建成功后直接进入「配置内容」弹窗继续维护门店/套餐/规则
        if (created?.id) {
          setContentTarget(created)
        }
      }
    } catch (error) {
      addToast({ type: 'error', message: (error as Error).message || '保存配置失败' })
    } finally {
      setSaving(false)
    }
  }

  const handleDelete = async () => {
    if (!deleteTarget) return
    setDeleting(true)
    const targetPage = pageAfterRemove()
    try {
      const result = await deleteVoucherConfig(deleteTarget.id)
      if (!result.success) {
        addToast({ type: 'error', message: result.message || '删除配置失败' })
        return
      }
      addToast({ type: 'success', message: '配置已删除' })
      if (contentTarget?.id === deleteTarget.id) {
        setContentTarget(null)
      }
      setDeleteTarget(null)
      await loadConfigs(targetPage)
    } catch (error) {
      addToast({ type: 'error', message: (error as Error).message || '删除配置失败' })
    } finally {
      setDeleting(false)
    }
  }

  const columns: DataTableColumn<VoucherConfig>[] = [
    {
      key: 'name',
      title: '配置名称',
      minWidth: 200,
      render: (config) => (
        <div className="flex items-center gap-2">
          <SlidersHorizontal className="w-4 h-4 text-blue-500 shrink-0" />
          <span className="font-medium text-slate-700 dark:text-slate-200">{config.name}</span>
        </div>
      ),
    },
    {
      key: 'description',
      title: '说明',
      minWidth: 240,
      render: (config) =>
        config.description ? (
          <span className="text-slate-500">{config.description}</span>
        ) : (
          <span className="text-slate-400">-</span>
        ),
    },
    {
      key: 'updated_at',
      title: '更新时间',
      minWidth: 170,
      render: (config) => <span className="text-slate-500 text-xs">{formatDateTime(config.updated_at)}</span>,
    },
    {
      key: 'actions',
      title: '操作',
      width: 140,
      render: (config) => (
        <div className="flex gap-1">
          <Button
            type="ghost"
            className="table-action-btn hover:!bg-emerald-50"
            title="配置内容（适用门店 / 套餐 / 使用规则）"
            onClick={() => setContentTarget(config)}
          >
            <Settings2 className="w-4 h-4 text-emerald-500" />
          </Button>
          <Button
            type="ghost"
            className="table-action-btn hover:!bg-blue-50"
            title="编辑"
            onClick={() =>
              setEditor({
                editingId: config.id,
                name: config.name,
                description: config.description ?? '',
              })
            }
          >
            <Pencil className="w-4 h-4 text-blue-500" />
          </Button>
          <Button
            type="ghost"
            className="table-action-btn hover:!bg-red-50"
            title="删除"
            onClick={() => setDeleteTarget(config)}
          >
            <Trash2 className="w-4 h-4 text-red-500" />
          </Button>
        </div>
      ),
    },
  ]

  return (
    <div className="flex flex-col gap-4 h-[calc(100vh-144px)] min-h-0">
      {/* Header（flex-shrink-0 防止内容挤压时标题被裁切） */}
      <div className="page-header flex-between flex-wrap gap-4 flex-shrink-0">
        <div>
          <h1 className="page-title">团购券配置</h1>
          <p className="page-description">
            团购券配置可被多个商品复用：适用门店 / 套餐 / 使用规则，在商品 AI 设置中绑定
          </p>
        </div>
        <Button type="primary" onClick={() => setEditor({ ...EMPTY_EDITOR })}>
          <Plus className="w-4 h-4" />
          新建配置
        </Button>
      </div>

      {/* 筛选区（vben-card-body 提供内边距；flex-shrink-0 保持固定高度） */}
      <div className="vben-card flex-shrink-0">
        <div className="vben-card-body">
          <Form layout="vertical" className="flex flex-wrap items-end gap-4">
            <Form.Item label="关键词" className="w-[240px] shrink-0">
              <Input
                value={filter.keyword}
                onChange={(e) => setFilter((prev) => ({ ...prev, keyword: e.target.value }))}
                placeholder="配置名称 / 说明"
                allowClear
              />
            </Form.Item>
            <div className="flex items-end gap-2 ml-auto shrink-0">
              <Button type="primary" onClick={handleSearch} disabled={loading}>
                <Search className="w-4 h-4" />
                查询
              </Button>
              <Button type="default" className="text-red-500" onClick={handleResetFilters}>
                重置筛选
              </Button>
            </div>
          </Form>
        </div>
      </div>

      {/* 列表 */}
      <div className="vben-card flex flex-col flex-1 min-h-0">
        <div className="vben-card-header flex-shrink-0">
          <h2 className="vben-card-title">
            <SlidersHorizontal className="w-4 h-4" />
            配置列表
          </h2>
          <Tag color="blue">{total} 个配置</Tag>
        </div>
        <div className="relative flex-1 min-h-0 flex flex-col">
          <DataTable
            columns={columns}
            dataSource={configs}
            rowKey="id"
            loading={loading}
            empty={{ icon: SlidersHorizontal, text: '暂无团购券配置，点击右上角「新建配置」创建' }}
            pagination={{
              page,
              pageSize,
              total,
              onPageChange: (p) => loadConfigs(p, pageSize),
              onPageSizeChange: (s) => loadConfigs(1, s),
            }}
          />
        </div>
      </div>

      {/* 新建/编辑弹窗 */}
      {editor && (
        <Modal
          open
          title={editor.editingId !== null ? '编辑配置' : '新建配置'}
          onCancel={() => setEditor(null)}
          className="max-w-lg"
          bodyClassName="space-y-3"
          footer={
            <>
              <Button type="default" onClick={() => setEditor(null)} disabled={saving}>
                取消
              </Button>
              <Button type="primary" onClick={handleSaveEditor} disabled={saving}>
                {saving ? (
                  <span className="flex items-center gap-2">
                    <Loader2 className="w-4 h-4 animate-spin" />
                    保存中...
                  </span>
                ) : (
                  '保存'
                )}
              </Button>
            </>
          }
        >
          <div className="input-group">
            <label className="input-label">配置名称 *</label>
            <Input
              value={editor.name}
              onChange={(e) => setEditor((prev) => prev && { ...prev, name: e.target.value })}
              placeholder="如：海底捞双人餐通用配置"
              maxLength={100}
            />
          </div>
          <div className="input-group">
            <label className="input-label">说明</label>
            <Input.TextArea
              value={editor.description}
              onChange={(e) => setEditor((prev) => prev && { ...prev, description: e.target.value })}
              placeholder="选填，如适用品牌、适用场景等"
              maxLength={500}
              rows={3}
            />
          </div>
        </Modal>
      )}

      {/* 配置内容弹窗（适用门店 / 套餐 / 使用规则） */}
      {contentTarget && (
        <VoucherConfigModal
          configId={contentTarget.id}
          configName={contentTarget.name}
          onClose={() => setContentTarget(null)}
        />
      )}

      {/* 删除确认 */}
      <ConfirmModal
        isOpen={deleteTarget !== null}
        title="删除配置"
        message={`确定要删除配置「${deleteTarget?.name ?? ''}」吗？删除后该配置的门店/套餐/使用规则将一并删除，并解除商品绑定。`}
        confirmText="删除"
        cancelText="取消"
        type="danger"
        loading={deleting}
        onConfirm={handleDelete}
        onCancel={() => setDeleteTarget(null)}
      />
    </div>
  )
}

export default VoucherConfigs
