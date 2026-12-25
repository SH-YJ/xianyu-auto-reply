import { Modal } from '@/components/common/feedback/Modal'
import { Tag } from '@/components/common/display/Tag'
import { Checkbox } from '@/components/common/form/Checkbox'
import { Button } from '@/components/common/form/Button'
import { Input } from '@/components/common/form/Input'
import { Form } from '@/components/common/form/Form'
/**
 * 弹窗公告管理页面
 *
 * 功能：
 * 1. 查看弹窗公告列表（按创建时间倒序）
 * 2. 管理员可新增、修改、启用/停用、删除
 * 3. 启用中的公告会在用户每次登录后弹窗展示
 */
import { useState, useEffect } from 'react'
import { motion } from 'framer-motion'
import {
  Megaphone,
  RefreshCw,
  Plus,
  Edit2,
  Trash2,
  Loader2,
  Power,
  ExternalLink,
} from 'lucide-react'
import {
  getPopupAnnouncements,
  createPopupAnnouncement,
  updatePopupAnnouncement,
  togglePopupAnnouncement,
  deletePopupAnnouncement,
} from '@/api/system/popupAnnouncements'
import type { PopupAnnouncement } from '@/api/system/popupAnnouncements'
import { useUIStore } from '@/store/uiStore'
import { useAuthStore } from '@/store/authStore'
import { PageLoading } from '@/components/common/feedback/Loading'
import { ConfirmModal } from '@/components/common/feedback/ConfirmModal'
import { Pager } from '@/components/common/display/Pager'
import { TableEmpty } from '@/components/common/display/Table'
import { PermissionGate } from '@/components/common/feedback/PermissionGate'

export function PopupAnnouncements() {
  const addToast = useUIStore((s) => s.addToast)
  const [form] = Form.useForm()
  const isAuthenticated = useAuthStore((s) => s.isAuthenticated)
  const token = useAuthStore((s) => s.token)
  const _hasHydrated = useAuthStore((s) => s._hasHydrated)
  const [loading, setLoading] = useState(true)
  const [items, setItems] = useState<PopupAnnouncement[]>([])
  const [total, setTotal] = useState(0)
  const [page, setPage] = useState(1)
  const [pageSize, setPageSize] = useState(20)

  // 新建/编辑弹窗
  const [isModalOpen, setIsModalOpen] = useState(false)
  const [editingId, setEditingId] = useState<number | null>(null)
  const [formTitle, setFormTitle] = useState('')
  const [formContent, setFormContent] = useState('')
  const [formLink, setFormLink] = useState('')
  const [formEnabled, setFormEnabled] = useState(true)
  const [saving, setSaving] = useState(false)

  // 删除确认弹窗
  const [deleteConfirm, setDeleteConfirm] = useState<{ open: boolean; item: PopupAnnouncement | null }>({
    open: false,
    item: null,
  })
  const [deleting, setDeleting] = useState(false)

  const loadItems = async () => {
    if (!_hasHydrated || !isAuthenticated || !token) return
    try {
      setLoading(true)
      const result = await getPopupAnnouncements({ page, page_size: pageSize })
      if (result.success && result.data) {
        setItems(result.data.items)
        setTotal(result.data.total)
      } else {
        addToast({ type: 'error', message: result.message || '加载弹窗公告失败' })
      }
    } catch {
      addToast({ type: 'error', message: '加载弹窗公告失败' })
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    loadItems()
  }, [_hasHydrated, isAuthenticated, token, page, pageSize])

  const openAddModal = () => {
    setEditingId(null)
    setFormTitle('')
    setFormContent('')
    setFormLink('')
    setFormEnabled(true)
    setIsModalOpen(true)
  }

  const openEditModal = (item: PopupAnnouncement) => {
    setEditingId(item.id)
    setFormTitle(item.title)
    setFormContent(item.content)
    setFormLink(item.link || '')
    setFormEnabled(item.is_enabled)
    setIsModalOpen(true)
  }

  const handleSubmit = async () => {
    // Ant 风格：提交时统一校验，错误直接显示在对应控件下方
    if (!form.validate()) {
      return
    }
    setSaving(true)
    try {
      const payload = {
        title: formTitle.trim(),
        content: formContent.trim(),
        link: formLink.trim() || undefined,
        is_enabled: formEnabled,
      }
      const result = editingId
        ? await updatePopupAnnouncement(editingId, payload)
        : await createPopupAnnouncement(payload)
      if (result.success) {
        addToast({ type: 'success', message: editingId ? '弹窗公告更新成功' : '弹窗公告发布成功' })
        setIsModalOpen(false)
        loadItems()
      } else {
        addToast({ type: 'error', message: result.message || (editingId ? '更新失败' : '发布失败') })
      }
    } catch {
      addToast({ type: 'error', message: editingId ? '更新失败' : '发布失败' })
    } finally {
      setSaving(false)
    }
  }

  const handleToggle = async (item: PopupAnnouncement) => {
    try {
      const result = await togglePopupAnnouncement(item.id)
      if (result.success) {
        addToast({ type: 'success', message: result.message || '操作成功' })
        loadItems()
      } else {
        addToast({ type: 'error', message: result.message || '操作失败' })
      }
    } catch {
      addToast({ type: 'error', message: '操作失败' })
    }
  }

  const handleDelete = async (item: PopupAnnouncement) => {
    setDeleting(true)
    try {
      const result = await deletePopupAnnouncement(item.id)
      if (result.success) {
        addToast({ type: 'success', message: '删除成功' })
        setDeleteConfirm({ open: false, item: null })
        loadItems()
      } else {
        addToast({ type: 'error', message: result.message || '删除失败' })
      }
    } catch {
      addToast({ type: 'error', message: '删除失败' })
    } finally {
      setDeleting(false)
    }
  }

  if (loading && items.length === 0) {
    return <PageLoading />
  }

  return (
    // 页面锁定在可视区域内，弹窗公告列表卡片自适应撑满剩余高度，滚动交给列表内部
    <div className="flex h-[calc(100vh-144px)] min-h-0 flex-col gap-4 overflow-hidden">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4 flex-shrink-0">
        <div>
          <h1 className="page-title">弹窗公告</h1>
          <p className="page-description">启用中的公告会在用户每次登录后弹窗展示</p>
        </div>
        <div className="flex gap-3">
          <PermissionGate adminOnly>
            <Button type="primary" onClick={openAddModal}>
              <Plus className="w-4 h-4" />
              新建弹窗公告
            </Button>
          </PermissionGate>
          <Button type="default" onClick={loadItems}>
            <RefreshCw className="w-4 h-4" />
            刷新
          </Button>
        </div>
      </div>

      {/* 列表 */}
      <motion.div
        initial={{ opacity: 0, y: 20 }}
        animate={{ opacity: 1, y: 0 }}
        className="vben-card flex min-h-0 flex-1 flex-col"
      >
        <div className="vben-card-header flex-shrink-0">
          <h2 className="vben-card-title">
            <Megaphone className="w-4 h-4" />
            弹窗公告列表
          </h2>
          <Tag color="blue" >{total} 条</Tag>
        </div>
        <div className="flex min-h-0 flex-1 flex-col">
          {items.length === 0 ? (
            <TableEmpty icon={Megaphone} text="暂无弹窗公告" />
          ) : (
            <div className="min-h-0 flex-1 divide-y divide-slate-100 overflow-y-auto dark:divide-slate-700">
              {items.map((item) => (
                <div
                  key={item.id}
                  className="p-4 hover:bg-slate-50 dark:hover:bg-slate-800/50 transition-colors"
                >
                  <div className="flex items-start justify-between gap-3">
                    <div className="flex-1 min-w-0">
                      <div className="flex items-center gap-2 mb-1">
                        <Megaphone className="w-4 h-4 text-blue-500" />
                        <span className="font-medium text-slate-900 dark:text-slate-100">
                          {item.title}
                        </span>
                        {item.is_enabled ? (
                          <Tag color="green" >启用</Tag>
                        ) : (
                          <Tag color="slate" >停用</Tag>
                        )}
                      </div>
                      <p className="text-sm text-slate-600 dark:text-slate-400 whitespace-pre-wrap">
                        {item.content}
                      </p>
                      {item.link && (
                        <a
                          href={item.link}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="inline-flex items-center gap-1 mt-1 text-xs text-blue-600 dark:text-blue-400 hover:underline truncate max-w-full"
                        >
                          {item.link}
                          <ExternalLink className="w-3 h-3 flex-shrink-0" />
                        </a>
                      )}
                      <div className="flex items-center gap-3 mt-2 text-xs text-slate-400">
                        <span>发布时间：{new Date(item.created_at).toLocaleString('zh-CN')}</span>
                        {item.updated_at !== item.created_at && (
                          <span>更新时间：{new Date(item.updated_at).toLocaleString('zh-CN')}</span>
                        )}
                      </div>
                    </div>
                    <PermissionGate adminOnly>
                      <div className="flex items-center gap-1">
                        <Button type="ghost"
                          onClick={() => handleToggle(item)}
                          className={`!p-2 rounded-lg transition-colors ${
                            item.is_enabled
                              ? 'text-green-500 hover:bg-green-50 dark:hover:bg-green-900/20'
                              : 'text-slate-400 hover:text-green-500 hover:bg-green-50 dark:hover:bg-green-900/20'
                          }`}
                          title={item.is_enabled ? '停用' : '启用'}
          >
                          <Power className="w-4 h-4" />
                        </Button>
                        <Button type="ghost"
                          onClick={() => openEditModal(item)}
                          className="!p-2 text-slate-400 hover:text-blue-500 hover:bg-blue-50 dark:hover:bg-blue-900/20 rounded-lg transition-colors"
                          title="编辑"
          >
                          <Edit2 className="w-4 h-4" />
                        </Button>
                        <Button type="ghost"
                          onClick={() => setDeleteConfirm({ open: true, item })}
                          className="!p-2 text-slate-400 hover:text-red-500 hover:bg-red-50 dark:hover:bg-red-900/20 rounded-lg transition-colors"
                          title="删除"
          >
                          <Trash2 className="w-4 h-4" />
                        </Button>
                      </div>
                    </PermissionGate>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
        {/* 分页 */}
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
      </motion.div>

      {/* 新建/编辑弹窗 */}
      {isModalOpen && (
                <Modal
          open
          title={<>{editingId ? '编辑弹窗公告' : '新建弹窗公告'}</>}
          onCancel={() => setIsModalOpen(false)}
          className="max-w-lg"
          bodyClassName="space-y-4"
          footer={
            <>
              <Button type="default" onClick={() => setIsModalOpen(false)} disabled={saving}>
                取消
              </Button>
              <Button type="primary" onClick={handleSubmit} disabled={saving}>
                {saving ? <Loader2 className="w-4 h-4 animate-spin" /> : null}
                {editingId ? '保存' : '发布'}
              </Button>
            </>
          }
        >
                    <Form form={form}>
                    <Form.Item
            label="公告标题"
            name="title"
            required
            rules={[{ required: true, message: '请输入公告标题' }]}
          >
            <Input
              type="text"
              value={formTitle}
              onChange={(e) => setFormTitle(e.target.value)}
              placeholder="请输入公告标题"
              maxLength={200}
            />
          </Form.Item>
                    <Form.Item
            label="公告内容"
            name="content"
            required
            rules={[{ required: true, message: '请输入公告内容' }]}
          >
            <Input.TextArea
              value={formContent}
              onChange={(e) => setFormContent(e.target.value)}
              placeholder="请输入公告内容"
              className="min-h-[150px] resize-none"
              maxLength={5000}
            />
          </Form.Item>
                    <Form.Item
            label="跳转链接（选填）"
            name="link"
          >
            <Input
              type="text"
              value={formLink}
              onChange={(e) => setFormLink(e.target.value)}
              placeholder="https://"
              maxLength={500}
            />
          </Form.Item>
          </Form>
          <label className="flex items-center gap-2 cursor-pointer select-none">
            <Checkbox
              checked={formEnabled}
              onChange={(e) => setFormEnabled(e.target.checked)}
            />
            <span className="text-sm text-slate-700 dark:text-slate-300">启用（启用后用户登录时弹窗展示）</span>
          </label>
        </Modal>
      )}

      {/* 删除确认弹窗 */}
      <ConfirmModal
        isOpen={deleteConfirm.open}
        title="删除确认"
        message="确定要删除这条弹窗公告吗？删除后无法恢复。"
        confirmText="删除"
        cancelText="取消"
        type="danger"
        loading={deleting}
        onConfirm={() => deleteConfirm.item && handleDelete(deleteConfirm.item)}
        onCancel={() => setDeleteConfirm({ open: false, item: null })}
      />
    </div>
  )
}
