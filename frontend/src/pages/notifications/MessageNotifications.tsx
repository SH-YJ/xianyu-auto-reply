import { useState, useEffect } from 'react'
import { Tag } from '@/components/common/display/Tag'
import { Switch } from '@/components/common/form/Switch'
import { Button } from '@/components/common/form/Button'
import { Form } from '@/components/common/form/Form'
import { Modal } from '@/components/common/feedback/Modal'
import type { FormEvent } from 'react'
import { motion } from 'framer-motion'
import { Mail, RefreshCw, Plus, Trash2, Power, PowerOff, Loader2 } from 'lucide-react'
import { getMessageNotifications, setMessageNotification, getNotificationChannels, deleteMessageNotification } from '@/api/notifications/notifications'
import { getAccountDetails } from '@/api/accounts/accounts'
import { useUIStore } from '@/store/uiStore'
import { useAuthStore } from '@/store/authStore'
import { PageLoading } from '@/components/common/feedback/Loading'
import { DataTable, type DataTableColumn } from '@/components/common/display/DataTable'
import { Select } from '@/components/common/form/Select'
import { ConfirmModal } from '@/components/common/feedback/ConfirmModal'
import type { MessageNotification, NotificationChannel, Account } from '@/types'

export function MessageNotifications() {
  const addToast = useUIStore((s) => s.addToast)
  const [form] = Form.useForm()
  const isAuthenticated = useAuthStore((s) => s.isAuthenticated)
  const token = useAuthStore((s) => s.token)
  const _hasHydrated = useAuthStore((s) => s._hasHydrated)
  const [loading, setLoading] = useState(true)
  const [notifications, setNotifications] = useState<MessageNotification[]>([])
  const [channels, setChannels] = useState<NotificationChannel[]>([])
  const [accounts, setAccounts] = useState<Account[]>([])
  const [isModalOpen, setIsModalOpen] = useState(false)
  const [formAccountId, setFormAccountId] = useState('')
  const [formChannelId, setFormChannelId] = useState('')
  const [formEnabled, setFormEnabled] = useState(true)
  const [saving, setSaving] = useState(false)

  // 删除确认弹窗状态
  const [deleteConfirm, setDeleteConfirm] = useState<{ open: boolean; notification: MessageNotification | null }>({ open: false, notification: null })
  const [deleting, setDeleting] = useState(false)

  const loadNotifications = async () => {
    if (!_hasHydrated || !isAuthenticated || !token) return
    try {
      setLoading(true)
      const result = await getMessageNotifications()
      if (result.success) {
        setNotifications(result.data || [])
      }
    } catch {
      addToast({ type: 'error', message: '加载消息通知失败' })
    } finally {
      setLoading(false)
    }
  }

  const loadChannels = async () => {
    if (!_hasHydrated || !isAuthenticated || !token) return
    try {
      const result = await getNotificationChannels()
      if (result.success) {
        setChannels(result.data || [])
      }
    } catch {
      // ignore
    }
  }

  const loadAccounts = async () => {
    if (!_hasHydrated || !isAuthenticated || !token) return
    try {
      const data = await getAccountDetails()
      setAccounts(data)
    } catch {
      // ignore
    }
  }

  useEffect(() => {
    if (!_hasHydrated || !isAuthenticated || !token) return
    loadChannels()
    loadAccounts()
    loadNotifications()
  }, [_hasHydrated, isAuthenticated, token])

  const handleToggleEnabled = async (notification: MessageNotification) => {
    try {
      await setMessageNotification(notification.cookie_id, notification.channel_id, !notification.enabled)
      addToast({ type: 'success', message: notification.enabled ? '通知已禁用' : '通知已启用' })
      loadNotifications()
    } catch {
      addToast({ type: 'error', message: '操作失败' })
    }
  }

  const handleDelete = async (notification: MessageNotification) => {
    setDeleting(true)
    try {
      await deleteMessageNotification(String(notification.id))
      addToast({ type: 'success', message: '通知已删除' })
      setDeleteConfirm({ open: false, notification: null })
      loadNotifications()
    } catch {
      addToast({ type: 'error', message: '删除失败' })
    } finally {
      setDeleting(false)
    }
  }

  const openAddModal = () => {
    setFormAccountId('')
    setFormChannelId('')
    setFormEnabled(true)
    setIsModalOpen(true)
  }

  const closeModal = () => {
    setIsModalOpen(false)
  }

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault()
    if (!form.validate()) return

    setSaving(true)
    try {
      await setMessageNotification(formAccountId, Number(formChannelId), formEnabled)
      addToast({ type: 'success', message: '通知已添加' })
      closeModal()
      loadNotifications()
    } catch {
      addToast({ type: 'error', message: '保存失败' })
    } finally {
      setSaving(false)
    }
  }

  if (loading) {
    return <PageLoading />
  }

  const columns: DataTableColumn<MessageNotification>[] = [
    {
      key: 'account_id',
      title: '账号ID',
      className: 'font-medium text-blue-600 dark:text-blue-400',
      render: (notification) => {
        const account = accounts.find(acc => acc.id === notification.cookie_id)
        return account?.note ? `${notification.cookie_id} (${account.note})` : notification.cookie_id
      },
    },
    {
      key: 'channel',
      title: '通知渠道',
      className: 'text-sm',
      render: (notification) => notification.channel_name || `渠道 ${notification.channel_id}`,
    },
    {
      key: 'enabled',
      title: '状态',
      render: (notification) => (
        notification.enabled ? (
          <Tag color="green" >启用</Tag>
        ) : (
          <Tag color="red" >禁用</Tag>
        )
      ),
    },
    {
      key: 'actions',
      title: '操作',
      render: (notification) => (
        <div className="flex gap-1">
          <Button type="ghost"
            onClick={() => handleToggleEnabled(notification)}
            className="!p-2 rounded-lg hover:bg-gray-100 dark:hover:bg-slate-700 transition-colors"
            title={notification.enabled ? '禁用' : '启用'}
          >
            {notification.enabled ? (
              <PowerOff className="w-4 h-4 text-amber-500" />
            ) : (
              <Power className="w-4 h-4 text-emerald-500" />
            )}
          </Button>
          <Button type="ghost"
            onClick={() => setDeleteConfirm({ open: true, notification })}
            className="!p-2 rounded-lg hover:bg-red-50 dark:hover:bg-red-900/20 transition-colors"
            title="删除"
          >
            <Trash2 className="w-4 h-4 text-red-500" />
          </Button>
        </div>
      ),
    },
  ]

  return (
    // 页面锁定在可视区域内，通知规则卡片自适应撑满剩余高度，滚动交给表格内部
    <div className="flex h-[calc(100vh-144px)] min-h-0 flex-col gap-4 overflow-hidden">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4 flex-shrink-0">
        <div>
          <h1 className="page-title">消息通知</h1>
        </div>
        <div className="flex gap-3">
          <Button type="primary" onClick={openAddModal}>
            <Plus className="w-4 h-4" />
            添加通知
          </Button>
          <Button type="default" onClick={loadNotifications}>
            <RefreshCw className="w-4 h-4" />
            刷新
          </Button>
        </div>
      </div>

      {/* Notifications List */}
      <motion.div
        initial={{ opacity: 0, y: 20 }}
        animate={{ opacity: 1, y: 0 }}
        className="vben-card flex min-h-0 flex-1 flex-col"
      >
        <div className="vben-card-header 
                      flex items-center justify-between flex-shrink-0">
          <h2 className="vben-card-title ">
            <Mail className="w-4 h-4" />
            通知规则
          </h2>
          <Tag color="blue" >{notifications.length} 条规则</Tag>
        </div>
        <DataTable
          columns={columns}
          dataSource={notifications}
          rowKey={(notification) => `${notification.cookie_id}-${notification.channel_id}`}
          loading={loading}
          empty={{ icon: Mail, text: '暂无消息通知配置' }}
        />
      </motion.div>

      {/* 添加通知弹窗 */}
      {isModalOpen && (
                <Modal
          open
          title="添加消息通知"
          onCancel={closeModal}
          className="max-w-lg min-h-[400px]"
          bodyClassName="space-y-4"
          footer={
            <>
              <Button type="default" onClick={closeModal} disabled={saving}>
                取消
              </Button>
              <Button type="primary" onClick={handleSubmit} disabled={saving}>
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
          <Form form={form}>
                    <Form.Item
            label="选择账号"
            name="accountId"
            required
            rules={[{ required: true, message: '请选择账号' }]}
          >
            <Select
              value={formAccountId}
              onChange={setFormAccountId}
              options={[
...accounts.map((account) => ({
                  value: account.id,
                  label: account.note ? `${account.id} (${account.note})` : account.id,
                  key: account.pk?.toString() || account.id,
                })),
              ]}
              placeholder="请选择账号"
            />
          </Form.Item>
                    <Form.Item
            label="选择通知渠道"
            name="channelId"
            required
            rules={[{ required: true, message: '请选择通知渠道' }]}
          >
            <Select
              value={formChannelId}
              onChange={setFormChannelId}
              options={[
...channels.map((channel) => ({
                  value: String(channel.id),
                  label: channel.name || channel.channel_name || `渠道 ${channel.id}`,
                })),
              ]}
              placeholder="请选择通知渠道"
            />
          </Form.Item>
          <div className="flex items-center justify-between pt-2">
            <span className="text-sm font-medium text-slate-700 dark:text-slate-200">启用此通知</span>
            <Switch checked={formEnabled} onChange={setFormEnabled} />
          </div>
          </Form>
        </Modal>
      )}

      {/* 删除确认弹窗 */}
      <ConfirmModal
        isOpen={deleteConfirm.open}
        title="删除确认"
        message="确定要删除这个消息通知吗？"
        confirmText="删除"
        cancelText="取消"
        type="danger"
        loading={deleting}
        onConfirm={() => deleteConfirm.notification && handleDelete(deleteConfirm.notification)}
        onCancel={() => setDeleteConfirm({ open: false, notification: null })}
      />
    </div>
  )
}
