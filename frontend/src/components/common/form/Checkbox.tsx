/**
 * 公共勾选框（API 参照 Ant Design Checkbox）
 *
 * 用法：
 *   <Checkbox checked={checked} onChange={(e) => setChecked(e.target.checked)}>启用</Checkbox>
 *   <Checkbox indeterminate={someSelected && !allSelected} checked={allSelected} onChange={...} />
 *
 * 说明：
 * 1. 底层仍用原生 input + 项目既有 `.checkbox-ios` 样式，视觉不变；
 * 2. `indeterminate` 通过 ref 设置（半选态原生只有 DOM 属性）；
 * 3. 传 `children` 时自动包一层可点击 label。
 */
import { forwardRef, useEffect, useRef } from 'react'
import type { InputHTMLAttributes, ReactNode } from 'react'
import { cn } from '@/utils/cn'

export interface CheckboxProps extends Omit<InputHTMLAttributes<HTMLInputElement>, 'type' | 'size'> {
  /** 半选状态（全选/部分选中） */
  indeterminate?: boolean
  /** 勾选框右侧文案；不传则只渲染 input */
  children?: ReactNode
}

const CheckboxBase = forwardRef<HTMLInputElement, CheckboxProps>(function CheckboxBase(
  { indeterminate = false, children, className, disabled, ...rest },
  ref,
) {
  const innerRef = useRef<HTMLInputElement | null>(null)

  useEffect(() => {
    if (innerRef.current) innerRef.current.indeterminate = indeterminate
  }, [indeterminate])

  const input = (
    <input
      ref={(node) => {
        innerRef.current = node
        if (typeof ref === 'function') ref(node)
        else if (ref) (ref as React.MutableRefObject<HTMLInputElement | null>).current = node
      }}
      type="checkbox"
      disabled={disabled}
      className={cn('checkbox-ios', className)}
      {...rest}
    />
  )

  if (children === undefined || children === null) return input

  return (
    <label
      className={cn(
        'inline-flex select-none items-center gap-2 text-sm text-slate-600 dark:text-slate-300',
        disabled ? 'cursor-not-allowed opacity-60' : 'cursor-pointer',
      )}
    >
      {input}
      <span>{children}</span>
    </label>
  )
})

export interface CheckboxGroupProps {
  /** 选项 */
  options: Array<{ label: ReactNode; value: string | number; disabled?: boolean }>
  /** 选中值 */
  value: Array<string | number>
  /** 变化回调 */
  onChange: (value: Array<string | number>) => void
  /** 整体禁用 */
  disabled?: boolean
  className?: string
  /** 排列方向，默认 horizontal */
  direction?: 'horizontal' | 'vertical'
}

/** 多选框组 */
export function CheckboxGroup({ options, value, onChange, disabled, className, direction = 'horizontal' }: CheckboxGroupProps) {
  const toggle = (optionValue: string | number) => {
    const next = value.includes(optionValue)
      ? value.filter((v) => v !== optionValue)
      : [...value, optionValue]
    onChange(next)
  }

  return (
    <span className={cn('flex gap-3', direction === 'vertical' ? 'flex-col' : 'flex-row flex-wrap', className)}>
      {options.map((option) => (
        <Checkbox
          key={option.value}
          checked={value.includes(option.value)}
          disabled={disabled || option.disabled}
          onChange={() => toggle(option.value)}
        >
          {option.label}
        </Checkbox>
      ))}
    </span>
  )
}

/** 对外导出的 Checkbox：支持 <Checkbox /> 与 <Checkbox.Group /> */
export const Checkbox = Object.assign(CheckboxBase, { Group: CheckboxGroup })