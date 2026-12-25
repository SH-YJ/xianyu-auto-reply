/**
 * 下拉菜单（API 参照 Ant Design Dropdown）
 *
 * 用法：
 *   <Dropdown
 *     trigger={<span className="btn-ios-secondary btn-sm">更多</span>}
 *     placement="bottomRight"
 *     items={[
 *       { key: 'edit', icon: <Pencil />, label: '编辑', onClick: handleEdit },
 *       { key: 'detect', icon: <BadgeCheck />, label: '检测', loading: detecting, disabled: busy, onClick: ... },
 *       { key: 'delete', icon: <Trash2 />, label: '删除', danger: true, onClick: ... },
 *     ]}
 *   />
 *
 * 说明：
 * 1. 菜单通过 portal 挂到 body，使用 fixed 定位，避免被表格 overflow 裁剪；
 * 2. 点击菜单项后自动关闭，`onClick` 里不必再手动关；
 * 3. `divider: true` 渲染分割线；`loading` 显示转圈并禁用该项。
 */
import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { CSSProperties, ReactNode } from 'react'
import { Loader2 } from 'lucide-react'
import { cn } from '@/utils/cn'

export interface DropdownMenuItem {
  key: string
  label: ReactNode
  icon?: ReactNode
  disabled?: boolean
  /** 危险操作（红色文字） */
  danger?: boolean
  /** 该项正在执行（显示转圈并禁用） */
  loading?: boolean
  onClick?: () => void
  /** 渲染为分割线，忽略其它字段 */
  divider?: boolean
}

export interface DropdownProps {
  /** 触发元素（点击展开） */
  trigger: ReactNode
  items: DropdownMenuItem[]
  /** 对齐方式，默认 bottomRight */
  placement?: 'bottomLeft' | 'bottomRight'
  /** 菜单宽度（px），默认 176 */
  menuWidth?: number
  /** 点击菜单外部是否关闭，默认 true */
  maskClosable?: boolean
  /** 触发元素外层类名 */
  className?: string
  /** 菜单层类名 */
  menuClassName?: string
  /** 菜单层级 */
  zIndex?: number
  disabled?: boolean
}

export function Dropdown({
  trigger,
  items,
  placement = 'bottomRight',
  menuWidth = 176,
  maskClosable = true,
  className,
  menuClassName,
  zIndex = 70,
  disabled = false,
}: DropdownProps) {
  const [open, setOpen] = useState(false)
  const [style, setStyle] = useState<CSSProperties>({})
  const anchorRef = useRef<HTMLSpanElement | null>(null)

  const toggle = (event: React.MouseEvent<HTMLSpanElement>) => {
    event.stopPropagation()
    if (disabled) return
    if (open) {
      setOpen(false)
      return
    }
    const rect = anchorRef.current?.getBoundingClientRect()
    if (rect) {
      const top = rect.bottom + 4
      const left = placement === 'bottomRight' ? rect.right - menuWidth : rect.left
      setStyle({ top, left, width: menuWidth })
    }
    setOpen(true)
  }

  useEffect(() => {
    if (!open) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false)
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [open])

  return (
    <>
      <span
        ref={anchorRef}
        onClick={toggle}
        className={cn('inline-flex', disabled && 'cursor-not-allowed opacity-60', className)}
        role="button"
        aria-haspopup="menu"
        aria-expanded={open}
      >
        {trigger}
      </span>
      {open && createPortal(
        <>
          {maskClosable && (
            <div className="fixed inset-0" style={{ zIndex: zIndex - 10 }} onClick={() => setOpen(false)} />
          )}
          <div
            role="menu"
            style={{ ...style, zIndex }}
            className={cn(
              'fixed overflow-hidden rounded-lg bg-white py-1 shadow-lg ring-1 ring-black/5 dark:bg-slate-800 dark:ring-white/10',
              menuClassName,
            )}
          >
            {items.map((item, index) =>
              item.divider ? (
                <div key={item.key || `divider-${index}`} className="my-1 h-px bg-slate-100 dark:bg-slate-700" />
              ) : (
                <button
                  key={item.key}
                  type="button"
                  role="menuitem"
                  disabled={item.disabled || item.loading}
                  onClick={() => {
                    setOpen(false)
                    item.onClick?.()
                  }}
                  className={cn(
                    'flex w-full items-center gap-2 px-3 py-2 text-left text-xs transition-colors',
                    'hover:bg-slate-50 dark:hover:bg-slate-700',
                    'disabled:cursor-not-allowed disabled:opacity-50',
                    item.danger
                      ? 'text-red-600 dark:text-red-400'
                      : 'text-slate-700 dark:text-slate-300',
                  )}
                >
                  {item.loading ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : item.icon}
                  <span className="min-w-0 flex-1 truncate">{item.label}</span>
                </button>
              ),
            )}
          </div>
        </>,
        document.body,
      )}
    </>
  )
}