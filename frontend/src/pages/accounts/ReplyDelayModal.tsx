/**
 * 自动回复延迟设置弹窗组件
 *
 * 功能：
 * 1. 设置账号自动回复的延迟时间（秒），0 表示立即回复
 * 2. 设置分段回复之间的间隔（秒），回复内容用 ###### 分段时生效
 */
import { useState } from 'react'
import { Button } from '@/components/common/form/Button'
import { Input } from '@/components/common/form/Input'
import { Form } from '@/components/common/form/Form'
import { Modal } from '@/components/common/feedback/Modal'
import { Loader2 } from 'lucide-react'
import { updateAccountReplyDelay } from '@/api/accounts/accounts'
import FieldHint from '@/components/common/form/FieldHint'
import { useUIStore } from '@/store/uiStore'

interface Props {
  accountId: string
  accountDisplayId: string
  initialReplyDelay: number
  initialSegmentInterval: number
  onClose: () => void
  onSaved: () => void | Promise<void>
}

export function ReplyDelayModal({ accountId, accountDisplayId, initialReplyDelay, initialSegmentInterval, onClose, onSaved }: Props) {
  const addToast = useUIStore((s) => s.addToast)
  const [replyDelay, setReplyDelay] = useState(initialReplyDelay)
  const [replySegmentInterval, setReplySegmentInterval] = useState(initialSegmentInterval)
  const [saving, setSaving] = useState(false)

  const handleSave = async () => {
    try {
      setSaving(true)
      const intervalMs = Math.round(replySegmentInterval * 1000)
      const result = await updateAccountReplyDelay(accountId, replyDelay, intervalMs)
      if (result.success) {
        addToast({ type: 'success', message: '自动回复延迟设置已保存' })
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

  return (
        <Modal
      open
      title={<>自动回复延迟</>}
      onCancel={onClose}
      className="max-w-md"
      bodyClassName="space-y-4"
      footer={
        <>
          <Button type="default" onClick={onClose} disabled={saving}>
            取消
          </Button>
          <Button type="primary"
            onClick={handleSave}
            disabled={saving}
          >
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
      <div className="bg-blue-50 dark:bg-blue-900/20 rounded-lg p-3 text-sm text-blue-700 dark:text-blue-300">
        <p>账号: <span className="font-medium">{accountDisplayId}</span></p>
      </div>

            <Form.Item
        label="延迟时间（秒）"
      >
        <Input
          type="number"
          value={replyDelay}
          onChange={(e) => setReplyDelay(Math.max(0, Math.min(3600, parseInt(e.target.value) || 0)))}
          min={0}
          max={3600}
          step={1}
        />
        <FieldHint>
          {replyDelay === 0
            ? '当前设置: 立即回复（不延迟）'
            : `当前设置: 延迟 ${replyDelay} 秒后回复`}
        </FieldHint>
      </Form.Item>

      <div className="grid grid-cols-5 gap-2">
        <Button
            type={replyDelay === 0 ? 'primary' : 'default'}
            size="sm"
            block
            className="!rounded-lg"
            onClick={() => setReplyDelay(0)}
          >
            立即
          </Button>
        <Button
            type={replyDelay === 3 ? 'primary' : 'default'}
            size="sm"
            block
            className="!rounded-lg"
            onClick={() => setReplyDelay(3)}
          >
            3秒
          </Button>
        <Button
            type={replyDelay === 5 ? 'primary' : 'default'}
            size="sm"
            block
            className="!rounded-lg"
            onClick={() => setReplyDelay(5)}
          >
            5秒
          </Button>
        <Button
            type={replyDelay === 10 ? 'primary' : 'default'}
            size="sm"
            block
            className="!rounded-lg"
            onClick={() => setReplyDelay(10)}
          >
            10秒
          </Button>
        <Button
            type={replyDelay === 30 ? 'primary' : 'default'}
            size="sm"
            block
            className="!rounded-lg"
            onClick={() => setReplyDelay(30)}
          >
            30秒
          </Button>
      </div>

            <Form.Item
        label="分段间隔（秒）"
      >
        <Input
          type="number"
          value={replySegmentInterval}
          onChange={(e) => setReplySegmentInterval(Math.max(0, Math.min(10, parseFloat(e.target.value) || 0)))}
          min={0}
          max={10}
          step={0.1}
        />
        <FieldHint>
          {replySegmentInterval === 0
            ? '当前设置: 多段回复连续发送'
            : `当前设置: 每段之间间隔 ${replySegmentInterval} 秒`}
        </FieldHint>
      </Form.Item>

      <div className="grid grid-cols-5 gap-2">
        {[0, 0.5, 1, 2, 3].map((value) => (
          <Button
            key={value}
            type={replySegmentInterval === value ? 'primary' : 'default'}
            size="sm"
            block
            className="!rounded-lg"
            onClick={() => setReplySegmentInterval(value)}
          >
            {value === 0 ? '连续' : `${value}秒`}
          </Button>
        ))}
      </div>

      <div className="bg-slate-50 dark:bg-slate-800/50 rounded-lg p-3 text-xs text-slate-500 dark:text-slate-400">
        <p className="font-medium mb-1">说明：</p>
        <ul className="space-y-0.5 list-disc list-inside">
          <li>自动回复在发送前会先等待设定的秒数</li>
          <li>设为0表示立即回复，不做延迟</li>
          <li>回复内容用 ###### 分段时，段与段之间按「分段间隔」发送，默认 0.5 秒</li>
          <li>延迟可让回复显得更自然，降低风控风险</li>
          <li>延迟最大 3600 秒（1小时），分段间隔最大 10 秒</li>
        </ul>
      </div>
    </Modal>
  )
}
