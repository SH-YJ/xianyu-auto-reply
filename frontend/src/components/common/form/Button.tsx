/**
 * 公共按钮组件（API 参照 Ant Design Button）
 *
 * 用法：
 *   <Button type="primary" onClick={submit}>保存</Button>
 *   <Button>取消</Button>
 *   <Button type="danger" size="sm" loading>删除</Button>
 *   <Button type="link" icon={<Plus className="w-4 h-4" />}>新增</Button>
 *   <Button block>整行按钮</Button>
 *
 * 类型映射到项目既有视觉：
 * - primary → btn-ios-primary；default → btn-ios-secondary
 * - danger → btn-ios-danger；success → btn-ios-success；warning → btn-ios-warning
 * - ghost → btn-ios-ghost；link → btn-ios-link
 *
 * 说明：
 * 1. 变体用 `type`（与 Ant 一致），原生按钮类型用 `htmlType`（默认 button），避免与变体冲突；
 * 2. `loading` 时自动禁用并显示转圈；
 * 3. `icon` 渲染在文字前；`children` 为空时按钮变成纯图标按钮；
 * 4. 颜色可通过 `className` 覆盖（如 `text-red-500`）。
 */
import { forwardRef } from 'react'
import type { ButtonHTMLAttributes, ReactNode } from 'react'
import { Loader2 } from 'lucide-react'
import { cn } from '@/utils/cn'

export type ButtonType = 'primary' | 'default' | 'danger' | 'success' | 'warning' | 'ghost' | 'link'
export type ButtonSize = 'sm' | 'md' | 'lg'

const TYPE_CLASS: Record<ButtonType, string> = {
  primary: 'btn-ios-primary',
  default: 'btn-ios-secondary',
  danger: 'btn-ios-danger',
  success: 'btn-ios-success',
  warning: 'btn-ios-warning',
  ghost: 'btn-ios-ghost',
  link: 'btn-ios-link',
}

const SIZE_CLASS: Record<ButtonSize, string> = {
  sm: 'btn-sm',
  md: '',
  lg: 'btn-lg',
}

export interface ButtonProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'type'> {
  /** 视觉类型，默认 default */
  type?: ButtonType
  /** 尺寸，默认 md */
  size?: ButtonSize
  /** 原生 button type，默认 button */
  htmlType?: 'button' | 'submit' | 'reset'
  /** 加载中：显示转圈并禁用 */
  loading?: boolean
  /** 图标（放在文字前） */
  icon?: ReactNode
  /** 占满整行 */
  block?: boolean
  children?: ReactNode
}

export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button(
  {
    type = 'default',
    size = 'md',
    htmlType = 'button',
    loading = false,
    icon,
    block = false,
    disabled,
    className,
    children,
    onPointerDown,
    onBlur,
    ...rest
  },
  ref,
) {
  return (
    <button
      ref={ref}
      type={htmlType}
      disabled={disabled || loading}
      className={cn(TYPE_CLASS[type], SIZE_CLASS[size], block && 'w-full', className)}
      onPointerDown={(event) => {
        // 鼠标点击触发的聚焦不显示 ring（部分浏览器/内核会把 click 判成 focus-visible）
        event.currentTarget.classList.add('focus-by-pointer')
        onPointerDown?.(event)
      }}
      onBlur={(event) => {
        event.currentTarget.classList.remove('focus-by-pointer')
        onBlur?.(event)
      }}
      {...rest}
    >
      {loading ? <Loader2 className="h-4 w-4 animate-spin" /> : icon}
      {children}
    </button>
  )
})