/**
 * 日期范围选择组件
 *
 * 基于单日 DatePicker 的交互扩展为起止日期范围选择：
 * - 单个触发器展示「开始 至 结束」，点开同一块日历面板先选开始再选结束
 * - 选完结束日期自动收起；选到开始后，超过最大跨度的日期直接置灰
 * - 支持悬停预览范围、一键清除；值为 YYYY-MM-DD 字符串对，空字符串表示未选择
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Calendar, ChevronLeft, ChevronRight, X } from 'lucide-react'
import { cn } from '@/utils/cn'

interface DateRangePickerProps {
  /** 开始日期，格式 YYYY-MM-DD */
  startValue: string
  /** 结束日期，格式 YYYY-MM-DD */
  endValue: string
  /** 任一半边变化时回调（start 为空表示重新开始选择） */
  onChange: (start: string, end: string) => void
  /** 未选择时的提示文案 */
  placeholder?: string
  /** 最大跨度天数（含首尾），默认不限制 */
  maxDays?: number
  /** 是否只允许选今天及以前，默认 true */
  pastOnly?: boolean
  disabled?: boolean
  className?: string
}

const PANEL_WIDTH = 288
const PANEL_HEIGHT = 336
const WEEK_LABELS = ['一', '二', '三', '四', '五', '六', '日']

const pad = (n: number) => String(n).padStart(2, '0')

/** 组装 YYYY-MM-DD */
const toDateValue = (year: number, month: number, day: number) =>
  `${year}-${pad(month + 1)}-${pad(day)}`

/** 解析 YYYY-MM-DD，非法返回 null */
const parseDateValue = (value: string) => {
  const matched = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value)
  if (!matched) return null
  return { year: Number(matched[1]), month: Number(matched[2]) - 1, day: Number(matched[3]) }
}

/** 转成可比较的数字，便于范围判断 */
const toComparable = (year: number, month: number, day: number) =>
  year * 10000 + (month + 1) * 100 + day

export function DateRangePicker({
  startValue,
  endValue,
  onChange,
  placeholder = '开始日期 至 结束日期',
  maxDays,
  pastOnly = true,
  disabled = false,
  className,
}: DateRangePickerProps) {
  const [isOpen, setIsOpen] = useState(false)
  // 默认隐藏，展开前同步算好位置，避免未定位一帧撑开页面导致弹窗抖动
  const [panelStyle, setPanelStyle] = useState<React.CSSProperties>({
    position: 'fixed',
    top: 0,
    left: 0,
    visibility: 'hidden',
  })

  const today = useMemo(() => new Date(), [])
  const startDate = useMemo(() => parseDateValue(startValue), [startValue])
  const endDate = useMemo(() => parseDateValue(endValue), [endValue])

  // 面板当前展示的年月
  const [viewYear, setViewYear] = useState(startDate?.year ?? today.getFullYear())
  const [viewMonth, setViewMonth] = useState(startDate?.month ?? today.getMonth())
  // 正在选开始还是结束；hoverDate 用于预览范围
  const [pickingEnd, setPickingEnd] = useState(false)
  const [hoverValue, setHoverValue] = useState<string>('')

  const rootRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)

  const todayComparable = toComparable(today.getFullYear(), today.getMonth(), today.getDate())

  const isDayDisabled = (year: number, month: number, day: number) => {
    const target = toComparable(year, month, day)
    if (pastOnly && target > todayComparable) return true
    // 选结束日期时，超出最大跨度的日期置灰
    if (pickingEnd && startDate && maxDays) {
      const startTarget = toComparable(startDate.year, startDate.month, startDate.day)
      if (target >= startTarget && target > startTarget + (maxDays - 1)) return true
    }
    return false
  }

  // 按触发器位置计算固定定位面板，展开前同步调用避免首帧抖动
  const computePanelStyle = useCallback((): React.CSSProperties => {
    const trigger = triggerRef.current
    if (!trigger) return { position: 'fixed', top: 0, left: 0, visibility: 'hidden' }
    const rect = trigger.getBoundingClientRect()
    const viewportPadding = 8
    const spaceBelow = window.innerHeight - rect.bottom - viewportPadding
    const spaceAbove = rect.top - viewportPadding
    const openUp = spaceBelow < PANEL_HEIGHT && spaceAbove > spaceBelow
    const width = Math.max(rect.width, PANEL_WIDTH)
    const left = Math.min(rect.left, window.innerWidth - width - viewportPadding)

    return {
      position: 'fixed',
      left: Math.max(viewportPadding, left),
      width,
      top: openUp ? undefined : rect.bottom + 4,
      bottom: openUp ? window.innerHeight - rect.top + 4 : undefined,
      zIndex: 9999,
      visibility: 'visible',
    }
  }, [])

  const openPanel = () => {
    const base = startDate ?? { year: today.getFullYear(), month: today.getMonth(), day: today.getDate() }
    setViewYear(base.year)
    setViewMonth(base.month)
    // 两端都已选择时重新开始；只选了开始时接着选结束
    setPickingEnd(!!startDate && !endDate)
    setHoverValue('')
    setPanelStyle(computePanelStyle())
    setIsOpen(true)
  }

  // 点击外部关闭
  useEffect(() => {
    if (!isOpen) return
    const handleClickOutside = (event: MouseEvent) => {
      const target = event.target as Node
      if (rootRef.current?.contains(target)) return
      if (panelRef.current?.contains(target)) return
      setIsOpen(false)
    }
    document.addEventListener('mousedown', handleClickOutside)
    return () => document.removeEventListener('mousedown', handleClickOutside)
  }, [isOpen])

  // 打开期间跟随滚动/窗口尺寸更新面板位置
  useEffect(() => {
    if (!isOpen) return

    const updatePosition = () => {
      setPanelStyle(computePanelStyle())
    }

    updatePosition()
    window.addEventListener('resize', updatePosition)
    window.addEventListener('scroll', updatePosition, true)
    return () => {
      window.removeEventListener('resize', updatePosition)
      window.removeEventListener('scroll', updatePosition, true)
    }
  }, [isOpen, computePanelStyle])

  // 面板展示的 42 个单元格（含上下月补位）
  const cells = useMemo(() => {
    const firstWeekday = (new Date(viewYear, viewMonth, 1).getDay() + 6) % 7 // 周一为第一列
    const daysInMonth = new Date(viewYear, viewMonth + 1, 0).getDate()
    const prevMonthDays = new Date(viewYear, viewMonth, 0).getDate()

    return Array.from({ length: 42 }, (_, index) => {
      const offset = index - firstWeekday
      let year = viewYear
      let month = viewMonth
      let day = offset + 1

      if (offset < 0) {
        month -= 1
        day = prevMonthDays + offset + 1
        if (month < 0) {
          month = 11
          year -= 1
        }
      } else if (day > daysInMonth) {
        day -= daysInMonth
        month += 1
        if (month > 11) {
          month = 0
          year += 1
        }
      }

      return { year, month, day, inCurrentMonth: index >= firstWeekday && index < firstWeekday + daysInMonth }
    })
  }, [viewYear, viewMonth])

  const shiftMonth = (delta: number) => {
    const next = new Date(viewYear, viewMonth + delta, 1)
    setViewYear(next.getFullYear())
    setViewMonth(next.getMonth())
  }

  /** 当前预览的范围端点：两端选齐用 end，否则用悬停位置 */
  const previewEnd = useMemo(() => {
    if (pickingEnd && startDate) {
      return parseDateValue(hoverValue) ?? endDate
    }
    return null
  }, [pickingEnd, startDate, hoverValue, endDate])

  const rangeBounds = useMemo(() => {
    if (!startDate || !previewEnd) return null
    const a = toComparable(startDate.year, startDate.month, startDate.day)
    const b = toComparable(previewEnd.year, previewEnd.month, previewEnd.day)
    return { low: Math.min(a, b), high: Math.max(a, b) }
  }, [startDate, previewEnd])

  const selectDay = (year: number, month: number, day: number) => {
    if (isDayDisabled(year, month, day)) return
    const value = toDateValue(year, month, day)
    if (!pickingEnd) {
      // 选开始：清掉旧结束，进入选结束状态，面板不关闭
      onChange(value, '')
      setPickingEnd(true)
      setHoverValue('')
      return
    }
    // 选结束：点在开始之前视为重选开始
    if (startDate && toComparable(year, month, day) < toComparable(startDate.year, startDate.month, startDate.day)) {
      onChange(value, '')
      setHoverValue('')
      return
    }
    onChange(startValue, value)
    setIsOpen(false)
  }

  const clear = () => {
    onChange('', '')
    setPickingEnd(false)
    setHoverValue('')
  }

  const hasAnyValue = !!(startValue || endValue)

  return (
    <div ref={rootRef} className={cn('relative', className)}>
      <button
        ref={triggerRef}
        type="button"
        disabled={disabled}
        onClick={() => (isOpen ? setIsOpen(false) : openPanel())}
        className={cn(
          'input-ios flex items-center gap-2 text-left cursor-pointer',
          isOpen && 'border-blue-500 ring-1 ring-blue-500',
          disabled && 'cursor-not-allowed',
        )}
      >
        <Calendar className="w-4 h-4 flex-shrink-0 text-slate-400 dark:text-slate-500" />
        <span
          className={cn(
            'flex-1 truncate',
            hasAnyValue ? 'text-slate-900 dark:text-slate-100' : 'text-slate-400 dark:text-slate-500',
          )}
        >
          {startValue && endValue
            ? `${startValue} 至 ${endValue}`
            : startValue
              ? `${startValue} 至 请选择结束`
              : placeholder}
        </span>
        {hasAnyValue && !disabled && (
          <span
            role="button"
            tabIndex={0}
            aria-label="清除日期范围"
            onClick={(e) => {
              e.stopPropagation()
              clear()
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault()
                e.stopPropagation()
                clear()
              }
            }}
            className="flex-shrink-0 rounded p-0.5 text-slate-400 hover:bg-slate-100 hover:text-slate-600 dark:hover:bg-slate-700 dark:hover:text-slate-300"
          >
            <X className="w-3.5 h-3.5" />
          </span>
        )}
      </button>

      {isOpen &&
        createPortal(
          <div
            ref={panelRef}
            style={panelStyle}
            className="rounded-lg border border-slate-200 bg-white p-3 shadow-xl dark:border-slate-700 dark:bg-slate-800"
            onKeyDown={(e) => {
              if (e.key === 'Escape') setIsOpen(false)
            }}
          >
            {/* 月份切换 */}
            <div className="mb-2 flex items-center justify-between">
              <button
                type="button"
                aria-label="上个月"
                onClick={() => shiftMonth(-1)}
                className="rounded p-1 text-slate-500 transition-colors hover:bg-slate-100 hover:text-slate-700 dark:text-slate-400 dark:hover:bg-slate-700 dark:hover:text-slate-200"
              >
                <ChevronLeft className="h-4 w-4" />
              </button>
              <span className="text-sm font-medium text-slate-800 dark:text-slate-100">
                {viewYear}年{viewMonth + 1}月
              </span>
              <button
                type="button"
                aria-label="下个月"
                onClick={() => shiftMonth(1)}
                className="rounded p-1 text-slate-500 transition-colors hover:bg-slate-100 hover:text-slate-700 dark:text-slate-400 dark:hover:bg-slate-700 dark:hover:text-slate-200"
              >
                <ChevronRight className="h-4 w-4" />
              </button>
            </div>
            {/* 星期表头 */}
            <div className="grid grid-cols-7 gap-1 text-center text-xs text-slate-400 dark:text-slate-500">
              {WEEK_LABELS.map((label) => (
                <span key={label} className="py-1">
                  {label}
                </span>
              ))}
            </div>

            {/* 日期网格 */}
            <div className="grid grid-cols-7 gap-1">
              {cells.map((cell) => {
                const target = toComparable(cell.year, cell.month, cell.day)
                const startComparable = startDate
                  ? toComparable(startDate.year, startDate.month, startDate.day)
                  : null
                const isStart = !!startComparable && target === startComparable
                const isEnd = !!previewEnd && target === toComparable(previewEnd.year, previewEnd.month, previewEnd.day)
                const inRange = !!rangeBounds && target > rangeBounds.low && target < rangeBounds.high
                const isToday = cell.year === today.getFullYear() && cell.month === today.getMonth() && cell.day === today.getDate()
                const dayDisabled = isDayDisabled(cell.year, cell.month, cell.day)

                return (
                  <button
                    key={`${cell.year}-${cell.month}-${cell.day}`}
                    type="button"
                    disabled={dayDisabled}
                    onClick={() => selectDay(cell.year, cell.month, cell.day)}
                    onMouseEnter={() => {
                      if (!dayDisabled && pickingEnd && startDate) setHoverValue(toDateValue(cell.year, cell.month, cell.day))
                    }}
                    className={cn(
                      'flex h-8 items-center justify-center rounded text-sm transition-colors',
                      (isStart || isEnd) && 'bg-blue-500 font-medium text-white hover:bg-blue-600',
                      !isStart && !isEnd && inRange &&
                        'bg-blue-100 text-blue-600 dark:bg-blue-900/40 dark:text-blue-300',
                      !isStart && !isEnd && !inRange &&
                        (cell.inCurrentMonth
                          ? 'text-slate-700 hover:bg-slate-100 dark:text-slate-200 dark:hover:bg-slate-700'
                          : 'text-slate-300 hover:bg-slate-50 dark:text-slate-600 dark:hover:bg-slate-700/50'),
                      !isStart && !isEnd && !inRange && isToday && 'font-medium text-blue-600 dark:text-blue-400',
                      dayDisabled && 'cursor-not-allowed opacity-40 hover:bg-transparent',
                    )}
                  >
                    {cell.day}
                  </button>
                )
              })}
            </div>

            {/* 底部操作与选择提示 */}
            <div className="mt-2 flex items-center justify-between border-t border-slate-100 pt-2 dark:border-slate-700">
              <button
                type="button"
                onClick={clear}
                className="rounded px-2 py-1 text-xs text-slate-500 transition-colors hover:bg-slate-100 dark:text-slate-400 dark:hover:bg-slate-700"
              >
                清除
              </button>
              <span className="text-xs text-slate-400 dark:text-slate-500">
                {!startDate || pickingEnd
                  ? '先选择开始日期'
                  : '再选择结束日期'}
                {maxDays ? `（最多${maxDays}天）` : ''}
              </span>
            </div>
          </div>,
          document.body,
        )}
    </div>
  )
}
