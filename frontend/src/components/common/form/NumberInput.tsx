import { ChevronDown, ChevronUp } from 'lucide-react'

interface NumberInputProps {
  value: string
  onChange: (value: string) => void
  /** 最小值，步进时用于兜底与钳制 */
  min?: number
  /** 最大值，步进时用于钳制 */
  max?: number
  /** 每次加减的步长，默认 1 */
  step?: number
  placeholder?: string
  disabled?: boolean
  /** 输入框附加类名 */
  className?: string
  /** 左侧前缀，如 ¥ */
  prefix?: string
}

/**
 * 数字输入框：隐藏浏览器自带的原生上下箭头，改用项目统一风格的步进按钮。
 * 值仍以字符串形式对外传递，方便表单直接受控。
 */
export default function NumberInput({
  value,
  onChange,
  min,
  max,
  step = 1,
  placeholder,
  disabled = false,
  className = '',
  prefix,
}: NumberInputProps) {
  // 小数位数由步长推导，避免 0.1 + 0.2 之类的浮点误差
  const precision = (String(step).split('.')[1] || '').length

  const clamp = (num: number) => {
    let next = num
    if (min !== undefined) next = Math.max(min, next)
    if (max !== undefined) next = Math.min(max, next)
    return next
  }

  const format = (num: number) => {
    const fixed = precision > 0 ? Number(num.toFixed(precision)) : Math.round(num)
    return String(fixed)
  }

  const stepBy = (direction: 1 | -1) => {
    if (disabled) return
    const current = Number(value)
    const base = Number.isFinite(current) && value.trim() !== ''
      ? current
      : (min ?? 0)
    const next = clamp(base + direction * step)
    onChange(format(next))
  }

  const atMin = min !== undefined && Number(value) <= min
  const atMax = max !== undefined && Number(value) >= max

  const handleBlur = () => {
    const current = Number(value)
    if (value.trim() === '' || !Number.isFinite(current)) return
    onChange(format(clamp(current)))
  }

  // 上下箭头的步进按钮嵌在输入框右侧，与输入框共用同一层边框和圆角
  const buttonBase =
    'flex flex-1 items-center justify-center text-slate-500 transition-colors disabled:cursor-not-allowed disabled:opacity-40 dark:text-slate-400'

  return (
    <div className="relative">
      {prefix && (
        <span className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-slate-400">
          {prefix}
        </span>
      )}
      <input
        type="text"
        inputMode={precision > 0 ? 'decimal' : 'numeric'}
        className={`input-ios text-center ${prefix ? 'pl-8' : ''} pr-9 ${className}`.trim()}
        placeholder={placeholder}
        value={value}
        disabled={disabled}
        onChange={(event) => onChange(event.target.value)}
        onBlur={handleBlur}
      />
      <div className="absolute right-0 top-0 flex h-full w-7 flex-col overflow-hidden rounded-r-md border-l border-slate-200 dark:border-slate-600">
        <button
          type="button"
          tabIndex={-1}
          disabled={disabled || atMax}
          onClick={() => stepBy(1)}
          className={`${buttonBase} hover:bg-slate-100 hover:text-blue-600 dark:hover:bg-slate-700 dark:hover:text-blue-400`}
          aria-label="增加"
        >
          <ChevronUp className="h-3 w-3" strokeWidth={2.5} />
        </button>
        <button
          type="button"
          tabIndex={-1}
          disabled={disabled || atMin}
          onClick={() => stepBy(-1)}
          className={`${buttonBase} border-t border-slate-200 hover:bg-slate-100 hover:text-blue-600 dark:border-slate-600 dark:hover:bg-slate-700 dark:hover:text-blue-400`}
          aria-label="减少"
        >
          <ChevronDown className="h-3 w-3" strokeWidth={2.5} />
        </button>
      </div>
    </div>
  )
}
