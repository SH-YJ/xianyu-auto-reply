/**
 * 自动评价配置弹窗组件
 *
 * 功能：
 * 1. 配置账号的「自动评价」开关与评价内容来源（固定文字 / API获取）
 * 2. 支持配置「好评后自动发送消息」（#232）：评价买家成功后自动发送配置的消息
 */
import { useEffect, useState } from 'react'
import { Switch } from '@/components/common/form/Switch'
import { Button } from '@/components/common/form/Button'
import { Input } from '@/components/common/form/Input'
import { Form } from '@/components/common/form/Form'
import { Modal } from '@/components/common/feedback/Modal'
import { Loader2 } from 'lucide-react'
import { getAutoRateConfig, updateAutoRateConfig } from '@/api/orders/autoRate'
import FieldHint from '@/components/common/form/FieldHint'
import { useUIStore } from '@/store/uiStore'

interface Props {
  accountId: string
  accountDisplayId: string
  onClose: () => void
  onSaved: () => void | Promise<void>
}

export function AutoRateModal({ accountId, onClose, onSaved }: Props) {
  const addToast = useUIStore((s) => s.addToast)
  const [form] = Form.useForm()
  const [autoRateEnabled, setAutoRateEnabled] = useState(false)
  const [autoRateType, setAutoRateType] = useState<'text' | 'api'>('text')
  const [autoRateTextContent, setAutoRateTextContent] = useState('不错的买家')
  const [autoRateApiUrl, setAutoRateApiUrl] = useState('')
  const [autoRateSaving, setAutoRateSaving] = useState(false)
  // 好评后自动发送消息（#232）
  const [autoRateThanksEnabled, setAutoRateThanksEnabled] = useState(false)
  const [autoRateThanksContent, setAutoRateThanksContent] = useState('')

  useEffect(() => {
    const loadConfig = async () => {
      try {
        const result = await getAutoRateConfig(accountId)
        if (result.success && result.data) {
          setAutoRateEnabled(result.data.enabled || false)
          setAutoRateType(result.data.rate_type || 'text')
          setAutoRateTextContent(result.data.text_content || '不错的买家')
          setAutoRateApiUrl(result.data.api_url || '')
          setAutoRateThanksEnabled(result.data.thanks_enabled || false)
          setAutoRateThanksContent(result.data.thanks_content || '')
        }
      } catch {
        // 忽略错误，使用默认值
      }
    }
    loadConfig()
  }, [accountId])

  const handleSaveAutoRate = async () => {
    // Ant 风格：提交时统一校验，错误直接显示在对应控件下方
    if (!form.validate()) return

    try {
      setAutoRateSaving(true)
      const result = await updateAutoRateConfig(accountId, {
        enabled: autoRateEnabled,
        rate_type: autoRateType,
        text_content: autoRateTextContent,
        api_url: autoRateApiUrl,
        thanks_enabled: autoRateThanksEnabled,
        thanks_content: autoRateThanksContent,
      })
      if (result.success) {
        addToast({ type: 'success', message: '自动评价配置已保存' })
        await onSaved()
        onClose()
      } else {
        addToast({ type: 'error', message: result.message || '保存失败' })
      }
    } catch {
      addToast({ type: 'error', message: '保存失败' })
    } finally {
      setAutoRateSaving(false)
    }
  }

  return (
        <Modal
      open
      title={<>自动评价配置</>}
      onCancel={onClose}
      className="max-w-md"
      bodyClassName="space-y-4"
      footer={
        <>
          <Button type="default" onClick={onClose}>
            取消
          </Button>
          <Button type="primary"
            onClick={handleSaveAutoRate}
            disabled={autoRateSaving}
          >
            {autoRateSaving && <Loader2 className="w-4 h-4 animate-spin" />}
            保存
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
          <p className="font-medium text-slate-900 dark:text-slate-100">启用自动评价</p>
          <p className="text-xs text-slate-500 dark:text-slate-400">开启后，收到评价请求时自动评价买家</p>
        </div>
        <Switch checked={autoRateEnabled} onChange={() => setAutoRateEnabled(!autoRateEnabled)} />
      </div>

      {/* 评价类型选择 */}
            <Form.Item
        label="评价内容来源"
      >
        <div className="flex gap-4">
          <label className="flex items-center gap-2 cursor-pointer">
            <input
              type="radio"
              name="rateType"
              value="text"
              checked={autoRateType === 'text'}
              onChange={() => setAutoRateType('text')}
              className="w-4 h-4 text-blue-600"
            />
            <span className="text-sm text-slate-700 dark:text-slate-300">固定文字</span>
          </label>
          <label className="flex items-center gap-2 cursor-pointer">
            <input
              type="radio"
              name="rateType"
              value="api"
              checked={autoRateType === 'api'}
              onChange={() => setAutoRateType('api')}
              className="w-4 h-4 text-blue-600"
            />
            <span className="text-sm text-slate-700 dark:text-slate-300">API获取</span>
          </label>
        </div>
      </Form.Item>

      {/* 固定文字输入 */}
      {autoRateType === 'text' && (
                <Form.Item
          label="评价内容"
          name="autoRateTextContent"
          required={autoRateEnabled}
          rules={[{ required: autoRateEnabled, message: '请填写评价内容' }]}
        >
          <Input.TextArea
            value={autoRateTextContent}
            onChange={(e) => setAutoRateTextContent(e.target.value)}
            placeholder="例如：不错的买家，交易愉快！"
            className="min-h-[80px] resize-none"
            maxLength={200}
          />
          <FieldHint>{autoRateTextContent.length}/200</FieldHint>
        </Form.Item>
      )}

      {/* API地址输入 */}
      {autoRateType === 'api' && (
                <Form.Item
          label="API地址"
          name="autoRateApiUrl"
          required={autoRateEnabled}
          rules={[{ required: autoRateEnabled, message: '请填写API地址' }]}
        >
          <Input
            type="text"
            value={autoRateApiUrl}
            onChange={(e) => setAutoRateApiUrl(e.target.value)}
            placeholder="https://example.com/api/rate"
          />
          <FieldHint>API返回的全部内容将作为评价内容，超时时间30秒</FieldHint>
        </Form.Item>
      )}

      {/* 好评后自动发送消息（#232） */}
      <div className="flex items-center justify-between py-3 border-b border-slate-100 dark:border-slate-700">
        <div>
          <p className="font-medium text-slate-900 dark:text-slate-100">好评后自动发送消息</p>
          <p className="text-xs text-slate-500 dark:text-slate-400">需同时启用自动评价；评价买家成功后自动发送下方配置的消息</p>
        </div>
        <Switch checked={autoRateThanksEnabled} onChange={() => setAutoRateThanksEnabled(!autoRateThanksEnabled)} />
      </div>

      {autoRateThanksEnabled && (
                <Form.Item
          label="好评后发送的消息内容"
          name="autoRateThanksContent"
          required={autoRateThanksEnabled}
          rules={[{ required: autoRateThanksEnabled, message: '请填写好评后发送的消息内容' }]}
        >
          <Input.TextArea
            value={autoRateThanksContent}
            onChange={(e) => setAutoRateThanksContent(e.target.value)}
            placeholder="例如：感谢您的支持！有问题随时联系我，欢迎下次光临~"
            className="min-h-[80px] resize-none"
            maxLength={500}
          />
          <FieldHint>{autoRateThanksContent.length}/500</FieldHint>
        </Form.Item>
      )}

      {/* 使用说明 */}
      <div className="p-3 bg-blue-50 dark:bg-blue-900/20 rounded-lg">
        <p className="text-xs text-blue-600 dark:text-blue-400">
          <strong>使用说明：</strong><br />
          • 当收到「快给ta一个评价吧」消息时，系统会自动评价买家<br />
          • 固定文字：使用您设置的固定评价内容<br />
          • API获取：请求API地址，将返回内容作为评价内容<br />
          • 评价成功后会自动更新订单的评价状态<br />
          • 开启「好评后自动发送消息」后，评价买家成功会自动发送配置的消息，每个订单仅发送一次
        </p>
      </div>
      </Form>
    </Modal>
  )
}
