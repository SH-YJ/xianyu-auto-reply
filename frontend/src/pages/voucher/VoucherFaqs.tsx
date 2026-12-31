/**
 * 团购券 FAQ 管理页面
 *
 * 功能：列表 + 分页 + 过滤（意图类型/审核状态/启用状态/关键词）+ 新建/编辑 +
 * 审核操作（通过/驳回，支持批量）+ 启用/停用 + 删除。
 * 只有 approved 且 enabled 的 FAQ 会被 AI 客服检索；编辑后重置为待审核。
 */
import { useEffect, useState } from 'react'
import { Button } from '@/components/common/form/Button'
import { Input } from '@/components/common/form/Input'
import { Form } from '@/components/common/form/Form'
import { Select } from '@/components/common/form/Select'
import { Modal } from '@/components/common/feedback/Modal'
import { ConfirmModal } from '@/components/common/feedback/ConfirmModal'
import { DataTable, type DataTableColumn } from '@/components/common/display/DataTable'
import { Tag } from '@/components/common/display/Tag'
import { Checkbox } from '@/components/common/form/Checkbox'
import {
  HelpCircle,
  Plus,
  Search,
  Loader2,
  Pencil,
  Trash2,
  CheckCheck,
  CircleSlash,
  MessageCircleQuestion,
} from 'lucide-react'
import {
  createVoucherFaq,
  deleteVoucherFaq,
  getVoucherFaqs,
  reviewVoucherFaqs,
  setVoucherFaqEnabled,
  updateVoucherFaq,
  FAQ_INTENT_OPTIONS,
  type VoucherFaq,
  type VoucherFaqPayload,
} from '@/api/voucher/voucher'
import { useUIStore } from '@/store/uiStore'
import { useAuthStore } from '@/store/authStore'

interface FaqFilter {
  intent_code: string
  review_status: '' | 'pending' | 'approved' | 'rejected'
  keyword: string
}

const EMPTY_FILTER: FaqFilter = { intent_code: '', review_status: '', keyword: '' }

const INTENT_OPTIONS_SELECT = [
  { value: '', label: '全部意图' },
  ...FAQ_INTENT_OPTIONS.map((o) => ({ value: o.value, label: o.label })),
]

const REVIEW_STATUS_META: Record<string, { label: string; className: string }> = {
  pending: { label: '待审核', className: 'bg-yellow-100 text-yellow-700 dark:bg-yellow-900/30 dark:text-yellow-400' },
  approved: { label: '已通过', className: 'bg-green-100 text-green-700 dark:bg-green-900/30 dark:text-green-400' },
  rejected: { label: '已驳回', className: 'bg-red-100 text-red-700 dark:bg-red-900/30 dark:text-red-400' },
}

const intentLabel = (code: string) => FAQ_INTENT_OPTIONS.find((o) => o.value === code)?.label ?? code

interface FaqEditor {
  editingId: number | null
  intent_code: string
  canonical_question: string
  variants: string
  answer_template: string
  required_data: string
  is_general: boolean
}

const EMPTY_EDITOR: FaqEditor = {
  editingId: null,
  intent_code: 'STORE_QUERY',
  canonical_question: '',
  variants: '',
  answer_template: '',
  required_data: '',
  is_general: false,
}

export function VoucherFaqs() {
  const addToast = useUIStore((s) => s.addToast)
  const user = useAuthStore((s) => s.user)
  const isAdmin = Boolean(user?.is_admin)
  const currentUserId = user?.user_id
  // 管理员可管理全部；普通用户仅可管理自己创建的 FAQ（通用/他人 FAQ 只读展示）
  const canManageFaq = (faq: VoucherFaq) =>
    isAdmin
    || (faq.owner_id !== null && faq.owner_id !== undefined && faq.owner_id === currentUserId)
  const [faqs, setFaqs] = useState<VoucherFaq[]>([])
  const [total, setTotal] = useState(0)
  const [page, setPage] = useState(1)
  const [pageSize, setPageSize] = useState(20)
  const [loading, setLoading] = useState(true)
  const [filter, setFilter] = useState<FaqFilter>({ ...EMPTY_FILTER })
  const [selectedIds, setSelectedIds] = useState<Set<number>>(new Set())

  const [editor, setEditor] = useState<FaqEditor | null>(null)
  const [saving, setSaving] = useState(false)
  const [deleteTarget, setDeleteTarget] = useState<VoucherFaq | null>(null)
  const [deleting, setDeleting] = useState(false)
  const [reviewLoading, setReviewLoading] = useState(false)

  // 计算删除后加载页码：当前页只剩这一条时回退一页（P3-13）
  const pageAfterRemove = () => {
    const remaining = total - 1
    if (remaining > 0 && page > 1 && (page - 1) * pageSize >= remaining) {
      return page - 1
    }
    return page
  }

  const loadFaqs = async (targetPage = page, targetPageSize = pageSize, filterOverride?: FaqFilter) => {
    setLoading(true)
    try {
      const f = filterOverride ?? filter
      const result = await getVoucherFaqs({
        page: targetPage,
        page_size: targetPageSize,
        intent_code: f.intent_code,
        review_status: f.review_status,
        keyword: f.keyword,
      })
      if (!result.success) {
        addToast({ type: 'error', message: result.message || '加载 FAQ 列表失败' })
        return
      }
      setFaqs(result.data?.list ?? [])
      setTotal(result.data?.total ?? 0)
      setPage(result.data?.page ?? targetPage)
      setPageSize(result.data?.page_size ?? targetPageSize)
      setSelectedIds(new Set())
    } catch (error) {
      addToast({ type: 'error', message: (error as Error).message || '加载 FAQ 列表失败' })
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    loadFaqs(1, pageSize, { ...EMPTY_FILTER })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const handleSaveEditor = async () => {
    if (!editor) return
    const payload: VoucherFaqPayload = {
      intent_code: editor.intent_code,
      canonical_question: editor.canonical_question.trim(),
      variants: editor.variants.split(/[,，\n]/).map((s) => s.trim()).filter(Boolean),
      answer_template: editor.answer_template.trim(),
      required_data: editor.required_data.trim() || null,
    }
    // 通用 FAQ 仅管理员可设置；普通用户提交时不携带该字段
    if (isAdmin) {
      payload.is_general = editor.is_general
    }
    if (!payload.canonical_question || !payload.answer_template) {
      addToast({ type: 'warning', message: '标准问题与答案模板均必填' })
      return
    }
    setSaving(true)
    try {
      const result = editor.editingId !== null
        ? await updateVoucherFaq(editor.editingId, payload)
        : await createVoucherFaq(payload)
      if (!result.success) {
        addToast({ type: 'error', message: result.message || '保存 FAQ 失败' })
        return
      }
      addToast({
        type: 'success',
        message: editor.editingId !== null ? 'FAQ 已更新（已重置为待审核）' : 'FAQ 已创建（待审核）',
      })
      setEditor(null)
      await loadFaqs()
    } catch (error) {
      addToast({ type: 'error', message: (error as Error).message || '保存 FAQ 失败' })
    } finally {
      setSaving(false)
    }
  }

  const handleReview = async (ids: number[], action: 'approve' | 'reject') => {
    if (ids.length === 0) return
    setReviewLoading(true)
    try {
      const result = await reviewVoucherFaqs(ids, action)
      if (!result.success) {
        addToast({ type: 'error', message: result.message || '审核操作失败' })
        return
      }
      addToast({ type: 'success', message: result.message || '审核完成' })
      await loadFaqs()
    } catch (error) {
      addToast({ type: 'error', message: (error as Error).message || '审核操作失败' })
    } finally {
      setReviewLoading(false)
    }
  }

  const handleToggleEnabled = async (faq: VoucherFaq) => {
    try {
      const result = await setVoucherFaqEnabled(faq.id, !faq.enabled)
      if (!result.success) {
        addToast({ type: 'error', message: result.message || '操作失败' })
        return
      }
      addToast({ type: 'success', message: result.message || '操作成功' })
      await loadFaqs()
    } catch (error) {
      addToast({ type: 'error', message: (error as Error).message || '操作失败' })
    }
  }

  const handleDelete = async () => {
    if (!deleteTarget) return
    setDeleting(true)
    const targetPage = pageAfterRemove()
    try {
      const result = await deleteVoucherFaq(deleteTarget.id)
      if (!result.success) {
        addToast({ type: 'error', message: result.message || '删除 FAQ 失败' })
        return
      }
      addToast({ type: 'success', message: 'FAQ 已删除' })
      setDeleteTarget(null)
      await loadFaqs(targetPage)
    } catch (error) {
      addToast({ type: 'error', message: (error as Error).message || '删除 FAQ 失败' })
    } finally {
      setDeleting(false)
    }
  }

  const columns: DataTableColumn<VoucherFaq>[] = [
    {
      key: 'select',
      title: '',
      width: 44,
      render: (faq) => (canManageFaq(faq) ? (
        <Checkbox
          checked={selectedIds.has(faq.id)}
          onChange={() =>
            setSelectedIds((prev) => {
              const next = new Set(prev)
              if (next.has(faq.id)) next.delete(faq.id)
              else next.add(faq.id)
              return next
            })
          }
        />
      ) : null),
    },
    {
      key: 'intent_code',
      title: '意图类型',
      width: 110,
      render: (faq) => <Tag color="bg-blue-100 text-blue-700 dark:bg-blue-900/30 dark:text-blue-400">{intentLabel(faq.intent_code)}</Tag>,
    },
    {
      key: 'canonical_question',
      title: '标准问题',
      minWidth: 220,
      render: (faq) => (
        <div className="min-w-0">
          <div className="font-medium text-slate-700 dark:text-slate-200 break-all line-clamp-2">{faq.canonical_question}</div>
          {faq.variants.length > 0 && (
            <div className="text-xs text-slate-400 mt-0.5 truncate" title={faq.variants.join('；')}>
              变体 {faq.variants.length} 条
            </div>
          )}
        </div>
      ),
    },
    {
      key: 'answer_template',
      title: '答案模板',
      minWidth: 240,
      render: (faq) => <span className="text-slate-500 break-all line-clamp-2">{faq.answer_template}</span>,
    },
    {
      key: 'item_id',
      title: '关联商品',
      width: 140,
      render: (faq) => (
        <div className="flex flex-col items-start gap-1">
          {faq.owner_id === null && (
            <Tag color="bg-purple-100 text-purple-700 dark:bg-purple-900/30 dark:text-purple-400">通用</Tag>
          )}
          {(faq.item_count ?? 0) > 0 ? (
            <span className="text-xs text-slate-500" title={(faq.item_ids ?? []).join(', ')}>
              已关联 {faq.item_count} 个商品
            </span>
          ) : (
            <span className="text-xs text-slate-400">未关联商品</span>
          )}
        </div>
      ),
    },
    {
      key: 'review_status',
      title: '审核状态',
      width: 96,
      align: 'center',
      render: (faq) => {
        const meta = REVIEW_STATUS_META[faq.review_status] ?? REVIEW_STATUS_META.pending
        return <Tag color={meta.className}>{meta.label}</Tag>
      },
    },
    {
      key: 'enabled',
      title: '启用',
      width: 80,
      align: 'center',
      render: (faq) => {
        const enabledClass = faq.enabled
          ? 'bg-green-100 text-green-700 dark:bg-green-900/30 dark:text-green-400'
          : 'bg-gray-100 text-gray-500 dark:bg-gray-800 dark:text-gray-400'
        if (!canManageFaq(faq)) {
          return (
            <span className={`inline-block px-2 py-1 rounded text-xs font-medium ${enabledClass}`}>
              {faq.enabled ? '已启用' : '已停用'}
            </span>
          )
        }
        return (
          <button
            type="button"
            onClick={() => handleToggleEnabled(faq)}
            className={`px-2 py-1 rounded text-xs font-medium transition-colors ${enabledClass} ${
              faq.enabled ? 'hover:bg-green-200' : 'hover:bg-gray-200'
            }`}
            title={faq.enabled ? '已启用，点击停用' : '已停用，点击启用'}
          >
            {faq.enabled ? '已启用' : '已停用'}
          </button>
        )
      },
    },
    {
      key: 'actions',
      title: '操作',
      width: 150,
      render: (faq) => {
        if (!canManageFaq(faq)) {
          return <span className="text-xs text-slate-400">-</span>
        }
        return (
          <div className="flex gap-1">
            <Button
              type="ghost"
              className="table-action-btn hover:!bg-green-50"
              title="审核通过"
              onClick={() => handleReview([faq.id], 'approve')}
              disabled={faq.review_status === 'approved'}
            >
              <CheckCheck className="w-4 h-4 text-green-500" />
            </Button>
            <Button
              type="ghost"
              className="table-action-btn hover:!bg-red-50"
              title="审核驳回"
              onClick={() => handleReview([faq.id], 'reject')}
              disabled={faq.review_status === 'rejected'}
            >
              <CircleSlash className="w-4 h-4 text-red-500" />
            </Button>
            <Button
              type="ghost"
              className="table-action-btn hover:!bg-blue-50"
              title="编辑"
              onClick={() =>
                setEditor({
                  editingId: faq.id,
                  intent_code: faq.intent_code,
                  canonical_question: faq.canonical_question,
                  variants: faq.variants.join(', '),
                  answer_template: faq.answer_template,
                  required_data: faq.required_data ?? '',
                  is_general: faq.owner_id === null,
                })
              }
            >
              <Pencil className="w-4 h-4 text-blue-500" />
            </Button>
            <Button type="ghost" className="table-action-btn hover:!bg-red-50" title="删除" onClick={() => setDeleteTarget(faq)}>
              <Trash2 className="w-4 h-4 text-red-500" />
            </Button>
          </div>
        )
      },
    },
  ]

  const selectedCount = selectedIds.size

  return (
    <div className="flex flex-col gap-4 h-[calc(100vh-144px)] min-h-0">
      {/* Header（flex-shrink-0 防止内容挤压时标题被裁切） */}
      <div className="page-header flex-between flex-wrap gap-4 flex-shrink-0">
        <div>
          <h1 className="page-title">FAQ 管理</h1>
          <p className="page-description">团购券 AI 客服共享问答知识库；商品「AI设置」中绑定的 FAQ（已通过且启用）会注入商品事实数据，AI 工具检索无商品级命中时回退通用 FAQ（仅管理员维护）</p>
        </div>
        <div className="flex flex-wrap gap-1.5">
          {selectedCount > 0 && (
            <>
              <Button type="default" size="sm" className="whitespace-nowrap" onClick={() => handleReview(Array.from(selectedIds), 'approve')} disabled={reviewLoading}>
                <CheckCheck className="w-3.5 h-3.5" />
                批量通过 ({selectedCount})
              </Button>
              <Button type="default" size="sm" className="whitespace-nowrap text-red-500" onClick={() => handleReview(Array.from(selectedIds), 'reject')} disabled={reviewLoading}>
                <CircleSlash className="w-3.5 h-3.5" />
                批量驳回 ({selectedCount})
              </Button>
            </>
          )}
          <Button type="primary" onClick={() => setEditor({ ...EMPTY_EDITOR })}>
            <Plus className="w-4 h-4" />
            新建 FAQ
          </Button>
        </div>
      </div>

      {/* 筛选区（vben-card-body 提供内边距；flex-shrink-0 保持固定高度） */}
      <div className="vben-card flex-shrink-0">
        <div className="vben-card-body">
          <Form layout="vertical" className="flex flex-wrap items-end gap-4">
          <Form.Item label="意图类型" className="w-[150px] shrink-0">
            <Select
              value={filter.intent_code}
              onChange={(value) => setFilter((prev) => ({ ...prev, intent_code: value }))}
              options={INTENT_OPTIONS_SELECT.map((o) => ({ ...o }))}
              placeholder="全部意图"
            />
          </Form.Item>
          <Form.Item label="审核状态" className="w-[130px] shrink-0">
            <Select
              value={filter.review_status}
              onChange={(value) => setFilter((prev) => ({ ...prev, review_status: value as FaqFilter['review_status'] }))}
              options={[
                { value: '', label: '全部状态' },
                { value: 'pending', label: '待审核' },
                { value: 'approved', label: '已通过' },
                { value: 'rejected', label: '已驳回' },
              ]}
              placeholder="全部状态"
            />
          </Form.Item>
          <Form.Item label="关键词" className="w-[180px] shrink-0">
            <Input
              value={filter.keyword}
              onChange={(e) => setFilter((prev) => ({ ...prev, keyword: e.target.value }))}
              placeholder="问题/答案关键词"
              allowClear
            />
          </Form.Item>
          <div className="flex items-end gap-2 ml-auto shrink-0">
            <Button type="primary" onClick={() => loadFaqs(1, pageSize)} disabled={loading}>
              <Search className="w-4 h-4" />
              查询
            </Button>
            <Button
              type="default"
              className="text-red-500"
              onClick={() => {
                setFilter({ ...EMPTY_FILTER })
                loadFaqs(1, pageSize, { ...EMPTY_FILTER })
              }}
            >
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
            <MessageCircleQuestion className="w-4 h-4" />
            FAQ 列表
          </h2>
          <Tag color="blue">{total} 条</Tag>
        </div>
        <div className="relative flex-1 min-h-0 flex flex-col">
          <DataTable
            columns={columns}
            dataSource={faqs}
            rowKey="id"
            loading={loading}
            empty={{ icon: HelpCircle, text: '暂无 FAQ，点击右上角「新建 FAQ」创建' }}
            pagination={{
              page,
              pageSize,
              total,
              onPageChange: (p) => loadFaqs(p, pageSize),
              onPageSizeChange: (s) => loadFaqs(1, s),
            }}
          />
        </div>
      </div>

      {/* 新建/编辑弹窗 */}
      {editor && (
        <Modal
          open
          title={editor.editingId !== null ? '编辑 FAQ' : '新建 FAQ'}
          onCancel={() => setEditor(null)}
          className="max-w-xl"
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
            <label className="input-label">意图类型 *</label>
            <Select
              value={editor.intent_code}
              onChange={(value) => setEditor((prev) => prev && { ...prev, intent_code: value })}
              options={FAQ_INTENT_OPTIONS.map((o) => ({ value: o.value, label: o.label }))}
            />
          </div>
          {isAdmin && (
            <label className="flex cursor-pointer items-center justify-between gap-3 rounded-lg border border-gray-200 p-3 dark:border-gray-700">
              <span>
                <span className="block text-sm font-medium text-gray-800 dark:text-gray-200">设为通用 FAQ</span>
                <span className="mt-0.5 block text-xs text-gray-500">所有用户可见并可用于商品（仅管理员可设置）</span>
              </span>
              <Checkbox
                checked={editor.is_general}
                onChange={(e) => setEditor((prev) => prev && { ...prev, is_general: e.target.checked })}
              />
            </label>
          )}
          <div className="input-group">
            <label className="input-label">标准问题 *</label>
            <Input.TextArea value={editor.canonical_question} onChange={(e) => setEditor((prev) => prev && { ...prev, canonical_question: e.target.value })} placeholder="如：这个券在哪家门店可以用？" rows={2} />
          </div>
          <div className="input-group">
            <label className="input-label">问题变体（逗号/换行分隔，供 AI 匹配）</label>
            <Input.TextArea value={editor.variants} onChange={(e) => setEditor((prev) => prev && { ...prev, variants: e.target.value })} placeholder="如：哪里能用？, 门店在哪？" rows={2} />
          </div>
          <div className="input-group">
            <label className="input-label">答案模板 *</label>
            <Input.TextArea value={editor.answer_template} onChange={(e) => setEditor((prev) => prev && { ...prev, answer_template: e.target.value })} placeholder="如：本券适用于 xx 品牌的门店，您可以在「门店管理」查看具体门店列表。" rows={3} />
          </div>
          <div className="input-group">
            <label className="input-label">回答所需数据说明（选填）</label>
            <Input value={editor.required_data} onChange={(e) => setEditor((prev) => prev && { ...prev, required_data: e.target.value })} placeholder="如：需调用门店查询工具" />
          </div>
          <div className="p-3 bg-blue-50 dark:bg-blue-900/20 rounded-lg text-xs text-blue-600 dark:text-blue-400">
            FAQ 为共享知识库，可在商品「AI设置」弹窗中为商品勾选/取消 FAQ（多个商品可共享同一 FAQ）。
            商品绑定的 FAQ 审核通过且启用后会注入该商品 AI 事实数据；AI 工具检索无商品级命中时回退通用 FAQ
            （owner_id 为空，仅管理员维护）。新建与编辑后的 FAQ 均为「待审核」状态。
          </div>
        </Modal>
      )}

      {/* 删除确认 */}
      <ConfirmModal
        isOpen={deleteTarget !== null}
        title="删除 FAQ"
        message="确定要删除该 FAQ 吗？删除后 AI 客服将不再使用该问答。"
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

export default VoucherFaqs
