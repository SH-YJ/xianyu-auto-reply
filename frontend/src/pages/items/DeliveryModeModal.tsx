import { Modal } from '@/components/common/feedback/Modal'
import { Button } from '@/components/common/form/Button'
/**
 * 商品自动发货模式选择弹窗
 *
 * 从商品管理行内按钮打开，为单个商品选择发货模式（替代原账号级自动发货开关）：
 * ''=不自动发货 / auto_confirm / confirm_before_send / send_before_confirm / only_send_card。
 * 选中后立即保存到商品 metadata，成功后回流行内状态。
 */
import { useState } from 'react'
import { CheckCircle, Loader2 } from 'lucide-react'
import { updateItemDeliveryMode } from '@/api/items/items'
import { useUIStore } from '@/store/uiStore'

// 模式选项：与后端 ITEM_DELIVERY_MODES 一致，label 与商品列表行内按钮短文案保持统一
const MODE_OPTIONS: Array<{ value: string; label: string; desc: string }> = [
  { value: '', label: '未配置', desc: '买家付款后不触发自动发货，需手动处理' },
  { value: 'auto_confirm', label: '确认发货', desc: '自动确认发货，平台确认后发送卡券' },
  { value: 'confirm_before_send', label: '先发货后发卡', desc: '确认发货成功后才发送卡券，确认失败不发送' },
  { value: 'send_before_confirm', label: '先发卡后发货', desc: '先发送卡券，确认送达后再确认发货' },
  { value: 'only_send_card', label: '只发卡券', desc: '只发送卡券，平台保持待发货状态' },
]

interface DeliveryModeModalProps {
  cookieId: string
  itemId: string
  itemTitle?: string
  currentMode: string
  /** 保存成功后的回调（mode 为最终生效的模式） */
  onSaved: (mode: string) => void
  onClose: () => void
}

export function DeliveryModeModal({
  cookieId,
  itemId,
  itemTitle,
  currentMode,
  onSaved,
  onClose,
}: DeliveryModeModalProps) {
  const addToast = useUIStore((s) => s.addToast)
  const [selected, setSelected] = useState(currentMode)
  const [saving, setSaving] = useState(false)

  const handleSave = async () => {
    if (saving) return
    if (selected === currentMode) {
      onClose()
      return
    }
    try {
      setSaving(true)
      await updateItemDeliveryMode(cookieId, itemId, selected)
      const label = MODE_OPTIONS.find((opt) => opt.value === selected)?.label || selected
      addToast({ type: 'success', message: `自动发货模式已设为：${label}` })
      onSaved(selected)
      onClose()
    } catch {
      addToast({ type: 'error', message: '保存自动发货模式失败' })
    } finally {
      setSaving(false)
    }
  }

  return (
        <Modal
      open
      title={<><CheckCircle className="w-4 h-4 flex-shrink-0" /> 自动发货模式</>}
      onCancel={onClose}
      className="max-w-md"
      bodyClassName="space-y-3"
      footer={
        <>
          <Button type="default" onClick={onClose} disabled={saving}>
            取消
          </Button>
          <Button type="primary" onClick={handleSave} disabled={saving}>
            {saving && <Loader2 className="w-4 h-4 animate-spin" />}
            保存
          </Button>
        </>
      }
    >
      {/* 商品信息 */}
      <div className="rounded-lg bg-gray-50 dark:bg-gray-700/50 px-3 py-2 text-sm">
        <div className="truncate text-gray-700 dark:text-gray-200" title={itemTitle}>
          {itemTitle || '未命名商品'}
        </div>
        <div className="text-xs text-gray-400 mt-0.5">商品ID：{itemId}</div>
      </div>

      {/* 模式选项列表 */}
      <div className="space-y-1.5">
        {MODE_OPTIONS.map((opt) => (
          <button
            key={opt.value || 'none'}
            type="button"
            disabled={saving}
            onClick={() => setSelected(opt.value)}
            className={`w-full flex items-start gap-2.5 px-3 py-2.5 rounded-lg border text-left transition-colors ${
              selected === opt.value
                ? 'border-blue-500 bg-blue-50 dark:bg-blue-900/20'
                : 'border-slate-200 dark:border-slate-600 hover:bg-slate-50 dark:hover:bg-slate-700/50'
            } ${saving ? 'opacity-60 cursor-not-allowed' : ''}`}
          >
            <span
              className={`mt-0.5 w-4 h-4 rounded-full border-2 flex-shrink-0 flex items-center justify-center ${
                selected === opt.value ? 'border-blue-500' : 'border-slate-300 dark:border-slate-500'
              }`}
            >
              {selected === opt.value && <span className="w-2 h-2 rounded-full bg-blue-500" />}
            </span>
            <span className="min-w-0">
              <span className="block text-sm font-medium text-slate-800 dark:text-slate-100">{opt.label}</span>
              <span className="block text-xs text-gray-500 dark:text-gray-400 mt-0.5">{opt.desc}</span>
            </span>
          </button>
        ))}
      </div>
    </Modal>
  )
}
