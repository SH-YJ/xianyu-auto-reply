import { Modal } from '@/components/common/feedback/Modal'
import { Tag } from '@/components/common/display/Tag'
import { Button } from '@/components/common/form/Button'
import { Input } from '@/components/common/form/Input'
import { Form } from '@/components/common/form/Form'
/**
 * 公告管理页面
 *
 * 功能：
 * 1. 查看公告列表（按创建时间倒序）
 * 2. 管理员可新增、修改、删除公告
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
} from 'lucide-react'
import { getAnnouncements, createAnnouncement, updateAnnouncement, deleteAnnouncement } from '@/api/system/announcements'
import type { Announcement } from '@/api/system/announcements'
import { useUIStore } from '@/store/uiStore'
import { useAuthStore } from '@/store/authStore'
import { PageLoading } from '@/components/common/feedback/Loading'
import { ConfirmModal } from '@/components/common/feedback/ConfirmModal'
import { Pager } from '@/components/common/display/Pager'
import { TableEmpty } from '@/components/common/display/Table'
import { PermissionGate } from '@/components/common/feedback/PermissionGate'

export function Announcements() {
  const addToast = useUIStore((s) => s.addToast)
  const [form] = Form.useForm()
  const isAuthenticated = useAuthStore((s) => s.isAuthenticated)
  const token = useAuthStore((s) => s.token)
  const _hasHydrated = useAuthStore((s) => s._hasHydrated)
  const [loading, setLoading] = useState(true)
  const [announcements, setAnnouncements] = useState<Announcement[]>([])
  const [total, setTotal] = useState(0)
  const [page, setPage] = useState(1)
  const [pageSize, setPageSize] = useState(20)

  // 新建/编辑弹窗
  const [isModalOpen, setIsModalOpen] = useState(false)
  const [editingId, setEditingId] = useState<number | null>(null)
  const [formTitle, setFormTitle] = useState('')
  const [formContent, setFormContent] = useState('')
  const [saving, setSaving] = useState(false)

  // 删除确认弹窗
  const [deleteConfirm, setDeleteConfirm] = useState<{ open: boolean; announcement: Announcement | null }>({
    open: false,
    announcement: null,
  })
  const [deleting, setDeleting] = useState(false)

  const loadAnnouncements = async () => {
    if (!_hasHydrated || !isAuthenticated || !token) return
    try {
      setLoading(true)
      const result = await getAnnouncements({ page, page_size: pageSize })
      if (result.success && result.data) {
        setAnnouncements(result.data.items)
        setTotal(result.data.total)
      }
    } catch {
      addToast({ type: 'error', message: '加载公告列表失败' })
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    loadAnnouncements()
  }, [_hasHydrated, isAuthenticated, token, page, pageSize])

  const openAddModal = () => {
    setEditingId(null)
    setFormTitle('')
    setFormContent('')
    setIsModalOpen(true)
  }

  const openEditModal = (ann: Announcement) => {
    setEditingId(ann.id)
    setFormTitle(ann.title)
    setFormContent(ann.content)
    setIsModalOpen(true)
  }

  const handleSubmit = async () => {
    // Ant 风格：提交时统一校验，错误直接显示在对应控件下方
    if (!form.validate()) {
      return
    }
    setSaving(true)
    try {
      if (editingId) {
        const result = await updateAnnouncement(editingId, {
          title: formTitle.trim(),
          content: formContent.trim(),
        })
        if (result.success) {
          addToast({ type: 'success', message: '公告更新成功' })
          setIsModalOpen(false)
          loadAnnouncements()
        } else {
          addToast({ type: 'error', message: result.message || '更新失败' })
        }
      } else {
        const result = await createAnnouncement({
          title: formTitle.trim(),
          content: formContent.trim(),
        })
        if (result.success) {
          addToast({ type: 'success', message: '公告发布成功' })
          setIsModalOpen(false)
          loadAnnouncements()
        } else {
          addToast({ type: 'error', message: result.message || '发布失败' })
        }
      }
    } catch {
      addToast({ type: 'error', message: editingId ? '更新失败' : '发布失败' })
    } finally {
      setSaving(false)
    }
  }

  const handleDelete = async (ann: Announcement) => {
    setDeleting(true)
    try {
      const result = await deleteAnnouncement(ann.id)
      if (result.success) {
        addToast({ type: 'success', message: '删除成功' })
        setDeleteConfirm({ open: false, announcement: null })
        loadAnnouncements()
      } else {
        addToast({ type: 'error', message: result.message || '删除失败' })
      }
    } catch {
      addToast({ type: 'error', message: '删除失败' })
    } finally {
      setDeleting(false)
    }
  }

  if (loading && announcements.length === 0) {
    return <PageLoading />
  }

  return (
    // 页面锁定在可视区域内，公告列表卡片自适应撑满剩余高度，滚动交给列表内部
    <div className="flex h-[calc(100vh-144px)] min-h-0 flex-col gap-4 overflow-hidden">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4 flex-shrink-0">
        <div>
          <h1 className="page-title">公告管理</h1>
          <p className="page-description">查看系统公告信息</p>
        </div>
        <div className="flex gap-3">
          <PermissionGate adminOnly>
            <Button type="primary" onClick={openAddModal}>
              <Plus className="w-4 h-4" />
              发布公告
            </Button>
          </PermissionGate>
          <Button type="default" onClick={loadAnnouncements}>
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
            公告列表
          </h2>
          <Tag color="blue" >{total} 条</Tag>
        </div>
        <div className="flex min-h-0 flex-1 flex-col">
          {announcements.length === 0 ? (
            <TableEmpty icon={Megaphone} text="暂无公告" />
          ) : (
            <div className="min-h-0 flex-1 divide-y divide-slate-100 overflow-y-auto dark:divide-slate-700">
              {announcements.map((ann) => (
                <div
                  key={ann.id}
                  className="p-4 hover:bg-slate-50 dark:hover:bg-slate-800/50 transition-colors"
                >
                  <div className="flex items-start justify-between gap-3">
                    <div className="flex-1 min-w-0">
                      <div className="flex items-center gap-2 mb-1">
                        <Megaphone className="w-4 h-4 text-blue-500" />
                        <span className="font-medium text-slate-900 dark:text-slate-100">
                          {ann.title}
                        </span>
                      </div>
                      <p className="text-sm text-slate-600 dark:text-slate-400 whitespace-pre-wrap">
                        {ann.content}
                      </p>
                      <div className="flex items-center gap-3 mt-2 text-xs text-slate-400">
                        <span>发布时间：{new Date(ann.created_at).toLocaleString('zh-CN')}</span>
                        {ann.updated_at !== ann.created_at && (
                          <span>更新时间：{new Date(ann.updated_at).toLocaleString('zh-CN')}</span>
                        )}
                      </div>
                    </div>
                    <PermissionGate adminOnly>
                      <div className="flex items-center gap-1">
                        <Button type="ghost"
                          onClick={() => openEditModal(ann)}
                          className="!p-2 text-slate-400 hover:text-blue-500 hover:bg-blue-50 dark:hover:bg-blue-900/20 rounded-lg transition-colors"
                          title="编辑"
          >
                          <Edit2 className="w-4 h-4" />
                        </Button>
                        <Button type="ghost"
                          onClick={() => setDeleteConfirm({ open: true, announcement: ann })}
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
          title={<>{editingId ? '编辑公告' : '发布公告'}</>}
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
        </Form>
        </Modal>
      )}

      {/* 删除确认弹窗 */}
      <ConfirmModal
        isOpen={deleteConfirm.open}
        title="删除确认"
        message="确定要删除这条公告吗？删除后无法恢复。"
        confirmText="删除"
        cancelText="取消"
        type="danger"
        loading={deleting}
        onConfirm={() => deleteConfirm.announcement && handleDelete(deleteConfirm.announcement)}
        onCancel={() => setDeleteConfirm({ open: false, announcement: null })}
      />
    </div>
  )
}
