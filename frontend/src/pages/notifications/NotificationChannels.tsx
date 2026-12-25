import { useState, useEffect } from 'react'
import { Switch } from '@/components/common/form/Switch'
import { Button } from '@/components/common/form/Button'
import { Input } from '@/components/common/form/Input'
import { Form } from '@/components/common/form/Form'
import { Modal } from '@/components/common/feedback/Modal'
import type { FormEvent } from 'react'
import { motion } from 'framer-motion'
import { Bell, RefreshCw, Plus, Edit2, Trash2, Send, Settings, MessageCircle, Mail, Link, Smartphone, Loader2 } from 'lucide-react'
import { getNotificationChannels, deleteNotificationChannel, updateNotificationChannel, testNotificationChannel, addNotificationChannel } from '@/api/notifications/notifications'
import { useUIStore } from '@/store/uiStore'
import { useAuthStore } from '@/store/authStore'
import { PageLoading } from '@/components/common/feedback/Loading'
import { ConfirmModal } from '@/components/common/feedback/ConfirmModal'
import FieldHint from '@/components/common/form/FieldHint'
import type { NotificationChannel } from '@/types'

// 所有支持的渠道类型配置
const channelTypes = [
  { 
    type: 'dingtalk', 
    label: '钉钉通知', 
    desc: '钉钉机器人消息', 
    icon: Bell, 
    placeholder: '{"webhook_url": "https://oapi.dingtalk.com/robot/send?access_token=..."}',
    defaultConfig: {
      webhook_url: "https://oapi.dingtalk.com/robot/send?access_token=你的access_token",
      secret: ""
    }
  },
  { 
    type: 'feishu', 
    label: '飞书通知', 
    desc: '飞书机器人消息', 
    icon: Send, 
    placeholder: '{"webhook_url": "https://open.feishu.cn/open-apis/bot/v2/hook/..."}',
    defaultConfig: {
      webhook_url: "https://open.feishu.cn/open-apis/bot/v2/hook/你的hook_id"
    }
  },
  { 
    type: 'bark', 
    label: 'Bark通知', 
    desc: 'iOS推送通知', 
    icon: Smartphone, 
    placeholder: '{"device_key": "xxx", "server_url": "https://api.day.app"}',
    defaultConfig: {
      device_key: "你的设备密钥",
      server_url: "https://api.day.app"
    }
  },
  { 
    type: 'email', 
    label: '邮件通知', 
    desc: 'SMTP邮件发送', 
    icon: Mail, 
    placeholder: '{"smtp_server": "...", "smtp_port": 587, "email_user": "...", "email_password": "...", "recipient_email": "..."}',
    defaultConfig: {
      smtp_server: "smtp.qq.com",
      smtp_port: 587,
      email_user: "你的邮箱@qq.com",
      email_password: "你的授权码",
      recipient_email: "接收邮箱@example.com"
    }
  },
  { 
    type: 'webhook', 
    label: 'Webhook', 
    desc: '自定义HTTP请求', 
    icon: Link, 
    placeholder: '{"webhook_url": "https://..."}',
    defaultConfig: {
      webhook_url: "https://你的webhook地址",
      method: "POST",
      headers: {}
    }
  },
  { 
    type: 'wechat', 
    label: '微信通知', 
    desc: '企业微信机器人', 
    icon: MessageCircle, 
    placeholder: '{"webhook_url": "https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=..."}',
    defaultConfig: {
      webhook_url: "https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=你的key"
    }
  },
  {
    type: 'telegram',
    label: 'Telegram',
    desc: 'Telegram机器人',
    icon: Send,
    placeholder: '{"bot_token": "...", "chat_id": "..."}',
    defaultConfig: {
      bot_token: "你的Bot_Token",
      chat_id: "你的Chat_ID"
    }
  },
  {
    type: 'pushplus',
    label: 'PushPlus',
    desc: '微信公众号推送',
    icon: MessageCircle,
    placeholder: '{"token": "...", "topic": "", "template": "txt"}',
    defaultConfig: {
      token: "你的token",
      topic: "",
      template: "txt"
    }
  },
] as const

type ChannelType = typeof channelTypes[number]['type']

type NotificationTemplateType = 'chat' | 'delivery' | 'account' | 'auto_relist'

const templateConfigKeys: Record<NotificationTemplateType, string> = {
  chat: 'chat_template',
  delivery: 'delivery_template',
  account: 'account_template',
  auto_relist: 'auto_relist_template',
}

const templateVariables: Record<NotificationTemplateType, Array<{ name: string; label: string }>> = {
  chat: [
    { name: 'account', label: '闲鱼账号' },
    { name: 'account_id', label: '账号 ID' },
    { name: 'account_remark', label: '账号备注' },
    { name: 'buyer_nick', label: '买家昵称' },
    { name: 'buyer_id', label: '买家 ID' },
    { name: 'message', label: '消息内容' },
    { name: 'item_id', label: '商品 ID' },
    { name: 'chat_id', label: '聊天 ID' },
    { name: 'time', label: '通知时间' },
  ],
  delivery: [
    { name: 'account', label: '闲鱼账号' },
    { name: 'account_id', label: '账号 ID' },
    { name: 'account_remark', label: '账号备注' },
    { name: 'buyer_nick', label: '买家昵称' },
    { name: 'buyer_id', label: '买家 ID' },
    { name: 'message', label: '消息内容' },
    { name: 'item_id', label: '商品 ID' },
    { name: 'chat_id', label: '聊天 ID' },
    { name: 'time', label: '通知时间' },
    { name: 'order_id', label: '订单 ID' },
    { name: 'amount', label: '订单金额' },
    { name: 'quantity', label: '购买数量' },
    { name: 'result', label: '发货结果' },
  ],
  account: [
    { name: 'account', label: '闲鱼账号' },
    { name: 'account_id', label: '账号 ID' },
    { name: 'account_remark', label: '账号备注' },
    { name: 'title', label: '通知标题' },
    { name: 'notification_type', label: '通知类型' },
    { name: 'detail', label: '详细说明' },
    { name: 'chat_id', label: '聊天 ID' },
    { name: 'verification_url', label: '验证链接' },
    { name: 'verification_info', label: '验证信息' },
    { name: 'time', label: '通知时间' },
  ],
  auto_relist: [
    { name: 'account', label: '闲鱼账号' },
    { name: 'account_id', label: '账号 ID' },
    { name: 'account_remark', label: '账号备注' },
    { name: 'item_title', label: '商品名称' },
    { name: 'item_id', label: '商品 ID' },
    { name: 'order_no', label: '订单号' },
    { name: 'error', label: '风控原因' },
    { name: 'time', label: '通知时间' },
  ],
}

const defaultTemplates: Record<NotificationTemplateType, string> = {
  chat: `【闲鱼消息】
闲鱼账号: {{account}}
发送者: {{buyer_nick}}
消息: {{message}}
商品ID: {{item_id}}
时间: {{time}}`,
  delivery: `🚨 自动发货通知

闲鱼账号: {{account}}
买家: {{buyer_nick}} (ID: {{buyer_id}})
订单金额: {{amount}}
购买数量: {{quantity}}
商品ID: {{item_id}}
聊天ID: {{chat_id}}
结果: {{result}}
时间: {{time}}

请及时处理！`,
  account: `{{title}}

闲鱼账号: {{account}}
时间: {{time}}
详情: {{detail}}

请检查账号状态。`,
  auto_relist: `【商品自动上架需人工处理】
闲鱼账号: {{account}}
商品名称: {{item_title}}
商品ID: {{item_id}}
订单号: {{order_no}}
原因: {{error}}
时间: {{time}}

系统已暂停该商品的自动上架，请完成闲鱼滑块验证后手动上架该商品。`,
}

const templateDefinitions: Array<{ type: NotificationTemplateType; label: string }> = [
  { type: 'chat', label: '聊天消息模板' },
  { type: 'delivery', label: '自动发货模板' },
  { type: 'account', label: '账号状态模板' },
  { type: 'auto_relist', label: '自动上架风控模板' },
]

const getTemplateValidationError = (template: string, templateType: NotificationTemplateType): string | null => {
  if (!template.trim()) return null

  const placeholderPattern = /{{\s*([A-Za-z_][A-Za-z0-9_]*)\s*}}/g
  const placeholders = [...template.matchAll(placeholderPattern)]
  const remaining = template.replace(placeholderPattern, '')
  if (remaining.includes('{{') || remaining.includes('}}')) {
    return '占位符必须使用 {{variable}} 格式'
  }

  const unknownVariables = [...new Set(placeholders.map((match) => match[1]).filter((name) => !templateVariables[templateType].some((variable) => variable.name === name)))]
  if (unknownVariables.length > 0) {
    return `不支持的占位符: ${unknownVariables.join(', ')}`
  }
  return null
}

const splitTemplateConfig = (config?: Record<string, unknown>) => {
  const templates: Record<NotificationTemplateType, string> = { ...defaultTemplates }
  const channelConfig: Record<string, unknown> = {}

  for (const [key, value] of Object.entries(config || {})) {
    const templateType = templateDefinitions.find((definition) => templateConfigKeys[definition.type] === key)?.type
    if (templateType) {
      if (typeof value === 'string' && value.trim()) {
        templates[templateType] = value
      }
    } else {
      channelConfig[key] = value
    }
  }

  return { templates, channelConfig }
}

const channelTypeLabels: Record<string, string> = Object.fromEntries(
  channelTypes.map(c => [c.type, c.label])
)

export function NotificationChannels() {
  const addToast = useUIStore((s) => s.addToast)
  const [form] = Form.useForm()
  const isAuthenticated = useAuthStore((s) => s.isAuthenticated)
  const token = useAuthStore((s) => s.token)
  const _hasHydrated = useAuthStore((s) => s._hasHydrated)
  const [loading, setLoading] = useState(true)
  const [channels, setChannels] = useState<NotificationChannel[]>([])
  const [isModalOpen, setIsModalOpen] = useState(false)
  const [editingChannel, setEditingChannel] = useState<NotificationChannel | null>(null)
  const [selectedType, setSelectedType] = useState<ChannelType | null>(null)
  const [formName, setFormName] = useState('')
  const [formConfig, setFormConfig] = useState('')
  const [formTemplates, setFormTemplates] = useState<Record<NotificationTemplateType, string>>({ ...defaultTemplates })
  const [formEnabled, setFormEnabled] = useState(true)
  const [saving, setSaving] = useState(false)

  // 删除确认弹窗状态
  const [deleteConfirm, setDeleteConfirm] = useState<{ open: boolean; id: string | null }>({ open: false, id: null })
  const [deleting, setDeleting] = useState(false)

  const loadChannels = async () => {
    if (!_hasHydrated || !isAuthenticated || !token) {
      setLoading(false)
      return
    }
    try {
      setLoading(true)
      const result = await getNotificationChannels()
      if (result.success) {
        setChannels(result.data || [])
      }
    } catch (err) {
      if (err && typeof err === 'object' && 'response' in err) {
        const axiosErr = err as { response?: { status?: number } }
        if (axiosErr.response?.status === 401) {
          return
        }
      }
      addToast({ type: 'error', message: '加载通知渠道失败' })
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    if (!_hasHydrated) return
    if (!isAuthenticated || !token) {
      setLoading(false)
      return
    }
    loadChannels()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [_hasHydrated, isAuthenticated, token])

  // 统计某类型已配置的渠道数量
  const getChannelCountByType = (type: string) => {
    return channels.filter(c => c.type === type).length
  }

  const handleToggleEnabled = async (channel: NotificationChannel) => {
    try {
      const result = await updateNotificationChannel(channel.id, {
        name: channel.name,
        config: channel.config,
        enabled: !channel.enabled,
      })
      if (!result.success) {
        addToast({ type: 'error', message: result.message || '操作失败' })
        return
      }
      addToast({ type: 'success', message: channel.enabled ? '渠道已禁用' : '渠道已启用' })
      loadChannels()
    } catch {
      addToast({ type: 'error', message: '操作失败' })
    }
  }

  const handleTest = async (id: string) => {
    try {
      const result = await testNotificationChannel(id)
      if (result.success) {
        addToast({ type: 'success', message: '测试消息发送成功' })
      } else {
        addToast({ type: 'error', message: result.message || '测试失败' })
      }
    } catch {
      addToast({ type: 'error', message: '测试失败' })
    }
  }

  const handleDelete = async (id: string) => {
    setDeleting(true)
    try {
      await deleteNotificationChannel(id)
      addToast({ type: 'success', message: '删除成功' })
      setDeleteConfirm({ open: false, id: null })
      loadChannels()
    } catch {
      addToast({ type: 'error', message: '删除失败' })
    } finally {
      setDeleting(false)
    }
  }

  // 打开配置弹窗（新建）
  const openConfigModal = (type: ChannelType) => {
    const typeConfig = channelTypes.find(c => c.type === type)
    setSelectedType(type)
    setEditingChannel(null)
    // 同类型已存在时，默认名称追加序号以便区分
    const count = getChannelCountByType(type)
    const baseName = typeConfig?.label || ''
    setFormName(count > 0 ? `${baseName} ${count + 1}` : baseName)
    // 新建时默认填充样例配置
    if (typeConfig?.defaultConfig) {
      setFormConfig(JSON.stringify(typeConfig.defaultConfig, null, 2))
    } else {
      setFormConfig('')
    }
    setFormTemplates({ ...defaultTemplates })
    setFormEnabled(true)
    setIsModalOpen(true)
  }

  // 打开编辑弹窗
  const openEditModal = (channel: NotificationChannel) => {
    const typeConfig = channelTypes.find(c => c.type === channel.type)
    setSelectedType(channel.type as ChannelType)
    setEditingChannel(channel)
    setFormName(channel.name)
    // 编辑时如果配置为空，也填充默认样例
    const { templates, channelConfig } = splitTemplateConfig(channel.config)
    if (Object.keys(channelConfig).length > 0) {
      setFormConfig(JSON.stringify(channelConfig, null, 2))
    } else if (typeConfig?.defaultConfig) {
      setFormConfig(JSON.stringify(typeConfig.defaultConfig, null, 2))
    } else {
      setFormConfig('')
    }
    setFormTemplates(templates)
    setFormEnabled(channel.enabled)
    setIsModalOpen(true)
  }

  const closeModal = () => {
    setIsModalOpen(false)
    setEditingChannel(null)
    setSelectedType(null)
  }

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault()
    if (!form.validate()) return
    if (!selectedType) return

    setSaving(true)
    try {
      let config: Record<string, unknown> = {}
      if (formConfig.trim()) {
        config = JSON.parse(formConfig)
      }

      for (const definition of templateDefinitions) {
        delete config[templateConfigKeys[definition.type]]
        const template = formTemplates[definition.type]
        if (template.trim() && template !== defaultTemplates[definition.type]) {
          config[templateConfigKeys[definition.type]] = template
        }
      }

      const data = {
        name: formName.trim(),
        type: selectedType,
        config,
        enabled: formEnabled,
      }

      const result = editingChannel
        ? await updateNotificationChannel(editingChannel.id, data)
        : await addNotificationChannel(data)
      if (!result.success) {
        addToast({ type: 'error', message: result.message || '保存失败' })
        return
      }
      addToast({ type: 'success', message: editingChannel ? '渠道已更新' : '渠道已添加' })

      closeModal()
      loadChannels()
    } catch {
      addToast({ type: 'error', message: '保存失败' })
    } finally {
      setSaving(false)
    }
  }

  // 获取当前类型的配置提示
  const getConfigHint = (type: ChannelType) => {
    switch (type) {
      case 'bark': return 'Bark是iOS推送通知服务，需要填写设备密钥'
      case 'dingtalk': return '请设置钉钉机器人Webhook URL，可选填加签密钥'
      case 'feishu': return '请设置飞书机器人Webhook URL'
      case 'email': return '需要填写SMTP服务器、端口、发送邮箱、密码和接收邮箱'
      case 'wechat': return '请设置企业微信机器人Webhook URL'
      case 'telegram': return '需要填写Bot Token和Chat ID'
      case 'pushplus': return '需要填写PushPlus的token，topic为群组编码（可选）'
      case 'webhook': return '填写自定义Webhook URL'
      default: return ''
    }
  }

  if (loading) {
    return <PageLoading />
  }

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
        <div>
          <h1 className="page-title">通知渠道</h1>
          <p className="page-description">管理消息通知渠道，支持钉钉、飞书、邮件等多种方式</p>
        </div>
        <Button type="default" onClick={loadChannels}>
          <RefreshCw className="w-4 h-4" />
          刷新
        </Button>
      </div>

      {/* 渠道类型网格 */}
      <div className="vben-card">
        <div className="vben-card-header">
          <h2 className="vben-card-title">
            <Settings className="w-4 h-4" />
            选择通知方式
          </h2>
        </div>
        <div className="vben-card-body">
          <p className="text-sm text-slate-500 dark:text-slate-400 mb-4">点击下方按钮选择通知渠道类型新建，同一类型可创建多个</p>
          <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 gap-4">
            {channelTypes.map((ct, index) => {
              const configuredCount = getChannelCountByType(ct.type)
              const Icon = ct.icon
              return (
                <motion.div
                  key={ct.type}
                  initial={{ opacity: 0, y: 10 }}
                  animate={{ opacity: 1, y: 0 }}
                  transition={{ delay: index * 0.03 }}
                  className={`relative p-4 rounded-xl border-2 transition-all ${
                    configuredCount > 0
                      ? 'border-blue-200 dark:border-blue-800 bg-blue-50/50 dark:bg-blue-900/20'
                      : 'border-slate-200 dark:border-slate-700 hover:border-blue-300 dark:hover:border-blue-600'
                  }`}
                >
                  {configuredCount > 0 && (
                    <span className="absolute top-2 right-2 min-w-[1.25rem] h-5 px-1.5 inline-flex items-center justify-center text-xs font-medium rounded-full bg-blue-100 dark:bg-blue-900/50 text-blue-600 dark:text-blue-400">
                      {configuredCount}
                    </span>
                  )}
                  <div className="text-center">
                    <div className={`w-10 h-10 mx-auto mb-2 rounded-lg flex items-center justify-center ${
                      configuredCount > 0 ? 'bg-blue-100 dark:bg-blue-900/50 text-blue-600 dark:text-blue-400' : 'bg-slate-100 dark:bg-slate-700 text-slate-500'
                    }`}>
                      <Icon className="w-5 h-5" />
                    </div>
                    <h3 className="font-medium text-slate-900 dark:text-slate-100 text-sm">{ct.label}</h3>
                    <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">{ct.desc}</p>

                    <Button type="ghost"
                      onClick={() => openConfigModal(ct.type)}
                      className="mt-3 text-xs px-3 py-1 rounded border border-blue-300 dark:border-blue-600 text-blue-600 dark:text-blue-400 hover:bg-blue-50 dark:hover:bg-blue-900/30"
                    >
                      <Plus className="w-3 h-3 inline mr-1" />
                      {configuredCount > 0 ? '新建' : '配置'}
                    </Button>
                  </div>
                </motion.div>
              )
            })}
          </div>
        </div>
      </div>

      {/* 已配置的渠道列表 */}
      {channels.length > 0 && (
        <div className="vben-card">
          <div className="vben-card-header">
            <h2 className="vben-card-title">
              <Bell className="w-4 h-4" />
              已配置渠道
            </h2>
          </div>
          <div className="vben-card-body">
            <div className="divide-y divide-slate-100 dark:divide-slate-700">
              {channels.map(channel => (
                <div key={channel.id} className="flex items-center justify-between py-3">
                  <div className="flex items-center gap-3">
                    <div className={`w-8 h-8 rounded-lg flex items-center justify-center ${
                      channel.enabled ? 'bg-blue-100 dark:bg-blue-900/50 text-blue-600' : 'bg-slate-100 dark:bg-slate-700 text-slate-500'
                    }`}>
                      <Bell className="w-4 h-4" />
                    </div>
                    <div>
                      <p className="font-medium text-slate-900 dark:text-slate-100">{channel.name}</p>
                      <p className="text-xs text-slate-500">{channelTypeLabels[channel.type] || channel.type}</p>
                    </div>
                  </div>
                  <div className="flex items-center gap-2">
                    <Button type="ghost"
                      onClick={() => handleToggleEnabled(channel)}
                      title={channel.enabled ? '点击禁用' : '点击启用'}
                      className={`text-xs px-2 py-0.5 rounded transition-colors ${
                        channel.enabled
                          ? 'bg-green-100 text-green-700 dark:bg-green-900/50 dark:text-green-400 hover:bg-green-200 dark:hover:bg-green-800'
                          : 'bg-slate-100 text-slate-500 dark:bg-slate-700 hover:bg-slate-200 dark:hover:bg-slate-600'
                      }`}
                    >
                      {channel.enabled ? '启用' : '禁用'}
                    </Button>
                    <Button type="ghost"
                      onClick={() => handleTest(channel.id)}
                      className="!p-1.5 rounded hover:bg-slate-100 dark:hover:bg-slate-700 text-slate-500"
                      title="测试"
          >
                      <Send className="w-4 h-4" />
                    </Button>
                    <Button type="ghost"
                      onClick={() => openEditModal(channel)}
                      className="!p-1.5 rounded hover:bg-slate-100 dark:hover:bg-slate-700 text-slate-500"
                      title="编辑"
          >
                      <Edit2 className="w-4 h-4" />
                    </Button>
                    <Button type="ghost"
                      onClick={() => setDeleteConfirm({ open: true, id: channel.id })}
                      className="!p-1.5 rounded hover:bg-red-50 dark:hover:bg-red-900/30 text-red-500"
                      title="删除"
          >
                      <Trash2 className="w-4 h-4" />
                    </Button>
                  </div>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}

      {/* 配置弹窗 */}
      {isModalOpen && selectedType && (
                <Modal
          open
          title={<>

                              {editingChannel ? '编辑' : '配置'}{channelTypeLabels[selectedType]}
                            
            </>}
          onCancel={closeModal}
          className="max-w-lg max-h-[90vh] overflow-y-auto"
          bodyClassName="space-y-4"
          footer={
            <>
              <Button type="default" onClick={closeModal} disabled={saving}>
                取消
              </Button>
              <Button type="primary" onClick={handleSubmit} disabled={saving}>
                {saving ? (
                  <>
                    <span className="flex items-center gap-2">
                      <Loader2 className="w-4 h-4 animate-spin" />
                      保存中...
                    </span>
                  </>
                ) : (
                  '保存'
                )}
              </Button>
            </>
          }
        >
          <Form form={form}>
          <Form.Item
            label="渠道名称"
            name="name"
            required
            rules={[
              { required: true, message: '请输入渠道名称' },
              { validator: (value) => (String(value ?? '').trim() ? undefined : '请输入渠道名称') },
            ]}
          >
            <Input
              type="text"
              value={formName}
              onChange={(e) => setFormName(e.target.value)}
              placeholder={`如：我的${channelTypeLabels[selectedType]}`}
            />
          </Form.Item>
          <Form.Item
            label="配置 (JSON)"
            name="config"
            rules={[{
              validator: (value) => {
                const text = String(value ?? '').trim()
                if (!text) return undefined
                try {
                  JSON.parse(text)
                  return undefined
                } catch {
                  return '配置JSON格式错误'
                }
              },
            }]}
            help={getConfigHint(selectedType)}
          >
            <Input.TextArea
              value={formConfig}
              onChange={(e) => setFormConfig(e.target.value)}
              className="h-32 resize-none font-mono text-sm"
              placeholder={channelTypes.find(c => c.type === selectedType)?.placeholder}
            />
          </Form.Item>
          <div className="border-t border-slate-200 dark:border-slate-700 pt-4 space-y-4">
            <div>
              <p className="input-label">通知正文模板</p>
              <FieldHint>
                预填为系统默认正文；修改后才会保存为自定义模板，留空可恢复系统默认正文。支持英文占位符，例如 {'{{buyer_nick}}'}。
              </FieldHint>
            </div>
            {templateDefinitions.map((definition) => (
              <Form.Item
                key={definition.type}
                label={definition.label}
                name={`template_${definition.type}`}
                rules={[{
                  validator: (value) => getTemplateValidationError(String(value ?? ''), definition.type) || undefined,
                }]}
              >
                <Input.TextArea
                  value={formTemplates[definition.type]}
                  onChange={(event) => setFormTemplates((templates) => ({
                    ...templates,
                    [definition.type]: event.target.value,
                  }))}
                  className="h-32 resize-y font-mono text-sm"
                />
                <FieldHint className="break-words">
                  可用变量：{templateVariables[definition.type].map(({ name, label }) => `{{${name}}}（${label}）`).join('、')}
                </FieldHint>
              </Form.Item>
            ))}
          </div>
          <div className="flex items-center justify-between">
            <span className="text-sm font-medium text-slate-700 dark:text-slate-200">启用此渠道</span>
            <Switch checked={formEnabled} onChange={setFormEnabled} />
          </div>
          </Form>
        </Modal>
      )}

      {/* 删除确认弹窗 */}
      <ConfirmModal
        isOpen={deleteConfirm.open}
        title="删除确认"
        message="确定要删除这个通知渠道吗？删除后无法恢复。"
        confirmText="删除"
        cancelText="取消"
        type="danger"
        loading={deleting}
        onConfirm={() => deleteConfirm.id && handleDelete(deleteConfirm.id)}
        onCancel={() => setDeleteConfirm({ open: false, id: null })}
      />
    </div>
  )
}
