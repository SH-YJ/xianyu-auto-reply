/**
 * 相同消息等待时间设置弹窗组件
 *
 * 功能：
 * 1. 设置账号的「相同消息等待时间」（秒），0 表示不限制
 * 2. 相同消息在等待时间内不会重复触发回复
 */
import { useState } from 'react'
import { Button } from '@/components/common/form/Button'
import { Input } from '@/components/common/form/Input'
import { Form } from '@/components/common/form/Form'
import { Modal } from '@/components/common/feedback/Modal'
import { Loader2 } from 'lucide-react'
import { updateAccountMessageExpireTime } from '@/api/accounts/accounts'
import FieldHint from '@/components/common/form/FieldHint'
import { useUIStore } from '@/store/uiStore'

interface Props {
  accountId: string
  accountDisplayId: string
  initialValue: number
  onClose: () => void
  onSaved: () => void | Promise<void>
}

export function MessageExpireTimeModal({ accountId, accountDisplayId, initialValue, onClose, onSaved }: Props) {
  const addToast = useUIStore((s) => s.addToast)
  const [messageExpireTime, setMessageExpireTime] = useState(initialValue)
  const [saving, setSaving] = useState(false)

  const handleSave = async () => {
    try {
      setSaving(true)
      const result = await updateAccountMessageExpireTime(accountId, messageExpireTime)
      if (result.success) {
        addToast({ type: 'success', message: '相同消息等待时间已保存' })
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
      title={<>相同消息等待时间</>}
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
        label="等待时间（秒）"
      >
        <Input
          type="number"
          value={messageExpireTime}
          onChange={(e) => setMessageExpireTime(Math.max(0, Math.min(86400, parseInt(e.target.value) || 0)))}
          min={0}
          max={86400}
          step={60}
        />
        <FieldHint>
          {messageExpireTime === 0
            ? '当前设置: 不限制（每条消息都会回复）'
            : `当前设置: ${Math.floor(messageExpireTime / 60)} 分钟 ${messageExpireTime % 60} 秒`}
        </FieldHint>
      </Form.Item>

      <div className="grid grid-cols-5 gap-2">
        <Button
            type={messageExpireTime === 0 ? 'primary' : 'default'}
            size="sm"
            block
            className="!rounded-lg"
            onClick={() => setMessageExpireTime(0)}
          >
            不限制
          </Button>
        <Button
            type={messageExpireTime === 300 ? 'primary' : 'default'}
            size="sm"
            block
            className="!rounded-lg"
            onClick={() => setMessageExpireTime(300)}
          >
            5分钟
          </Button>
        <Button
            type={messageExpireTime === 600 ? 'primary' : 'default'}
            size="sm"
            block
            className="!rounded-lg"
            onClick={() => setMessageExpireTime(600)}
          >
            10分钟
          </Button>
        <Button
            type={messageExpireTime === 1800 ? 'primary' : 'default'}
            size="sm"
            block
            className="!rounded-lg"
            onClick={() => setMessageExpireTime(1800)}
          >
            30分钟
          </Button>
        <Button
            type={messageExpireTime === 3600 ? 'primary' : 'default'}
            size="sm"
            block
            className="!rounded-lg"
            onClick={() => setMessageExpireTime(3600)}
          >
            1小时
          </Button>
      </div>

      <div className="bg-slate-50 dark:bg-slate-800/50 rounded-lg p-3 text-xs text-slate-500 dark:text-slate-400">
        <p className="font-medium mb-1">说明：</p>
        <ul className="space-y-0.5 list-disc list-inside">
          <li>防止用户一直重复发同样的消息内容</li>
          <li>设为0表示不限制，每条消息都会触发回复</li>
          <li>相同消息在等待时间内不会重复回复</li>
          <li>超过等待时间后，相同消息可以再次触发回复</li>
        </ul>
      </div>
    </Modal>
  )
}
