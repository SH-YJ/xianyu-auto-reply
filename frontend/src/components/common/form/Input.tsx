/**
 * 公共输入框组件（API 参照 Ant Design Input）
 *
 * 用法：
 *   <Input placeholder="请输入" allowClear prefix={<Search />} />
 *   <Input status="error" showCount maxLength={100} />
 *   <Input addonBefore="https://" addonAfter=".com" />
 *   <Input.Password value={pwd} onChange={...} />
 *   <Input.TextArea rows={4} autoSize showCount maxLength={2000} />
 *   <Input.Search placeholder="搜索" onSearch={handleSearch} />
 *
 * 说明：
 * 1. 默认样式仍用项目既有 `.input-ios`，视觉与旧代码一致；
 * 2. `size="sm"` 用于筛选栏等紧凑场景；
 * 3. `status="error"` 套用 `.input-ios-error`；
 * 4. `allowClear` 需要受控 `value`，清空时触发 `onChange('')` 回调（通过合成事件兼容受控写法）；
 * 5. TextArea 的 `autoSize` 按内容高度自适应。
 */
import { forwardRef, useEffect, useRef, useState } from 'react'
import { Button } from '@/components/common/form/Button'
import type { InputHTMLAttributes, ReactNode, TextareaHTMLAttributes } from 'react'
import { Search, X } from 'lucide-react'
import { cn } from '@/utils/cn'
import { Eye, EyeOff } from 'lucide-react'

type InputSize = 'sm' | 'md'
type InputStatus = 'error'

export interface InputProps extends Omit<InputHTMLAttributes<HTMLInputElement>, 'size' | 'prefix'> {
  /** 尺寸：md 默认，sm 紧凑（筛选栏） */
  size?: InputSize
  /** 校验状态 */
  status?: InputStatus
  /** 前缀图标/节点 */
  prefix?: ReactNode
  /** 后缀图标/节点 */
  suffix?: ReactNode
  /** 左侧附属内容（如协议头） */
  addonBefore?: ReactNode
  /** 右侧附属内容 */
  addonAfter?: ReactNode
  /** 显示清空按钮（受控场景） */
  allowClear?: boolean
  /** 后缀是否可点击（密码显隐按钮等） */
  suffixInteractive?: boolean
  /** 显示字数统计（配合 maxLength） */
  showCount?: boolean
  /** 清空回调；缺省时用合成事件走 onChange('') */
  onClear?: () => void
  /** 包裹层类名（addon/prefix 场景） */
  wrapperClassName?: string
}

const SIZE_CLASS: Record<InputSize, string> = {
  md: '',
  sm: 'py-1.5 text-xs',
}

const InputBase = forwardRef<HTMLInputElement, InputProps>(function InputBase(
  {
    size = 'md',
    status,
    prefix,
    suffix,
    addonBefore,
    addonAfter,
    allowClear = false,
    showCount = false,
    suffixInteractive = false,
    onClear,
    wrapperClassName,
    className,
    value,
    maxLength,
    onChange,
    ...rest
  },
  ref,
) {
  const hasAddon = addonBefore !== undefined || addonAfter !== undefined
  const showClear = allowClear && value !== undefined && value !== null && `${value}` !== ''

  const clear = () => {
    onClear?.()
    if (onChange) {
      onChange({ target: { value: '' } } as unknown as React.ChangeEvent<HTMLInputElement>)
    }
  }

  const input = (
    <input
      ref={ref}
      {...rest}
      value={value}
      maxLength={maxLength}
      onChange={onChange}
      className={cn(
        'input-ios',
        SIZE_CLASS[size],
        status === 'error' && 'border-red-500 focus:border-red-500 focus:ring-red-500',
        prefix && 'pl-9',
        (suffix || showClear) && 'pr-9',
        showCount && 'pr-14',
        className,
      )}
    />
  )

  // 始终基于静态 props（如 allowClear）决定是否包裹 span，避免 value 在空/非空间切换时卸载重建 <input> 导致失焦
  const decorated = prefix || suffix || allowClear || showCount ? (
    <span className={cn('relative block w-full', wrapperClassName)}>
      {prefix && (
        <span className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-slate-400">
          {prefix}
        </span>
      )}
      {input}
      {showClear && (
        <button
          type="button"
          onClick={() => clear()}
          tabIndex={-1}
          className="absolute right-2 top-1/2 -translate-y-1/2 rounded p-0.5 text-slate-400 transition-colors hover:bg-slate-100 hover:text-slate-600 dark:hover:bg-slate-700 dark:hover:text-slate-200"
          aria-label="清空"
        >
          <X className="h-3.5 w-3.5" />
        </button>
      )}
      {!showClear && suffix && (
        <span
          className={cn(
            'absolute right-3 top-1/2 -translate-y-1/2 text-slate-400',
            !suffixInteractive && 'pointer-events-none',
          )}
        >
          {suffix}
        </span>
      )}
      {showCount && (
        <span className="pointer-events-none absolute right-2 top-1/2 -translate-y-1/2 text-xs tabular-nums text-slate-400">
          {`${value ?? ''}`.length}
          {maxLength ? `/${maxLength}` : ''}
        </span>
      )}
    </span>
  ) : (
    input
  )

  if (!hasAddon) return decorated

  return (
    <span className="flex w-full items-stretch">
      {addonBefore !== undefined && (
        <span className="inline-flex items-center rounded-l-md border border-r-0 border-slate-300 bg-slate-50 px-3 text-sm text-slate-600 dark:border-slate-600 dark:bg-slate-800 dark:text-slate-400">
          {addonBefore}
        </span>
      )}
      <span className="min-w-0 flex-1 [&>input]:rounded-none">{decorated}</span>
      {addonAfter !== undefined && (
        <span className="inline-flex items-center rounded-r-md border border-l-0 border-slate-300 bg-slate-50 px-3 text-sm text-slate-600 dark:border-slate-600 dark:bg-slate-800 dark:text-slate-400">
          {addonAfter}
        </span>
      )}
    </span>
  )
})

export interface TextAreaProps extends TextareaHTMLAttributes<HTMLTextAreaElement> {
  status?: InputStatus
  showCount?: boolean
  /** 高度随内容自适应 */
  autoSize?: boolean
  /** 显示清空按钮（受控场景） */
  allowClear?: boolean
  onClear?: () => void
}

export const TextArea = forwardRef<HTMLTextAreaElement, TextAreaProps>(function TextArea(
  { status, showCount, autoSize = false, allowClear = false, onClear, className, value, maxLength, onChange, ...rest },
  ref,
) {
  const innerRef = useRef<HTMLTextAreaElement | null>(null)
  const [length, setLength] = useState(`${value ?? ''}`.length)

  useEffect(() => {
    setLength(`${value ?? ''}`.length)
  }, [value])

  const resize = () => {
    const el = innerRef.current
    if (!autoSize || !el) return
    el.style.height = 'auto'
    el.style.height = `${el.scrollHeight}px`
  }

  useEffect(() => {
    resize()
  }, [value, autoSize])

  const showClear = allowClear && value !== undefined && value !== null && `${value}` !== ''

  return (
    <span className="relative block w-full">
      <textarea
        ref={(node) => {
          innerRef.current = node
          if (typeof ref === 'function') ref(node)
          else if (ref) (ref as React.MutableRefObject<HTMLTextAreaElement | null>).current = node
        }}
        {...rest}
        value={value}
        maxLength={maxLength}
        onChange={(event) => {
          onChange?.(event)
          setLength(event.target.value.length)
          resize()
        }}
        className={cn(
          'input-ios',
          status === 'error' && 'border-red-500 focus:border-red-500 focus:ring-red-500',
          autoSize && 'resize-none overflow-hidden',
          (showClear || showCount) && 'pr-14',
          className,
        )}
      />
      {showClear && (
        <button
          type="button"
          onClick={() => {
            if (onClear) onClear()
          }}
          className="absolute right-2 top-2 rounded p-0.5 text-slate-400 transition-colors hover:bg-slate-100 hover:text-slate-600 dark:hover:bg-slate-700"
          aria-label="清空"
        >
          <X className="h-3.5 w-3.5" />
        </button>
      )}
      {showCount && (
        <span className="pointer-events-none absolute bottom-1.5 right-2 text-xs tabular-nums text-slate-400">
          {length}
          {maxLength ? `/${maxLength}` : ''}
        </span>
      )}
    </span>
  )
})

export interface InputSearchProps extends Omit<InputProps, 'suffix'> {
  /** 回车或点击搜索时回调 */
  onSearch?: (value: string) => void
  /** 搜索按钮文案；传空则不显示按钮 */
  searchText?: string
}

/** 搜索框：左侧搜索图标 + 可选搜索按钮 */
export function InputSearch({ onSearch, searchText, onKeyDown, ...rest }: InputSearchProps) {
  const trigger = () => onSearch?.(`${rest.value ?? ''}`)
  return (
    <span className="flex w-full items-stretch gap-2">
      <Input
        {...rest}
        prefix={<Search className="h-4 w-4" />}
        onKeyDown={(event) => {
          onKeyDown?.(event)
          if (event.key === 'Enter') {
            event.preventDefault()
            trigger()
          }
        }}
      />
      {searchText ? (
        <Button type="primary" className="shrink-0" onClick={trigger}>
          {searchText}
        </Button>
      ) : null}
    </span>
  )
}


export interface InputPasswordProps extends Omit<InputProps, 'type' | 'suffix'> {
  /** 受控的明文显示状态 */
  visible?: boolean
  /** 受控切换回调 */
  onVisibleChange?: (visible: boolean) => void
  /** 显隐开关：false 隐藏按钮；对象形式等价于受控 visible/onVisibleChange */
  visibilityToggle?: boolean | { visible: boolean; onVisibleChange: (visible: boolean) => void }
  /** 自定义眼睛图标 */
  iconRender?: (visible: boolean) => ReactNode
  /** 标签文案（无障碍） */
  showLabel?: string
  hideLabel?: string
}

/** 密码输入框：Ant 风格 <Input.Password />，右侧眼睛按钮切换明文 */
export const Password = forwardRef<HTMLInputElement, InputPasswordProps>(function Password(
  {
    visible,
    onVisibleChange,
    visibilityToggle = true,
    iconRender,
    showLabel = '显示密码',
    hideLabel = '隐藏密码',
    ...rest
  },
  ref,
) {
  const [innerVisible, setInnerVisible] = useState(false)
  const toggleConfig = typeof visibilityToggle === 'object' ? visibilityToggle : null
  const showToggle = visibilityToggle !== false
  const controlledVisible = toggleConfig ? toggleConfig.visible : visible
  const isVisible = controlledVisible ?? innerVisible

  const handleToggle = () => {
    const next = !isVisible
    if (toggleConfig) {
      toggleConfig.onVisibleChange(next)
      return
    }
    if (visible !== undefined) {
      onVisibleChange?.(next)
      return
    }
    setInnerVisible(next)
  }

  const icon = iconRender
    ? iconRender(isVisible)
    : isVisible
      ? <EyeOff className="h-4 w-4" />
      : <Eye className="h-4 w-4" />

  return (
    <Input
      ref={ref}
      {...rest}
      type={isVisible ? 'text' : 'password'}
      suffix={
        showToggle ? (
          <button
            type="button"
            tabIndex={-1}
            onClick={handleToggle}
            disabled={rest.disabled}
            aria-label={isVisible ? hideLabel : showLabel}
            className="text-slate-400 transition-colors hover:text-slate-600 disabled:cursor-not-allowed disabled:opacity-50 dark:text-slate-500 dark:hover:text-slate-300"
          >
            {icon}
          </button>
        ) : undefined
      }
      suffixInteractive
    />
  )
})


/** 对外导出的 Input：支持 <Input />、<Input.TextArea />、<Input.Password />、<Input.Search /> */
export const Input = Object.assign(InputBase, {
  TextArea,
  Password,
  Search: InputSearch,
})