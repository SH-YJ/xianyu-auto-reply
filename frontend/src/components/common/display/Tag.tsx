/**
 * 标签（API 参照 Ant Design Tag）
 *
 * 用法：
 *   <Tag>默认</Tag>
 *   <Tag color="green">已启用</Tag>
 *   <Tag color="red">停用</Tag>
 *
 * 颜色使用项目既有的浅底深字风格（与原 badge-* 一致），统一了内边距/圆角/字号；
 * 需要额外布局（外边距、不换行、边框等）时通过 className 追加。
 */
import type { HTMLAttributes, ReactNode } from 'react'
import { cn } from '@/utils/cn'

export type TagColor =
  | 'blue'
  | 'green'
  | 'red'
  | 'amber'
  | 'orange'
  | 'gray'
  | 'slate'
  | 'purple'
  | 'cyan'
  | 'yellow'
  | 'emerald'
  | 'indigo'
  | 'pink'
  | 'teal'
  | 'rose'
  | 'lime'
  | 'sky'
  | 'violet'
  | 'fuchsia'

const COLOR_CLASS: Record<TagColor, string> = {
  blue: 'bg-blue-100 text-blue-700 dark:bg-blue-900/30 dark:text-blue-400',
  green: 'bg-green-100 text-green-700 dark:bg-green-900/30 dark:text-green-400',
  red: 'bg-red-100 text-red-700 dark:bg-red-900/30 dark:text-red-400',
  amber: 'bg-amber-100 text-amber-700 dark:bg-amber-900/30 dark:text-amber-400',
  orange: 'bg-orange-100 text-orange-700 dark:bg-orange-900/30 dark:text-orange-400',
  gray: 'bg-gray-100 text-gray-700 dark:bg-gray-700 dark:text-gray-300',
  slate: 'bg-slate-100 text-slate-700 dark:bg-slate-700 dark:text-slate-300',
  purple: 'bg-purple-100 text-purple-700 dark:bg-purple-900/30 dark:text-purple-400',
  cyan: 'bg-cyan-100 text-cyan-700 dark:bg-cyan-900/30 dark:text-cyan-400',
  yellow: 'bg-yellow-100 text-yellow-700 dark:bg-yellow-900/30 dark:text-yellow-400',
  emerald: 'bg-emerald-100 text-emerald-700 dark:bg-emerald-900/30 dark:text-emerald-400',
  indigo: 'bg-indigo-100 text-indigo-700 dark:bg-indigo-900/30 dark:text-indigo-400',
  pink: 'bg-pink-100 text-pink-700 dark:bg-pink-900/30 dark:text-pink-400',
  teal: 'bg-teal-100 text-teal-700 dark:bg-teal-900/30 dark:text-teal-400',
  rose: 'bg-rose-100 text-rose-700 dark:bg-rose-900/30 dark:text-rose-400',
  lime: 'bg-lime-100 text-lime-700 dark:bg-lime-900/30 dark:text-lime-400',
  sky: 'bg-sky-100 text-sky-700 dark:bg-sky-900/30 dark:text-sky-400',
  violet: 'bg-violet-100 text-violet-700 dark:bg-violet-900/30 dark:text-violet-400',
  fuchsia: 'bg-fuchsia-100 text-fuchsia-700 dark:bg-fuchsia-900/30 dark:text-fuchsia-400',
}

/** 兼容旧 badge-* 令牌与旧 meta 里存的整串颜色 class */
const LEGACY_BADGE: Record<string, TagColor> = {
  'badge-primary': 'blue',
  'badge-info': 'blue',
  'badge-success': 'green',
  'badge-warning': 'amber',
  'badge-danger': 'red',
  'badge-gray': 'slate',
  'badge-secondary': 'slate',
  'badge-purple': 'purple',
}

function resolveColorClass(color?: string): string {
  if (!color) return COLOR_CLASS.gray
  if (color in COLOR_CLASS) return COLOR_CLASS[color as TagColor]
  if (color in LEGACY_BADGE) return COLOR_CLASS[LEGACY_BADGE[color]]
  // 旧的枚举 meta 里可能直接存整串 class（如 bg-green-100 text-green-700…）
  if (/\bbg-/.test(color)) return color
  return COLOR_CLASS.gray
}

export interface TagProps extends HTMLAttributes<HTMLSpanElement> {
  /** 预设颜色，默认 gray；兼容旧 badge-* 令牌 */
  color?: TagColor | string
  children?: ReactNode
  className?: string
}

export function Tag({ color, className, children, ...rest }: TagProps) {
  return (
    <span
      className={cn(
        'inline-flex items-center whitespace-nowrap rounded px-2 py-0.5 text-xs font-medium',
        resolveColorClass(color),
        className,
      )}
      {...rest}
    >
      {children}
    </span>
  )
}

export default Tag