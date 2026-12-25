/**
 * 商品改价弹窗组件（鱼小铺与普通账号均支持）
 *
 * 功能：
 * 1. 挂载时按商品规格预填价格与库存：存在规格明细（item_sku_list）按多规格表单处理，
 *    否则按单价格式（价格去掉货币符号、库存取 item_quantity）
 * 2. 多规格逐条校验价格大于 0、库存不为负数；单价同样校验后一并提交（updateItemPrice）
 *
 * 说明：父组件按 `item && <ItemPriceModal/>` 条件挂载本组件，
 * 关闭即卸载，表单状态随卸载自动重置（与原打开弹窗时的预填逻辑等价）。
 */
import { useState } from 'react'
import { Button } from '@/components/common/form/Button'
import { Input } from '@/components/common/form/Input'
import { Modal } from '@/components/common/feedback/Modal'
import { updateItemPrice } from '@/api/items/items'
import { useUIStore } from '@/store/uiStore'
import type { Item } from '@/types'

// 平台返回的 item_price 可能不带货币符号（如手动改价后同步回来），统一补齐 ¥
const formatItemPrice = (
  itemPrice: string | number | null | undefined,
  price: string | number | null | undefined,
): string => {
  const raw = itemPrice !== undefined && itemPrice !== null && String(itemPrice).trim() !== ''
    ? String(itemPrice).trim()
    : (price !== undefined && price !== null && String(price).trim() !== '' ? String(price).trim() : '')
  if (!raw) return '-'
  return /^[¥￥]/.test(raw) ? raw : `¥${raw}`
}

interface Props {
  item: Item
  onClose: () => void
  onSaved: () => void | Promise<void>
}

export function ItemPriceModal({ item, onClose, onSaved }: Props) {
  const addToast = useUIStore((s) => s.addToast)
  // 是否多规格改价（存在规格明细即按多规格处理）
  const isMultiSpec = (item.item_sku_list?.length ?? 0) > 0

  const [priceSingle, setPriceSingle] = useState<{ price: string; quantity: string }>(() => {
    if (isMultiSpec) {
      return { price: '', quantity: '' }
    }
    const priceNum = String(item.item_price || item.price || '').replace(/[^\d.]/g, '')
    return {
      price: priceNum,
      quantity:
        item.item_quantity !== undefined && item.item_quantity !== null
          ? String(item.item_quantity)
          : '',
    }
  })
  const [priceSkus, setPriceSkus] = useState<
    Array<{ sku_id: string; label: string; price: string; quantity: string }>
  >(() => {
    if (!isMultiSpec) {
      return []
    }
    return (item.item_sku_list || []).map((sku) => ({
      sku_id: sku.sku_id,
      label: (sku.specs || []).map((s) => `${s.name}：${s.value}`).join('，') || sku.sku_id,
      price: sku.price ? String(sku.price) : '',
      quantity: sku.quantity !== undefined && sku.quantity !== null ? String(sku.quantity) : '',
    }))
  })
  const [priceSaving, setPriceSaving] = useState(false)

  // 提交改价
  const handleSubmitPrice = async () => {
    if (!item || priceSaving) return

    const multi = isMultiSpec
    let payload
    if (multi) {
      for (const sku of priceSkus) {
        const price = Number(sku.price)
        const quantity = Number(sku.quantity)
        if (!sku.price || Number.isNaN(price) || price <= 0) {
          addToast({ type: 'error', message: `规格「${sku.label}」价格需大于0` })
          return
        }
        if (sku.quantity === '' || Number.isNaN(quantity) || quantity < 0) {
          addToast({ type: 'error', message: `规格「${sku.label}」库存不能为负数` })
          return
        }
      }
      payload = {
        skus: priceSkus.map((sku) => ({
          sku_id: sku.sku_id,
          price: Number(sku.price),
          quantity: Number(sku.quantity),
        })),
      }
    } else {
      const price = Number(priceSingle.price)
      const quantity = Number(priceSingle.quantity)
      if (!priceSingle.price || Number.isNaN(price) || price <= 0) {
        addToast({ type: 'error', message: '价格需大于0' })
        return
      }
      if (priceSingle.quantity === '' || Number.isNaN(quantity) || quantity < 0) {
        addToast({ type: 'error', message: '库存不能为负数' })
        return
      }
      payload = { price, quantity }
    }

    setPriceSaving(true)
    try {
      const result = await updateItemPrice(item.cookie_id, item.item_id, payload)
      if (!result.success) {
        addToast({ type: 'error', message: result.message || '改价失败' })
        return
      }
      addToast({ type: 'success', message: result.message || '改价成功' })
      await onSaved()
      onClose()
    } finally {
      setPriceSaving(false)
    }
  }

  return (
        <Modal
      open
      title={<>修改价格/库存</>}
      onCancel={onClose}
      className="max-w-4xl"
      bodyClassName="space-y-4"
      footer={
        <>
          <Button type="default" onClick={onClose} disabled={priceSaving}>
            关闭
          </Button>
          <Button type="primary" onClick={handleSubmitPrice} disabled={priceSaving}>
            {priceSaving ? '提交中...' : '保存'}
          </Button>
        </>
      }
    >
      {/* 商品信息卡片：标题 + 商品ID + 当前价/库存参考 */}
      <div className="rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800/60 p-4">
        <div className="font-medium text-slate-900 dark:text-slate-100 line-clamp-2 break-all">
          {item.item_title || item.title || item.item_id}
        </div>
        <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-slate-500 dark:text-slate-400">
          <span>商品ID：{item.item_id}</span>
          {(item.item_price || item.price) && (
            <span>
              当前价：
              <span className="text-amber-600 dark:text-amber-400 font-medium">
                {formatItemPrice(item.item_price, item.price)}
              </span>
            </span>
          )}
          {item.item_quantity !== undefined &&
            item.item_quantity !== null &&
            `${item.item_quantity}` !== '' && (
              <span>当前库存：{item.item_quantity}</span>
            )}
        </div>
      </div>

      {isMultiSpec ? (
        <div>
          <div className="mb-2 flex items-center justify-between">
            <span className="text-sm font-medium text-slate-700 dark:text-slate-200">
              多规格价格 / 库存
            </span>
            <span className="text-xs text-slate-400">共 {priceSkus.length} 个规格</span>
          </div>
          <div className="space-y-3 max-h-[42vh] overflow-y-auto pr-1">
            {priceSkus.map((sku, idx) => (
              <div
                key={sku.sku_id || idx}
                className="rounded-xl border border-slate-200 dark:border-slate-700 p-3"
              >
                <div
                  className="mb-2 text-sm font-medium text-slate-700 dark:text-slate-200 break-all"
                  title={sku.label}
                >
                  {sku.label}
                </div>
                <div className="grid grid-cols-2 gap-3">
                  <label className="block">
                    <span className="mb-1 block text-xs text-slate-500 dark:text-slate-400">
                      价格（元）
                    </span>
                    <div className="relative">
                      <span className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-slate-400">
                        ¥
                      </span>
                      <Input
                        type="number"
                        min="0.01"
                        step="0.01"
                        className="w-full pl-7"
                        value={sku.price}
                        onChange={(e) =>
                          setPriceSkus((prev) =>
                            prev.map((s, i) => (i === idx ? { ...s, price: e.target.value } : s)),
                          )
                        }
                      />
                    </div>
                  </label>
                  <label className="block">
                    <span className="mb-1 block text-xs text-slate-500 dark:text-slate-400">
                      库存
                    </span>
                    <Input
                      type="number"
                      min="0"
                      step="1"
                      className="w-full"
                      value={sku.quantity}
                      onChange={(e) =>
                        setPriceSkus((prev) =>
                          prev.map((s, i) => (i === idx ? { ...s, quantity: e.target.value } : s)),
                        )
                      }
                    />
                  </label>
                </div>
              </div>
            ))}
          </div>
        </div>
      ) : (
        <div className="grid grid-cols-2 gap-4">
          <label className="block">
            <span className="mb-1 block text-sm text-slate-600 dark:text-slate-300">价格（元）</span>
            <div className="relative">
              <span className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-slate-400">
                ¥
              </span>
              <Input
                type="number"
                min="0.01"
                step="0.01"
                className="w-full pl-7"
                value={priceSingle.price}
                onChange={(e) => setPriceSingle((prev) => ({ ...prev, price: e.target.value }))}
              />
            </div>
          </label>
          <label className="block">
            <span className="mb-1 block text-sm text-slate-600 dark:text-slate-300">库存</span>
            <Input
              type="number"
              min="0"
              step="1"
              className="w-full"
              value={priceSingle.quantity}
              onChange={(e) => setPriceSingle((prev) => ({ ...prev, quantity: e.target.value }))}
            />
          </label>
        </div>
      )}
    </Modal>
  )
}
