/**
 * 在线聊天工作台 - 订单改价弹窗
 *
 * 仅待付款订单可改价；输入新价格（元），提交后由父组件调用改价接口。
 */
import { useEffect, useState } from 'react'
import { Loader2, X } from 'lucide-react'
import NumberInput from '@/components/common/form/NumberInput'
import FieldHint from '@/components/common/form/FieldHint'

interface AdjustPriceModalProps {
  /** 弹窗是否打开 */
  open: boolean
  /** 订单号 */
  orderNo: string
  /** 商品标题（展示用） */
  itemTitle?: string
  /** 当前订单金额（元，展示用） */
  currentAmount?: string
  /** 提交中 */
  submitting: boolean
  onClose: () => void
  /** 确认改价，参数为新价格（元字符串） */
  onSubmit: (newPrice: string) => void
}

export function AdjustPriceModal({
  open,
  orderNo,
  itemTitle,
  currentAmount,
  submitting,
  onClose,
  onSubmit,
}: AdjustPriceModalProps) {
  const [price, setPrice] = useState('')

  // 打开时清空输入，避免残留上一次的值
  useEffect(() => {
    if (open) setPrice('')
  }, [open, orderNo])

  if (!open) return null

  // 校验：最多两位小数的正数
  const trimmed = price.trim()
  const priceValid = /^\d+(\.\d{1,2})?$/.test(trimmed) && Number(trimmed) > 0
  const canSubmit = priceValid && !submitting

  return (
    <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/40" onClick={onClose}>
      <div
        className="w-[320px] max-w-[90vw] rounded-2xl bg-white p-5 shadow-xl dark:bg-gray-800"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between">
          <span className="text-base font-medium text-gray-900 dark:text-gray-100">订单改价</span>
          <button onClick={onClose} className="rounded p-1 text-gray-400 hover:bg-gray-100 hover:text-gray-600 dark:hover:bg-gray-700" title="关闭">
            <X className="h-4 w-4" />
          </button>
        </div>
        <div className="mt-3 space-y-1.5 text-xs text-gray-500 dark:text-gray-400">
          <p className="truncate" title={itemTitle}>{itemTitle || '未知商品'}</p>
          <p>
            当前价格：<span className="font-medium text-gray-700 dark:text-gray-200">{currentAmount ? `¥${currentAmount}` : '未获取'}</span>
            <span className="ml-2 font-mono text-[11px] text-gray-400">#{orderNo}</span>
          </p>
        </div>
        <div className="mt-3">
          <NumberInput
            value={price}
            onChange={setPrice}
            min={0.01}
            max={999999}
            step={0.01}
            placeholder="输入新价格"
            prefix="¥"
            disabled={submitting}
          />
          {!priceValid && trimmed !== '' && (
            <FieldHint error="请输入大于 0、最多两位小数的金额" />
          )}
        </div>
        <div className="mt-4 flex gap-2.5">
          <button
            onClick={onClose}
            disabled={submitting}
            className="flex-1 rounded-full bg-gray-100 py-2 text-sm text-gray-600 hover:bg-gray-200 disabled:opacity-50 dark:bg-gray-700 dark:text-gray-300 dark:hover:bg-gray-600"
          >
            取消
          </button>
          <button
            onClick={() => canSubmit && onSubmit(trimmed)}
            disabled={!canSubmit}
            className="flex-1 rounded-full bg-blue-500 py-2 text-sm font-medium text-white hover:bg-blue-600 disabled:opacity-50"
          >
            {submitting ? <Loader2 className="h-4 w-4 mx-auto animate-spin" /> : '确认改价'}
          </button>
        </div>
      </div>
    </div>
  )
}
