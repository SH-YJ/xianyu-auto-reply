import { useState, useSyncExternalStore } from 'react'
import { Tag } from '@/components/common/display/Tag'
import { Button } from '@/components/common/form/Button'
import { Input } from '@/components/common/form/Input'
import { Check, Loader2, RotateCcw, X } from 'lucide-react'
import { updateOrderCostPrice, type UpdateOrderCostPriceResponse } from '@/api/orders/orders'
import type { Order } from '@/types'

type CostPricePatch = NonNullable<UpdateOrderCostPriceResponse['data']>

// 当前处于成本价编辑态的订单 id（null = 未在编辑）。
// 放在组件外部而不是 Orders 的 state：进入/退出编辑只让受影响的那个成本价格子重渲染。
// 若放进 Orders 的 state，每次点击/输入都会带着整张订单表（默认 100 行）重渲染，
// 实测单次 75~150ms，表现为点击成本输入框后掉帧。
let editingOrderId: string | null = null
// 保存请求进行中的标记（不参与渲染）：保存期间不允许再进入编辑
let saving = false
const listeners = new Set<() => void>()

function subscribeEditing(listener: () => void) {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

function getEditingOrderId() {
  return editingOrderId
}

function setEditingOrderId(orderId: string | null) {
  if (editingOrderId === orderId) return
  editingOrderId = orderId
  listeners.forEach((listener) => listener())
}

// 行内编辑时的单件成本预览：输入框填的是「整单成本」，按数量折成单件。
// 仅用于展示（落库折算由后端完成），输入为空或非数字时返回 null 不显示预览
const previewUnitCost = (draft: string, quantity: number) => {
  const total = Number(draft)
  if (draft.trim() === '' || !Number.isFinite(total)) return null
  return (total / quantity).toFixed(2)
}

interface CostPriceCellProps {
  order: Order
  // 保存成功后就地更新这一行（成本价 / 手续费 / 利润），无需重新拉取列表
  onSaved: (orderId: string, patch: CostPricePatch) => void
  onToast: (toast: { type: 'success' | 'error'; message: string }) => void
}

export function CostPriceCell({ order, onSaved, onToast }: CostPriceCellProps) {
  const currentEditingId = useSyncExternalStore(subscribeEditing, getEditingOrderId)
  const editing = currentEditingId === order.id
  const [draft, setDraft] = useState('')
  const [savingRow, setSavingRow] = useState(false)

  const isOverride = order.cost_price_source === 'order'
  const isSnapshot = order.cost_price_source === 'snapshot'
  const isMultiQuantity = (order.quantity || 0) > 1
  const sourceLabel = isOverride
    ? '手工覆盖'
    : isSnapshot
      ? '下单快照'
      : order.cost_price_source === 'item'
        ? '商品当前价（无快照）'
        : '未设置'

  const startEdit = () => {
    if (saving) return
    setDraft(String(order.cost_price ?? '0.00'))
    setEditingOrderId(order.id)
  }

  const cancelEdit = () => {
    if (savingRow) return
    setEditingOrderId(null)
  }

  // 保存订单成本价；clearOverride=true 表示清除手工覆盖，回到下单快照成本价
  const save = async (clearOverride = false) => {
    if (savingRow) return
    let cost: number | null = null
    if (!clearOverride) {
      const value = draft.trim()
      const parsed = Number(value)
      if (value === '' || Number.isNaN(parsed) || parsed < 0) {
        onToast({ type: 'error', message: '成本价需为不小于 0 的数字' })
        return
      }
      cost = parsed
    }
    setSavingRow(true)
    saving = true
    try {
      const result = await updateOrderCostPrice(order.id, cost)
      if (result.success && result.data) {
        onSaved(order.id, result.data)
        setEditingOrderId(null)
        onToast({
          type: 'success',
          message: result.message || (clearOverride ? '已清除手工覆盖' : '订单成本价已更新'),
        })
      } else {
        onToast({ type: 'error', message: result.message || '成本价更新失败' })
      }
    } catch {
      onToast({ type: 'error', message: '成本价更新失败' })
    } finally {
      saving = false
      setSavingRow(false)
    }
  }

  // 展示态按钮。编辑态下同一份内容以不可见形式占位，保证列宽与展示态完全一致
  const renderTrigger = (hidden: boolean) => (
    <Button type="ghost"
      onClick={hidden ? undefined : startEdit}
      tabIndex={hidden ? -1 : undefined}
      aria-hidden={hidden || undefined}
      className={`!p-0 hover:bg-transparent font-medium hover:underline ${
        isOverride ? 'text-amber-600 dark:text-amber-400' : 'text-emerald-600 dark:text-emerald-400'
      }${hidden ? ' invisible pointer-events-none' : ''}`}
      title={
        isMultiQuantity
          ? `${sourceLabel}；整单成本，单件 ¥${order.cost_unit_price || '0.00'} × ${order.quantity}；点击编辑`
          : `${sourceLabel}；成本合计 ¥${(Number(order.cost_price || 0) * (order.quantity || 0)).toFixed(2)}；点击编辑`
      }
    >
      ¥{order.cost_price || '0.00'}
      {isOverride && (
        <Tag color="amber" className="ml-1">
          手工
        </Tag>
      )}
      {isSnapshot && (
        <Tag color="emerald" className="ml-1">
          快照
        </Tag>
      )}
      {order.cost_price_source === 'item' && (
        <Tag color="slate" className="ml-1">
          商品
        </Tag>
      )}
    </Button>
  )

  const unitPreview = isMultiQuantity ? previewUnitCost(draft, order.quantity) : null

  return (
    <>
      {renderTrigger(editing)}
      {editing && (
        // 编辑器绝对定位浮在单元格上：比单元格宽也不改变列宽，不会带得整张表重排。
        // left-3 对齐单元格内文字的起始位置；层级压在表头（z-30）和右侧固定操作列（z-40）之下
        <div className="absolute left-3 top-1/2 -translate-y-1/2 z-20 flex items-center gap-1 rounded-md bg-white p-1 shadow-md dark:bg-slate-800">
          <Input
            type="number"
            min="0"
            step="0.01"
            title="整单成本价（单件成本 × 数量）"
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                // 订单手工覆盖状态下清空输入并回车 = 清除手工覆盖，回到下单快照成本价
                if (draft.trim() === '' && isOverride) {
                  save(true)
                } else {
                  save()
                }
              }
              if (event.key === 'Escape') cancelEdit()
            }}
            disabled={savingRow}
            autoFocus
            className="w-[72px] px-2 py-1 text-xs border-blue-300 dark:border-blue-700"
          />
          <Button type="ghost"
            onClick={() => save()}
            disabled={savingRow}
            className="!p-1 rounded hover:bg-green-100 dark:hover:bg-green-900/30 disabled:opacity-50"
            title="保存成本价"
          >
            {savingRow
              ? <Loader2 className="w-3 h-3 animate-spin text-green-600" />
              : <Check className="w-3 h-3 text-green-600" />}
          </Button>
          {isOverride && (
            <Button type="ghost"
              onClick={() => save(true)}
              disabled={savingRow}
              className="!p-1 rounded hover:bg-amber-100 dark:hover:bg-amber-900/30 disabled:opacity-50"
              title="清除手工覆盖（回到下单快照成本价）"
          >
              <RotateCcw className="w-3 h-3 text-amber-600" />
            </Button>
          )}
          <Button type="ghost"
            onClick={cancelEdit}
            disabled={savingRow}
            className="!p-1 rounded hover:bg-gray-100 dark:hover:bg-slate-700 disabled:opacity-50"
            title="取消"
          >
            <X className="w-3 h-3 text-gray-500" />
          </Button>
          {unitPreview !== null && (
            <span className="pr-1 text-xs text-slate-400 dark:text-slate-500">
              单件 ¥{unitPreview} × {order.quantity}
            </span>
          )}
        </div>
      )}
    </>
  )
}
