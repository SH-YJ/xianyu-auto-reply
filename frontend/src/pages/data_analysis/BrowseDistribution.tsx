/**
 * 流量分布组件
 *
 * 账号选择、刷新与日期筛选均由数据总览页统一管理，本组件只负责
 * 按传入的账号与日期拉取并展示来源分布、商品分布、时间分布、地域分布
 */
import { useEffect, useState, useCallback, useRef } from 'react'
import { motion } from 'framer-motion'
import { getBrowseSummary, type BrowseSummaryRequest, type ProfileItem } from '@/api/analytics/data_analysis'
import { useUIStore } from '@/store/uiStore'
import { buildDateRange, isDateReady, type SectionDate } from './SectionHeader'

/** 占比降序排序（与闲鱼官方一致）；时间分布不排序，保持时段先后 */
const sortByRatio = (items: ProfileItem[] | undefined): ProfileItem[] =>
  [...(items || [])].sort((a, b) => (b.usrRatio || 0) - (a.usrRatio || 0))

/** 单个分布卡片 */
function DistributionCard({
  title,
  items,
  labelWidth = 'w-16',
}: {
  title: string
  items: ProfileItem[]
  labelWidth?: string
}) {
  return (
    <div className="bg-white dark:bg-slate-800 rounded-lg p-4 shadow-sm border border-gray-100 dark:border-slate-700">
      <h3 className="text-sm font-medium text-gray-700 dark:text-gray-300 mb-3">{title}</h3>
      <div className="h-[240px] overflow-y-auto pr-2 space-y-2.5">
        {items.map((item, idx) => (
          <div key={idx} className="flex items-center gap-2">
            <span
              className={`text-xs text-gray-600 dark:text-gray-400 ${labelWidth} flex-shrink-0 truncate`}
              title={item.profileVal}
            >
              {item.profileVal}
            </span>
            <div className="flex-1 h-5 bg-gray-100 dark:bg-slate-700 rounded overflow-hidden">
              <div
                className="h-full bg-blue-500 rounded transition-all"
                style={{ width: `${item.usrRatio * 100}%` }}
              />
            </div>
            <span className="text-xs text-gray-500 dark:text-gray-400 w-14 text-right flex-shrink-0">
              {item.usrRatioFormat}
            </span>
          </div>
        ))}
        {items.length === 0 && (
          <p className="text-xs text-gray-400 text-center py-4">暂无数据</p>
        )}
      </div>
    </div>
  )
}

/** 流量分布模块：日期由页面统一管理，账号/日期/刷新信号变化时自动拉取 */
export function BrowseDistribution({ selectedAccountId, date, refreshSignal }: {
  selectedAccountId: number | null
  /** 页面统一的区块日期状态 */
  date: SectionDate
  /** 页面顶栏刷新按钮递增的信号，变化时重新拉取 */
  refreshSignal: number
}) {
  const addToast = useUIStore((s) => s.addToast)
  const [loading, setLoading] = useState(false)
  const [browseData, setBrowseData] = useState<{
    sceneSourceList: ProfileItem[]
    itemCateList: ProfileItem[]
    buyerActiveList: ProfileItem[]
    buyerProvinceList: ProfileItem[]
  } | null>(null)

  // 请求序号：快速切换账号/日期时丢弃过期响应，避免旧数据覆盖新状态
  const requestSeqRef = useRef(0)

  /** 获取流量分布数据 */
  const fetchData = useCallback(async () => {
    if (!selectedAccountId || !isDateReady(date)) return

    const seq = ++requestSeqRef.current
    setLoading(true)
    try {
      const params: BrowseSummaryRequest = {
        account_id: selectedAccountId,
        date_type: date.dateType,
        date_range: buildDateRange(date),
      }
      const result = await getBrowseSummary(params)
      if (seq !== requestSeqRef.current) return
      if (result.success && result.data) {
        setBrowseData(result.data.data || null)
      } else {
        addToast({ type: 'error', message: result.message || '获取流量分布失败' })
        setBrowseData(null)
      }
    } catch {
      if (seq !== requestSeqRef.current) return
      addToast({ type: 'error', message: '获取流量分布失败，请稍后重试' })
      setBrowseData(null)
    } finally {
      if (seq === requestSeqRef.current) setLoading(false)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedAccountId, date])

  /** 账号/日期变化或顶栏刷新时自动触发 */
  useEffect(() => {
    if (!selectedAccountId || !isDateReady(date)) return
    fetchData()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedAccountId, date, refreshSignal])

  return (
    <div className="space-y-4">
      {/* 加载中：骨架屏（与分布卡片同构的 2×2 占位） */}
      {loading ? (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
          {Array.from({ length: 4 }).map((_, index) => (
            <div
              key={index}
              className="bg-white dark:bg-slate-800 rounded-lg p-4 shadow-sm border border-gray-100 dark:border-slate-700"
            >
              <div className="h-3 w-20 rounded bg-gray-100 dark:bg-slate-700 animate-pulse" />
              <div className="mt-3 space-y-2.5">
                <div className="h-5 rounded bg-gray-100 dark:bg-slate-700 animate-pulse" />
                <div className="h-5 rounded bg-gray-100 dark:bg-slate-700 animate-pulse" />
                <div className="h-5 rounded bg-gray-100 dark:bg-slate-700 animate-pulse" />
                <div className="h-5 rounded bg-gray-100 dark:bg-slate-700 animate-pulse" />
              </div>
            </div>
          ))}
        </div>
      ) : browseData && (
        <motion.div
          initial={{ opacity: 0, y: 10 }}
          animate={{ opacity: 1, y: 0 }}
          className="grid grid-cols-1 lg:grid-cols-2 gap-4"
        >
          <DistributionCard title="来源分布" items={sortByRatio(browseData.sceneSourceList)} />
          <DistributionCard title="商品分布" items={sortByRatio(browseData.itemCateList)} labelWidth="w-24" />
          {/* 时间分布保持接口原始顺序（时段先后），不排序 */}
          <DistributionCard title="时间分布" items={browseData.buyerActiveList || []} />
          <DistributionCard title="地域分布" items={sortByRatio(browseData.buyerProvinceList)} />
        </motion.div>
      )}
    </div>
  )
}
