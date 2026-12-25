/**
 * 公共开关（API 参照 Ant Design Switch）
 *
 * 用法：
 *   <Switch checked={enabled} onChange={setEnabled} />
 *   <Switch checked={value} onChange={(checked) => setValue(checked)} disabled />
 *
 * 底层复用项目既有 `.switch-ios` + `.switch-slider` 样式，视觉与旧实现一致。
 */
import { Loader2 } from 'lucide-react'
import { cn } from '@/utils/cn'

export interface SwitchProps {
  /** 是否开启 */
  checked: boolean
  /** 切换回调，参数为最新布尔值 */
  onChange?: (checked: boolean) => void
  /** 禁用 */
  disabled?: boolean
  /** 加载中（显示转圈并禁止交互） */
  loading?: boolean
  /** 无障碍标签 */
  ariaLabel?: string
  /** 尺寸：md 默认（44×24），sm 紧凑（36×20） */
  size?: 'md' | 'sm'
  /** 开启态颜色，默认 blue */
  tone?: 'blue' | 'red' | 'green' | 'orange'
  /** 追加到 switch-ios 的类名 */
  className?: string
}

export function Switch({ checked, onChange, disabled = false, loading = false, ariaLabel, size = 'md', tone = 'blue', className }: SwitchProps) {
  const inert = disabled || loading
  return (
    <label className={cn('switch-ios', size === 'sm' && 'switch-ios-sm', tone !== 'blue' && `switch-ios-${tone}`, inert && 'cursor-not-allowed opacity-60', className)}>
      <input
        type="checkbox"
        checked={checked}
        disabled={inert}
        aria-label={ariaLabel}
        onChange={(event) => onChange?.(event.target.checked)}
      />
      <span className="switch-slider" />
      {loading && (
        <Loader2 className="pointer-events-none absolute left-1/2 top-1/2 h-3 w-3 -translate-x-1/2 -translate-y-1/2 animate-spin text-white" />
      )}
    </label>
  )
}