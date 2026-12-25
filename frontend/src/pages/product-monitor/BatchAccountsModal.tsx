/**
 * 批量修改监控任务账号弹窗
 *
 * 功能：
 * 1. 对勾选的多个监控任务，批量设置"采集账号"或"下单账号"
 * 2. 账号多选，确认后调用后端批量修改接口
 * 3. 允许清空（采集账号→回退兜底；下单账号→不下单），清空时二次确认
 * 说明：弹窗只能通过按钮关闭（不点击遮罩关闭）。
 */
import { useEffect, useMemo, useState } from 'react'
import { Button } from '@/components/common/form/Button'
import { Form } from '@/components/common/form/Form'
import { BATCH_ACCOUNT_FIELD_LABELS } from '@/constants/enums'
import { Loader2, X } from 'lucide-react'
import { batchUpdateListingMonitorAccounts } from '@/api/monitor/listingMonitor'
import { getAccountDetails } from '@/api/accounts/accounts'
import { ConfirmModal } from '@/components/common/feedback/ConfirmModal'
import { useUIStore } from '@/store/uiStore'
import { getApiErrorMessage } from '@/utils/apiError'
import { Select } from '@/components/common/form/Select'

interface AccountOption {
  value: string
  label: string
  enabled: boolean
}

export type BatchAccountField = 'account_ids' | 'order_account_ids'

interface BatchAccountsModalProps {
  field: BatchAccountField
  taskIds: number[]
  onClose: () => void
  onSaved: () => void
}



export function BatchAccountsModal({ field, taskIds, onClose, onSaved }: BatchAccountsModalProps) {
  const addToast = useUIStore((s) => s.addToast)
  const label = BATCH_ACCOUNT_FIELD_LABELS[field]

  const [accountOptions, setAccountOptions] = useState<AccountOption[]>([])
  const [accountLoading, setAccountLoading] = useState(false)
  const [selectedIds, setSelectedIds] = useState<string[]>([])
  const [saving, setSaving] = useState(false)
  const [showClearConfirm, setShowClearConfirm] = useState(false)

  useEffect(() => {
    const loadAccounts = async () => {
      try {
        setAccountLoading(true)
        const details = await getAccountDetails()
        setAccountOptions(
          details.map((item) => ({
            value: item.id,
            label: item.note ? `${item.note}（${item.id}）` : item.id,
            enabled: Boolean(item.enabled),
          }))
        )
      } catch (error) {
        addToast({ type: 'error', message: getApiErrorMessage(error, '加载账号列表失败') })
      } finally {
        setAccountLoading(false)
      }
    }
    void loadAccounts()
  }, [addToast])

  // 下单账号仅可选启用账号；监控账号可选全部账号
  const visibleOptions = useMemo(
    () => (field === 'order_account_ids' ? accountOptions.filter((o) => o.enabled) : accountOptions),
    [accountOptions, field]
  )

  // 账号多选选项：停用账号仅在采集账号场景可选，标签上标出状态
  const multiOptions = useMemo(
    () =>
      visibleOptions.map((opt) => ({
        value: opt.value,
        label: !opt.enabled ? `${opt.label}（已停用）` : opt.label,
      })),
    [visibleOptions]
  )

  const handleSave = async () => {
    // 未选任何账号：弹确认对话框，确认后清空该字段配置
    if (selectedIds.length === 0) {
      setShowClearConfirm(true)
      return
    }
    await doSave()
  }

  const doSave = async () => {
    setSaving(true)
    try {
      const result = await batchUpdateListingMonitorAccounts(taskIds, field, selectedIds)
      if (!result.success) {
        addToast({ type: 'error', message: result.message || `批量修改${label}失败` })
        return
      }
      addToast({ type: 'success', message: result.message || `批量修改${label}成功` })
      onSaved()
    } catch (error) {
      addToast({ type: 'error', message: getApiErrorMessage(error, `批量修改${label}失败`) })
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4">
      <ConfirmModal
        isOpen={showClearConfirm}
        title="确认清空"
        message={
          field === 'account_ids'
            ? `确定将 ${taskIds.length} 条监控任务的采集账号清空吗？清空后将按分类兜底链回退使用兜底采集账号（本分类→无分类→管理员）。`
            : `确定将 ${taskIds.length} 条监控任务的下单账号清空吗？清空后这些任务将不再自动下单。`
        }
        onCancel={() => setShowClearConfirm(false)}
        onConfirm={() => {
          setShowClearConfirm(false)
          void doSave()
        }}
      />

      <div className="w-full max-w-lg bg-white dark:bg-slate-800 rounded-2xl shadow-xl">
        <div className="flex items-center justify-between px-5 py-4 border-b border-slate-200 dark:border-slate-700">
          <h3 className="text-base font-semibold text-slate-800 dark:text-slate-100">
            批量修改{label}
          </h3>
          <Button type="ghost"
            onClick={onClose}
            disabled={saving}
            className="!p-1 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-700 text-slate-500 disabled:opacity-50"
          >
            <X className="w-5 h-5" />
          </Button>
        </div>

        <div className="px-5 py-4 space-y-3">
          <p className="text-sm text-slate-500 dark:text-slate-400">
            已选中 <span className="font-semibold text-blue-600 dark:text-blue-400">{taskIds.length}</span> 条监控任务，
            将统一把它们的{label}修改为下方所选账号。
          </p>

                    <Form.Item
            label={<>{label}（多选）</>}
          >
            <Select mode="multiple"
              value={selectedIds}
              onChange={setSelectedIds}
              options={multiOptions}
              placeholder={accountLoading ? '加载账号中...' : `请选择${label}`}
            />
            {field === 'order_account_ids' && (
              <p className="mt-1 text-xs text-slate-400">下单账号仅可选择启用状态的账号（私信与下单共用）。</p>
            )}
          </Form.Item>
        </div>

        <div className="flex justify-end gap-3 px-5 py-4 border-t border-slate-200 dark:border-slate-700">
          <Button type="default" onClick={onClose} disabled={saving}>
            取消
          </Button>
          <Button type="primary" onClick={() => void handleSave()} disabled={saving}>
            {saving && <Loader2 className="w-4 h-4 animate-spin" />}
            确认修改
          </Button>
        </div>
      </div>
    </div>
  )
}

export default BatchAccountsModal
