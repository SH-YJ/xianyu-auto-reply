/**
 * 数据总览页面（参照闲鱼生意参谋风格）
 *
 * 页面级统一账号选择与刷新；各区块独立日期筛选：
 * - 数据总览：卖家核心指标卡（左） + 指标趋势图（右），点卡片切换图表指标
 * - 商品数据：在线/被浏览/动销商品数
 * - 交易数据：询单指标卡 + 曝光-浏览-支付漏斗
 * - 复购情况：复购率/复购订单数/复购人数
 * - 流量分布：来源/商品/时间/地域分布（独立模块）
 */
import { useEffect, useState, useCallback, useRef } from 'react'
import { Button } from '@/components/common/form/Button'
import { motion } from 'framer-motion'
import {
  BarChart3,
  RefreshCw,
  Package,
  Info,
  Repeat,
  ShoppingCart,
  TrendingUp,
  TrendingDown,
  Users,
} from 'lucide-react'
import { getAccountDetails } from '@/api/accounts/accounts'
import {
  getSellerSummary,
  getItemSummary,
  getRepurchaseSummary,
  getTradeDetail,
  type BannerDataItem,
  type GraphDataItem,
  type ItemSummaryBench,
  type ItemSummaryRequest,
  type RepurchaseSummaryRequest,
  type SellerSummaryRequest,
  type TradeDetailRequest,
  type TradeMetricItem,
} from '@/api/analytics/data_analysis'
import { useUIStore } from '@/store/uiStore'
import { Select } from '@/components/common/form/Select'
import type { AccountDetail } from '@/types'
import { BrowseDistribution } from './BrowseDistribution'
import {
  SectionHeader,
  buildDateRange,
  describeDate,
  isDateReady,
  type SectionDate,
} from './SectionHeader'
import {
  LineChart,
  Line,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
  ResponsiveContainer,
  Legend,
} from 'recharts'

/** 数据总览指标卡（名称与官方顺序一致；money 指标展示 ¥ 前缀） */
const SELLER_METRICS = [
  { name: 'vstPv', label: '商品访问次数' },
  { name: 'vstUv', label: '商品访问人数' },
  { name: 'showPv', label: '商品曝光次数' },
  { name: 'showUv', label: '商品曝光人数' },
  { name: 'ipv', label: '商品浏览次数' },
  { name: 'ipvUv', label: '商品浏览人数' },
  { name: 'payOrdCnt', label: '支付笔数' },
  { name: 'payAmt', label: '支付金额（元）', money: true },
  { name: 'rfdOrdCnt', label: '发起退款笔数' },
  { name: 'rfdAmt', label: '发起退款金额（元）', money: true },
]

/** 商品数据总览卡片：在线/被浏览/动销商品数（指标名与平台返回一致） */
const ITEM_SUMMARY_CARDS = [
  { label: '在线商品数', name: 'onlCnt' },
  { label: '被浏览商品数', name: 'ipvItmCnt' },
  { label: '动销商品数', name: 'stItmCnt' },
]

/** 交易数据卡片：响应率/询单人数/询单人次（指标名与平台 itemFlowTransferData 键一致） */
const TRADE_CARDS = [
  { label: '3分钟询单人数响应率', key: 'rep3minUvRate' },
  { label: '询单人数', key: 'chatUv' },
  { label: '询单人次', key: 'chatCnt' },
]

/** 复购情况卡片：复购率/复购订单数/复购人数（指标名与平台 bannerDataList.name 一致） */
const REPURCHASE_CARDS = [
  { label: '复购率', name: 'rpr' },
  { label: '复购订单数', name: 'rptOrdCnt' },
  { label: '复购人数', name: 'rptByrCnt' },
]

/** 按指标名候选匹配总览 banner 项 */
const getBannerByName = (banners: BannerDataItem[], name: string): BannerDataItem | undefined => {
  return banners.find((item) => item.name === name)
}

/** 涨跌幅标记：涨红跌绿（与生意参谋官方一致），无数据时显示 -- */
function RatioBadge({ item }: { item?: TradeMetricItem }) {
  const ratio = item?.ratio ?? 0
  const isUp = ratio > 0
  const isDown = ratio < 0
  const hasRatio = !!item?.ratioFormat && item.ratioFormat !== '-'
  if (!hasRatio) return <span className="text-gray-400">--</span>
  return (
    <span className={`flex items-center gap-0.5 ${isUp ? 'text-red-500' : isDown ? 'text-green-500' : 'text-gray-400'}`}>
      {isUp && <TrendingUp className="w-3 h-3" />}
      {isDown && <TrendingDown className="w-3 h-3" />}
      {isUp ? '+' : ''}{item?.ratioFormat}
    </span>
  )
}

/** 骨架屏：指标卡占位（与 MetricBannerCard 同构） */
function SkeletonMetricCard() {
  return (
    <div className="bg-white dark:bg-slate-800 rounded-lg p-4 shadow-sm border border-gray-100 dark:border-slate-700">
      <div className="h-3 w-24 rounded bg-gray-100 dark:bg-slate-700 animate-pulse" />
      <div className="mt-3 h-7 w-20 rounded bg-gray-100 dark:bg-slate-700 animate-pulse" />
      <div className="mt-3 h-3 w-3/5 rounded bg-gray-100 dark:bg-slate-700 animate-pulse" />
    </div>
  )
}

/** 指标卡片：标签 + 大数字 + 前日对比（各区块共用） */
function MetricBannerCard({ label, item, money = false, selected = false, onClick }: {
  label: string
  item?: TradeMetricItem
  money?: boolean
  selected?: boolean
  onClick?: () => void
}) {
  const interactive = !!onClick
  return (
    <div
      onClick={onClick}
      className={`bg-white dark:bg-slate-800 rounded-lg p-4 shadow-sm border transition-all ${
        selected
          ? 'border-blue-500 ring-1 ring-blue-300 dark:ring-blue-700'
          : 'border-gray-100 dark:border-slate-700'
      } ${interactive ? 'cursor-pointer hover:border-blue-300 dark:hover:border-blue-600' : ''}`}
    >
      <div className="flex items-center gap-1 text-xs text-gray-500 dark:text-gray-400">
        <span className="truncate">{label}</span>
        <Info className="w-3 h-3 flex-shrink-0 text-gray-300 dark:text-gray-600" />
      </div>
      <div className="mt-1.5 text-2xl font-bold text-gray-900 dark:text-gray-100">
        {item?.dataStr !== undefined && item?.dataStr !== '' ? `${money ? '¥' : ''}${item.dataStr}` : '-'}
      </div>
      <div className="mt-2 flex items-center justify-between text-xs">
        <span className="text-gray-400">
          {item?.cycle || '前1日'} {item?.lastDataStr ?? '-'}
        </span>
        <RatioBadge item={item} />
      </div>
    </div>
  )
}

/** 数据总览账号选择的本地存储键 */
const DATA_OVERVIEW_ACCOUNT_KEY = 'data-overview-account-id'

export function DataOverview() {
  const addToast = useUIStore((s) => s.addToast)
  const [accounts, setAccounts] = useState<AccountDetail[]>([])
  // 记住上次选择的账号（本地持久化），账号不存在时自动清除
  const [selectedAccountId, setSelectedAccountIdState] = useState<number | null>(() => {
    const saved = localStorage.getItem(DATA_OVERVIEW_ACCOUNT_KEY)
    return saved ? Number(saved) || null : null
  })
  const setSelectedAccountId = (value: number | null) => {
    setSelectedAccountIdState(value)
    if (value) localStorage.setItem(DATA_OVERVIEW_ACCOUNT_KEY, String(value))
    else localStorage.removeItem(DATA_OVERVIEW_ACCOUNT_KEY)
  }

  // 各区块独立的日期状态
  const [sellerDate, setSellerDate] = useState<SectionDate>({ dateType: 'recent1d', start: '', end: '' })
  const [itemDate, setItemDate] = useState<SectionDate>({ dateType: 'recent1d', start: '', end: '' })
  const [tradeDate, setTradeDate] = useState<SectionDate>({ dateType: 'recent1d', start: '', end: '' })
  const [repurchaseDate, setRepurchaseDate] = useState<SectionDate>({ dateType: 'recent1d', start: '', end: '' })
  const [browseDate, setBrowseDate] = useState<SectionDate>({ dateType: 'recent1d', start: '', end: '' })

  const [bannerData, setBannerData] = useState<BannerDataItem[]>([])
  const [graphData, setGraphData] = useState<GraphDataItem[]>([])
  const [chartMetric, setChartMetric] = useState('vstPv')
  const [itemSummaryBanners, setItemSummaryBanners] = useState<BannerDataItem[]>([])
  const [tradeMetrics, setTradeMetrics] = useState<Record<string, TradeMetricItem>>({})
  const [repurchaseBanners, setRepurchaseBanners] = useState<BannerDataItem[]>([])
  // 各区块加载态（独立日期时只刷新对应区块）
  const [sellerLoading, setSellerLoading] = useState(false)
  const [itemLoading, setItemLoading] = useState(false)
  const [tradeLoading, setTradeLoading] = useState(false)
  const [repurchaseLoading, setRepurchaseLoading] = useState(false)
  // 流量分布刷新信号
  const [browseRefreshSignal, setBrowseRefreshSignal] = useState(0)

  // 日期状态引用：账号切换/整页刷新时按当前日期拉取各区块
  const datesRef = useRef({ sellerDate, itemDate, tradeDate, repurchaseDate, browseDate })
  datesRef.current = { sellerDate, itemDate, tradeDate, repurchaseDate, browseDate }

  // 各区块请求序号：快速切换账号/日期时只让最新一次请求更新状态与 loading
  const sellerRequestSeqRef = useRef(0)
  const itemRequestSeqRef = useRef(0)
  const tradeRequestSeqRef = useRef(0)
  const repurchaseRequestSeqRef = useRef(0)

  /** 加载账号列表 */
  useEffect(() => {
    const loadAccounts = async () => {
      try {
        const data = await getAccountDetails()
        // 卖家数据指标来自鱼小铺卖家后台，账号筛选只保留鱼小铺账号（未检测/普通账号不出现在下拉里）
        const fishShopAccounts = data.filter((acc) => acc.account_type === 'fish_shop')
        setAccounts(fishShopAccounts)
        // 上次选的账号已不存在（被删除/无权限/非鱼小铺）时清除记忆
        const saved = Number(localStorage.getItem(DATA_OVERVIEW_ACCOUNT_KEY) || '')
        if (saved && !fishShopAccounts.some((acc) => acc.pk === saved)) {
          setSelectedAccountId(null)
        }
      } catch {
        addToast({ type: 'error', message: '加载账号列表失败' })
      }
    }
    loadAccounts()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  /** 获取卖家数据总览（指标卡 + 趋势图） */
  const fetchSellerSummaryData = useCallback(async (date: SectionDate) => {
    if (!selectedAccountId || !isDateReady(date)) return
    const seq = ++sellerRequestSeqRef.current
    setSellerLoading(true)
    try {
      const params: SellerSummaryRequest = {
        account_id: selectedAccountId,
        date_type: date.dateType,
        date_range: buildDateRange(date),
      }
      const result = await getSellerSummary(params)
      if (seq !== sellerRequestSeqRef.current) return
      if (result.success && result.data) {
        const summaryData = result.data.data?.graphBannerBenchData
        if (summaryData) {
          setBannerData(summaryData.bannerDataList || [])
          setGraphData(summaryData.graphDataList || [])
        } else {
          setBannerData([])
          setGraphData([])
        }
      } else {
        addToast({ type: 'error', message: result.message || '获取数据失败' })
        setBannerData([])
        setGraphData([])
      }
    } catch {
      if (seq !== sellerRequestSeqRef.current) return
      addToast({ type: 'error', message: '获取数据失败，请稍后重试' })
      setBannerData([])
      setGraphData([])
    } finally {
      if (seq === sellerRequestSeqRef.current) setSellerLoading(false)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedAccountId])

  /** 获取商品数据总览指标 */
  const fetchItemSummaryData = useCallback(async (date: SectionDate) => {
    if (!selectedAccountId || !isDateReady(date)) return
    const seq = ++itemRequestSeqRef.current
    setItemLoading(true)
    try {
      const params: ItemSummaryRequest = {
        account_id: selectedAccountId,
        date_type: date.dateType,
        date_range: buildDateRange(date),
      }
      const result = await getItemSummary(params)
      if (seq !== itemRequestSeqRef.current) return
      if (result.success && result.data) {
        // mtop 返回为 {code, data: {graphBannerBenchData}} 双层包裹，兼容直接挂的形态
        const inner = result.data.data ?? result.data
        const bench: ItemSummaryBench | undefined = inner.graphBannerBenchData ?? result.data.graphBannerBenchData
        setItemSummaryBanners(bench?.bannerDataList || [])
      } else {
        setItemSummaryBanners([])
      }
    } catch {
      if (seq !== itemRequestSeqRef.current) return
      setItemSummaryBanners([])
    } finally {
      if (seq === itemRequestSeqRef.current) setItemLoading(false)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedAccountId])

  /** 获取交易数据 */
  const fetchTradeDetailData = useCallback(async (date: SectionDate) => {
    if (!selectedAccountId || !isDateReady(date)) return
    const seq = ++tradeRequestSeqRef.current
    setTradeLoading(true)
    try {
      const params: TradeDetailRequest = {
        account_id: selectedAccountId,
        date_type: date.dateType,
        date_range: buildDateRange(date),
      }
      const result = await getTradeDetail(params)
      if (seq !== tradeRequestSeqRef.current) return
      if (result.success && result.data) {
        // mtop 返回为 {code, data: {itemFlowTransferData}} 双层包裹，兼容旧键名形态
        const inner = result.data.data ?? result.data
        const metrics = inner.itemFlowTransferData ?? result.data.itemFlowTransferData
          ?? inner.itemTransferDatas ?? result.data.itemTransferDatas ?? {}
        setTradeMetrics(metrics)
      } else {
        setTradeMetrics({})
      }
    } catch {
      if (seq !== tradeRequestSeqRef.current) return
      setTradeMetrics({})
    } finally {
      if (seq === tradeRequestSeqRef.current) setTradeLoading(false)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedAccountId])

  /** 获取复购情况 */
  const fetchRepurchaseData = useCallback(async (date: SectionDate) => {
    if (!selectedAccountId || !isDateReady(date)) return
    const seq = ++repurchaseRequestSeqRef.current
    setRepurchaseLoading(true)
    try {
      const params: RepurchaseSummaryRequest = {
        account_id: selectedAccountId,
        date_type: date.dateType,
        date_range: buildDateRange(date),
      }
      const result = await getRepurchaseSummary(params)
      if (seq !== repurchaseRequestSeqRef.current) return
      if (result.success && result.data) {
        const inner = result.data.data ?? result.data
        const bench: ItemSummaryBench | undefined = inner.graphBannerBenchData ?? result.data.graphBannerBenchData
        setRepurchaseBanners(bench?.bannerDataList || [])
      } else {
        setRepurchaseBanners([])
      }
    } catch {
      if (seq !== repurchaseRequestSeqRef.current) return
      setRepurchaseBanners([])
    } finally {
      if (seq === repurchaseRequestSeqRef.current) setRepurchaseLoading(false)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedAccountId])

  /** 账号切换时按各区块当前日期全部重新拉取 */
  useEffect(() => {
    if (!selectedAccountId) return
    const dates = datesRef.current
    fetchSellerSummaryData(dates.sellerDate)
    fetchItemSummaryData(dates.itemDate)
    fetchTradeDetailData(dates.tradeDate)
    fetchRepurchaseData(dates.repurchaseDate)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedAccountId])

  /** 各区块日期变化（仅日期就绪时拉取对应区块） */
  const updateSellerDate = (next: SectionDate) => {
    setSellerDate(next)
    if (selectedAccountId && isDateReady(next)) fetchSellerSummaryData(next)
  }
  const updateItemDate = (next: SectionDate) => {
    setItemDate(next)
    if (selectedAccountId && isDateReady(next)) fetchItemSummaryData(next)
  }
  const updateTradeDate = (next: SectionDate) => {
    setTradeDate(next)
    if (selectedAccountId && isDateReady(next)) fetchTradeDetailData(next)
  }
  const updateRepurchaseDate = (next: SectionDate) => {
    setRepurchaseDate(next)
    if (selectedAccountId && isDateReady(next)) fetchRepurchaseData(next)
  }

  /** 顶栏统一刷新：按各区块当前日期全部重拉（含流量分布） */
  const refreshAll = useCallback(() => {
    const dates = datesRef.current
    fetchSellerSummaryData(dates.sellerDate)
    fetchItemSummaryData(dates.itemDate)
    fetchTradeDetailData(dates.tradeDate)
    fetchRepurchaseData(dates.repurchaseDate)
    setBrowseRefreshSignal((signal) => signal + 1)
  }, [fetchSellerSummaryData, fetchItemSummaryData, fetchTradeDetailData, fetchRepurchaseData])

  /** 格式化日期（20260527 -> 05/27） */
  const formatDate = (ds: string): string => {
    if (!ds || ds.length !== 8) return ds
    return `${ds.slice(4, 6)}/${ds.slice(6, 8)}`
  }

  /** 渲染涨跌幅（趋势图 tooltip 用） */
  const getBannerItem = (name: string): BannerDataItem | undefined => {
    return bannerData.find((item) => item.name === name)
  }

  return (
    <div className="space-y-6">
      {/* 页面级统一账号选择与刷新 */}
      <div className="flex items-center justify-end gap-3">
        <Select
          className="w-56"
          value={String(selectedAccountId ?? '')}
          onChange={(value) => setSelectedAccountId(value === '' ? null : Number(value))}
          options={[
...[...accounts].sort((a, b) => (a.enabled === b.enabled ? 0 : a.enabled ? -1 : 1)).map((acc) => ({
              value: String(acc.pk),
              label: `${acc.note || acc.id || `账号${acc.pk}`}${acc.enabled ? '' : '（已禁用）'}`,
              key: String(acc.pk),
            })),
          ]}
              placeholder="请选择"
        />
        <Button type="ghost"
          className="flex items-center gap-1.5 px-3 py-1.5 text-sm rounded-md border border-gray-300 dark:border-gray-600 bg-white dark:bg-slate-700 text-gray-600 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-slate-600 transition-colors disabled:opacity-50"
          onClick={refreshAll}
          disabled={!selectedAccountId}
          title="刷新全部数据"
        >
          <RefreshCw className="w-4 h-4" />
          刷新
        </Button>
      </div>

      {/* ==================== 数据总览 ==================== */}
      <div>
        <SectionHeader
          title="数据总览"
          date={sellerDate}
          onDateChange={updateSellerDate}
        />
        {sellerLoading ? (
          <div className="flex flex-col lg:flex-row gap-4">
            <div className="w-full lg:w-1/2 lg:flex-shrink-0 grid grid-cols-2 gap-3 auto-rows-min">
              {Array.from({ length: 10 }).map((_, index) => <SkeletonMetricCard key={index} />)}
            </div>
            <div className="flex-1 min-w-0 bg-white dark:bg-slate-800 rounded-lg p-4 shadow-sm border border-gray-100 dark:border-slate-700 flex flex-col">
              <div className="h-4 w-40 rounded bg-gray-100 dark:bg-slate-700 animate-pulse" />
              <div className="mt-4 flex-1 min-h-[400px] rounded bg-gray-50 dark:bg-slate-700/50 animate-pulse" />
            </div>
          </div>
        ) : bannerData.length > 0 ? (
          <motion.div
            initial={{ opacity: 0, y: 10 }}
            animate={{ opacity: 1, y: 0 }}
            className="flex flex-col lg:flex-row gap-4"
          >
            {/* 左侧：指标卡（两列，点选切换趋势图） */}
            <div className="w-full lg:w-1/2 lg:flex-shrink-0 grid grid-cols-2 gap-3 auto-rows-min">
              {SELLER_METRICS.map((metric) => {
                const item = getBannerItem(metric.name)
                if (!item) return null
                return (
                  <MetricBannerCard
                    key={metric.name}
                    label={metric.label}
                    item={item}
                    money={metric.money}
                    selected={chartMetric === metric.name}
                    onClick={() => setChartMetric(metric.name)}
                  />
                )
              })}
            </div>

            {/* 右侧：选中指标的趋势图（卡片高度随左列撑满，图表填满剩余空间） */}
            <div className="flex-1 min-w-0 bg-white dark:bg-slate-800 rounded-lg p-4 shadow-sm border border-gray-100 dark:border-slate-700 flex flex-col">
              <div className="flex items-center mb-4">
                <h3 className="text-sm font-medium text-gray-700 dark:text-gray-300 flex items-center gap-1.5">
                  <BarChart3 className="w-4 h-4" />
                  {SELLER_METRICS.find((m) => m.name === chartMetric)?.label || chartMetric} - 趋势图
                </h3>
              </div>
              <div className="flex-1 min-h-[400px]">
                <ResponsiveContainer width="100%" height="100%">
                  <LineChart data={graphData.map((item) => ({ ...item, date: formatDate(item.ds) }))}>
                    <CartesianGrid strokeDasharray="3 3" stroke="#e5e7eb" />
                    <XAxis dataKey="date" tick={{ fontSize: 12 }} stroke="#9ca3af" />
                    <YAxis tick={{ fontSize: 12 }} stroke="#9ca3af" />
                    <Tooltip
                      contentStyle={{
                        backgroundColor: 'rgba(255,255,255,0.95)',
                        border: '1px solid #e5e7eb',
                        borderRadius: '8px',
                        fontSize: '12px',
                      }}
                      labelFormatter={(label) => `日期: ${label}`}
                      formatter={(value) => [
                        typeof value === 'number' && value < 1 && value > 0
                          ? `${(value * 100).toFixed(2)}%`
                          : String(value ?? ''),
                        SELLER_METRICS.find((m) => m.name === chartMetric)?.label || chartMetric,
                      ]}
                    />
                    <Legend />
                    <Line
                      type="monotone"
                      dataKey={chartMetric}
                      name={SELLER_METRICS.find((m) => m.name === chartMetric)?.label || chartMetric}
                      stroke="#3b82f6"
                      strokeWidth={2}
                      dot={{ r: 3 }}
                      activeDot={{ r: 5 }}
                    />
                  </LineChart>
                </ResponsiveContainer>
              </div>
            </div>
          </motion.div>
        ) : (
          <div className="flex flex-col items-center justify-center py-12 text-gray-400 bg-white dark:bg-slate-800 rounded-lg border border-gray-100 dark:border-slate-700">
            <BarChart3 className="w-10 h-10 mb-2" />
            <p className="text-sm">暂无数据，请确认账号Cookie有效且已开通卖家数据罗盘</p>
          </div>
        )}
      </div>

      {/* ==================== 商品数据 ==================== */}
      <div>
        <SectionHeader
          title="商品数据"
          subtitle={`来自${describeDate(itemDate)}数据`}
          date={itemDate}
          onDateChange={updateItemDate}
        />
        {itemLoading ? (
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
            <SkeletonMetricCard />
            <SkeletonMetricCard />
            <SkeletonMetricCard />
          </div>
        ) : itemSummaryBanners.length > 0 ? (
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
            {ITEM_SUMMARY_CARDS.map((card) => (
              <MetricBannerCard
                key={card.name}
                label={card.label}
                item={getBannerByName(itemSummaryBanners, card.name)}
              />
            ))}
          </div>
        ) : (
          <div className="flex flex-col items-center justify-center py-8 text-gray-400 bg-white dark:bg-slate-800 rounded-lg border border-gray-100 dark:border-slate-700">
            <Package className="w-8 h-8 mb-2" />
            <p className="text-sm">暂无商品数据</p>
          </div>
        )}
      </div>

      {/* ==================== 交易数据 ==================== */}
      <div>
        <SectionHeader
          title="交易数据"
          subtitle={`来自${describeDate(tradeDate)}数据`}
          date={tradeDate}
          onDateChange={updateTradeDate}
        />
        {tradeLoading ? (
          <div className="space-y-4">
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
              <SkeletonMetricCard />
              <SkeletonMetricCard />
              <SkeletonMetricCard />
            </div>
            <div className="bg-white dark:bg-slate-800 rounded-lg p-4 shadow-sm border border-gray-100 dark:border-slate-700">
              <div className="flex items-center justify-center gap-8 flex-wrap">
                <div className="w-24 h-20 rounded bg-gray-100 dark:bg-slate-700 animate-pulse" />
                <div className="w-[300px] max-w-full">
                  <div className="h-16 rounded-t bg-gray-100 dark:bg-slate-700 animate-pulse" />
                  <div className="h-16 bg-gray-100 dark:bg-slate-700 animate-pulse" />
                  <div className="h-16 rounded-b bg-gray-100 dark:bg-slate-700 animate-pulse" />
                </div>
                <div className="w-24 h-20 rounded bg-gray-100 dark:bg-slate-700 animate-pulse" />
              </div>
            </div>
          </div>
        ) : Object.keys(tradeMetrics).length > 0 ? (
          <div className="space-y-4">
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
              {TRADE_CARDS.map((card) => (
                <MetricBannerCard key={card.key} label={card.label} item={tradeMetrics[card.key]} />
              ))}
            </div>
            <div className="bg-white dark:bg-slate-800 rounded-lg p-4 shadow-sm border border-gray-100 dark:border-slate-700">
              <div className="flex items-center justify-center gap-8 flex-wrap">
                {/* 左：全链路转化率（uctcvr = 曝光支付转化率） */}
                <div className="text-xs text-gray-500 dark:text-gray-400 text-center">
                  <p>曝光支付转化率</p>
                  <p className="mt-1 text-lg font-bold text-gray-900 dark:text-gray-100">
                    {tradeMetrics.uctcvr?.dataStr ?? '-'}
                  </p>
                  <div className="mt-1 flex justify-center">
                    <RatioBadge item={tradeMetrics.uctcvr} />
                  </div>
                </div>
                {/* 中：曝光 → 详情 → 支付 漏斗 */}
                <div
                  style={{ clipPath: 'polygon(0 0, 100% 0, 70% 100%, 0 100%)' }}
                  className="w-[300px] max-w-full"
                >
                    <div className="bg-blue-50 dark:bg-blue-900/30 px-4 py-3 mb-1">
                      <p className="text-xs text-gray-500 dark:text-gray-400">商品曝光人数</p>
                      <p className="text-xl font-bold text-gray-900 dark:text-gray-100">
                        {tradeMetrics.showUv?.dataStr ?? '-'}
                      </p>
                    </div>
                    <div className="bg-blue-200 dark:bg-blue-800 px-4 py-3 mb-1">
                      <p className="text-xs text-gray-600 dark:text-gray-300">商品详情曝光人数</p>
                      <p className="text-xl font-bold text-gray-900 dark:text-gray-100">
                        {tradeMetrics.ipvUv?.dataStr ?? '-'}
                      </p>
                    </div>
                    <div className="bg-blue-600 px-4 py-3">
                      <p className="text-xs text-blue-100">支付人数</p>
                      <p className="text-xl font-bold text-white">
                        {tradeMetrics.payUv?.dataStr ?? '-'}
                      </p>
                    </div>
                </div>
                {/* 右：分段转化率（uctr = 曝光点击率） */}
                <div className="space-y-6 text-xs text-gray-500 dark:text-gray-400">
                  <div>
                    <p>曝光点击率</p>
                    <p className="mt-1 text-lg font-bold text-gray-900 dark:text-gray-100">
                      {tradeMetrics.uctr?.dataStr ?? '-'}
                    </p>
                    <div className="mt-1">
                      <RatioBadge item={tradeMetrics.uctr} />
                    </div>
                  </div>
                  <div>
                    <p>浏览支付转化率</p>
                    <p className="mt-1 text-lg font-bold text-gray-900 dark:text-gray-100">
                      {tradeMetrics.ipvPayUcvr?.dataStr ?? '-'}
                    </p>
                    <div className="mt-1">
                      <RatioBadge item={tradeMetrics.ipvPayUcvr} />
                    </div>
                  </div>
                </div>
              </div>
            </div>
          </div>
        ) : (
          <div className="flex flex-col items-center justify-center py-8 text-gray-400 bg-white dark:bg-slate-800 rounded-lg border border-gray-100 dark:border-slate-700">
            <ShoppingCart className="w-8 h-8 mb-2" />
            <p className="text-sm">暂无交易数据</p>
          </div>
        )}
      </div>

      {/* ==================== 复购情况 ==================== */}
      <div>
        <SectionHeader
          title="复购情况"
          subtitle={`来自${describeDate(repurchaseDate)}数据`}
          date={repurchaseDate}
          onDateChange={updateRepurchaseDate}
        />
        {repurchaseLoading ? (
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
            <SkeletonMetricCard />
            <SkeletonMetricCard />
            <SkeletonMetricCard />
          </div>
        ) : repurchaseBanners.length > 0 ? (
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
            {REPURCHASE_CARDS.map((card) => (
              <MetricBannerCard
                key={card.name}
                label={card.label}
                item={getBannerByName(repurchaseBanners, card.name)}
              />
            ))}
          </div>
        ) : (
          <div className="flex flex-col items-center justify-center py-8 text-gray-400 bg-white dark:bg-slate-800 rounded-lg border border-gray-100 dark:border-slate-700">
            <Repeat className="w-8 h-8 mb-2" />
            <p className="text-sm">暂无复购数据</p>
          </div>
        )}
      </div>

      {/* ==================== 流量分布（日期筛选与其他区块统一） ==================== */}
      <div>
        <SectionHeader
          title="流量分布"
          subtitle={`来自${describeDate(browseDate)}数据`}
          date={browseDate}
          onDateChange={setBrowseDate}
        />
        <BrowseDistribution
          selectedAccountId={selectedAccountId}
          date={browseDate}
          refreshSignal={browseRefreshSignal}
        />
      </div>

      {/* 未选择账号提示 */}
      {!selectedAccountId && (
        <div className="flex flex-col items-center justify-center py-16 text-gray-400">
          <Users className="w-12 h-12 mb-3" />
          <p>请先选择一个账号</p>
          <p className="text-sm mt-1">需要账号已开通卖家数据罗盘（生意参谋）</p>
        </div>
      )}
    </div>
  )
}
