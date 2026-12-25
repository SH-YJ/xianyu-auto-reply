/**
 * 时间范围选择器（HH:MM ~ HH:MM，开始/结束均可留空）
 *
 * 自绘时/分两列选择面板（非原生 input[type=time] 弹层），样式与应用设计系统一致：
 * - 快捷预设：全天 / 白天 / 夜间 / 工作时段，当前值命中时高亮
 * - 打开面板自动滚动定位到当前值；选择「分」后自动收起
 * - 开始 > 结束时自动提示跨天（兼容 22:00~次日08:00 类配置）
 * - 底部实时摘要：仅在开始、结束都填写时显示具体区间；
 *   任一端留空按全天处理（与后端 _is_time_in_range 的判定一致）
 */
import { useEffect, useMemo, useRef, useState } from 'react'
import { Clock, ChevronDown } from 'lucide-react'

interface TimeRangePreset {
  label: string
  start: string
  end: string
}

const TIME_RANGE_PRESETS: TimeRangePreset[] = [
  { label: '全天', start: '', end: '' },
  { label: '白天', start: '08:00', end: '22:00' },
  { label: '夜间', start: '22:00', end: '08:00' },
  { label: '工作时段', start: '09:00', end: '18:00' },
]

const pad2 = (n: number) => String(n).padStart(2, '0')

interface Props {
  /** 卡片标题（不传则不渲染标题行） */
  title?: string
  start: string
  end: string
  onChange: (start: string, end: string) => void
  /** 分钟步进（默认 5 分钟一档） */
  minuteStep?: number
  /** 摘要后追加的使用说明（可选） */
  footerNote?: string
}

interface TimeFieldProps {
  label: string
  value: string
  onChange: (value: string) => void
  minuteStep?: number
}

/** 单个时间字段：触发按钮 + 弹出的时/分两列面板 */
function TimeField({ label, value, onChange, minuteStep = 5 }: TimeFieldProps) {
  const [open, setOpen] = useState(false)
  const rootRef = useRef<HTMLDivElement>(null)
  const hourColRef = useRef<HTMLDivElement>(null)
  const minuteColRef = useRef<HTMLDivElement>(null)

  const hours = useMemo(() => Array.from({ length: 24 }, (_, i) => i), [])
  const minutes = useMemo(
    () => Array.from({ length: Math.ceil(60 / minuteStep) }, (_, i) => i * minuteStep),
    [minuteStep]
  )

  const [hourStr, minuteStr] = value ? value.split(':') : ['', '']
  const hour = hourStr !== '' ? Number(hourStr) : null
  const minute = minuteStr !== '' ? Number(minuteStr) : null

  // 点击面板外或按 Esc 关闭
  useEffect(() => {
    if (!open) return
    const onPointerDown = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) setOpen(false)
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false)
    }
    document.addEventListener('mousedown', onPointerDown)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('mousedown', onPointerDown)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [open])

  // 打开时把列滚动到当前值
  useEffect(() => {
    if (!open) return
    const scrollTo = (col: HTMLElement | null, v: number | null) => {
      if (v === null) return
      col?.querySelector(`[data-value="${v}"]`)?.scrollIntoView({ block: 'nearest' })
    }
    scrollTo(hourColRef.current, hour)
    scrollTo(minuteColRef.current, minute)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open])

  const setHour = (h: number) => onChange(`${pad2(h)}:${minuteStr === '' ? '00' : minuteStr}`)
  const setMinute = (m: number) => {
    onChange(`${hourStr === '' ? '00' : hourStr}:${pad2(m)}`)
    setOpen(false) // 选完分钟视为完成，自动收起
  }

  const cellClass = (active: boolean) =>
    `block w-full h-8 leading-8 text-center text-sm cursor-pointer transition-colors ${
      active
        ? 'bg-blue-50 text-blue-600 font-bold dark:bg-blue-900/40 dark:text-blue-400'
        : 'text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-700/60'
    }`

  return (
    <div ref={rootRef} className="relative">
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        className="input-ios w-full flex items-center justify-between text-left text-sm font-medium"
      >
        <span className="flex items-center gap-2 min-w-0">
          <Clock className="w-4 h-4 shrink-0 text-slate-400 dark:text-slate-500" />
          <span className={value ? 'text-slate-800 dark:text-slate-100' : 'text-slate-400 dark:text-slate-500'}>
            {value || '--:--'}
          </span>
        </span>
        <ChevronDown
          className={`w-4 h-4 shrink-0 text-slate-400 transition-transform ${open ? 'rotate-180' : ''}`}
        />
      </button>

      {open && (
        <div className="absolute left-0 top-full mt-1 z-20 flex rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 shadow-lg overflow-hidden">
          <div className="w-16 py-1">
            <div ref={hourColRef} aria-label="小时" className="max-h-44 overflow-y-auto">
              {hours.map((h) => (
                <button key={h} type="button" data-value={h} onClick={() => setHour(h)} className={cellClass(h === hour)}>
                  {pad2(h)}
                </button>
              ))}
            </div>
          </div>
          <div className="w-px my-1 bg-slate-100 dark:bg-slate-700" />
          <div className="w-16 py-1">
            <div ref={minuteColRef} aria-label="分钟" className="max-h-44 overflow-y-auto">
              {minutes.map((m) => (
                <button key={m} type="button" data-value={m} onClick={() => setMinute(m)} className={cellClass(m === minute)}>
                  {pad2(m)}
                </button>
              ))}
            </div>
          </div>
        </div>
      )}

      <span className="sr-only">{label}</span>
    </div>
  )
}

export function TimeRangePicker({ title, start, end, onChange, minuteStep, footerNote }: Props) {
  const hasAnyValue = Boolean(start || end)
  const isComplete = Boolean(start && end)
  const isCrossDay = Boolean(start && end && start > end)

  return (
    <div className="bg-slate-50 dark:bg-slate-800/40 rounded-xl p-3.5 border border-slate-100 dark:border-slate-800 space-y-3 transition-all duration-300">
      {title && (
        <div className="flex items-center justify-between">
          <label className="text-xs font-semibold text-slate-500 dark:text-slate-400 uppercase tracking-wider">
            {title}
          </label>
          {hasAnyValue && (
            <button
              type="button"
              onClick={() => onChange('', '')}
              className="text-xs text-rose-500 hover:text-rose-600 dark:text-rose-400 dark:hover:text-rose-300 font-medium transition-colors"
            >
              重置为全天
            </button>
          )}
        </div>
      )}

      {/* 快捷预设 */}
      <div className="flex items-center gap-1.5 flex-wrap">
        {TIME_RANGE_PRESETS.map((preset) => {
          const active = start === preset.start && end === preset.end
          return (
            <button
              key={preset.label}
              type="button"
              onClick={() => onChange(preset.start, preset.end)}
              className={`px-2.5 py-1 rounded-full text-xs font-medium transition-colors ${
                active
                  ? 'bg-blue-600 text-white'
                  : 'bg-white text-slate-600 border border-slate-200 hover:border-blue-400 hover:text-blue-600 dark:bg-slate-900 dark:text-slate-300 dark:border-slate-700 dark:hover:border-blue-500 dark:hover:text-blue-400'
              }`}
            >
              {preset.label}
            </button>
          )
        })}
      </div>

      {/* 开始/结束选择 */}
      <div className="flex items-start gap-3">
        <div className="flex-1">
          <p className="text-[10px] font-bold text-slate-400 dark:text-slate-500 uppercase mb-1">开始</p>
          <TimeField label="开始时间" value={start} onChange={(v) => onChange(v, end)} minuteStep={minuteStep} />
        </div>
        <span className="text-slate-400 dark:text-slate-600 text-xs font-medium mt-[26px]">至</span>
        <div className="flex-1">
          <p className="text-[10px] font-bold text-slate-400 dark:text-slate-500 uppercase mb-1">结束</p>
          <TimeField label="结束时间" value={end} onChange={(v) => onChange(start, v)} minuteStep={minuteStep} />
        </div>
      </div>

      {/* 摘要说明 */}
      <p className="text-xs text-slate-500 dark:text-slate-400 leading-relaxed">
        {isComplete ? (
          <span>
            当前配置：每天{' '}
            <strong className="text-blue-600 dark:text-blue-400">{start}</strong> 到{' '}
            <strong className="text-blue-600 dark:text-blue-400">{end}</strong>
            {isCrossDay && (
              <span className="text-amber-500 dark:text-amber-400 font-medium">（跨天至次日）</span>
            )}
          </span>
        ) : (
          <span className="text-slate-400 dark:text-slate-500">
            未设置完整时间范围，默认全天 24 小时生效。
          </span>
        )}
        {footerNote ? <span> {footerNote}</span> : null}
      </p>
    </div>
  )
}
