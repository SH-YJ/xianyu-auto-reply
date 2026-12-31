/**
 * 日期选择组件
 *
 * 使用自定义日历面板替代浏览器原生日期弹层（原生样式无法定制）：
 * - 点击整个控件任意位置展开日历
 * - 面板挂载到 body 并固定定位，避免被容器 overflow 裁剪；空间不足时向上展开
 * - 支持月份切换、今天、清除、最小值/最大值限制
 * - 值为 YYYY-MM-DD 字符串，空字符串表示未选择
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Calendar, ChevronLeft, ChevronRight, X } from 'lucide-react'
import { cn } from '@/utils/cn'

interface DatePickerProps {
  /** 日期值，格式 YYYY-MM-DD */
  value: string
  onChange: (value: string) => void
  /** 未选择时的提示文案 */
  placeholder?: string
  min?: string
  max?: string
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

/** 转成可比较的数字，便于 min/max 判断 */
const toComparable = (year: number, month: number, day: number) =>
  year * 10000 + (month + 1) * 100 + day

export function DatePicker({
  value,
  onChange,
  placeholder = '请选择日期',
  min,
  max,
  disabled = false,
  className,
}: DatePickerProps) {
  const [isOpen, setIsOpen] = useState(false)
  // 默认隐藏，展开前同步算好位置，避免未定位一帧撑开页面导致弹窗抖动
  const [panelStyle, setPanelStyle] = useState<React.CSSProperties>({
    position: 'fixed',
    top: 0,
    left: 0,
    visibility: 'hidden',
  })
  const selected = useMemo(() => parseDateValue(value), [value])

  // 面板当前展示的年月，打开时对齐到已选月份或当前月
  const today = useMemo(() => new Date(), [])
  const [viewYear, setViewYear] = useState(selected?.year ?? today.getFullYear())
  const [viewMonth, setViewMonth] = useState(selected?.month ?? today.getMonth())

  const rootRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)

  const minValue = min ? parseDateValue(min) : null
  const maxValue = max ? parseDateValue(max) : null

  const isDayDisabled = (year: number, month: number, day: number) => {
    const target = toComparable(year, month, day)
    if (minValue && target < toComparable(minValue.year, minValue.month, minValue.day)) return true
    if (maxValue && target > toComparable(maxValue.year, maxValue.month, maxValue.day)) return true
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
    const base = selected ?? { year: today.getFullYear(), month: today.getMonth(), day: today.getDate() }
    setViewYear(base.year)
    setViewMonth(base.month)
    setPanelStyle(computePanelStyle())
    setIsOpen(true)
  }

  // 点击外部关闭（面板挂载在 body，需要单独判断）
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

  const selectDay = (year: number, month: number, day: number) => {
    if (isDayDisabled(year, month, day)) return
    onChange(toDateValue(year, month, day))
    setIsOpen(false)
  }

  const selectToday = () => {
    const year = today.getFullYear()
    const month = today.getMonth()
    const day = today.getDate()
    if (isDayDisabled(year, month, day)) return
    onChange(toDateValue(year, month, day))
    setIsOpen(false)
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
          {value || placeholder}
        </span>
        {value && !disabled && (
          <span
            role="button"
            tabIndex={0}
            aria-label="清除日期"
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
                const isSelected =
                  !!selected &&
                  selected.year === cell.year &&
                  selected.month === cell.month &&
                  selected.day === cell.day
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
                    onClick={() => selectDay(cell.year, cell.month, cell.day)}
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

            {/* 底部操作 */}
            <div className="mt-2 flex items-center justify-between border-t border-slate-100 pt-2 dark:border-slate-700">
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
                onClick={selectToday}
                className="rounded px-2 py-1 text-xs font-medium text-blue-600 transition-colors hover:bg-blue-50 dark:text-blue-400 dark:hover:bg-slate-700"
              >
                今天
              </button>
            </div>
          </div>,
          document.body,
        )}
    </div>
  )
}
