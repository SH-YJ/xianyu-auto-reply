/**
 * 默认回复管理弹窗组件
 *
 * 功能：
 * 1. 配置账号的默认回复开关、只回复一次开关、回复类型（默认回复/API接口/站外联系方式）
 * 2. 默认回复内容支持变量与多段消息（ReplySegmentInput），可选上传回复图片（最大 5MB）
 * 3. 站外联系方式类型使用位置聊天配置（LocationContactReplyFields），保存前校验远程URL配置
 */
import { useEffect, useRef, useState } from 'react'
import { Switch } from '@/components/common/form/Switch'
import { Button } from '@/components/common/form/Button'
import { Input } from '@/components/common/form/Input'
import { Form } from '@/components/common/form/Form'
import { Modal } from '@/components/common/feedback/Modal'
import { X, Loader2, ImagePlus } from 'lucide-react'
import { getDefaultReply, updateDefaultReply, uploadDefaultReplyImage } from '@/api/chat/keywords'
import { getUserSetting } from '@/api/system/settings'
import { ReplySegmentInput } from '@/components/common/form/ReplySegmentInput'
import FieldHint from '@/components/common/form/FieldHint'
import LocationContactReplyFields, { DEFAULT_LOCATION_TITLE, type LocationContactReplyValue } from '@/pages/common/LocationContactReplyFields'
import { useUIStore } from '@/store/uiStore'

type DefaultReplyType = 'text' | 'api' | 'external_contact'

const normalizeDefaultReplyType = (replyType: unknown): DefaultReplyType => {
  if (replyType === 'api' || replyType === 'external_contact') {
    return replyType
  }
  return 'text'
}

const EMPTY_LOCATION_REPLY: LocationContactReplyValue = {
  location_name: '',
  location_longitude: '',
  location_latitude: '',
  location_title: DEFAULT_LOCATION_TITLE,
  location_subtitle: '',
}

interface Props {
  accountId: string
  accountDisplayId: string
  onClose: () => void
  onSaved: () => void | Promise<void>
}

export function DefaultReplyModal({ accountId, onClose, onSaved }: Props) {
  const addToast = useUIStore((s) => s.addToast)
  const [form] = Form.useForm()
  const [defaultReplyContent, setDefaultReplyContent] = useState('')
  const [defaultReplyImage, setDefaultReplyImage] = useState('')
  const [defaultReplyEnabled, setDefaultReplyEnabled] = useState(false)
  const [defaultReplyOnce, setDefaultReplyOnce] = useState(false)
  const [defaultReplyType, setDefaultReplyType] = useState<DefaultReplyType>('text')
  const [defaultReplyApiUrl, setDefaultReplyApiUrl] = useState('')
  const [defaultReplyApiTimeout, setDefaultReplyApiTimeout] = useState(80)
  const [defaultReplyLocation, setDefaultReplyLocation] = useState<LocationContactReplyValue>(EMPTY_LOCATION_REPLY)
  const [defaultReplySaving, setDefaultReplySaving] = useState(false)
  const [defaultReplyImageUploading, setDefaultReplyImageUploading] = useState(false)
  const defaultReplyImageInputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    // 加载当前默认回复
    const loadConfig = async () => {
      try {
        const result = await getDefaultReply(accountId)
        setDefaultReplyContent(result.default_reply || '')
        setDefaultReplyImage(result.reply_image || '')
        setDefaultReplyEnabled(result.enabled || false)
        setDefaultReplyOnce(result.reply_once || false)
        setDefaultReplyType(normalizeDefaultReplyType(result.reply_type))
        setDefaultReplyApiUrl(result.api_url || '')
        setDefaultReplyApiTimeout(result.api_timeout || 80)
        setDefaultReplyLocation({
          location_name: result.location_name || '',
          location_longitude: result.location_longitude || '',
          location_latitude: result.location_latitude || '',
          location_title: result.location_title || DEFAULT_LOCATION_TITLE,
          location_subtitle: result.location_subtitle || '',
        })
      } catch {
        // ignore
      }
    }
    loadConfig()
  }, [accountId])

  const handleSaveDefaultReply = async () => {
    // 站外联系方式依赖「个人设置 → 远程URL配置」，属于跨设置校验，仍用提示
    if (defaultReplyType === 'external_contact') {
      const [remoteUrl, remoteSecret] = await Promise.all([
        getUserSetting('location_chat.remote_url'),
        getUserSetting('location_chat.remote_secret_key'),
      ])
      if (!remoteUrl.success || !remoteUrl.value?.trim() || !remoteSecret.success || !remoteSecret.value?.trim()) {
        addToast({ type: 'warning', message: '请先到个人设置的远程URL配置中填写位置聊天远程URL和秘钥' })
        return
      }
    }

    // Ant 风格：提交时统一校验，错误直接显示在对应控件下方
    if (!form.validate()) return

    if (defaultReplyType === 'external_contact' && !defaultReplyLocation.location_title.trim()) {
      setDefaultReplyLocation((current) => ({ ...current, location_title: DEFAULT_LOCATION_TITLE }))
    }

    try {
      setDefaultReplySaving(true)
      const result = await updateDefaultReply(
        accountId,
        defaultReplyContent,
        defaultReplyEnabled,
        defaultReplyOnce,
        defaultReplyImage,
        defaultReplyType,
        defaultReplyApiUrl,
        defaultReplyApiTimeout,
        { ...defaultReplyLocation, location_title: defaultReplyLocation.location_title.trim() || DEFAULT_LOCATION_TITLE }
      )
      if (result.success) {
        addToast({ type: 'success', message: '默认回复已保存' })
        await onSaved()
        onClose()
      } else {
        addToast({ type: 'error', message: result.message || '保存失败' })
      }
    } catch (error) {
      console.error('保存默认回复失败:', error)
      addToast({ type: 'error', message: '保存失败，请检查网络连接' })
    } finally {
      setDefaultReplySaving(false)
    }
  }

  // 上传默认回复图片
  const handleDefaultReplyImageUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0]
    if (!file) return

    // 验证文件类型
    if (!file.type.startsWith('image/')) {
      addToast({ type: 'error', message: '只支持上传图片文件' })
      return
    }

    // 验证文件大小（最大5MB）
    if (file.size > 5 * 1024 * 1024) {
      addToast({ type: 'error', message: '图片大小不能超过5MB' })
      return
    }

    try {
      setDefaultReplyImageUploading(true)
      const result = await uploadDefaultReplyImage(accountId, file)
      if (result.success && result.image_url) {
        setDefaultReplyImage(result.image_url)
        addToast({ type: 'success', message: '图片上传成功' })
      } else {
        addToast({ type: 'error', message: result.message || '图片上传失败' })
      }
    } catch {
      addToast({ type: 'error', message: '图片上传失败' })
    } finally {
      setDefaultReplyImageUploading(false)
      // 清空input，允许重复上传同一文件
      if (defaultReplyImageInputRef.current) {
        defaultReplyImageInputRef.current.value = ''
      }
    }
  }

  return (
        <Modal
      open
      title={<>默认回复管理</>}
      onCancel={onClose}
      className="max-w-lg"
      bodyClassName="space-y-4"
      footer={
        <>
          <Button type="default" onClick={onClose} disabled={defaultReplySaving}>
            取消
          </Button>
          <Button type="primary" onClick={handleSaveDefaultReply} disabled={defaultReplySaving}>
            {defaultReplySaving ? (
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
                  label="账号"
                >
                  <Input
                    type="text"
                    value={accountId}
                    disabled
                    className="bg-slate-100 dark:bg-slate-700"
                  />
                </Form.Item>

                {/* 启用开关 */}
                <div className="flex items-center justify-between py-3 border-b border-slate-100 dark:border-slate-700">
                  <div>
                    <p className="font-medium text-slate-900 dark:text-slate-100">启用默认回复</p>
                    <p className="text-xs text-slate-500 dark:text-slate-400">开启后，未匹配关键词时使用默认回复</p>
                  </div>
                  <Switch checked={defaultReplyEnabled} onChange={() => setDefaultReplyEnabled(!defaultReplyEnabled)} />
                </div>

                {/* 只回复一次 */}
                <div className="flex items-center justify-between py-3 border-b border-slate-100 dark:border-slate-700">
                  <div>
                    <p className="font-medium text-slate-900 dark:text-slate-100">只回复一次</p>
                    <p className="text-xs text-slate-500 dark:text-slate-400">开启后，每个用户只会收到一次默认回复</p>
                  </div>
                  <Switch checked={defaultReplyOnce} onChange={() => setDefaultReplyOnce(!defaultReplyOnce)} />
                </div>

                {/* 回复类型选择 */}
                                <Form.Item
                  label="回复类型"
                >
                  <div className="flex gap-2">
                    {([
                      { value: 'text', label: '默认回复' },
                      { value: 'api', label: 'API接口' },
                      { value: 'external_contact', label: '站外联系方式' },
                    ] as const).map((opt) => (
                      <Button
                        key={opt.value}
                        type={defaultReplyType === opt.value ? 'primary' : 'default'}
                        className="flex-1 !rounded-lg"
                        onClick={() => setDefaultReplyType(opt.value)}
                      >
                        {opt.label}
                      </Button>
                    ))}
                  </div>
                </Form.Item>

                {/* API 接口配置（仅 API 类型显示） */}
                {defaultReplyType === 'api' && (
                  <>
                                        <Form.Item
                      label="API 地址"
                      name="defaultReplyApiUrl"
                      required
                      rules={[{ required: true, message: '请输入 API 地址' }]}
                    >
                      <Input
                        type="text"
                        value={defaultReplyApiUrl}
                        onChange={(e) => setDefaultReplyApiUrl(e.target.value)}
                        placeholder="https://example.com/api/reply"
                      />
                    </Form.Item>
                                        <Form.Item
                      label="超时时间（秒）"
                    >
                      <Input
                        type="number"
                        min={1}
                        max={120}
                        value={defaultReplyApiTimeout}
                        onChange={(e) => setDefaultReplyApiTimeout(Number(e.target.value) || 80)}
                        placeholder="80"
                      />
                    </Form.Item>
                    <div className="p-3 bg-blue-50 dark:bg-blue-900/20 rounded-lg space-y-2">
                      <p className="text-xs text-blue-600 dark:text-blue-400">
                        <strong>调用说明：</strong>触发默认回复时，系统会向上述地址发起 <code className="bg-blue-100 dark:bg-blue-800 px-1 rounded">POST</code> 请求，
                        请求体为 JSON：
                      </p>
                      <pre className="text-xs bg-blue-100 dark:bg-blue-800 p-2 rounded overflow-x-auto whitespace-pre-wrap break-all">{`{
        "account_id": "闲鱼账号标识",
        "message": "买家发来的消息内容"
      }`}</pre>
                      <p className="text-xs text-blue-600 dark:text-blue-400">
                        <strong>返回格式：</strong>兼容以下两种，任选其一：
                      </p>
                      <pre className="text-xs bg-blue-100 dark:bg-blue-800 p-2 rounded overflow-x-auto whitespace-pre-wrap break-all">{`// 方式一：JSON
      { "success": true, "reply": "要发送给买家的内容" }

      // 方式二：纯文本
      要发送给买家的内容`}</pre>
                      <p className="text-xs text-amber-600 dark:text-amber-400">
                        返回内容支持用 <code className="bg-blue-100 dark:bg-blue-800 px-1 rounded">######</code> 分隔为多条消息依次发送。
                        接口调用失败、超时或返回空内容时，将不发送任何回复。
                      </p>
                    </div>
                  </>
                )}

                {defaultReplyType === 'external_contact' && (
                  <Form.Item
                    name="location"
                    rules={[
                      {
                        validator: (value) => {
                          const location = (value ?? {}) as Partial<LocationContactReplyValue>
                          return location.location_name && location.location_longitude && location.location_latitude
                            ? undefined
                            : '请选择带经纬度的定位信息'
                        },
                      },
                    ]}
                  >
                    <LocationContactReplyFields
                      value={defaultReplyLocation}
                      onChange={setDefaultReplyLocation}
                    />
                  </Form.Item>
                )}

                {/* 文本回复内容（API 类型时隐藏） */}
                {defaultReplyType === 'text' && (
                                <Form.Item
                  label="默认回复内容"
                >
                  <ReplySegmentInput
                    value={defaultReplyContent}
                    onChange={setDefaultReplyContent}
                    placeholder="输入默认回复内容"
                  />
                  <FieldHint>
                    当没有匹配到任何关键词且AI回复未启用时，将使用此默认回复。每条输入框对应一条独立消息，按顺序依次发送。
                  </FieldHint>
                </Form.Item>
                )}

                {/* 图片上传（默认回复类型显示，与文本一起） */}
                {defaultReplyType === 'text' && (
                                <Form.Item
                  label="回复图片（可选）"
                >
                  <input
                    ref={defaultReplyImageInputRef}
                    type="file"
                    accept="image/*"
                    onChange={handleDefaultReplyImageUpload}
                    className="hidden"
                  />
                  {defaultReplyImage ? (
                    <div className="relative inline-block">
                      <img
                        src={defaultReplyImage}
                        alt="回复图片"
                        className="max-w-[200px] max-h-[150px] rounded-lg border border-slate-200 dark:border-slate-700"
                      />
                      <Button
                        type="danger"
                        size="sm"
                        icon={<X className="w-3 h-3" />}
                        aria-label="移除图片"
                        className="!absolute -top-2 -right-2 !h-6 !w-6 !rounded-full !p-0"
                        onClick={() => setDefaultReplyImage('')}
                      />
                    </div>
                  ) : (
                    <Button type="ghost"
                      onClick={() => defaultReplyImageInputRef.current?.click()}
                      disabled={defaultReplyImageUploading}
                      className="flex items-center gap-2 px-4 py-2 border-2 border-dashed border-slate-300 dark:border-slate-600 rounded-lg hover:border-blue-500 dark:hover:border-blue-400 transition-colors"
                    >
                      {defaultReplyImageUploading ? (
                        <>
                          <Loader2 className="w-4 h-4 animate-spin" />
                          <span className="text-sm text-slate-500">上传中...</span>
                        </>
                      ) : (
                        <>
                          <ImagePlus className="w-4 h-4 text-slate-400" />
                          <span className="text-sm text-slate-500">点击上传图片</span>
                        </>
                      )}
                    </Button>
                  )}
                  <FieldHint>支持 JPG、PNG、GIF 格式，最大 5MB</FieldHint>
                  <p className="text-xs text-amber-600 dark:text-amber-400 mt-1">
                    发送顺序：如果同时配置了图片和文字，将先发送图片，再发送文字内容
                  </p>
                </Form.Item>
                )}

                {/* 变量说明（API 类型时隐藏） */}
                {defaultReplyType === 'text' && (
                <div className="p-3 bg-blue-50 dark:bg-blue-900/20 rounded-lg">
                  <p className="text-xs text-blue-600 dark:text-blue-400">
                    <strong>支持变量：</strong><br />
                    <code className="bg-blue-100 dark:bg-blue-800 px-1 rounded">{'{send_user_name}'}</code> - 用户昵称<br />
                    <code className="bg-blue-100 dark:bg-blue-800 px-1 rounded">{'{send_user_id}'}</code> - 用户ID<br />
                    <code className="bg-blue-100 dark:bg-blue-800 px-1 rounded">{'{send_message}'}</code> - 用户消息内容
                  </p>
                  <p className="text-xs text-blue-600 dark:text-blue-400 mt-2">
                    <strong>多条消息：</strong>使用 <code className="bg-blue-100 dark:bg-blue-800 px-1 rounded">######</code> 分隔，将拆分为多条消息依次发送<br />
                    例如：第一条消息######第二条消息
                  </p>
                </div>
                )}
      </Form>
    </Modal>
  )
}
