/**
 * 关联关系穿梭框弹窗（商品 ↔ 卡券共用）
 *
 * 布局：左侧待选、右侧已选。左侧点击一行即移到右侧，右侧点 × 移回左侧；
 * 两侧都支持搜索、左侧支持服务端分页（滚动加载更多）与全选。
 *
 * 职责边界：本组件只负责渲染与穿梭交互，数据加载、冲突校验、保存都由调用方提供，
 * 因此「商品关联卡券」和「卡券关联商品」两个入口共用同一套 UI 与交互。
 */
import { useEffect, useMemo, useRef, useState, type ReactNode, type UIEvent } from 'react'
import { Button } from '@/components/common/form/Button'
import { Input } from '@/components/common/form/Input'
import { Modal } from '@/components/common/feedback/Modal'
import { X, Loader2, Search, CheckSquare, Square } from 'lucide-react'

/** 右侧已选列表每次渲染的行数（前端分批渲染，避免选中过多时 DOM 过重） */
const RIGHT_PAGE_SIZE = 60

export interface TransferEntry {
  /** 唯一键：左侧过滤与右侧移除都按它匹配 */
  key: string
  title: string
  /** 副标题（来源标签、类型、规格、ID/价格等，由调用方渲染） */
  subtitle?: ReactNode
  /** 行尾附加操作（如查看详情），点击不会触发穿梭 */
  trailing?: ReactNode
  /** 右侧搜索用的纯文本（不传则用 title） */
  searchText?: string
}

export interface TransferSide {
  entries: TransferEntry[]
  search: string
  onSearchChange: (value: string) => void
  onScroll?: (e: UIEvent<HTMLDivElement>) => void
  /** 显式加载下一页（滚动到底、列表被选空、点「加载更多」都会用） */
  onLoadMore?: () => void
  loading?: boolean
  loadingMore?: boolean
  /** 加载失败文案（左侧会展示重试按钮） */
  errorText?: string
  /** 左侧加载失败时的重试（滚动加载更多） */
  onRetry?: () => void
}

export interface TransferSelectAll {
  loading: boolean
  allSelected: boolean
  disabled?: boolean
  onToggle: () => void
}

interface RelationTransferModalProps {
  title: ReactNode
  /** 标题下的说明（如「商品: xxx」） */
  description?: ReactNode
  icon?: ReactNode
  /** 空态图标（左侧无数据 / 右侧无已选） */
  emptyIcon?: ReactNode

  leftTitle: string
  rightTitle: string
  leftPlaceholder: string
  rightPlaceholder: string
  /** 左侧服务端总数（用于「共 N 个」与剩余提示） */
  leftTotal: number
  left: TransferSide
  /** 传入后左侧渲染「查询」按钮并支持回车提交（服务端搜索）；不传则输入即筛选 */
  leftSearchSubmit?: () => void
  leftSearchReset?: () => void
  leftSearching?: boolean
  leftEmptyText: string
  leftLoadingText?: string
  /** 左侧已全部选完时的提示 */
  leftAllPickedText?: string
  selectAll?: TransferSelectAll

  right: TransferSide
  /** 已选总数（未按右侧搜索过滤） */
  rightCount: number
  rightLoading?: boolean
  rightErrorText?: string
  rightEmptyText: string
  rightNoMatchText?: string

  /** 当前已选键集合：左侧据此隐藏已选项 */
  selectedKeys: Set<string>
  onAdd: (key: string) => void
  onRemove: (key: string) => void

  readonly?: boolean
  saving?: boolean
  saveLabel?: string
  saveDisabled?: boolean
  onSave?: () => void
  onClose: () => void
}

export function RelationTransferModal({
  title,
  description,
  icon,
  emptyIcon,
  leftTitle,
  rightTitle,
  leftPlaceholder,
  rightPlaceholder,
  leftTotal,
  left,
  leftSearchSubmit,
  leftSearchReset,
  leftSearching,
  leftEmptyText,
  leftLoadingText = '加载中...',
  leftAllPickedText = '当前筛选结果已全部选入右侧',
  selectAll,
  right,
  rightCount,
  rightLoading,
  rightErrorText,
  rightEmptyText,
  rightNoMatchText = '无匹配结果',
  selectedKeys,
  onAdd,
  onRemove,
  readonly = false,
  saving = false,
  saveLabel,
  saveDisabled,
  onSave,
  onClose,
}: RelationTransferModalProps) {
  // 右侧搜索变化时重置已渲染行数
  const [rightVisibleCount, setRightVisibleCount] = useState(RIGHT_PAGE_SIZE)
  useEffect(() => {
    setRightVisibleCount(RIGHT_PAGE_SIZE)
  }, [right.search])

  // 左侧只展示未选中的项（穿梭：选中即移出左侧）
  const visibleLeft = useMemo(
    () => (readonly ? left.entries : left.entries.filter(entry => !selectedKeys.has(entry.key))),
    [left.entries, selectedKeys, readonly]
  )

  // 右侧按搜索词本地过滤
  const filteredRight = useMemo(() => {
    const kw = right.search.trim().toLowerCase()
    if (!kw) return right.entries
    return right.entries.filter(entry =>
      (entry.searchText || entry.title).toLowerCase().includes(kw)
    )
  }, [right.entries, right.search])

  const handleRightScroll = (e: UIEvent<HTMLDivElement>) => {
    right.onScroll?.(e)
    const el = e.currentTarget
    if (el.scrollHeight - el.scrollTop - el.clientHeight < 200) {
      setRightVisibleCount(prev =>
        prev < filteredRight.length ? prev + RIGHT_PAGE_SIZE : prev
      )
    }
  }

  // 左侧还有未加载的页；已加载项可能全部被选走（穿梭框里选中的会移出左侧），
  // 此时列表内容高度不足、无法产生滚动事件，必须在渲染后主动续拉。
  const hasMoreLeft = left.entries.length < leftTotal
  const leftAllPicked = !readonly && left.entries.length > 0 && visibleLeft.length === 0
  // 自动续拉的防跑飞记录：同一批数据下只自动拉一次，没有增长就停下等用户手动点
  const autoLoadRef = useRef<{ len: number }>({ len: -1 })

  useEffect(() => {
    if (readonly || !leftAllPicked || !hasMoreLeft) {
      autoLoadRef.current = { len: -1 }
      return
    }
    if (left.loading || left.loadingMore) return
    if (autoLoadRef.current.len === left.entries.length) return
    autoLoadRef.current = { len: left.entries.length }
    left.onLoadMore?.()
  }, [readonly, leftAllPicked, hasMoreLeft, left.loading, left.loadingMore, left.entries.length, left.onLoadMore])

  const canInteract = !readonly && !saving

  return (
        <Modal
      open
      title={
        <>
          <div>
                      <h2 className="text-lg font-semibold flex items-center gap-2">
                        {icon}
                        {title}
                      </h2>
                      {description && <p className="text-sm text-gray-500 mt-1">{description}</p>}
                    </div>
        </>
      }
      onCancel={onClose}
      className="max-w-5xl max-h-[90vh] overflow-hidden flex flex-col"
      bodyClassName="flex-1 overflow-hidden p-0"
      footer={
        <>
          <Button type="default" onClick={onClose} disabled={saving}>
            {readonly ? '关闭' : '取消'}
          </Button>
          {!readonly && onSave && (
            <Button type="primary"
              onClick={onSave}
              disabled={saving || saveDisabled}
            >
              {saving ? (
                <span className="flex items-center gap-2">
                  <Loader2 className="w-4 h-4 animate-spin" />
                  保存中...
                </span>
              ) : (
                saveLabel
              )}
            </Button>
          )}
        </>
      }
    >
      <div className="grid grid-cols-2 gap-0 h-full" style={{ height: '60vh' }}>
        {/* 左侧：待选 */}
        <div className="flex flex-col border-r border-gray-200 dark:border-gray-700 overflow-hidden">
          <div className="flex-shrink-0 px-4 py-3 border-b border-gray-200 dark:border-gray-700 bg-gray-50 dark:bg-gray-800">
            <div className="flex items-center justify-between h-7 mb-2">
              <h3 className="font-medium text-gray-900 dark:text-white text-sm">{leftTitle}</h3>
              <div className="flex items-center gap-2">
                {selectAll && !readonly && (
                  <button
                    onClick={selectAll.onToggle}
                    disabled={selectAll.disabled || selectAll.loading || saving}
                    className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-md text-xs font-medium transition-colors disabled:opacity-50 ${
                      selectAll.allSelected
                        ? 'bg-orange-100 text-orange-700 hover:bg-orange-200 dark:bg-orange-900/30 dark:text-orange-400'
                        : 'bg-blue-100 text-blue-700 hover:bg-blue-200 dark:bg-blue-900/30 dark:text-blue-400'
                    }`}
                  >
                    {selectAll.loading ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    ) : selectAll.allSelected ? (
                      <CheckSquare className="w-3.5 h-3.5" />
                    ) : (
                      <Square className="w-3.5 h-3.5" />
                    )}
                    {selectAll.allSelected ? '取消全选' : '全选'}
                  </button>
                )}
                <span className="text-xs text-gray-500 tabular-nums">共 {leftTotal} 个</span>
              </div>
            </div>
            {leftSearchSubmit ? (
              <form
                className="flex items-center gap-2"
                onSubmit={e => {
                  e.preventDefault()
                  if (!saving && !leftSearching) leftSearchSubmit()
                }}
              >
                <div className="relative flex-1 min-w-0">
                  <Search className="absolute left-2 top-1/2 -translate-y-1/2 w-3.5 h-3.5 text-gray-400" />
                  <Input
                    type="text"
                    value={left.search}
                    onChange={e => left.onSearchChange(e.target.value)}
                    placeholder={leftPlaceholder}
                    maxLength={255}
                    disabled={saving || leftSearching || left.loading}
                    className="text-sm pl-8 py-1.5"
                  />
                </div>
                <Button type="primary" size="sm" htmlType="submit" className="whitespace-nowrap"
                  disabled={saving || leftSearching || left.loading}
                >
                  查询
                </Button>
                {leftSearchReset && (
                  <Button type="default" size="sm" className="whitespace-nowrap"
                    disabled={saving || leftSearching || left.loading}
                    onClick={leftSearchReset}
                  >
                    重置
                  </Button>
                )}
              </form>
            ) : (
              <div className="relative">
                <Search className="absolute left-2 top-1/2 -translate-y-1/2 w-3.5 h-3.5 text-gray-400" />
                <Input
                  type="text"
                  value={left.search}
                  onChange={e => left.onSearchChange(e.target.value)}
                  placeholder={leftPlaceholder}
                  className="text-sm pl-8 py-1.5"
                />
              </div>
            )}
          </div>
          <div className="flex-1 overflow-y-auto" onScroll={left.onScroll}>
            {left.loading && left.entries.length === 0 ? (
              <div className="flex items-center justify-center py-16">
                <Loader2 className="w-6 h-6 animate-spin text-blue-500" />
                <span className="ml-2 text-gray-500 text-sm">{leftLoadingText}</span>
              </div>
            ) : visibleLeft.length === 0 && (left.loading || left.loadingMore) ? (
              <div className="flex items-center justify-center py-16">
                <Loader2 className="w-6 h-6 animate-spin text-blue-500" />
                <span className="ml-2 text-gray-500 text-sm">加载中...</span>
              </div>
            ) : visibleLeft.length === 0 ? (
              <div className="flex flex-col items-center justify-center h-full py-8 text-gray-400">
                {emptyIcon}
                <p className="text-sm">
                  {leftAllPicked ? leftAllPickedText : leftEmptyText}
                </p>
                {leftAllPicked && hasMoreLeft && (
                  <button
                    type="button"
                    onClick={left.onLoadMore}
                    className="mt-2 text-xs text-blue-600 dark:text-blue-400 hover:underline"
                  >
                    加载更多（剩余 {leftTotal - left.entries.length} 个）
                  </button>
                )}
              </div>
            ) : (
              <>
                {visibleLeft.map(entry => (
                  <div
                    key={entry.key}
                    onClick={() => { if (canInteract) onAdd(entry.key) }}
                    className={`flex items-center gap-3 px-4 py-2.5 border-b border-gray-100 dark:border-gray-800 transition-colors ${
                      canInteract ? 'cursor-pointer hover:bg-blue-50 dark:hover:bg-blue-900/20' : ''
                    }`}
                  >
                    {!readonly && <Square className="w-4 h-4 text-gray-400 flex-shrink-0" />}
                    <div className="flex-1 min-w-0">
                      <p className="text-sm font-medium text-gray-900 dark:text-white truncate">
                        {entry.title}
                      </p>
                      {entry.subtitle && (
                        <p className="text-xs text-gray-500 truncate">{entry.subtitle}</p>
                      )}
                    </div>
                    {entry.trailing && (
                      <div
                        className="flex items-center gap-1 flex-shrink-0"
                        onClick={e => e.stopPropagation()}
                      >
                        {entry.trailing}
                      </div>
                    )}
                  </div>
                ))}
                {left.loadingMore && (
                  <div className="py-3 flex items-center justify-center text-gray-400">
                    <Loader2 className="w-4 h-4 animate-spin mr-2" />
                    <span className="text-xs">加载中...</span>
                  </div>
                )}
                {!left.loadingMore && hasMoreLeft && (
                  <div className="py-2 text-center text-xs text-gray-400">
                    {left.errorText ? (
                      <>
                        {left.errorText}
                        <button
                          type="button"
                          onClick={left.onRetry}
                          className="ml-2 text-blue-600 dark:text-blue-400"
                        >
                          重试
                        </button>
                      </>
                    ) : (
                      // 做成可点的「加载更多」：左侧被选空/内容不足一屏时滚动事件不会触发
                      <button
                        type="button"
                        onClick={left.onLoadMore}
                        className="text-blue-600 dark:text-blue-400 hover:underline"
                      >
                        加载更多（剩余 {leftTotal - left.entries.length} 个）
                      </button>
                    )}
                  </div>
                )}
              </>
            )}
          </div>
        </div>

        {/* 右侧：已选 */}
        <div className="flex flex-col overflow-hidden">
          <div className="flex-shrink-0 px-4 py-3 border-b border-gray-200 dark:border-gray-700 bg-green-50 dark:bg-green-900/20">
            <div className="flex items-center justify-between h-7 mb-2">
              <h3 className="font-medium text-green-700 dark:text-green-400 text-sm">{rightTitle}</h3>
              <span className="text-xs text-green-600 dark:text-green-500 font-medium tabular-nums">
                {rightCount} 个
              </span>
            </div>
            <div className="relative">
              <Search className="absolute left-2 top-1/2 -translate-y-1/2 w-3.5 h-3.5 text-gray-400" />
              <Input
                type="text"
                value={right.search}
                onChange={e => right.onSearchChange(e.target.value)}
                placeholder={rightPlaceholder}
                className="text-sm pl-8 py-1.5"
              />
            </div>
          </div>
          <div className="flex-1 overflow-y-auto" onScroll={handleRightScroll}>
            {rightLoading ? (
              <div className="flex items-center justify-center py-16">
                <Loader2 className="w-6 h-6 animate-spin text-blue-500" />
                <span className="ml-2 text-gray-500 text-sm">加载已选项...</span>
              </div>
            ) : rightErrorText ? (
              <p className="p-4 text-sm text-red-500">{rightErrorText}</p>
            ) : filteredRight.length === 0 ? (
              <div className="flex flex-col items-center justify-center h-full py-8 text-gray-400">
                {emptyIcon}
                <p className="text-sm">
                  {rightCount === 0 ? rightEmptyText : rightNoMatchText}
                </p>
              </div>
            ) : (
              <>
                {filteredRight.slice(0, rightVisibleCount).map(entry => (
                  <div
                    key={entry.key}
                    className="flex items-center gap-3 px-4 py-2.5 border-b border-gray-100 dark:border-gray-800 hover:bg-gray-50 dark:hover:bg-gray-800/60 transition-colors"
                  >
                    <div className="flex-1 min-w-0">
                      <p className="text-sm font-medium text-gray-900 dark:text-white truncate">
                        {entry.title}
                      </p>
                      {entry.subtitle && (
                        <p className="text-xs text-gray-500 truncate">{entry.subtitle}</p>
                      )}
                    </div>
                    {entry.trailing}
                    {!readonly && (
                      <button
                        onClick={() => onRemove(entry.key)}
                        disabled={saving}
                        className="text-red-500 hover:text-red-600 p-1 hover:bg-red-50 rounded transition-colors flex-shrink-0 disabled:opacity-50"
                        title="移除"
                      >
                        <X className="w-4 h-4" />
                      </button>
                    )}
                  </div>
                ))}
                {filteredRight.length > rightVisibleCount && (
                  <div className="py-2 text-center text-xs text-gray-400">
                    向下滚动加载更多（剩余 {filteredRight.length - rightVisibleCount} 个）
                  </div>
                )}
              </>
            )}
          </div>
        </div>
      </div>
    </Modal>
  )
}