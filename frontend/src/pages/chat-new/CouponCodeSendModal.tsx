import { Modal } from '@/components/common/feedback/Modal'
import { Tag } from '@/components/common/display/Tag'
import { PlatformTag } from '@/components/common/business/PlatformTag'
import { Checkbox } from '@/components/common/form/Checkbox'
import { Button } from '@/components/common/form/Button'
/**
 * 发码发券弹窗（订单维度）
 *
 * 在客户订单的「发货」区域打开：自动匹配订单商品的可用券码，按订单规格
 * 排序展示（匹配的在前、不符的带标签供人工兜底），勾选多张后生成二维码
 * 图片发送给买家，发送成功的券码立即标记核销并绑定该订单号。
 */
import { useEffect, useMemo, useState } from 'react'
import { ChevronDown, ChevronRight, Loader2, QrCode } from 'lucide-react'
import {
  getAvailableGroupBuyCodes,
  sendGroupBuyCodes,
  type GroupBuyCode,
} from '@/api/cards/groupBuyCodes'
import { useUIStore } from '@/store/uiStore'

// 与后端单次发送上限保持一致
const MAX_SEND_COUNT = 20

/**
 * 订单金额：xy_orders.amount 是订单总额（单价×数量），统一展示两位小数；非法值原样展示。
 */
function formatOrderAmount(amount: string): string {
  const value = Number(amount)
  return Number.isFinite(value) ? value.toFixed(2) : amount
}

interface SendResultSummary {
  successCount: number
  failCount: number
  details: { code: string; success: boolean; message: string }[]
}

interface CouponCodeSendModalProps {
  accountId: string
  cid: string
  toUserId: string
  itemId?: string
  itemTitle?: string
  /** 绑定的订单号：发送成功的券码会写入该订单号与买家ID */
  orderNo?: string
  /** 订单规格：匹配规则与自动发货一致——有规格只匹配同规格券码，无规格只匹配无规格券码 */
  orderSpecName?: string
  orderSpecValue?: string
  /** 订单总额与购买数量：红色标注，提醒按数量发够券码，避免多数量订单漏发 */
  orderAmount?: string
  orderQuantity?: number
  onClose: () => void
  /** 发送成功后回传图片信息，供聊天区即时展示 */
  onSent: (messages: { imageUrl: string; messageId: string }[]) => void
}

export function CouponCodeSendModal({
  accountId,
  cid,
  toUserId,
  itemId,
  itemTitle,
  orderNo,
  orderSpecName,
  orderSpecValue,
  orderAmount,
  orderQuantity,
  onClose,
  onSent,
}: CouponCodeSendModalProps) {
  const addToast = useUIStore((s) => s.addToast)
  const [loading, setLoading] = useState(true)
  const [codes, setCodes] = useState<GroupBuyCode[]>([])
  const [selectedIds, setSelectedIds] = useState<Set<number>>(new Set())
  const [sending, setSending] = useState(false)
  const [sendResult, setSendResult] = useState<SendResultSummary | null>(null)

  useEffect(() => {
    let cancelled = false
    const load = async () => {
      if (!accountId || !itemId) {
        setLoading(false)
        return
      }
      try {
        setLoading(true)
        const list = await getAvailableGroupBuyCodes(accountId, itemId)
        if (!cancelled) setCodes(list)
      } catch {
        if (!cancelled) addToast({ type: 'error', message: '加载可用券码失败' })
      } finally {
        if (!cancelled) setLoading(false)
      }
    }
    void load()
    return () => { cancelled = true }
  }, [accountId, itemId]) // eslint-disable-line react-hooks/exhaustive-deps

  const toggleCode = (id: number) => {
    setSelectedIds((prev) => {
      const next = new Set(prev)
      if (next.has(id)) {
        next.delete(id)
      } else {
        if (next.size >= MAX_SEND_COUNT) {
          addToast({ type: 'warning', message: `单次最多发送 ${MAX_SEND_COUNT} 张券码` })
          return prev
        }
        next.add(id)
      }
      return next
    })
  }

  // 规格匹配规则与自动发货一致：订单带规格只认同规格券码，无规格只认无规格券码
  const hasOrderSpec = !!(orderSpecName || orderSpecValue)
  const specMatchesOrder = (code: GroupBuyCode) => {
    if (hasOrderSpec) {
      return (code.spec_name || '') === (orderSpecName || '') && (code.spec_value || '') === (orderSpecValue || '')
    }
    return !(code.spec_name || code.spec_value)
  }

  // 默认只展示规格匹配的券码，其他规格折叠（改价/组合购买需发多规格时再展开人工核对）
  const { matchedCodes, otherCodes } = useMemo(() => {
    return {
      matchedCodes: codes.filter(specMatchesOrder),
      otherCodes: codes.filter((c) => !specMatchesOrder(c)),
    }
  }, [codes, orderSpecName, orderSpecValue]) // eslint-disable-line react-hooks/exhaustive-deps
  const [showOtherCodes, setShowOtherCodes] = useState(false)
  // 无任何匹配券码时自动展开，避免列表看起来是空的
  const otherExpanded = showOtherCodes || matchedCodes.length === 0

  const handleSelectAll = () => {
    const allMatchedSelected = matchedCodes.length > 0 && matchedCodes.every((c) => selectedIds.has(c.id))
    if (allMatchedSelected) {
      setSelectedIds(new Set())
      return
    }
    setSelectedIds(new Set(matchedCodes.slice(0, MAX_SEND_COUNT).map((c) => c.id)))
  }

  const renderCodeRow = (code: GroupBuyCode) => {
    const checked = selectedIds.has(code.id)
    return (
      <label
        key={code.id}
        className={`flex items-start gap-2 px-3 py-2 cursor-pointer hover:bg-gray-50 dark:hover:bg-gray-700 ${checked ? 'bg-blue-50 dark:bg-blue-900/20' : ''}`}
      >
        <Checkbox
          checked={checked}
          onChange={() => toggleCode(code.id)}
          className="mt-0.5 focus:ring-blue-400"
        />
        <div className="min-w-0 flex-1">
          <div className="font-mono text-sm break-all">
            {code.code}
            {code.platform && (
              <PlatformTag platform={code.platform} className="ml-2 align-middle" />
            )}
            {(code.spec_name || code.spec_value) && (
              <Tag color="purple" className="ml-2 whitespace-nowrap align-middle">
                {code.spec_name}:{code.spec_value}
              </Tag>
            )}
          </div>
          {code.qr_content && code.qr_content !== code.code && (
            <div className="text-xs text-gray-400 mt-0.5 truncate font-mono" title={code.qr_content}>
              二维码：{code.qr_content}
            </div>
          )}
          {code.remark && (
            <div className="text-xs text-gray-400 mt-0.5 truncate" title={code.remark}>
              备注：{code.remark}
            </div>
          )}
        </div>
      </label>
    )
  }

  const handleSend = async () => {
    if (sending) return
    if (selectedIds.size === 0) {
      addToast({ type: 'warning', message: '请至少选择一个券码' })
      return
    }
    try {
      setSending(true)
      setSendResult(null)
      const res = await sendGroupBuyCodes({
        account_id: accountId,
        cid,
        to_user_id: toUserId,
        code_ids: Array.from(selectedIds),
        item_id: itemId,
        order_no: orderNo,
      })
      addToast({ type: res.success ? 'success' : 'error', message: res.message || '发送完成' })

      const results = res.data?.results || []
      const sent = results
        .filter((item) => item.success && item.image_url)
        .map((item) => ({ imageUrl: item.image_url as string, messageId: item.message_id || '' }))
      if (sent.length > 0) onSent(sent)

      const summary: SendResultSummary = {
        successCount: res.data?.success_count ?? results.filter((item) => item.success).length,
        failCount: res.data?.fail_count ?? results.filter((item) => !item.success).length,
        details: results.map((item) => ({
          code: item.code,
          success: item.success,
          message: item.message,
        })),
      }
      setSendResult(summary)

      if (res.success && summary.failCount === 0) {
        // 全部成功：直接关闭
        onClose()
        return
      }
      // 有失败：刷新可用列表（成功券码已核销消失），清空选择，保留弹窗便于重试
      const list = await getAvailableGroupBuyCodes(accountId, itemId || '')
      setCodes(list)
      setSelectedIds(new Set())
    } catch (e: any) {
      addToast({ type: 'error', message: e?.message || '发送失败' })
    } finally {
      setSending(false)
    }
  }

  return (
        <Modal
      open
      title={<>发码发券</>}
      onCancel={onClose}
      className="max-w-lg"
      bodyClassName="space-y-3"
      footer={
        <>
          <Button type="default" onClick={onClose} disabled={sending}>
            取消
          </Button>
          <Button type="primary"
            onClick={handleSend}
            disabled={sending || !itemId || selectedIds.size === 0}
          >
            {sending && <Loader2 className="w-4 h-4 animate-spin" />}
            发送并核销
          </Button>
        </>
      }
    >
      <div className="rounded-lg bg-gray-50 dark:bg-gray-700/50 px-3 py-2 text-sm">
        <div className="truncate text-gray-700 dark:text-gray-200" title={itemTitle}>
          {itemTitle || '当前会话商品'}
        </div>
        {(orderAmount || orderQuantity !== undefined) && (
          <div className="mt-1 flex items-center gap-4 text-sm font-semibold text-red-600 dark:text-red-400">
            {orderAmount && <span>订单金额 ¥{formatOrderAmount(orderAmount)}</span>}
            {orderQuantity !== undefined && <span>购买数量 {orderQuantity > 0 ? orderQuantity : 1}</span>}
          </div>
        )}
        {itemId && <div className="text-xs text-gray-400 mt-0.5">商品ID：{itemId}</div>}
        {hasOrderSpec && (
          <div className="text-xs text-gray-400 mt-0.5 truncate" title={`${orderSpecName}:${orderSpecValue}`}>
            订单规格：{orderSpecName}:{orderSpecValue}
          </div>
        )}
        {orderNo && (
          <div className="text-xs text-gray-400 mt-0.5 truncate" title={orderNo}>
            订单号：{orderNo}
          </div>
        )}
      </div>

      {sendResult && (
        <div className="rounded-lg border border-slate-200 dark:border-slate-700 p-3 space-y-2">
          <div className="flex items-center gap-4 text-sm">
            <span className="text-emerald-600">发送成功 {sendResult.successCount} 张</span>
            <span className={sendResult.failCount > 0 ? 'text-red-500' : 'text-gray-500'}>
              失败 {sendResult.failCount} 张
            </span>
          </div>
          {sendResult.failCount > 0 && (
            <div className="max-h-32 overflow-y-auto rounded bg-red-50 dark:bg-red-900/10 p-2 space-y-1">
              {sendResult.details
                .filter((item) => !item.success)
                .map((item, index) => (
                  <div key={index} className="text-xs text-red-600 dark:text-red-400 break-all">
                    <span className="font-mono">{item.code}</span>
                    <span className="ml-2">（{item.message || '发送失败'}）</span>
                  </div>
                ))}
            </div>
          )}
        </div>
      )}

      {!itemId ? (
        <p className="text-sm text-gray-500 py-6 text-center">
          当前会话未识别到商品，无法匹配券码
        </p>
      ) : loading ? (
        <div className="flex justify-center py-8">
          <Loader2 className="w-5 h-5 animate-spin text-blue-500" />
        </div>
      ) : codes.length === 0 ? (
        <div className="text-center py-8 text-sm text-gray-500">
          <QrCode className="w-8 h-8 mx-auto mb-2 text-gray-300" />
          该商品暂无可用的团购券码
        </div>
      ) : (
        <>
          {matchedCodes.length === 0 && (
            <div className="rounded-lg border border-amber-200 bg-amber-50 dark:border-amber-500/30 dark:bg-amber-900/20 px-3 py-2 text-xs text-amber-700 dark:text-amber-300">
              {hasOrderSpec
                ? `订单规格「${orderSpecName}:${orderSpecValue}」暂无匹配的可用券码，请展开其他规格人工核对`
                : '订单无规格，暂无「不区分规格」的可用券码，请展开其他规格人工核对'}
            </div>
          )}
          <div className="flex items-center justify-between text-xs text-gray-500">
            <span>
              {otherCodes.length > 0
                ? `规格匹配 ${matchedCodes.length} 个`
                : `可用券码 ${codes.length} 个`}
              ，已选 {selectedIds.size} 个
            </span>
            <button
              onClick={handleSelectAll}
              disabled={matchedCodes.length === 0}
              className="text-blue-500 hover:underline disabled:text-gray-300 disabled:cursor-not-allowed"
              title={otherCodes.length > 0 ? '全选仅勾选规格匹配的券码' : undefined}
            >
              {matchedCodes.length > 0 && matchedCodes.every((c) => selectedIds.has(c.id)) ? '取消全选' : '全选'}
            </button>
          </div>
          <div className="max-h-64 overflow-y-auto rounded-lg border border-gray-200 dark:border-gray-700 divide-y divide-gray-100 dark:divide-gray-700">
            {matchedCodes.map(renderCodeRow)}
            {otherCodes.length > 0 && (
              <>
                <button
                  onClick={() => setShowOtherCodes((v) => !v)}
                  className={`w-full flex items-center gap-1.5 px-3 py-2 text-xs bg-gray-50 dark:bg-gray-700/50 hover:bg-gray-100 dark:hover:bg-gray-700 transition-colors ${
                    otherExpanded ? 'text-amber-600 dark:text-amber-300' : 'text-gray-500'
                  }`}
                  title="与订单规格不符，默认折叠避免误发；改价/组合购买等场景确需发送时再展开"
                >
                  {otherExpanded ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronRight className="w-3.5 h-3.5" />}
                  其他规格券码 {otherCodes.length} 个
                </button>
                {otherExpanded && otherCodes.map(renderCodeRow)}
              </>
            )}
          </div>
          <p className="text-xs text-amber-600">
            发送成功后券码将立即标记为已核销并绑定该订单，不可再次发送
          </p>
        </>
      )}
    </Modal>
  )
}
