/**
 * 区块标题行与区块日期工具（数据总览页各区块共用）
 *
 * 统一各区块的日期交互：日期范围选择器（自定义，≤30天）+ 近1/7/30天预设按钮，
 * 预设与自定义互斥，切换后由调用方决定是否拉取。
 */
import { DateRangePicker } from '@/components/common/form/DateRangePicker'
import { Button } from '@/components/common/form/Button'

/** 预设时间范围选项（自定义走日期范围选择器） */
export const PRESET_DATE_OPTIONS = [
  { value: 'recent1d', label: '近1天' },
  { value: 'recent7d', label: '近7天' },
  { value: 'recent30d', label: '近30天' },
] as const

export type DateTypeValue = 'recent1d' | 'recent7d' | 'recent30d' | 'customDate'

/** 各区块独立的日期状态 */
export interface SectionDate {
  dateType: DateTypeValue
  start: string
  end: string
}

const PRESET_DATE_LABELS: Record<string, string> = {
  recent1d: '近1天',
  recent7d: '近7天',
  recent30d: '近30天',
}

/** 区块日期是否可用于拉取 */
export const isDateReady = (date: SectionDate): boolean => {
  if (date.dateType !== 'customDate') return true
  return !!date.start && !!date.end && date.start <= date.end
}

/** 组装接口的 date_range 参数 */
export const buildDateRange = (date: SectionDate): string => {
  return date.dateType === 'customDate'
    ? `${toCompactDate(date.start)}|${toCompactDate(date.end)}`
    : ''
}

/** 区块日期的展示文案 */
export const describeDate = (date: SectionDate): string => {
  if (date.dateType === 'customDate') {
    return date.start && date.end ? `${date.start} 至 ${date.end}` : '自定义'
  }
  return PRESET_DATE_LABELS[date.dateType] || date.dateType
}

/** 将 yyyy-MM-dd 转为 yyyyMMdd */
export const toCompactDate = (dateStr: string): string => {
  return dateStr.replace(/-/g, '')
}

/** 区块标题行：标题 +（可选）来源说明 + 日期控件（预设 + 自定义范围） */
export function SectionHeader({ title, subtitle, date, onDateChange }: {
  title: string
  subtitle?: string
  date: SectionDate
  onDateChange: (next: SectionDate) => void
}) {
  return (
    <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 mb-3">
      <div className="flex items-baseline gap-2">
        <h3 className="text-base font-semibold text-gray-800 dark:text-gray-200">{title}</h3>
        {subtitle && <span className="text-xs text-gray-400">{subtitle}</span>}
      </div>
      <div className="flex flex-wrap items-center gap-3">
        <DateRangePicker
          className="w-60"
          startValue={date.start}
          endValue={date.end}
          maxDays={30}
          onChange={(start, end) => {
            if (start && end) {
              onDateChange({ dateType: 'customDate', start, end })
            } else if (!start && !end) {
              onDateChange({ ...date, start: '', end: '' })
            } else {
              onDateChange({ dateType: 'customDate', start, end })
            }
          }}
        />
        <div className="flex rounded-md overflow-hidden border border-gray-300 dark:border-gray-600">
          {PRESET_DATE_OPTIONS.map((opt) => (
            <Button type="ghost"
              key={opt.value}
              className={`px-3 py-1.5 text-sm transition-colors ${
                date.dateType === opt.value
                  ? 'bg-blue-500 text-white'
                  : 'bg-white dark:bg-slate-700 text-gray-700 dark:text-gray-200 hover:bg-gray-100 dark:hover:bg-slate-600'
              }`}
              onClick={() => onDateChange({ dateType: opt.value, start: '', end: '' })}
            >
              {opt.label}
            </Button>
          ))}
        </div>
      </div>
    </div>
  )
}
