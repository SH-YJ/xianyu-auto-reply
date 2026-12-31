/**
 * 日期时间选择组件
 *
 * 由「DatePicker 的日历」+「TimeColumns 的时间列」组合而成：
 * - 日历区固定 288px，与 DatePicker 完全同款（42 格月视图、选中/今天高亮）
 * - 时间区固定列宽，宽度精确计算，绝不参与 flex 压缩
 * - 面板挂载到 body 固定定位，空间不足向上展开
 * - 底部：清除 / 此刻 / 确定
 *
 * 值格式：withSeconds ? 'YYYY-MM-DDTHH:mm:ss' : 'YYYY-MM-DDTHH:mm'，空字符串表示未选择
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Calendar, ChevronLeft, ChevronRight, X } from 'lucide-react'
import { cn } from '@/utils/cn'
import { TimeColumns, getTimeColumnsWidth } from '../display/TimeColumns'

interface DateTimePickerProps {
  /** 值，格式 YYYY-MM-DDTHH:mm[:ss] */
  value: string
  onChange: (value: string) => void
  placeholder?: string
  /** 是否精确到秒（默认 false） */
  withSeconds?: boolean
  min?: string
  max?: string
  disabled?: boolean
  className?: string
}

// 尺寸常量：日历宽度与 DatePicker 一致，时间列宽由 TimeColumns 统一
const CALENDAR_WIDTH = 288
const PANEL_PADDING = 12 // 面板 p-3
const COLUMN_GAP = 12 // 日历与时间区之间的间距
const TIME_AREA_PADDING_LEFT = 12 // 时间区 pl-3
const TIME_COLUMN_WIDTH = 52
const TIME_AREA_HEIGHT = 232
const PANEL_HEIGHT = 360
const WEEK_LABELS = ['一', '二', '三', '四', '五', '六', '日']

const pad = (n: number) => String(n).padStart(2, '0')

const toDatePart = (year: number, month: number, day: number) =>
  `${year}-${pad(month + 1)}-${pad(day)}`

/** 解析 YYYY-MM-DDTHH:mm[:ss] */
const parseValue = (value: string, withSeconds: boolean) => {
  const pattern = withSeconds
    ? /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2}):(\d{2})$/
    : /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?$/
  const m = pattern.exec(value)
  if (!m) return null
  return {
    year: Number(m[1]),
    month: Number(m[2]) - 1,
    day: Number(m[3]),
    hour: Number(m[4]),
    minute: Number(m[5]),
    second: m[6] ? Number(m[6]) : 0,
  }
}

const toComparable = (p: {
  year: number
  month: number
  day: number
  hour: number
  minute: number
  second: number
}) =>
  p.year * 1e10 + (p.month + 1) * 1e8 + p.day * 1e6 + p.hour * 1e4 + p.minute * 100 + p.second

export function DateTimePicker({
  value,
  onChange,
  placeholder = '请选择日期时间',
  withSeconds = false,
  min,
  max,
  disabled = false,
  className,
}: DateTimePickerProps) {
  const [isOpen, setIsOpen] = useState(false)
  // 默认隐藏，展开前同步算好位置，避免未定位一帧撑开页面导致弹窗抖动
  const [panelStyle, setPanelStyle] = useState<React.CSSProperties>({
    position: 'fixed',
    top: 0,
    left: 0,
    visibility: 'hidden',
  })

  const selected = useMemo(() => parseValue(value, withSeconds), [value, withSeconds])
  const today = useMemo(() => new Date(), [])

  const [viewYear, setViewYear] = useState(selected?.year ?? today.getFullYear())
  const [viewMonth, setViewMonth] = useState(selected?.month ?? today.getMonth())
  const [draftDate, setDraftDate] = useState(() => ({
    year: selected?.year ?? today.getFullYear(),
    month: selected?.month ?? today.getMonth(),
    day: selected?.day ?? today.getDate(),
  }))
  const [draftHour, setDraftHour] = useState(selected?.hour ?? today.getHours())
  const [draftMinute, setDraftMinute] = useState(selected?.minute ?? 0)
  const [draftSecond, setDraftSecond] = useState(selected?.second ?? 0)

  const rootRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)

  const minValue = useMemo(() => (min ? parseValue(min, withSeconds) : null), [min, withSeconds])
  const maxValue = useMemo(() => (max ? parseValue(max, withSeconds) : null), [max, withSeconds])

  // 面板总宽 = 左右内边距 + 日历 + 间距 + 时间列（秒列可选）
  const timeColumnsWidth = getTimeColumnsWidth(withSeconds ? 3 : 2, TIME_COLUMN_WIDTH)
  const panelWidth =
    PANEL_PADDING * 2 +
    CALENDAR_WIDTH +
    COLUMN_GAP +
    TIME_AREA_PADDING_LEFT +
    timeColumnsWidth

  const isMomentDisabled = (p: {
    year: number
    month: number
    day: number
    hour: number
    minute: number
    second: number
  }) => {
    const target = toComparable(p)
    if (minValue && target < toComparable(minValue)) return true
    if (maxValue && target > toComparable(maxValue)) return true
    return false
  }

  const isDayDisabled = (year: number, month: number, day: number) => {
    const dayStart = toComparable({ year, month, day, hour: 0, minute: 0, second: 0 })
    const dayEnd = toComparable({ year, month, day, hour: 23, minute: 59, second: 59 })
    if (minValue && dayEnd < toComparable(minValue)) return true
    if (maxValue && dayStart > toComparable(maxValue)) return true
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
    // 面板宽度固定，仅在右侧空间不足时向左收，避免溢出视口
    const left = Math.min(rect.left, window.innerWidth - panelWidth - viewportPadding)

    return {
      position: 'fixed',
      left: Math.max(viewportPadding, left),
      width: panelWidth,
      top: openUp ? undefined : rect.bottom + 4,
      bottom: openUp ? window.innerHeight - rect.top + 4 : undefined,
      zIndex: 9999,
      visibility: 'visible',
    }
  }, [panelWidth])

  const openPanel = () => {
    const base = selected ?? {
      year: today.getFullYear(),
      month: today.getMonth(),
      day: today.getDate(),
      hour: today.getHours(),
      minute: today.getMinutes(),
      second: today.getSeconds(),
    }
    setViewYear(base.year)
    setViewMonth(base.month)
    setDraftDate({ year: base.year, month: base.month, day: base.day })
    setDraftHour(base.hour)
    setDraftMinute(base.minute)
    setDraftSecond(base.second)
    setPanelStyle(computePanelStyle())
    setIsOpen(true)
  }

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

  // 与 DatePicker 相同的 42 格月视图
  const cells = useMemo(() => {
    const firstWeekday = (new Date(viewYear, viewMonth, 1).getDay() + 6) % 7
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

      return {
        year,
        month,
        day,
        inCurrentMonth: index >= firstWeekday && index < firstWeekday + daysInMonth,
      }
    })
  }, [viewYear, viewMonth])

  const shiftMonth = (delta: number) => {
    const next = new Date(viewYear, viewMonth + delta, 1)
    setViewYear(next.getFullYear())
    setViewMonth(next.getMonth())
  }

  const confirm = () => {
    const candidate = {
      year: draftDate.year,
      month: draftDate.month,
      day: draftDate.day,
      hour: draftHour,
      minute: draftMinute,
      second: withSeconds ? draftSecond : 0,
    }
    if (isMomentDisabled(candidate)) return
    const datePart = toDatePart(candidate.year, candidate.month, candidate.day)
    onChange(
      withSeconds
        ? `${datePart}T${pad(candidate.hour)}:${pad(candidate.minute)}:${pad(candidate.second)}`
        : `${datePart}T${pad(candidate.hour)}:${pad(candidate.minute)}`,
    )
    setIsOpen(false)
  }

  const selectNow = () => {
    const now = new Date()
    setDraftDate({ year: now.getFullYear(), month: now.getMonth(), day: now.getDate() })
    setDraftHour(now.getHours())
    setDraftMinute(now.getMinutes())
    setDraftSecond(now.getSeconds())
    setViewYear(now.getFullYear())
    setViewMonth(now.getMonth())
  }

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
            value ? 'text-slate-900 dark:text-slate-100' : 'text-slate-400 dark:text-slate-500',
          )}
        >
          {value ? value.replace('T', ' ') : placeholder}
        </span>
        {value && !disabled && (
          <span
            role="button"
            tabIndex={0}
            aria-label="清除"
            onClick={(e) => {
              e.stopPropagation()
              onChange('')
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault()
                e.stopPropagation()
                onChange('')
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
            <div className="flex items-start" style={{ gap: COLUMN_GAP }}>
              {/* 日历区：固定宽度，禁止被压缩 */}
              <div style={{ width: CALENDAR_WIDTH, flexShrink: 0 }}>
                <div className="mb-2 flex items-center justify-between">
                  <button
                    type="button"
                    aria-label="上个月"
                    onClick={() => shiftMonth(-1)}
                    className="rounded p-1 text-slate-500 transition-colors hover:bg-slate-100 hover:text-slate-700 dark:text-slate-400 dark:hover:bg-slate-700 dark:hover:text-slate-200"
                  >
                    <ChevronLeft className="h-4 w-4" />
                  </button>
                  <span className="whitespace-nowrap text-sm font-medium text-slate-800 dark:text-slate-100">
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
                <div className="grid grid-cols-7 gap-1 text-center text-xs text-slate-400 dark:text-slate-500">
                  {WEEK_LABELS.map((label) => (
                    <span key={label} className="py-1">
                      {label}
                    </span>
                  ))}
                </div>
                <div className="grid grid-cols-7 gap-1">
                  {cells.map((cell) => {
                    const isSelected =
                      draftDate.year === cell.year &&
                      draftDate.month === cell.month &&
                      draftDate.day === cell.day
                    const isToday =
                      cell.year === today.getFullYear() &&
                      cell.month === today.getMonth() &&
                      cell.day === today.getDate()
                    const dayDisabled = isDayDisabled(cell.year, cell.month, cell.day)

                    return (
                      <button
                        key={`${cell.year}-${cell.month}-${cell.day}`}
                        type="button"
                        disabled={dayDisabled}
                        onClick={() =>
                          setDraftDate({ year: cell.year, month: cell.month, day: cell.day })
                        }
                        className={cn(
                          'flex h-8 items-center justify-center rounded text-sm transition-colors',
                          isSelected
                            ? 'bg-blue-500 font-medium text-white hover:bg-blue-600'
                            : cell.inCurrentMonth
                              ? 'text-slate-700 hover:bg-slate-100 dark:text-slate-200 dark:hover:bg-slate-700'
                              : 'text-slate-300 hover:bg-slate-50 dark:text-slate-600 dark:hover:bg-slate-700/50',
                          !isSelected && isToday && 'font-medium text-blue-600 dark:text-blue-400',
                          dayDisabled && 'cursor-not-allowed opacity-40 hover:bg-transparent',
                        )}
                      >
                        {cell.day}
                      </button>
                    )
                  })}
                </div>
              </div>

              {/* 时间区：复用 TimeColumns，宽度固定不压缩 */}
              <div
                className="border-l border-slate-100 pl-3 dark:border-slate-700"
                style={{ flexShrink: 0 }}
              >
                <TimeColumns
                  hour={draftHour}
                  minute={draftMinute}
                  second={withSeconds ? draftSecond : undefined}
                  onChange={({ hour, minute, second }) => {
                    setDraftHour(hour)
                    setDraftMinute(minute)
                    if (typeof second === 'number') setDraftSecond(second)
                  }}
                  columnWidth={TIME_COLUMN_WIDTH}
                  height={TIME_AREA_HEIGHT}
                />
              </div>
            </div>

            {/* 底部操作 */}
            <div className="mt-2 flex items-center justify-between border-t border-slate-100 pt-2 dark:border-slate-700">
              <div className="flex gap-1">
                <button
                  type="button"
                  onClick={() => {
                    onChange('')
                    setIsOpen(false)
                  }}
                  className="rounded px-2 py-1 text-xs text-slate-500 transition-colors hover:bg-slate-100 dark:text-slate-400 dark:hover:bg-slate-700"
                >
                  清除
                </button>
                <button
                  type="button"
                  onClick={selectNow}
                  className="rounded px-2 py-1 text-xs text-slate-500 transition-colors hover:bg-slate-100 dark:text-slate-400 dark:hover:bg-slate-700"
                >
                  此刻
                </button>
              </div>
              <button
                type="button"
                onClick={confirm}
                className="rounded bg-blue-500 px-3 py-1 text-xs font-medium text-white transition-colors hover:bg-blue-600"
              >
                确定
              </button>
            </div>
          </div>,
          document.body,
        )}
    </div>
  )
}

export default DateTimePicker
