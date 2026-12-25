/**
 * 公共表格组件
 *
 * 统一约定（所有列表页表格使用）：
 * 1. 滚动交给 TableScroll：纵向 / 横向滚动都限制在表格内部，表头自动 sticky；
 * 2. 无数据时传 empty：表格只保留表头，空状态在剩余高度内垂直居中；
 * 3. 表格本体统一使用 table-ios，不再手写 sticky / 背景色等表头类名。
 */
import { forwardRef } from 'react'
import type { ReactNode } from 'react'
import type { LucideIcon } from 'lucide-react'
import { cn } from '@/utils/cn'

export interface TableEmptyProps {
  /** 空状态图标 */
  icon?: LucideIcon
  /** 主文案 */
  text?: ReactNode
  /** 补充说明（可选） */
  description?: ReactNode
  className?: string
}

/** 表格空状态：在表头以下的剩余高度内水平、垂直居中 */
export function TableEmpty({ icon: Icon, text = '暂无数据', description, className }: TableEmptyProps) {
  return (
    <div className={cn('flex flex-1 items-center justify-center', className)}>
      <div className="empty-state">
        {Icon && <Icon className="empty-state-icon" />}
        <p className="text-gray-500 dark:text-gray-400">{text}</p>
        {description && <p className="empty-state-description mt-1">{description}</p>}
      </div>
    </div>
  )
}

export interface TableScrollProps {
  children: ReactNode
  /** 无数据时的空状态配置；传入即视为无数据 */
  empty?: TableEmptyProps | false | null
  className?: string
}

/**
 * 表格滚动容器：
 * - 有数据：标准滚动区 + sticky 表头（table-scroll 类）；
 * - 无数据：表格只保留表头，空状态占满表头以下的剩余高度并居中。
 */
export const TableScroll = forwardRef<HTMLDivElement, TableScrollProps>(function TableScroll(
  { children, empty, className },
  ref,
) {
  const emptyProps = empty || null
  return (
    <div ref={ref} className={cn('table-scroll', emptyProps && 'is-empty', className)}>
      {children}
      {emptyProps && <TableEmpty {...emptyProps} />}
    </div>
  )
})
