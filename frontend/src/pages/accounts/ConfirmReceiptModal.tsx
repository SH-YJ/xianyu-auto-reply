/**
 * 确认收货消息弹窗组件
 *
 * 功能：
 * 1. 配置买家确认收货后自动发送的消息（文字内容 + 可选图片）
 * 2. 支持上传消息图片（JPG、PNG、GIF 格式，最大 5MB）
 */
import { useEffect, useRef, useState } from 'react'
import { Switch } from '@/components/common/form/Switch'
import { Button } from '@/components/common/form/Button'
import { Input } from '@/components/common/form/Input'
import { Form } from '@/components/common/form/Form'
import { Modal } from '@/components/common/feedback/Modal'
import { X, Loader2, ImagePlus } from 'lucide-react'
import { getConfirmReceiptMessage, updateConfirmReceiptMessage, uploadConfirmReceiptImage } from '@/api/accounts/accounts'
import FieldHint from '@/components/common/form/FieldHint'
import { useUIStore } from '@/store/uiStore'

interface Props {
  accountId: string
  accountDisplayId: string
  onClose: () => void
  onSaved: () => void | Promise<void>
}

export function ConfirmReceiptModal({ accountId, accountDisplayId, onClose, onSaved }: Props) {
  const addToast = useUIStore((s) => s.addToast)
  const [enabled, setEnabled] = useState(false)
  const [content, setContent] = useState('')
  const [image, setImage] = useState('')
  const [saving, setSaving] = useState(false)
  const [uploading, setUploading] = useState(false)
  const imageInputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    const loadConfig = async () => {
      try {
        const result = await getConfirmReceiptMessage(accountId)
        setEnabled(result.enabled || false)
        setContent(result.message_content || '')
        setImage(result.message_image || '')
      } catch {
        // 忽略错误，使用默认值
      }
    }
    loadConfig()
  }, [accountId])

  const handleSave = async () => {
    try {
      setSaving(true)
      const result = await updateConfirmReceiptMessage(accountId, {
        enabled: enabled,
        message_content: content,
        message_image: image,
      })
      if (result.success) {
        addToast({ type: 'success', message: '确认收货消息已保存' })
        await onSaved()
        onClose()
      } else {
        addToast({ type: 'error', message: result.message || '保存失败' })
      }
    } catch {
      addToast({ type: 'error', message: '保存失败' })
    } finally {
      setSaving(false)
    }
  }

  const handleImageUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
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
      setUploading(true)
      const result = await uploadConfirmReceiptImage(accountId, file)
      if (result.success && result.image_url) {
        setImage(result.image_url)
        addToast({ type: 'success', message: '图片上传成功' })
      } else {
        addToast({ type: 'error', message: result.message || '图片上传失败' })
      }
    } catch {
      addToast({ type: 'error', message: '图片上传失败' })
    } finally {
      setUploading(false)
      if (imageInputRef.current) {
        imageInputRef.current.value = ''
      }
    }
  }

  return (
        <Modal
      open
      title={<>确认收货消息</>}
      onCancel={onClose}
      className="max-w-lg"
      bodyClassName="space-y-4"
      footer={
        <>
          <Button type="default" onClick={onClose}>
            取消
          </Button>
          <Button type="primary"
            onClick={handleSave}
            disabled={saving}
          >
            {saving && <Loader2 className="w-4 h-4 animate-spin" />}
            保存
          </Button>
        </>
      }
    >
      <div className="bg-emerald-50 dark:bg-emerald-900/20 rounded-lg p-3 text-sm text-emerald-700 dark:text-emerald-300">
        <p>账号: <span className="font-medium">{accountDisplayId}</span></p>
      </div>

      {/* 启用开关 */}
      <div className="flex items-center justify-between py-3 border-b border-slate-100 dark:border-slate-700">
        <div>
          <p className="font-medium text-slate-900 dark:text-slate-100">启用确认收货消息</p>
          <p className="text-xs text-slate-500 dark:text-slate-400">开启后，买家确认收货时自动发送消息</p>
        </div>
        <Switch checked={enabled} onChange={setEnabled} />
      </div>

      {/* 消息内容 */}
            <Form.Item
        label="消息内容"
      >
        <Input.TextArea
          value={content}
          onChange={(e) => setContent(e.target.value)}
          placeholder="例如：感谢您的购买，欢迎下次光临！如有问题请随时联系~"
          className="min-h-[100px] resize-none"
          maxLength={500}
        />
        <FieldHint>{content.length}/500</FieldHint>
      </Form.Item>

      {/* 图片上传 */}
            <Form.Item
        label="消息图片（可选）"
      >
        <div className="flex items-start gap-3">
          {image ? (
            <div className="relative w-24 h-24 rounded-lg overflow-hidden border border-slate-200 dark:border-slate-700">
              <img
                src={image}
                alt="消息图片"
                className="w-full h-full object-cover"
              />
              <Button
                type="danger"
                size="sm"
                icon={<X className="w-3 h-3" />}
                aria-label="移除图片"
                className="!absolute top-1 right-1 !h-6 !w-6 !rounded-full !p-0"
                onClick={() => setImage('')}
              />
            </div>
          ) : (
            <Button type="ghost"
              onClick={() => imageInputRef.current?.click()}
              disabled={uploading}
              className="!p-0 w-24 h-24 flex flex-col items-center justify-center border-2 border-dashed border-slate-300 dark:border-slate-600 rounded-lg hover:border-emerald-500 dark:hover:border-emerald-500 transition-colors"
            >
              {uploading ? (
                <Loader2 className="w-6 h-6 text-slate-400 animate-spin" />
              ) : (
                <>
                  <ImagePlus className="w-6 h-6 text-slate-400" />
                  <span className="text-xs text-slate-400 mt-1">上传图片</span>
                </>
              )}
            </Button>
          )}
          <input
            ref={imageInputRef}
            type="file"
            accept="image/*"
            onChange={handleImageUpload}
            className="hidden"
          />
        </div>
        <FieldHint>支持 JPG、PNG、GIF 格式，最大 5MB</FieldHint>
        <p className="text-xs text-amber-600 dark:text-amber-400 mt-1">
          发送顺序：如果同时配置了图片和文字，将先发送图片，再发送文字内容
        </p>
      </Form.Item>

      {/* 使用说明 */}
      <div className="p-3 bg-blue-50 dark:bg-blue-900/20 rounded-lg">
        <p className="text-xs text-blue-600 dark:text-blue-400">
          <strong>使用说明：</strong><br />
          • 当买家点击「确认收货」后，系统会自动向买家发送此消息<br />
          • 可用于感谢购买、引导好评、推荐其他商品等<br />
          • 每笔订单只会发送一次确认收货消息
        </p>
      </div>
    </Modal>
  )
}
