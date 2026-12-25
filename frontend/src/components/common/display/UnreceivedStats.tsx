/**
 * 未回款统计组件
 *
 * 功能：
 * 1. 展示「未回款 / 退款中 / 马上回款（≤24 小时）」三项金额
 * 2. 按商品（item_id）展示未回款金额条形图 TOP10
 * 3. 跟随仪表盘的账户筛选，普通用户统计自己账号，管理员可看全部
 */
import { useEffect, useState } from 'react'
import { Loading } from '@/components/common/feedback/Loading'
import {
  ResponsiveContainer,
  BarChart,
  Bar,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
} from 'recharts'
import { Wallet, Undo2, Clock } from 'lucide-react'
import { getOrderStats, type OrderStats } from '@/api/orders/orders'
import { useUIStore } from '@/store/uiStore'

/** 条形图最多展示的商品数 */
const MAX_ITEMS = 10

interface ChartItem {
  name: string
  itemId: string
  amount: number
  count: number
}

function ChartTooltip({
  active,
  payload,
}: {
  active?: boolean
  payload?: Array<{ payload: ChartItem }>
}) {
  if (!active || !payload || !payload.length) return null
  const item = payload[0].payload
  return (
    <div className="bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-600 rounded-lg shadow-lg px-3 py-2 text-sm max-w-[240px]">
      <p className="text-slate-600 dark:text-slate-300 mb-1 break-words">{item.name}</p>
      <p className="font-semibold text-blue-600 dark:text-blue-400">¥{item.amount.toFixed(2)}</p>
      <p className="text-slate-500 dark:text-slate-400 text-xs">
        {item.count} 笔订单 · 商品ID {item.itemId || '-'}
      </p>
    </div>
  )
}

export function UnreceivedStats({ accountId }: { accountId?: string }) {
  const addToast = useUIStore((s) => s.addToast)
  const [loading, setLoading] = useState(true)
  const [stats, setStats] = useState<OrderStats | null>(null)

  useEffect(() => {
    let cancelled = false
    const load = async () => {
      try {
        setLoading(true)
        const result = await getOrderStats(accountId)
        if (!cancelled && result.success && result.data) {
          setStats(result.data)
        }
      } catch {
        if (!cancelled) addToast({ type: 'error', message: '加载未回款统计失败' })
      } finally {
        if (!cancelled) setLoading(false)
      }
    }
    load()
    return () => {
      cancelled = true
    }
  }, [accountId])

  const chartData: ChartItem[] = (stats?.by_item ?? [])
    .filter((item) => Number(item.unreceived_amount) > 0)
    .slice(0, MAX_ITEMS)
    .map((item) => ({
      name: item.item_title || item.item_id || '未知商品',
      itemId: item.item_id,
      amount: Number(item.unreceived_amount),
      count: item.order_count,
    }))

  const cards = [
    {
      icon: Wallet,
      label: '未回款金额',
      value: `¥${stats?.unreceived_amount ?? '0.00'}`,
      hint: `${stats?.unreceived_count ?? 0} 单（待发货 + 已发货）`,
      tone: 'text-blue-600 dark:text-blue-400 bg-blue-50 dark:bg-blue-900/30',
    },
    {
      icon: Undo2,
      label: '退款中金额',
      value: `¥${stats?.refunding_amount ?? '0.00'}`,
      hint: '单独统计，不计入未回款',
      tone: 'text-orange-600 dark:text-orange-400 bg-orange-50 dark:bg-orange-900/30',
    },
    {
      icon: Clock,
      label: '马上回款（≤24 小时）',
      value: `¥${stats?.soon_settle_amount ?? '0.00'}`,
      hint: `${stats?.soon_settle_count ?? 0} 单即将自动确认收货`,
      tone: 'text-green-600 dark:text-green-400 bg-green-50 dark:bg-green-900/30',
    },
  ]

  return (
    <div className="vben-card">
      <div className="vben-card-header flex items-center justify-between">
        <h2 className="vben-card-title flex items-center gap-2">
          <Wallet className="w-4 h-4" />
          未回款统计
        </h2>
        <span className="text-xs text-slate-500 dark:text-slate-400">
          已付款但未确认收货的订单金额
        </span>
      </div>
      <div className="vben-card-body space-y-4">
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
          {cards.map((card) => {
            const Icon = card.icon
            return (
              <div
                key={card.label}
                className="flex items-center gap-3 rounded-xl border border-slate-200 dark:border-slate-700 px-3 py-2.5"
              >
                <div className={`w-9 h-9 rounded-lg flex items-center justify-center flex-shrink-0 ${card.tone}`}>
                  <Icon className="w-4 h-4" />
                </div>
                <div className="min-w-0">
                  <div className="text-xs text-slate-500 dark:text-slate-400">{card.label}</div>
                  <div className="text-lg font-semibold text-slate-800 dark:text-slate-100">
                    {loading ? '--' : card.value}
                  </div>
                  <div className="text-xs text-slate-400 dark:text-slate-500">{card.hint}</div>
                </div>
              </div>
            )
          })}
        </div>

        <div>
          <div className="flex items-center justify-between mb-2">
            <h3 className="text-sm font-medium text-slate-700 dark:text-slate-300">
              按商品未回款金额 TOP{MAX_ITEMS}
            </h3>
            <span className="text-xs text-slate-400">按商品ID统计</span>
          </div>
          {loading ? (
            <div className="flex items-center justify-center py-10">
              <Loading size="md" />
            </div>
          ) : chartData.length === 0 ? (
            <div className="text-center py-10 text-sm text-slate-400">暂无未回款订单</div>
          ) : (
            <div style={{ height: Math.max(200, chartData.length * 38) }}>
              <ResponsiveContainer width="100%" height="100%">
                <BarChart
                  data={chartData}
                  layout="vertical"
                  margin={{ top: 4, right: 24, left: 8, bottom: 4 }}
                >
                  <CartesianGrid strokeDasharray="3 3" horizontal={false} stroke="rgba(148,163,184,0.25)" />
                  <XAxis
                    type="number"
                    tick={{ fontSize: 12, fill: '#94a3b8' }}
                    tickFormatter={(value: number) => `¥${value}`}
                    axisLine={{ stroke: 'rgba(148,163,184,0.35)' }}
                    tickLine={false}
                  />
                  <YAxis
                    type="category"
                    dataKey="name"
                    width={150}
                    tick={{ fontSize: 12, fill: '#94a3b8' }}
                    axisLine={false}
                    tickLine={false}
                    tickFormatter={(value: string) =>
                      value.length > 12 ? `${value.slice(0, 12)}…` : value
                    }
                  />
                  <Tooltip content={<ChartTooltip />} cursor={{ fill: 'rgba(59,130,246,0.06)' }} />
                  <Bar dataKey="amount" fill="#3b82f6" radius={[0, 4, 4, 0]} barSize={16} />
                </BarChart>
              </ResponsiveContainer>
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
