/**
 * 卡券详情弹窗组件
 *
 * 功能：以只读方式展示卡券的详细信息
 */
import { useEffect, useState } from 'react'
import { Button } from '@/components/common/form/Button'
import { Modal } from '@/components/common/feedback/Modal'
import { CARD_TYPE_LABELS } from '@/constants/enums'
import type { CardData } from '@/api/cards/cards'
import { getCardItemIds } from '@/api/cards/cards'
import { getGroupBuyCodeStats, type GroupBuyCodeStats } from '@/api/cards/groupBuyCodes'
import FieldHint from '@/components/common/form/FieldHint'



interface CardDetailModalProps {
  card: CardData
  onClose: () => void
  /** 弹窗层级，默认60 */
  zIndex?: number
}

/** 详情行组件 */
function DetailRow({ label, value, multiline }: { label: string; value: string; multiline?: boolean }) {
  return (
    <div className={multiline ? '' : 'flex items-start'}>
      <span className="text-gray-500 dark:text-gray-400 min-w-[100px] inline-block font-medium">{label}：</span>
      {multiline ? (
        <pre className="mt-1 p-3 rounded-lg bg-gray-50 dark:bg-gray-900 text-gray-700 dark:text-gray-300 text-xs whitespace-pre-wrap break-all max-h-40 overflow-y-auto border border-gray-200 dark:border-gray-700">
          {value}
        </pre>
      ) : (
        <span className="text-gray-900 dark:text-white">{value}</span>
      )}
    </div>
  )
}

export function CardDetailModal({ card, onClose }: CardDetailModalProps) {
  // 团购券码：绑定商品及各商品券码状态统计
  const [gbStats, setGbStats] = useState<{ itemIds: string[]; stats: GroupBuyCodeStats } | null>(null)
  const [gbBoundIds, setGbBoundIds] = useState<string[]>([])

  useEffect(() => {
    if (card.type !== 'group_buy' || !card.id) return
    let cancelled = false
    getCardItemIds(card.id)
      .then(res => {
        const poolItemId = card.pool_item_id
        const ids = res.data?.item_ids || []
        // 库存统计展示卡池商品（取码池），下方单独展示适用商品列表
        if (!cancelled) setGbBoundIds(ids)
        const itemIds = poolItemId ? [poolItemId] : ids.slice(0, 1)
        if (itemIds.length === 0) {
          if (!cancelled) setGbStats({ itemIds: [], stats: {} })
          return undefined
        }
        return getGroupBuyCodeStats(itemIds).then(stats => {
          if (!cancelled) setGbStats({ itemIds, stats })
        })
      })
      .catch(() => {
        if (!cancelled) setGbStats({ itemIds: [], stats: {} })
      })
    return () => {
      cancelled = true
    }
  }, [card.id, card.type, card.pool_item_id])

  return (
        <Modal
      open
      title={<>卡券详情</>}
      onCancel={onClose}
      className="max-w-2xl max-h-[90vh] overflow-y-auto"
      bodyClassName="space-y-3 text-sm"
      footer={
        <>
          <Button type="default" onClick={onClose}>
            关闭
          </Button>
        </>
      }
    >
      <DetailRow label="卡券名称" value={card.name} />
      <DetailRow label="卡券类型" value={CARD_TYPE_LABELS[card.type] || card.type} />
      <DetailRow label="状态" value={card.enabled ? '启用' : '禁用'} />
      <DetailRow label="延迟发送" value={`${card.delay_seconds || 0} 秒`} />
      <DetailRow label="发货次数" value={String(card.delivery_count ?? 0)} />
      <DetailRow label="对接价格" value={card.price ? `¥${card.price}` : '-'} />
      <DetailRow label="是否可对接" value={card.is_dockable ? '可对接' : '不可对接'} />
      {card.is_dockable && (
        <DetailRow label="最低售价" value={card.min_price ? `¥${card.min_price}` : '未设置'} />
      )}
      {card.description && (
        <DetailRow label="备注" value={card.description} multiline />
      )}

      {/* 多规格信息 */}
      {card.is_multi_spec && (
        <div className="border border-gray-200 dark:border-gray-700 rounded-lg p-3">
          <h3 className="font-medium text-gray-900 dark:text-white mb-2">多规格信息</h3>
          <div className="grid grid-cols-2 gap-2 text-sm">
            <DetailRow label="规格名称" value={card.spec_name || '-'} />
            <DetailRow label="规格值" value={card.spec_value || '-'} />
          </div>
        </div>
      )}

      {/* 团购券码：券码卡池库存统计 + 适用商品 */}
      {card.type === 'group_buy' && (
        <div className="border border-gray-200 dark:border-gray-700 rounded-lg p-3">
          <h3 className="font-medium text-gray-900 dark:text-white mb-2">券码卡池与适用商品</h3>
          <p className="text-xs text-gray-500 mb-2">
            券码卡池：{card.pool_item_id ? `商品 ${card.pool_item_id}（账号 ${card.pool_account_id || '-'}）` : '未设置'}；
            库存预警阈值：剩余可用券码 ≤ {card.low_stock_threshold ?? 3} 张时发送补货通知
          </p>
          {!gbStats ? (
            <p className="text-xs text-gray-500">统计加载中...</p>
          ) : gbStats.itemIds.length === 0 ? (
            <p className="text-xs text-gray-500">
              尚未关联商品。请通过「关联商品」绑定后，到「团购券码」页面按 账号+商品 导入券码。
            </p>
          ) : (
            <div className="space-y-1">
              {gbStats.itemIds.map(itemId => {
                const s = gbStats.stats[itemId] || {}
                const available = s.available || 0
                return (
                  <div key={itemId} className="flex items-center justify-between text-xs gap-2">
                    <span className="text-gray-700 dark:text-gray-300 font-mono break-all">商品 {itemId}</span>
                    <span className={available > 0 ? 'text-green-600 dark:text-green-400 whitespace-nowrap' : 'text-red-500 whitespace-nowrap'}>
                      可用 {available} · 发放中 {s.sending || 0} · 已核销 {s.delivered || 0}
                      {(s.refund_pending || 0) > 0 && ` · 退款待审核 ${s.refund_pending}`}
                      {(s.voided || 0) > 0 && ` · 作废 ${s.voided}`}
                      {(s.exported || 0) > 0 && ` · 已导出 ${s.exported}`}
                    </span>
                  </div>
                )
              })}
              <p className="text-xs text-gray-500 mt-2">
                适用商品（{gbBoundIds.length} 个）：{gbBoundIds.length ? gbBoundIds.join('、') : '尚未关联商品，可通过「关联商品」绑定多个'}
              </p>
              <p className="text-xs text-gray-500 mt-1">
                以上适用商品售出后统一从上方券码卡池领码，按订单规格强一致匹配（匹配不到直接发货失败并通知卖家）。
              </p>
            </div>
          )}
        </div>
      )}

      {/* 文本内容 */}
      {card.type === 'text' && (
        <DetailRow label="文本内容" value={card.text_content || '-'} multiline />
      )}

      {/* 批量数据 */}
      {card.type === 'data' && (
        <div>
          <DetailRow
            label="批量数据"
            value={card.data_content || '-'}
            multiline
          />
          {card.data_content && (
            <FieldHint>
              共 {card.data_content.split('\n').filter((line: string) => line.trim()).length} 条数据
            </FieldHint>
          )}
        </div>
      )}

      {/* API配置 */}
      {card.type === 'api' && card.api_config && (
        <div className="border border-gray-200 dark:border-gray-700 rounded-lg p-3 space-y-2">
          <h3 className="font-medium text-gray-900 dark:text-white">API配置</h3>
          <DetailRow label="API地址" value={card.api_config.url || '-'} />
          <DetailRow label="请求方法" value={card.api_config.method || 'GET'} />
          <DetailRow label="超时时间" value={`${card.api_config.timeout || 60} 秒`} />
          {card.api_config.headers && (
            <DetailRow label="请求头" value={card.api_config.headers} multiline />
          )}
          {card.api_config.params && (
            <DetailRow label="请求参数" value={card.api_config.params} multiline />
          )}
          {card.api_config.response_field && (
            <DetailRow label="响应取值字段" value={card.api_config.response_field} />
          )}
        </div>
      )}

      {/* 图片 */}
      {card.image_urls && card.image_urls.length > 0 && (
        <div>
          <span className="text-gray-500 dark:text-gray-400 font-medium">卡券图片：</span>
          <div className="flex gap-3 mt-2 flex-wrap">
            {card.image_urls.map((url, i) => (
              <img
                key={i}
                src={url}
                alt={`图片${i + 1}`}
                className="w-24 h-24 object-cover rounded-lg border border-gray-200 dark:border-gray-700"
              />
            ))}
          </div>
        </div>
      )}
      {!card.image_urls?.length && card.image_url && (
        <div>
          <span className="text-gray-500 dark:text-gray-400 font-medium">卡券图片：</span>
          <div className="mt-2">
            <img
              src={card.image_url}
              alt="卡券图片"
              className="w-24 h-24 object-cover rounded-lg border border-gray-200 dark:border-gray-700"
            />
          </div>
        </div>
      )}

      {/* 时间信息 */}
      <div className="border-t border-gray-200 dark:border-gray-700 pt-3 space-y-2">
        <DetailRow label="创建时间" value={card.created_at ? new Date(card.created_at).toLocaleString('zh-CN') : '-'} />
        <DetailRow label="更新时间" value={card.updated_at ? new Date(card.updated_at).toLocaleString('zh-CN') : '-'} />
      </div>
    </Modal>
  )
}
