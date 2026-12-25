import { useEffect, useState } from 'react'
import { Checkbox } from '@/components/common/form/Checkbox'
import { Button } from '@/components/common/form/Button'
import { Input } from '@/components/common/form/Input'
import { Form } from '@/components/common/form/Form'
import { Modal } from '@/components/common/feedback/Modal'
import { ITEM_AUTO_RELIST_STATUS_CLASS } from '@/constants/enums'
import { AlertTriangle, CheckCircle2, Loader2 } from 'lucide-react'

import {
  getItemAutoRelistConfig,
  saveItemAutoRelistConfig,
  type ItemAutoRelistConfig,
} from '@/api/items/items'
import { useUIStore } from '@/store/uiStore'
import { getApiErrorMessage } from '@/utils/apiError'
import type { Item } from '@/types'

interface Props {
  item: Item
  onClose: () => void
  onSaved?: (config: ItemAutoRelistConfig) => void
}



export function ItemAutoRelistModal({ item, onClose, onSaved }: Props) {
  const addToast = useUIStore((s) => s.addToast)
  const [autoRelistForm] = Form.useForm()
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [enabled, setEnabled] = useState(Boolean(item.auto_relist_enabled))
  const [delaySeconds, setDelaySeconds] = useState(String(item.auto_relist_delay_seconds || 60))
  const [config, setConfig] = useState<ItemAutoRelistConfig | null>(null)

  const itemTitle = item.item_title || item.title || item.item_id

  useEffect(() => {
    let cancelled = false
    getItemAutoRelistConfig(item.cookie_id, item.item_id)
      .then((response) => {
        if (cancelled) return
        if (!response.success || !response.data) {
          addToast({ type: 'error', message: response.message || '自动上架配置加载失败' })
          return
        }
        setConfig(response.data)
        setEnabled(Boolean(response.data.enabled))
        setDelaySeconds(String(response.data.delay_seconds || 60))
      })
      .catch((error) => {
        if (!cancelled) {
          addToast({ type: 'error', message: getApiErrorMessage(error, '自动上架配置加载失败，请重试') })
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [item.cookie_id, item.item_id, addToast])

  const handleSave = async () => {
    // Ant 风格：提交时统一校验，错误直接显示在对应控件下方（仅在启用时校验等待秒数）
    if (enabled && !autoRelistForm.validate()) {
      return
    }
    setSaving(true)
    try {
      const response = await saveItemAutoRelistConfig(item.cookie_id, item.item_id, {
        enabled,
        delay_seconds: Number(delaySeconds) || 60,
      })
      if (!response.success || !response.data) {
        addToast({ type: 'error', message: response.message || '保存失败' })
        return
      }
      addToast({ type: 'success', message: response.message || '自动上架配置已保存' })
      setConfig(response.data)
      onSaved?.(response.data)
      onClose()
    } catch (error) {
      addToast({ type: 'error', message: getApiErrorMessage(error, '保存失败，请重试') })
    } finally {
      setSaving(false)
    }
  }

  const statusKey = config?.status || 'disabled'
  const isError = statusKey === 'error'

  return (
        <Modal
      open
      title={
        <>
          <div>
                      <h2 className="modal-title">自动上架</h2>
                      <p className="mt-1 max-w-md truncate text-xs text-slate-500" title={itemTitle}>
                        {itemTitle}
                      </p>
                    </div>
        </>
      }
      onCancel={onClose}
      zIndex={50}
      className="max-w-xl"
      bodyClassName="space-y-4"
      footer={
        <>
          <Button type="default" onClick={onClose} disabled={saving}>
            关闭
          </Button>
          <Button type="primary"
            onClick={handleSave}
            disabled={loading || saving}
          >
            {saving && <Loader2 className="h-4 w-4 animate-spin" />}
            {saving ? '保存中' : enabled ? '保存并启用' : '保存并关闭'}
          </Button>
        </>
      }
    >
      {loading ? (
        <div className="flex items-center justify-center py-16 text-slate-500">
          <Loader2 className="mr-2 h-5 w-5 animate-spin" />
          加载配置中
        </div>
      ) : (
        <Form form={autoRelistForm}>
          <div className="rounded-lg border border-blue-200 bg-blue-50 p-3 text-sm text-blue-800 dark:border-blue-800 dark:bg-blue-950/30 dark:text-blue-200">
            商品成交并被平台下架后，系统会等商品确实下架，再调用闲鱼接口把同一个商品重新上架，商品ID和链接保持不变。
            保存并启用后会立即检查一次，之后由「商品自动上架任务」持续监听。
          </div>

          <label className="flex items-center justify-between rounded-lg border border-blue-200 bg-blue-50/60 p-3 dark:border-blue-800 dark:bg-blue-950/20">
            <div>
              <p className="font-medium text-slate-800 dark:text-slate-100">启用自动上架</p>
              <p className="text-xs text-slate-500">关闭后保留配置，不再自动恢复在售。</p>
            </div>
            <Checkbox
              checked={enabled}
              onChange={(event) => setEnabled(event.target.checked)}
              className="h-5 w-5"
            />
          </label>

                    <Form.Item
            label={<>成交后等待（秒）</>}
            name="delaySeconds"
            required
            rules={[
              { required: true, message: '请输入成交后等待秒数' },
              {
                validator: (value) => {
                  const text = String(value ?? '').trim()
                  if (!text) return '请输入成交后等待秒数'
                  const number = Number(text)
                  if (!Number.isInteger(number) || number < 5) {
                    return '成交后等待秒数需为不小于 5 的整数'
                  }
                  return undefined
                },
              },
            ]}
          >
            <Input
              type="number"
              inputMode="numeric"
              min={5}
              step={1}
              disabled={!enabled}
              value={delaySeconds}
              placeholder="请输入等待秒数"
              onChange={(event) => setDelaySeconds(event.target.value)}
            />
            <p className="mt-1 text-xs text-slate-500">成交后等待该时间再确认商品是否已下架，避免平台状态延迟导致误判，最小 5 秒。</p>
          </Form.Item>

          <div className="rounded-lg border border-blue-200 bg-blue-50 p-3 text-xs text-blue-800 dark:border-blue-800 dark:bg-blue-950/30 dark:text-blue-200">
            接口风控时的通知文案，请在「通知渠道」页面的「自动上架风控模板」中配置。
          </div>

          {config && (
            <div className={`rounded-lg border p-3 text-sm ${ITEM_AUTO_RELIST_STATUS_CLASS[statusKey] || ITEM_AUTO_RELIST_STATUS_CLASS.disabled}`}>
              <div className="flex items-center gap-2 font-medium">
                {isError ? <AlertTriangle className="h-4 w-4" /> : <CheckCircle2 className="h-4 w-4" />}
                当前状态：{config.status_text || config.status}
              </div>
              {config.last_order_no && <p className="mt-1 break-all text-xs">最近触发订单：{config.last_order_no}</p>}
              {config.last_relisted_at && (
                <p className="mt-1 text-xs">
                  最近上架成功：{new Date(config.last_relisted_at).toLocaleString('zh-CN')}
                </p>
              )}
              {config.last_error && <p className="mt-1 break-words text-xs">{config.last_error}</p>}
            </div>
          )}
        </Form>
      )}
    </Modal>
  )
}

export default ItemAutoRelistModal
