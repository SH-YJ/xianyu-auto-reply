/**
 * 公共分页组件
 *
 * 功能：
 * 1. 统一的「每页条数 + 首页/上一页/页码/下一页/尾页 + 指定页跳转」交互
 * 2. 支持指定页码翻页（输入页码后点击「跳转」或按回车直达）
 * 3. 亮色 / 暗色主题自适应，文案全中文，移动端自适应换行
 *
 * 视觉约定：所有翻页按钮统一 32px 高、等宽，页码按钮用 min-width 保证
 * 一位数与两位数同宽；整组做成一体式分段控件（相邻边框合并），
 * 避免出现大小不一、边框叠双的零碎按钮。
 */
import { useEffect, useState } from 'react'
import { ChevronLeft, ChevronRight, ChevronsLeft, ChevronsRight } from 'lucide-react'
import { Select } from '@/components/common/form/Select'
import { cn } from '@/utils/cn'

export interface PagerProps {
  /** 当前页码（从 1 开始） */
  page: number
  /** 每页条数 */
  pageSize: number
  /** 总条数 */
  total: number
  /** 总页数（可选，缺省按 total / pageSize 计算） */
  totalPages?: number
  /** 每页条数可选项 */
  pageSizeOptions?: number[]
  /** 数据加载中（禁用交互） */
  loading?: boolean
  /** 页码变化回调 */
  onPageChange: (page: number) => void
  /** 每页条数变化回调 */
  onPageSizeChange?: (pageSize: number) => void
}

export function Pager({
  page,
  pageSize,
  total,
  totalPages,
  pageSizeOptions = [10, 20, 50, 100],
  loading = false,
  onPageChange,
  onPageSizeChange,
}: PagerProps) {
  // 总页数至少为 1，避免出现「第 1 / 0 页」
  const maxPage = Math.max(1, totalPages ?? (Math.ceil(total / pageSize) || 1))
  const [jumpValue, setJumpValue] = useState(String(page))

  // 外部页码变化时同步跳页输入框，避免输入框停留在旧值
  useEffect(() => {
    setJumpValue(String(page))
  }, [page])

  const startIndex = total === 0 ? 0 : (page - 1) * pageSize + 1
  const endIndex = Math.min(page * pageSize, total)

  // 跳转到指定页码，越界自动收敛到 [1, maxPage]
  const goTo = (next: number) => {
    const target = Math.min(Math.max(next, 1), maxPage)
    setJumpValue(String(target))
    if (target !== page) onPageChange(target)
  }

  const handleJump = () => {
    const parsed = Number(jumpValue)
    if (!jumpValue || Number.isNaN(parsed)) {
      setJumpValue(String(page))
      return
    }
    goTo(Math.trunc(parsed))
  }

  // 页码展示：≤7 页全部显示；>7 页折叠为「1 2 3 ... 98 99 100」形式，
  // 始终保留首页、尾页、当前页及其左右各一页
  const buildPageItems = (current: number, max: number): Array<number | 'ellipsis'> => {
    if (max <= 7) {
      const items: Array<number | 'ellipsis'> = []
      for (let value = 1; value <= max; value += 1) items.push(value)
      return items
    }
    const kept = new Set<number>([1, max, current, current - 1, current + 1])
    const sortedPages = Array.from(kept)
      .filter((value) => value >= 1 && value <= max)
      .sort((left, right) => left - right)
    const items: Array<number | 'ellipsis'> = []
    let previous = 0
    for (const value of sortedPages) {
      if (previous !== 0 && value - previous > 1) items.push('ellipsis')
      items.push(value)
      previous = value
    }
    return items
  }
  const pageItems = buildPageItems(page, maxPage)

  // 一体式分段控件：每格统一 32px 高，相邻格只保留一条分隔线
  const cellBase =
    'relative inline-flex h-8 items-center justify-center border-slate-200 text-sm ' +
    'transition-colors duration-150 dark:border-slate-600 ' +
    'focus:outline-none focus-visible:z-10 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-blue-500 ' +
    'disabled:cursor-not-allowed disabled:opacity-40'

  const iconCell = cn(
    cellBase,
    'w-[32px] text-slate-500 enabled:hover:bg-slate-50 enabled:hover:text-slate-700 ' +
      'dark:enabled:hover:bg-slate-700/60 dark:enabled:hover:text-slate-200',
  )

  const pageCell = (active: boolean) =>
    cn(
      cellBase,
      'w-[32px] tabular-nums',
      active
        ? 'z-10 bg-blue-600 font-medium text-white'
        : 'text-slate-600 enabled:hover:bg-slate-50 dark:text-slate-300 dark:enabled:hover:bg-slate-700/60',
    )

  return (
    <div className="flex-shrink-0 vben-card-footer flex flex-col items-center justify-between gap-3 border-t border-slate-200 px-4 py-3 dark:border-slate-700 sm:flex-row">
      {/* 左：每页条数 + 区间统计 */}
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm text-slate-500 dark:text-slate-400">
        {onPageSizeChange && (
          <>
            <span className="whitespace-nowrap">每页</span>
            {/* Select 默认 py-2（约 36px），这里压到 32px 与翻页按钮齐平；pageSize 必选，不允许清空 */}
            <Select
              className="w-[72px] [&>button]:h-8 [&>button]:px-2 [&>button]:py-0"
              value={String(pageSize)}
              onChange={(value) => onPageSizeChange(Number(value))}
              options={pageSizeOptions.map((size) => ({ value: String(size), label: String(size) }))}
              disabled={loading}
              allowClear={false}
            />
            <span className="whitespace-nowrap">条</span>
            <span className="hidden select-none text-slate-300 sm:inline dark:text-slate-600">·</span>
          </>
        )}
        <span className="whitespace-nowrap tabular-nums">
          显示 {startIndex}-{endIndex} 条，共 {total} 条
        </span>
      </div>

      {/* 右：一体式分段翻页控件（页码条已含首页/尾页，不再额外放文字按钮） */}
      <div className="flex flex-wrap items-center justify-center gap-2">
        <div className="inline-flex shrink-0 items-stretch overflow-hidden rounded-md border border-slate-200 dark:border-slate-600">
          <button
            type="button"
            onClick={() => goTo(1)}
            disabled={loading || page <= 1}
            className={cn(iconCell, 'border-r')}
            aria-label="首页"
            title="首页"
          >
            <ChevronsLeft className="h-4 w-4" />
          </button>
          <button
            type="button"
            onClick={() => goTo(page - 1)}
            disabled={loading || page <= 1}
            className={cn(iconCell, 'border-r')}
            aria-label="上一页"
            title="上一页"
          >
            <ChevronLeft className="h-4 w-4" />
          </button>

          {pageItems.map((item, index) =>
            item === 'ellipsis' ? (
              <span
                key={`ellipsis-${index}`}
                className={cn(
                  cellBase,
                  'w-[32px] border-r border-slate-200 text-slate-400 select-none dark:border-slate-600 dark:text-slate-500',
                )}
                aria-hidden
              >
                …
              </span>
            ) : (
              <button
                key={item}
                type="button"
                onClick={() => goTo(item)}
                disabled={loading}
                className={cn(pageCell(item === page), 'border-r')}
                aria-current={item === page ? 'page' : undefined}
              >
                {item}
              </button>
            ),
          )}

          <button
            type="button"
            onClick={() => goTo(page + 1)}
            disabled={loading || page >= maxPage}
            className={cn(iconCell, 'border-r')}
            aria-label="下一页"
            title="下一页"
          >
            <ChevronRight className="h-4 w-4" />
          </button>
          <button
            type="button"
            onClick={() => goTo(maxPage)}
            disabled={loading || page >= maxPage}
            className={iconCell}
            aria-label="尾页"
            title="尾页"
          >
            <ChevronsRight className="h-4 w-4" />
          </button>
        </div>

        {/* 跳页 */}
        <div className="flex items-center gap-1.5 text-sm text-slate-500 dark:text-slate-400">
          <span className="whitespace-nowrap">跳至</span>
          <input
            type="number"
            min={1}
            max={maxPage}
            value={jumpValue}
            disabled={loading}
            onChange={(event) => setJumpValue(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                event.preventDefault()
                handleJump()
              }
            }}
            className={cn(
              'h-8 w-12 rounded-md border border-slate-200 bg-white px-1.5 text-center text-sm tabular-nums',
              'text-slate-700 transition-colors duration-150 placeholder:text-slate-400',
              'hover:border-slate-300 focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500',
              'disabled:cursor-not-allowed disabled:opacity-40',
              'dark:border-slate-600 dark:bg-slate-800 dark:text-slate-200 dark:hover:border-slate-500',
            )}
          />
          <span className="whitespace-nowrap">页</span>
          <button
            type="button"
            onClick={handleJump}
            disabled={loading}
            className={cn(
              'inline-flex h-8 w-[48px] items-center justify-center rounded-md border border-slate-200 text-sm',
              'text-slate-600 transition-colors duration-150 enabled:hover:bg-slate-50 enabled:hover:text-slate-800',
              'focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500',
              'disabled:cursor-not-allowed disabled:opacity-40',
              'dark:border-slate-600 dark:text-slate-300 dark:enabled:hover:bg-slate-700/60 dark:enabled:hover:text-slate-100',
            )}
          >
            跳转
          </button>
        </div>
      </div>
    </div>
  )
}
