/**
 * 商品默认回复配置弹窗组件
 *
 * 功能：
 * 1. 挂载时拉取单个商品的默认回复配置（启用/只回复一次/回复类型：默认回复、API接口、站外联系方式）
 * 2. 默认回复内容支持变量与多段消息（ReplySegmentInput），可选上传回复图片（最大 5MB）
 * 3. 站外联系方式类型使用位置聊天配置（LocationContactReplyFields），保存前校验远程URL配置
 * 4. 支持删除当前商品的默认回复配置（二次确认）
 */
import { useEffect, useRef, useState } from 'react'
import { Checkbox } from '@/components/common/form/Checkbox'
import { Button } from '@/components/common/form/Button'
import { Input } from '@/components/common/form/Input'
import { Form } from '@/components/common/form/Form'
import { Modal } from '@/components/common/feedback/Modal'
import { X, Loader2, ImagePlus, MessageSquare } from 'lucide-react'
import { getItemDefaultReply, saveItemDefaultReply, deleteItemDefaultReply, uploadItemDefaultReplyImage } from '@/api/items/items'
import { getUserSetting } from '@/api/system/settings'
import { ReplySegmentInput } from '@/components/common/form/ReplySegmentInput'
import { ConfirmModal } from '@/components/common/feedback/ConfirmModal'
import FieldHint from '@/components/common/form/FieldHint'
import LocationContactReplyFields, { DEFAULT_LOCATION_TITLE, type LocationContactReplyValue } from '@/pages/common/LocationContactReplyFields'
import { useUIStore } from '@/store/uiStore'
import type { Item } from '@/types'

type DefaultReplyType = 'text' | 'api' | 'external_contact'

const EMPTY_LOCATION_REPLY: LocationContactReplyValue = {
  location_name: '',
  location_longitude: '',
  location_latitude: '',
  location_title: DEFAULT_LOCATION_TITLE,
  location_subtitle: '',
}

interface Props {
  item: Item
  onClose: () => void
  onSaved: () => void | Promise<void>
}

export function ItemDefaultReplyModal({ item, onClose, onSaved }: Props) {
  const addToast = useUIStore((s) => s.addToast)
  const [defaultReplyForm] = Form.useForm()
  const [defaultReplyContent, setDefaultReplyContent] = useState('')
  const [defaultReplyImage, setDefaultReplyImage] = useState('')
  const [defaultReplyEnabled, setDefaultReplyEnabled] = useState(true)
  const [defaultReplyOnce, setDefaultReplyOnce] = useState(false)
  const [defaultReplyType, setDefaultReplyType] = useState<DefaultReplyType>('text')
  const [defaultReplyApiUrl, setDefaultReplyApiUrl] = useState('')
  const [defaultReplyApiTimeout, setDefaultReplyApiTimeout] = useState(80)
  const [defaultReplyLocation, setDefaultReplyLocation] = useState<LocationContactReplyValue>(EMPTY_LOCATION_REPLY)
  const [loadingDefaultReply, setLoadingDefaultReply] = useState(false)
  const [savingDefaultReply, setSavingDefaultReply] = useState(false)
  const [defaultReplyImageUploading, setDefaultReplyImageUploading] = useState(false)
  const defaultReplyImageInputRef = useRef<HTMLInputElement>(null)
  const [deleteDefaultReplyConfirm, setDeleteDefaultReplyConfirm] = useState(false)

  // 打开弹窗时加载当前商品的默认回复配置
  useEffect(() => {
    const loadDefaultReply = async () => {
      setLoadingDefaultReply(true)
      try {
        const result = await getItemDefaultReply(item.cookie_id, item.item_id)
        if (result.success && result.data) {
          setDefaultReplyContent(result.data.reply_content || '')
          setDefaultReplyImage(result.data.reply_image || '')
          setDefaultReplyEnabled(result.data.enabled ?? true)
          setDefaultReplyOnce(result.data.reply_once ?? false)
          setDefaultReplyType((result.data.reply_type as DefaultReplyType) || 'text')
          setDefaultReplyApiUrl(result.data.api_url || '')
          setDefaultReplyApiTimeout(result.data.api_timeout || 80)
          setDefaultReplyLocation({
            location_name: result.data.location_name || '',
            location_longitude: result.data.location_longitude || '',
            location_latitude: result.data.location_latitude || '',
            location_title: result.data.location_title || DEFAULT_LOCATION_TITLE,
            location_subtitle: result.data.location_subtitle || '',
          })
        } else {
          setDefaultReplyContent('')
          setDefaultReplyImage('')
          setDefaultReplyEnabled(true)
          setDefaultReplyOnce(false)
          setDefaultReplyType('text')
          setDefaultReplyApiUrl('')
          setDefaultReplyApiTimeout(80)
          setDefaultReplyLocation(EMPTY_LOCATION_REPLY)
        }
      } catch {
        setDefaultReplyContent('')
        setDefaultReplyImage('')
        setDefaultReplyEnabled(true)
        setDefaultReplyOnce(false)
        setDefaultReplyType('text')
        setDefaultReplyApiUrl('')
        setDefaultReplyApiTimeout(80)
        setDefaultReplyLocation(EMPTY_LOCATION_REPLY)
      } finally {
        setLoadingDefaultReply(false)
      }
    }
    loadDefaultReply()
  }, [item.cookie_id, item.item_id])

  // 保存默认回复配置
  const handleSaveDefaultReply = async () => {
    // Ant 风格：提交时统一校验，错误直接显示在对应控件下方
    if (!defaultReplyForm.validate()) {
      return
    }
    if (defaultReplyType === 'external_contact') {
      const [remoteUrl, remoteSecret] = await Promise.all([
        getUserSetting('location_chat.remote_url'),
        getUserSetting('location_chat.remote_secret_key'),
      ])
      if (!remoteUrl.success || !remoteUrl.value?.trim() || !remoteSecret.success || !remoteSecret.value?.trim()) {
        addToast({ type: 'warning', message: '请先到个人设置的远程URL配置中填写位置聊天远程URL和秘钥' })
        return
      }
      if (!defaultReplyLocation.location_name || !defaultReplyLocation.location_longitude || !defaultReplyLocation.location_latitude) {
        addToast({ type: 'warning', message: '请选择带经纬度的定位信息' })
        return
      }
      if (!defaultReplyLocation.location_title.trim()) {
        setDefaultReplyLocation((current) => ({ ...current, location_title: DEFAULT_LOCATION_TITLE }))
      }
    }
    setSavingDefaultReply(true)
    try {
      const result = await saveItemDefaultReply(
        item.cookie_id,
        item.item_id,
        {
          reply_content: defaultReplyContent,
          reply_image: defaultReplyImage,
          enabled: defaultReplyEnabled,
          reply_once: defaultReplyOnce,
          reply_type: defaultReplyType,
          api_url: defaultReplyApiUrl,
          api_timeout: defaultReplyApiTimeout,
          ...defaultReplyLocation,
          location_title: defaultReplyLocation.location_title.trim() || DEFAULT_LOCATION_TITLE,
        }
      )
      if (result.success) {
        addToast({ type: 'success', message: '商品默认回复已保存' })
        await onSaved()
        onClose()
      } else {
        addToast({ type: 'error', message: result.message || '保存失败' })
      }
    } catch {
      addToast({ type: 'error', message: '保存失败' })
    } finally {
      setSavingDefaultReply(false)
    }
  }

  // 上传商品默认回复图片
  const handleDefaultReplyImageUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0]
    if (!file) return

    if (!file.type.startsWith('image/')) {
      addToast({ type: 'error', message: '只支持上传图片文件' })
      return
    }

    if (file.size > 5 * 1024 * 1024) {
      addToast({ type: 'error', message: '图片大小不能超过5MB' })
      return
    }

    try {
      setDefaultReplyImageUploading(true)
      const result = await uploadItemDefaultReplyImage(item.cookie_id, item.item_id, file)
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
      if (defaultReplyImageInputRef.current) {
        defaultReplyImageInputRef.current.value = ''
      }
    }
  }

  // 删除默认回复配置
  const handleDeleteDefaultReply = async () => {
    setSavingDefaultReply(true)
    try {
      const result = await deleteItemDefaultReply(item.cookie_id, item.item_id)
      if (result.success) {
        addToast({ type: 'success', message: '商品默认回复已删除' })
        setDeleteDefaultReplyConfirm(false)
        await onSaved()
        onClose()
      } else {
        addToast({ type: 'error', message: result.message || '删除失败' })
      }
    } catch {
      addToast({ type: 'error', message: '删除失败' })
    } finally {
      setSavingDefaultReply(false)
    }
  }

  return (
    <>
            <Modal
        open
        title={
          <>
            <div>
                          <h2 className="modal-title flex items-center gap-2">
                            <MessageSquare className="w-5 h-5 text-purple-500" />
                            商品默认回复
                          </h2>
                          <p className="text-sm text-gray-500 mt-1 truncate max-w-[300px]">
                            {item.item_title || item.title || item.item_id}
                          </p>
                        </div>
          </>
        }
        onCancel={onClose}
        className="max-w-lg"
        bodyClassName="space-y-4"
        footer={
          <>
            <Button type="danger"
              onClick={() => setDeleteDefaultReplyConfirm(true)}
              disabled={savingDefaultReply || loadingDefaultReply}
            >
              删除配置
            </Button>
            <div className="flex gap-2">
              <Button type="default" onClick={onClose} disabled={savingDefaultReply}>
                取消
              </Button>
              <Button type="primary"
                onClick={handleSaveDefaultReply}
                disabled={savingDefaultReply || loadingDefaultReply}
              >
                {savingDefaultReply ? (
                  <span className="flex items-center gap-2">
                    <Loader2 className="w-4 h-4 animate-spin" />
                    保存中...
                  </span>
                ) : (
                  '保存'
                )}
              </Button>
            </div>
          </>
        }
      >
                    {loadingDefaultReply ? (
                      <div className="flex items-center justify-center py-8">
                        <Loader2 className="w-6 h-6 animate-spin text-purple-500" />
                      </div>
                    ) : (
                      <Form form={defaultReplyForm}>
                        <div className="flex items-center gap-3">
                          <Checkbox
                            id="defaultReplyEnabled"
                            checked={defaultReplyEnabled}
                            onChange={(e) => {
                              setDefaultReplyEnabled(e.target.checked)
                              // 勾选启用时默认带上"只回复一次"，仍可单独取消
                              if (e.target.checked) setDefaultReplyOnce(true)
                            }}
                          />
                          <label htmlFor="defaultReplyEnabled" className="font-medium text-gray-900 dark:text-white">
                            启用商品默认回复
                          </label>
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
                              <Button type="ghost"
                                key={opt.value}
                                
                                onClick={() => setDefaultReplyType(opt.value)}
                                disabled={!defaultReplyEnabled}
                                className={`flex-1 px-3 py-2 rounded-lg text-sm font-medium transition-colors border disabled:opacity-50 disabled:cursor-not-allowed ${
                                  defaultReplyType === opt.value
                                    ? 'bg-purple-600 text-white border-purple-600'
                                    : 'bg-white dark:bg-slate-700 text-slate-600 dark:text-slate-300 border-slate-300 dark:border-slate-600 hover:border-purple-400'
                                }`}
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
                              name="apiUrl"
                              required
                              rules={[
                                { required: true, message: '请输入 API 地址' },
                                { pattern: /^https?:\/\//, message: '请输入以 http:// 或 https:// 开头的地址' },
                              ]}
                            >
                              <Input
                                type="text"
                                value={defaultReplyApiUrl}
                                onChange={(e) => setDefaultReplyApiUrl(e.target.value)}
                                placeholder="https://example.com/api/reply"
                                disabled={!defaultReplyEnabled}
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
                                disabled={!defaultReplyEnabled}
                              />
                            </Form.Item>
                            <div className="p-3 bg-purple-50 dark:bg-purple-900/20 rounded-lg space-y-2">
                              <p className="text-xs text-purple-600 dark:text-purple-400">
                                <strong>调用说明：</strong>触发默认回复时，系统会向上述地址发起 <code className="bg-purple-100 dark:bg-purple-800 px-1 rounded">POST</code> 请求，请求体为 JSON：
                              </p>
                              <pre className="text-xs bg-purple-100 dark:bg-purple-800 p-2 rounded overflow-x-auto whitespace-pre-wrap break-all">{`{
          "account_id": "闲鱼账号标识",
          "message": "买家发来的消息内容"
        }`}</pre>
                              <p className="text-xs text-purple-600 dark:text-purple-400">
                                <strong>返回格式：</strong>兼容以下两种，任选其一：
                              </p>
                              <pre className="text-xs bg-purple-100 dark:bg-purple-800 p-2 rounded overflow-x-auto whitespace-pre-wrap break-all">{`// 方式一：JSON
        { "success": true, "reply": "要发送给买家的内容" }

        // 方式二：纯文本
        要发送给买家的内容`}</pre>
                              <p className="text-xs text-amber-600 dark:text-amber-400">
                                返回内容支持用 <code className="bg-purple-100 dark:bg-purple-800 px-1 rounded">######</code> 分隔为多条消息依次发送。接口调用失败、超时或返回空内容时，将不发送任何回复。
                              </p>
                            </div>
                          </>
                        )}

                        {defaultReplyType === 'external_contact' && (
                          <LocationContactReplyFields
                            value={defaultReplyLocation}
                            onChange={setDefaultReplyLocation}
                            disabled={!defaultReplyEnabled}
                          />
                        )}

                        {/* 文本回复内容（API 类型时隐藏） */}
                        {defaultReplyType === 'text' && (
                                                <Form.Item
                          label="回复内容"
                        >
                          <ReplySegmentInput
                            value={defaultReplyContent}
                            onChange={setDefaultReplyContent}
                            placeholder="输入回复内容"
                            disabled={!defaultReplyEnabled}
                          />
                          <FieldHint>
                            每条输入框对应一条独立消息，按顺序依次发送，可点击「添加一条消息」继续添加<br />
                            支持变量：{'{send_user_name}'} 用户昵称、{'{send_user_id}'} 用户ID、{'{send_message}'} 用户消息内容、{'{item_id}'} 商品ID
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
                            disabled={!defaultReplyEnabled}
                          />
                          {defaultReplyImage ? (
                            <div className="relative inline-block">
                              <img
                                src={defaultReplyImage}
                                alt="回复图片"
                                className="max-w-[200px] max-h-[150px] rounded-lg border border-slate-200 dark:border-slate-700"
                              />
                              <Button type="ghost"
                                onClick={() => setDefaultReplyImage('')}
                                disabled={!defaultReplyEnabled}
                                className="!p-0 absolute -top-2 -right-2 w-6 h-6 bg-red-500 text-white rounded-full flex items-center justify-center hover:bg-red-600 disabled:opacity-50"
                              >
                                <X className="w-3 h-3" />
                              </Button>
                            </div>
                          ) : (
                            <Button type="ghost"
                              onClick={() => defaultReplyImageInputRef.current?.click()}
                              disabled={defaultReplyImageUploading || !defaultReplyEnabled}
                              className="flex items-center gap-2 px-4 py-2 border-2 border-dashed border-slate-300 dark:border-slate-600 rounded-lg hover:border-purple-500 dark:hover:border-purple-400 transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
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

                        <div className="flex items-center gap-3">
                          <Checkbox
                            id="defaultReplyOnce"
                            checked={defaultReplyOnce}
                            onChange={(e) => setDefaultReplyOnce(e.target.checked)}
                            disabled={!defaultReplyEnabled}
                          />
                          <label htmlFor="defaultReplyOnce" className="text-gray-700 dark:text-gray-300">
                            只回复一次（同一用户咨询该商品只回复一次）
                          </label>
                        </div>
                        <div className="p-3 bg-purple-50 dark:bg-purple-900/20 rounded-lg text-sm text-purple-600 dark:text-purple-400">
                          <strong>说明：</strong>
                          <ul className="list-disc list-inside mt-1 space-y-1">
                            <li>商品默认回复优先级高于账号默认回复</li>
                            <li>回复优先级：关键词 &gt; AI回复 &gt; 商品默认回复 &gt; 账号默认回复</li>
                          </ul>
                        </div>
                      </Form>
                    )}
      </Modal>

      {/* 删除默认回复确认弹窗 */}
      <ConfirmModal
        isOpen={deleteDefaultReplyConfirm}
        title="删除确认"
        message="确定要删除该商品的默认回复配置吗？"
        confirmText="删除"
        cancelText="取消"
        type="danger"
        loading={savingDefaultReply}
        onConfirm={handleDeleteDefaultReply}
        onCancel={() => setDeleteDefaultReplyConfirm(false)}
      />
    </>
  )
}
