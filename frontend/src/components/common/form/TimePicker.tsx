/**
 * 时间选择组件（时:分）
 *
 * 替代浏览器原生 time 输入（原生控件在部分浏览器无弹层、样式不可控）：
 * - 触发器显示 HH:mm，点击展开时/分两列
 * - 面板挂载到 body 并固定定位，空间不足时向上展开
 * - 值格式 HH:mm，空字符串表示未选择
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Clock3, X } from 'lucide-react'
import { cn } from '@/utils/cn'
import { TimeColumns } from '../display/TimeColumns'

interface TimePickerProps {
  /** 时间值，格式 HH:mm */
  value: string
  onChange: (value: string) => void
  placeholder?: string
  disabled?: boolean
  className?: string
}

// 两列（时/分）固定宽 52，列间距 6，面板左右内边距各 8
const TIME_COLUMN_WIDTH = 52
const PANEL_WIDTH = 2 * TIME_COLUMN_WIDTH + 6 + 16
const PANEL_HEIGHT = 292

const parseTime = (value: string) => {
  const m = /^(\d{1,2}):(\d{2})$/.exec(value)
  if (!m) return null
  return { hour: Number(m[1]), minute: Number(m[2]) }
}

export function TimePicker({
  value,
  onChange,
  placeholder = '请选择时间',
  disabled = false,
  className,
}: TimePickerProps) {
  const [isOpen, setIsOpen] = useState(false)
  // 默认隐藏，展开前同步算好位置，避免未定位一帧撑开页面导致弹窗抖动
  const [panelStyle, setPanelStyle] = useState<React.CSSProperties>({
    position: 'fixed',
    top: 0,
    left: 0,
    visibility: 'hidden',
  })
  const selected = useMemo(() => parseTime(value), [value])

  const rootRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)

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

  const commit = (hour: number, minute: number) => {
    onChange(`${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`)
  }

  const currentHour = selected?.hour ?? 0
  const currentMinute = selected?.minute ?? 0

  return (
    <div ref={rootRef} className={cn('relative', className)}>
      <button
        ref={triggerRef}
        type="button"
        disabled={disabled}
        onClick={() => {
          if (isOpen) {
            setIsOpen(false)
          } else {
            setPanelStyle(computePanelStyle())
            setIsOpen(true)
          }
        }}
        className={cn(
          'input-ios flex items-center gap-2 text-left cursor-pointer',
          isOpen && 'border-blue-500 ring-1 ring-blue-500',
          disabled && 'cursor-not-allowed',
        )}
      >
        <Clock3 className="w-4 h-4 flex-shrink-0 text-slate-400 dark:text-slate-500" />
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
            aria-label="清除时间"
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
            className="rounded-lg border border-slate-200 bg-white p-2 shadow-xl dark:border-slate-700 dark:bg-slate-800"
            onKeyDown={(e) => {
              if (e.key === 'Escape') setIsOpen(false)
            }}
          >
            <TimeColumns
              hour={currentHour}
              minute={currentMinute}
              onChange={({ hour, minute }) => commit(hour, minute)}
              columnWidth={TIME_COLUMN_WIDTH}
              height={200}
            />
            <div className="mt-2 flex justify-end border-t border-slate-100 pt-2 dark:border-slate-700">
              <button
                type="button"
                onClick={() => setIsOpen(false)}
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

export default TimePicker
