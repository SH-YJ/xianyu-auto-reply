/**
 * 在线聊天工作台 - 右侧买家信息面板
 *
 * 展示当前会话对方的买家资料（信用/省份/活跃时间）与在本店的消费数据。
 * 仅负责渲染，数据由父组件 ChatNew 维护。
 */
import { User } from 'lucide-react'
import type { BuyerInfo } from '@/api/chat/chatNew'

interface BuyerInfoPanelProps {
  /** 当前选中的会话ID，为空时展示占位提示 */
  activeCid: string
  /** 买家信息（资料 + 本店消费） */
  info: BuyerInfo | null
  /** 加载中 */
  loading: boolean
}

/** 买家资料行：信用/省份/活跃时间用细竖线分隔，样式对齐闲鱼 PC 原生面板 */
function MetaRow({ items }: { items: string[] }) {
  const parts = items.filter(Boolean)
  if (parts.length === 0) return null
  return (
    <div className="flex items-center text-[11px] text-gray-500 dark:text-gray-400">
      {parts.map((part, i) => (
        <span key={part} className="flex items-center">
          {i > 0 && <span className="mx-1.5 h-3 w-px flex-shrink-0 bg-gray-200 dark:bg-gray-600" />}
          <span className={i === 0 ? 'text-orange-500' : ''}>{part}</span>
        </span>
      ))}
    </div>
  )
}

/** 本店消费统计：三列数值 + 标签；payOrderCount=0 显示新客文案 */
function StatsBox({ stats }: { stats: BuyerInfo['stats'] }) {
  const count = stats.payOrderCount ?? 0
  if (count <= 0) {
    return (
      <div className="rounded-md bg-gray-50 px-3 py-2.5 text-xs text-gray-500 dark:bg-gray-700/50 dark:text-gray-400">
        该用户为 <span className="font-medium text-gray-700 dark:text-gray-200">新客</span>，暂无本店消费情况
      </div>
    )
  }
  const cells = [
    { value: `${count}次`, label: '本店购买' },
    { value: `¥${stats.payAmount || '0.00'}`, label: '本店累计消费' },
    { value: `¥${stats.payAvgAmount || '0.00'}`, label: '本店平均客单价' },
  ]
  return (
    <div className="rounded-md bg-gray-50 px-3 py-2.5 dark:bg-gray-700/50">
      <div className="flex items-center justify-between gap-2">
        {cells.map((cell) => (
          <div key={cell.label} className="flex min-w-0 flex-col items-start">
            <span className="text-base font-semibold text-gray-800 dark:text-gray-100 truncate">{cell.value}</span>
            <span className="mt-0.5 text-[10px] text-gray-400 dark:text-gray-500">{cell.label}</span>
          </div>
        ))}
      </div>
    </div>
  )
}

export function BuyerInfoPanel({ activeCid, info, loading }: BuyerInfoPanelProps) {
  const user = info?.user || {}
  const nick = user.nick
  const goodRatio = (user.goodRatio || '').replace(/%$/, '').trim()
  const goodRatioText = goodRatio ? `好评率${goodRatio}%` : ''
  return (
    <div className="flex-shrink-0 flex flex-col rounded-lg border border-gray-200 bg-white shadow-sm dark:border-gray-700 dark:bg-gray-800">
      {/* 面板头部：与客户订单面板同构 */}
      <div className="flex items-center justify-between border-b border-gray-200 px-3 py-2.5 dark:border-gray-700">
        <div className="flex min-w-0 items-center gap-2">
          <span className="flex h-6 w-6 flex-shrink-0 items-center justify-center rounded-md bg-blue-50 text-blue-500 dark:bg-blue-900/30 dark:text-blue-300">
            <User className="h-3.5 w-3.5" />
          </span>
          <span className="text-sm font-medium text-gray-700 dark:text-gray-300">买家信息</span>
        </div>
      </div>
      <div className="space-y-2.5 p-3">
        {!activeCid ? (
          <p className="py-2 text-center text-xs text-gray-400">选择会话后查看买家信息</p>
        ) : loading && !info ? (
          <>
            <div className="flex items-center gap-2">
              <span className="h-9 w-9 rounded-full bg-gray-200 animate-pulse dark:bg-gray-700" />
              <span className="h-4 w-28 rounded bg-gray-200 animate-pulse dark:bg-gray-700" />
            </div>
            <span className="block h-3 w-52 rounded bg-gray-200 animate-pulse dark:bg-gray-700" />
            <span className="block h-12 w-full rounded-md bg-gray-200 animate-pulse dark:bg-gray-700" />
          </>
        ) : (
          <>
            <div className="flex items-center gap-2.5">
              {user.avatar ? (
                <img src={user.avatar} alt="" className="h-9 w-9 rounded-full object-cover flex-shrink-0" />
              ) : (
                <span className="flex h-9 w-9 flex-shrink-0 items-center justify-center rounded-full bg-gray-200 dark:bg-gray-700">
                  <User className="h-4 w-4 text-gray-400" />
                </span>
              )}
              <span className="text-sm font-medium text-gray-800 dark:text-gray-100 truncate">
                {nick || '未知用户'}
              </span>
            </div>
            <MetaRow items={[user.levelName || '', user.province || '', user.lastVisitTime || '', goodRatioText]} />
            <StatsBox stats={info?.stats || {}} />
          </>
        )}
      </div>
    </div>
  )
}
