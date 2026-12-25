/**
 * 兜底账号配置管理（按分类）通用组件
 *
 * 供「下单账号」「采集账号」两个页面复用：
 * 1. 列出当前用户已配置的兜底账号（按分类，含无分类那条）
 * 2. 新建配置：选择分类（或无分类）+ 多选账号（每个分类仅一条、无分类仅一条）
 * 3. 修改/删除已配置项
 *
 * 说明：弹窗只能通过按钮关闭（不点击遮罩关闭）。
 */
import { useEffect, useMemo, useState } from 'react'
import { Tag } from '@/components/common/display/Tag'
import { Button } from '@/components/common/form/Button'
import { Form } from '@/components/common/form/Form'
import { Modal } from '@/components/common/feedback/Modal'
import { AlertCircle, CheckCircle2, Loader2, Pencil, Plus, RefreshCw, Trash2, Users } from 'lucide-react'
import { getAccountDetails } from '@/api/accounts/accounts'
import { getListingMonitorCategories } from '@/api/monitor/listingMonitorCategory'
import { Select } from '@/components/common/form/Select'
import { DataTable, type DataTableColumn } from '@/components/common/display/DataTable'
import { ConfirmModal } from '@/components/common/feedback/ConfirmModal'
import { PageLoading, Loading } from '@/components/common/feedback/Loading'
import { useUIStore } from '@/store/uiStore'
import { useAuthStore } from '@/store/authStore'
import { getApiErrorMessage } from '@/utils/apiError'
import type { ApiResponse } from '@/types'
import { PermissionGate } from '@/components/common/feedback/PermissionGate'

export interface FallbackAccountStatus {
  account_id: string
  valid: boolean
  reason?: string | null
}

export interface FallbackConfig {
  id: number | null
  owner_id?: number | null
  owner_username?: string | null
  category_id: number | null
  category_name?: string | null
  account_ids: string[]
  accounts: FallbackAccountStatus[]
  created_at?: string | null
  updated_at?: string | null
}

interface FallbackAccountManagerProps {
  title: string
  description: string
  /** 账号类别中文，如"采集""下单" */
  accountKind: string
  list: () => Promise<ApiResponse<FallbackConfig[]>>
  /** 保存配置；ownerId 仅管理员编辑其他用户配置时传入 */
  save: (categoryId: number | null, accountIds: string[], ownerId?: number | null) => Promise<ApiResponse<FallbackConfig>>
  /** 删除配置；ownerId 仅管理员删除其他用户配置时传入 */
  remove: (categoryId: number | null, ownerId?: number | null) => Promise<ApiResponse<null>>
}

interface AccountOption {
  value: string
  label: string
  enabled: boolean
}

const NONE_VALUE = '__none__'

export function FallbackAccountManager({
  title,
  description,
  accountKind,
  list,
  save,
  remove,
}: FallbackAccountManagerProps) {
  const addToast = useUIStore((s) => s.addToast)
  const user = useAuthStore((s) => s.user)
  // 管理员可查看/编辑/删除全部用户的兜底配置，需展示所属用户列
  const isAdmin = Boolean(user?.is_admin)
  const currentUserId = user?.user_id

  const [loading, setLoading] = useState(true)
  const [tableLoading, setTableLoading] = useState(false)
  const [configs, setConfigs] = useState<FallbackConfig[]>([])
  const [categories, setCategories] = useState<{ id: number; name: string }[]>([])
  const [accountOptions, setAccountOptions] = useState<AccountOption[]>([])

  // 新建/编辑弹窗
  const [showModal, setShowModal] = useState(false)
  const [editing, setEditing] = useState<FallbackConfig | null>(null)
  const [formCategory, setFormCategory] = useState('') // '' 未选 / NONE_VALUE 无分类 / 数字字符串
  const [selectedIds, setSelectedIds] = useState<string[]>([])
  const [saving, setSaving] = useState(false)

  // 删除确认
  const [deleteTarget, setDeleteTarget] = useState<FallbackConfig | null>(null)
  const [deleting, setDeleting] = useState(false)

  const enabledAccountOptions = useMemo(
    () => accountOptions.filter((o) => o.enabled).map((o) => ({ value: o.value, label: o.label })),
    [accountOptions]
  )

  const loadData = async () => {
    try {
      setTableLoading(true)
      const [configResult, categoryResult, details] = await Promise.all([
        list(),
        getListingMonitorCategories(),
        getAccountDetails(),
      ])
      if (configResult.success && configResult.data) {
        setConfigs(configResult.data)
      } else {
        addToast({ type: 'error', message: configResult.message || '加载兜底账号配置失败' })
      }
      if (categoryResult.success && categoryResult.data) {
        setCategories(categoryResult.data.map((c) => ({ id: c.id, name: c.name })))
      } else {
        addToast({ type: 'error', message: categoryResult.message || '加载分类列表失败' })
      }
      setAccountOptions(
        details.map((item) => ({
          value: item.id,
          label: item.note ? `${item.note}（${item.id}）` : item.id,
          enabled: Boolean(item.enabled),
        }))
      )
    } catch (error) {
      addToast({ type: 'error', message: getApiErrorMessage(error, '加载兜底账号配置失败') })
    } finally {
      setLoading(false)
      setTableLoading(false)
    }
  }

  useEffect(() => {
    void loadData()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // 新建时可选分类：排除已配置的分类；无分类未配置时提供"无分类"项
  // 管理员查看全量时，新建仅针对自身，故按当前用户自身已配置的分类来排除
  const availableCategoryOptions = useMemo(() => {
    const ownConfigs = isAdmin ? configs.filter((c) => c.owner_id === currentUserId) : configs
    const configuredIds = new Set(ownConfigs.filter((c) => c.category_id != null).map((c) => c.category_id))
    const hasNoCategory = ownConfigs.some((c) => c.category_id == null)
    const options: { value: string; label: string }[] = []
    if (!hasNoCategory) {
      options.push({ value: NONE_VALUE, label: '无分类（全局兜底）' })
    }
    categories
      .filter((c) => !configuredIds.has(c.id))
      .forEach((c) => options.push({ value: String(c.id), label: c.name }))
    return options
  }, [configs, categories, isAdmin, currentUserId])

  const handleOpenCreate = () => {
    setEditing(null)
    setFormCategory('')
    setSelectedIds([])
    setShowModal(true)
  }

  const handleOpenEdit = (config: FallbackConfig) => {
    setEditing(config)
    setFormCategory(config.category_id != null ? String(config.category_id) : NONE_VALUE)
    setSelectedIds([...config.account_ids])
    setShowModal(true)
  }

  const handleSubmit = async () => {
    if (!editing && !formCategory) {
      addToast({ type: 'warning', message: '请选择分类（或无分类）' })
      return
    }
    const categoryId = formCategory === NONE_VALUE ? null : Number(formCategory)
    setSaving(true)
    try {
      // 编辑时沿用该配置的所属用户（管理员可编辑他人配置）；新建时归属当前用户
      const result = await save(categoryId, selectedIds, editing?.owner_id ?? undefined)
      if (!result.success) {
        addToast({ type: 'error', message: result.message || '保存失败' })
        return
      }
      addToast({ type: 'success', message: result.message || '保存成功' })
      setShowModal(false)
      setEditing(null)
      await loadData()
    } catch (error) {
      addToast({ type: 'error', message: getApiErrorMessage(error, '保存兜底账号失败') })
    } finally {
      setSaving(false)
    }
  }

  const handleDelete = async () => {
    if (!deleteTarget) return
    setDeleting(true)
    try {
      // 管理员删除他人配置时需指定所属用户
      const result = await remove(deleteTarget.category_id, deleteTarget.owner_id ?? undefined)
      if (!result.success) {
        addToast({ type: 'error', message: result.message || '删除失败' })
        return
      }
      addToast({ type: 'success', message: result.message || '删除成功' })
      setDeleteTarget(null)
      await loadData()
    } catch (error) {
      addToast({ type: 'error', message: getApiErrorMessage(error, '删除失败') })
    } finally {
      setDeleting(false)
    }
  }

  if (loading) {
    return <PageLoading />
  }

  const columns: DataTableColumn<FallbackConfig>[] = [
    {
      key: 'category',
      title: '分类',
      className: 'whitespace-nowrap font-medium text-slate-800 dark:text-slate-100',
      render: (config) => (
        config.category_id == null ? (
          <Tag color="slate" >无分类</Tag>
        ) : (
          config.category_name || `#${config.category_id}`
        )
      ),
    },
    ...(isAdmin
      ? [{
          key: 'owner',
          title: '所属用户',
          headerClassName: 'whitespace-nowrap min-w-[120px]',
          className: 'whitespace-nowrap text-sm text-slate-600 dark:text-slate-400',
          render: (config: FallbackConfig) => config.owner_username || (config.owner_id != null ? `#${config.owner_id}` : '-'),
        }]
      : []),
    {
      key: 'accounts',
      title: '兜底账号',
      className: 'whitespace-nowrap',
      render: (config) => `${config.account_ids.length} 个账号`,
    },
    {
      key: 'account_status',
      title: '账号状态',
      className: 'whitespace-nowrap',
      render: (config) => {
        const invalidCount = config.accounts.filter((a) => !a.valid).length
        if (config.account_ids.length === 0) return <span className="text-slate-400">未配置</span>
        if (invalidCount > 0) {
          return (
            <span className="inline-flex items-center gap-1 text-orange-600 dark:text-orange-400">
              <AlertCircle className="w-4 h-4" />{invalidCount} 个失效
            </span>
          )
        }
        return (
          <span className="inline-flex items-center gap-1 text-green-600 dark:text-green-400">
            <CheckCircle2 className="w-4 h-4" />全部可用
          </span>
        )
      },
    },
    {
      key: 'updated_at',
      title: '更新时间',
      className: 'whitespace-nowrap text-slate-500 dark:text-slate-400',
      render: (config) => (config.updated_at ? new Date(config.updated_at).toLocaleString('zh-CN') : '-'),
    },
    {
      key: 'actions',
      title: '操作',
      className: 'whitespace-nowrap',
      render: (config) => (
        <div className="flex items-center gap-1">
          <Button type="ghost"
            onClick={() => handleOpenEdit(config)}
            className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg hover:bg-blue-50 dark:hover:bg-blue-900/20 text-blue-600 dark:text-blue-400 transition-colors"
          >
            <Pencil className="w-4 h-4" />编辑
          </Button>
          <Button type="ghost"
            onClick={() => setDeleteTarget(config)}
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
      {saving && <Loading fullScreen text="正在保存兜底账号..." />}

      <div className="flex-shrink-0 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
        <div>
          <h1 className="page-title">{title}</h1>
          <p className="page-description">{description}</p>
        </div>
        <div className="flex gap-3 flex-wrap">
          <Button type="primary" onClick={handleOpenCreate}>
            <Plus className="w-4 h-4" />
            新建配置
          </Button>
          <Button type="default" onClick={() => void loadData()} disabled={tableLoading}>
            {tableLoading ? <Loader2 className="w-4 h-4 animate-spin" /> : <RefreshCw className="w-4 h-4" />}
            刷新
          </Button>
        </div>
      </div>

      <div className="vben-card flex min-h-0 flex-1 flex-col">
        <div className="vben-card-header flex items-center justify-between">
          <h2 className="vben-card-title">
            <Users className="w-4 h-4" />
            兜底{accountKind}账号配置
          </h2>
          <Tag color="blue" >共 {configs.length} 条</Tag>
        </div>

        <DataTable
          columns={columns}
          dataSource={configs}
          rowKey={(config) => config.id ?? config.category_id ?? ''}
          loading={tableLoading}
          empty={{ icon: Users, text: '暂无兜底配置，点击右上角新建' }}
          scrollX={isAdmin ? 840 : 720}
        />
      </div>

      {showModal && (
                <Modal
          open
          title={<>{editing ? '编辑兜底配置' : '新建兜底配置'}</>}
          onCancel={() => setShowModal(false)}
          className="max-w-lg"
          bodyClassName="space-y-4"
          footer={
            <>
              <Button type="default" onClick={() => setShowModal(false)} disabled={saving}>取消</Button>
              <Button type="primary" onClick={() => void handleSubmit()} disabled={saving}>
                {saving && <Loader2 className="w-4 h-4 animate-spin" />}
                {editing ? '保存修改' : '确认新建'}
              </Button>
            </>
          }
        >
          <PermissionGate adminOnly>
          {editing?.owner_username && (
                        <Form.Item
              label="所属用户"
            >
              <div className="input-ios bg-slate-50 dark:bg-slate-800 text-slate-600 dark:text-slate-300">
                {editing.owner_username}
              </div>
            </Form.Item>
          )}
          </PermissionGate>
                    <Form.Item
            label={<>分类</>}
            required
          >
            {editing ? (
              <div className="input-ios bg-slate-50 dark:bg-slate-800 text-slate-600 dark:text-slate-300">
                {editing.category_id == null ? '无分类（全局兜底）' : (editing.category_name || `#${editing.category_id}`)}
              </div>
            ) : (
              <Select
                value={formCategory}
                onChange={setFormCategory}
                options={availableCategoryOptions}
                placeholder={availableCategoryOptions.length === 0 ? '所有分类均已配置' : '请选择分类'}
              />
            )}
          </Form.Item>

                    <Form.Item
            label={<>兜底{accountKind}账号（可多选）
              <span className="text-xs text-slate-400 ml-1">（仅启用账号，留空表示不配置）</span></>}
          >
            <Select mode="multiple"
              value={selectedIds}
              onChange={setSelectedIds}
              options={enabledAccountOptions}
              placeholder="请选择账号"
              className="mt-1"
            />
          </Form.Item>
        </Modal>
      )}

      <ConfirmModal
        isOpen={Boolean(deleteTarget)}
        title="删除兜底配置确认"
        message={`确定删除${isAdmin && deleteTarget?.owner_username ? `用户「${deleteTarget.owner_username}」` : ''}该分类（${deleteTarget?.category_id == null ? '无分类' : (deleteTarget?.category_name || '#' + deleteTarget?.category_id)}）的兜底${accountKind}账号配置吗？`}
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

export default FallbackAccountManager
