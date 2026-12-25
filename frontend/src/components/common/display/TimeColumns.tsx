/**
 * 时间列（时/分/秒滚动选择）
 *
 * 供 TimePicker 与 DateTimePicker 共用的内部组件：
 * - 每个单位一列，固定列宽（不接受 flex 压缩）
 * - 选中项高亮，选中值变化时自动滚动到可视区中间
 *   （外部点「此刻」或切换日期时同样会跟随滚动）
 * - 列内滚动条收窄，避免挤压数字
 */
import { useEffect, useRef } from 'react'
import { cn } from '@/utils/cn'

const pad = (n: number) => String(n).padStart(2, '0')

const HOURS = Array.from({ length: 24 }, (_, i) => i)
const MINUTES = Array.from({ length: 60 }, (_, i) => i)

interface SingleColumnProps {
  items: number[]
  selected: number
  onSelect: (value: number) => void
  label: string
  width: number
  height: number
}

/** 单列：固定宽度、独立滚动、选中项始终滚到可视区中间 */
function SingleColumn({ items, selected, onSelect, label, width, height }: SingleColumnProps) {
  const listRef = useRef<HTMLDivElement>(null)
  const selectedRef = useRef<HTMLButtonElement>(null)

  // 依赖 selected：外部改值（此刻/清除/日期切换）时也要跟随滚动
  useEffect(() => {
    const list = listRef.current
    const active = selectedRef.current
    if (!list || !active) return
    list.scrollTop = active.offsetTop - list.clientHeight / 2 + active.clientHeight / 2
  }, [selected])

  return (
    <div className="flex flex-col" style={{ width, flexShrink: 0 }}>
      <span className="mb-1 text-center text-xs text-slate-400 dark:text-slate-500">{label}</span>
      <div
        ref={listRef}
        className="overflow-y-auto overflow-x-hidden rounded border border-slate-100 dark:border-slate-700"
        style={{ height, scrollbarWidth: 'thin' }}
      >
        {items.map((item) => {
          const isActive = item === selected
          return (
            <button
              key={item}
              ref={isActive ? selectedRef : undefined}
              type="button"
              onClick={() => onSelect(item)}
              className={cn(
                'w-full py-1.5 text-center text-sm transition-colors',
                isActive
                  ? 'bg-blue-500 font-medium text-white hover:bg-blue-600'
                  : 'text-slate-700 hover:bg-slate-100 dark:text-slate-200 dark:hover:bg-slate-700',
              )}
            >
              {pad(item)}
            </button>
          )
        })}
      </div>
    </div>
  )
}

interface TimeColumnsProps {
  hour: number
  minute: number
  /** 传入数字时显示「秒」列 */
  second?: number
  onChange: (next: { hour: number; minute: number; second?: number }) => void
  /** 每列宽度，默认 52 */
  columnWidth?: number
  /** 每列可视高度，默认 232 */
  height?: number
}

const COLUMN_GAP = 6

export function TimeColumns({
  hour,
  minute,
  second,
  onChange,
  columnWidth = 52,
  height = 232,
}: TimeColumnsProps) {
  const showSeconds = typeof second === 'number'

  return (
    <div className="flex" style={{ gap: COLUMN_GAP }}>
      <SingleColumn
        items={HOURS}
        selected={hour}
        onSelect={(h) => onChange({ hour: h, minute, second })}
        label="时"
        width={columnWidth}
        height={height}
      />
      <SingleColumn
        items={MINUTES}
        selected={minute}
        onSelect={(m) => onChange({ hour, minute: m, second })}
        label="分"
        width={columnWidth}
        height={height}
      />
      {showSeconds && (
        <SingleColumn
          items={MINUTES}
          selected={second as number}
          onSelect={(s) => onChange({ hour, minute, second: s })}
          label="秒"
          width={columnWidth}
          height={height}
        />
      )}
    </div>
  )
}

/** 时间列区域的总宽度（含列间距），供外部计算面板宽度 */
export function getTimeColumnsWidth(columnCount: number, columnWidth = 52) {
  return columnCount * columnWidth + (columnCount - 1) * COLUMN_GAP
}

export default TimeColumns
