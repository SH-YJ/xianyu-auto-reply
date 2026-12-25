import type { ReactNode } from 'react'
import { AlertCircle } from 'lucide-react'

interface FieldHintProps {
  /** 错误信息，非空时显示统一的红色提示条（替代浏览器原生校验气泡） */
  error?: ReactNode
  /** 正常状态的字段说明；错误态下自动隐藏 */
  children?: ReactNode
  /** 行内模式，用于 label 内等需要与文字同行的补充说明 */
  inline?: boolean
  /** 供输入框 aria-describedby 关联 */
  id?: string
  className?: string
}

/**
 * 表单字段提示：统一输入框下方的说明文字与校验错误样式。
 *
 * - 默认块级：`<FieldHint>说明文字</FieldHint>`
 * - 错误态：`<FieldHint error="错误原因">说明文字</FieldHint>`
 * - 行内：`<FieldHint inline>（选填）</FieldHint>`
 */
export default function FieldHint({
  error,
  children,
  inline = false,
  id,
  className = '',
}: FieldHintProps) {
  if (error) {
    return (
      <div
        id={id}
        role="alert"
        className={`mt-1.5 inline-flex max-w-full items-start gap-1.5 rounded-md border border-red-200 bg-red-50 px-2.5 py-1.5 text-xs text-red-600 animate-fade-in dark:border-red-500/30 dark:bg-red-500/10 dark:text-red-400 ${className}`.trim()}
      >
        <AlertCircle className="mt-0.5 h-3.5 w-3.5 flex-shrink-0" />
        <span className="min-w-0">{error}</span>
      </div>
    )
  }

  if (children === undefined || children === null || children === '') return null

  if (inline) {
    return (
      <span id={id} className={`text-xs text-slate-500 dark:text-slate-400 ${className}`.trim()}>
        {children}
      </span>
    )
  }

  return (
    <div
      id={id}
      className={`mt-1 text-xs leading-relaxed text-slate-500 dark:text-slate-400 ${className}`.trim()}
    >
      {children}
    </div>
  )
}
