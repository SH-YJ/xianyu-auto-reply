/**
 * 公共数据表格（API 对齐 Ant Design Table 的核心设计）
 *
 * 设计要点：
 * 1. 数据驱动：页面只声明 `columns`（列配置）+ `dataSource`（数据），表头、单元格、
 *    选择列、展开列、固定操作列、空状态、加载态、分页全部由组件内部渲染；
 * 2. `rowKey` 定位行，`render(record, index)` 负责自定义单元格内容，页面不再手写
 *    `<table>/<thead>/<tbody>/<tr>/<td>`；
 * 3. `rowSelection` 统一多选（含全选/半选、禁用行），`expandable` 统一展开行；
 * 4. `pagination` 传入后组件内部渲染公共 Pager，页面不再单独摆分页；
 * 5. 滚动与吸顶复用 `table-scroll`（表头 sticky、固定列 sticky right），
 *    空状态复用 `TableEmpty`（表头以下剩余高度居中）。
 */
import { Fragment, useEffect, useRef } from 'react'
import { Checkbox } from '@/components/common/form/Checkbox'
import type { HTMLAttributes, ReactNode, Ref, TdHTMLAttributes, ThHTMLAttributes } from 'react'
import { ChevronDown, ChevronRight, Loader2 } from 'lucide-react'
import { cn } from '@/utils/cn'
import { Pager } from './Pager'
import { TableScroll, type TableEmptyProps } from './Table'

export type DataTableRowKey = string | number

export interface DataTableColumn<T> {
  /** 列唯一标识 */
  key: string
  /** 表头内容（可以是节点，如带权限判断的表头） */
  title: ReactNode
  /** 单元格渲染；不传则渲染空单元格 */
  render?: (record: T, index: number) => ReactNode
  /** 列宽（数字按 px） */
  width?: number | string
  /** 最小列宽 */
  minWidth?: number | string
  /** 对齐方式，默认 left */
  align?: 'left' | 'center' | 'right'
  /** 固定在右侧（操作列） */
  fixed?: 'right'
  /** 追加到单元格的类名 */
  className?: string
  /** 追加到表头的类名 */
  headerClassName?: string
  /** 单元格事件/属性（title、colSpan 等），对应 Ant 的 onCell */
  onCell?: (record: T, index: number) => TdHTMLAttributes<HTMLTableCellElement>
  /** 表头事件/属性，对应 Ant 的 onHeaderCell */
  onHeaderCell?: (column: DataTableColumn<T>) => ThHTMLAttributes<HTMLTableCellElement>
}

export interface DataTableRowSelection<T> {
  /** 已选中的行 key */
  selectedKeys: DataTableRowKey[]
  /** 选择变化时回调完整的最新选中 key 列表 */
  onChange: (keys: DataTableRowKey[]) => void
  /** 单行是否可勾选 */
  getCheckboxProps?: (record: T) => { disabled?: boolean }
}

export interface DataTableExpandable<T> {
  /** 当前展开的行 key */
  expandedRowKeys: DataTableRowKey[]
  /** 展开/收起回调 */
  onExpand: (expanded: boolean, record: T) => void
  /** 展开行内容 */
  expandedRowRender: (record: T) => ReactNode
  /** 某行是否可展开，默认全部可展开 */
  rowExpandable?: (record: T) => boolean
}

export interface DataTablePagination {
  page: number
  pageSize: number
  total: number
  /** 总页数（后端已算好时传入，避免前端再次向上取整） */
  totalPages?: number
  onPageChange: (page: number) => void
  onPageSizeChange?: (pageSize: number) => void
  pageSizeOptions?: number[]
}

export interface DataTableProps<T> {
  /** 列配置 */
  columns: DataTableColumn<T>[]
  /** 数据源 */
  dataSource: T[]
  /** 行唯一标识：字段名或取值函数 */
  rowKey: keyof T | ((record: T) => DataTableRowKey)
  /** 加载中：无数据时显示加载行，有数据时叠加轻量遮罩 */
  loading?: boolean
  /** 无数据时的空状态；不传默认「暂无数据」 */
  empty?: TableEmptyProps | false | null
  /** 表格最小宽度（横向滚动阈值，对应 Ant 的 scroll.x） */
  scrollX?: number | string
  /** 多选列 */
  rowSelection?: DataTableRowSelection<T>
  /** 展开行 */
  expandable?: DataTableExpandable<T>
  /** 分页：传入后组件内部渲染 Pager */
  pagination?: DataTablePagination
  /** 表格与分页之间的自定义底栏（如汇总信息），对应 Ant 的 footer */
  footer?: ReactNode
  /** 行类名 */
  rowClassName?: string | ((record: T, index: number) => string)
  /** 行事件（onClick 等，对应 Ant 的 onRow） */
  onRow?: (record: T, index: number) => HTMLAttributes<HTMLTableRowElement>
  /** 滚动容器额外类名 */
  className?: string
  /** 滚动容器 ref（需要控制滚动位置时传入） */
  scrollRef?: Ref<HTMLDivElement>
}

const ALIGN_CLASS: Record<NonNullable<DataTableColumn<unknown>['align']>, string> = {
  left: 'text-left',
  center: 'text-center',
  right: 'text-right',
}

/** 表头全选框：半选状态需要直接操作 DOM */
function SelectAllCheckbox({
  checked,
  indeterminate,
  disabled,
  onChange,
}: {
  checked: boolean
  indeterminate: boolean
  disabled: boolean
  onChange: () => void
}) {
  const ref = useRef<HTMLInputElement>(null)

  useEffect(() => {
    if (ref.current) ref.current.indeterminate = indeterminate
  }, [indeterminate])

  return (
    <Checkbox
      ref={ref}
      checked={checked}
      disabled={disabled}
      onChange={onChange}
      className="disabled:cursor-not-allowed"
    />
  )
}

export function DataTable<T>({
  columns,
  dataSource,
  rowKey,
  loading = false,
  empty,
  scrollX,
  rowSelection,
  expandable,
  pagination,
  footer,
  rowClassName,
  onRow,
  className,
  scrollRef,
}: DataTableProps<T>) {
  const getRowKey = (record: T): DataTableRowKey =>
    typeof rowKey === 'function' ? rowKey(record) : (record[rowKey] as unknown as DataTableRowKey)

  const selectedSet = new Set(rowSelection?.selectedKeys ?? [])
  const selectableKeys = rowSelection
    ? dataSource
        .filter((record) => !rowSelection.getCheckboxProps?.(record).disabled)
        .map(getRowKey)
    : []
  const allSelected = selectableKeys.length > 0 && selectableKeys.every((key) => selectedSet.has(key))
  const someSelected = selectableKeys.some((key) => selectedSet.has(key))
  const expandedSet = new Set(expandable?.expandedRowKeys ?? [])

  const extraColumnCount = (rowSelection ? 1 : 0) + (expandable ? 1 : 0)
  const totalColumnCount = columns.length + extraColumnCount

  const toggleAll = () => {
    if (!rowSelection) return
    const next = new Set(rowSelection.selectedKeys)
    if (allSelected) {
      selectableKeys.forEach((key) => next.delete(key))
    } else {
      selectableKeys.forEach((key) => next.add(key))
    }
    rowSelection.onChange(Array.from(next))
  }

  const toggleRow = (key: DataTableRowKey) => {
    if (!rowSelection) return
    const next = new Set(rowSelection.selectedKeys)
    if (next.has(key)) next.delete(key)
    else next.add(key)
    rowSelection.onChange(Array.from(next))
  }

  const isEmpty = !loading && dataSource.length === 0
  const emptyProps = isEmpty ? (empty || { text: '暂无数据' }) : null

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {/* 刷新遮罩放在滚动容器外层：用 inset-0 相对可视区域居中，
          不能放进 table-scroll 里，否则会跟随滚动内容停在表格左上角/顶部 */}
      <div className="relative flex min-h-0 flex-1 flex-col">
        {loading && dataSource.length > 0 && (
          <div className="pointer-events-none absolute inset-0 z-20 flex items-center justify-center">
            <Loader2 className="h-6 w-6 animate-spin text-blue-500" />
          </div>
        )}
        <TableScroll ref={scrollRef} className={className} empty={emptyProps}>
          <table className="table-ios" style={scrollX ? { minWidth: scrollX } : undefined}>
            <colgroup>
              {expandable && <col style={{ width: 40 }} />}
              {rowSelection && <col style={{ width: 40 }} />}
              {columns.map((column) => (
                <col key={column.key} style={column.width ? { width: column.width } : undefined} />
              ))}
            </colgroup>
            <thead>
              <tr>
                {expandable && <th className="w-10" />}
                {rowSelection && (
                  <th className="w-10">
                    <SelectAllCheckbox
                      checked={allSelected}
                      indeterminate={!allSelected && someSelected}
                      disabled={selectableKeys.length === 0}
                      onChange={toggleAll}
                    />
                  </th>
                )}
                {columns.map((column) => {
                  const headerProps = column.onHeaderCell?.(column) ?? {}
                  return (
                    <th
                      {...headerProps}
                      key={column.key}
                      className={cn(
                        ALIGN_CLASS[column.align ?? 'left'],
                        // 固定列表头：层级高于普通表头（表头整体 z-30），避免横向滚动时被普通表头盖住
                        column.fixed === 'right' &&
                          'sticky right-0 z-40 bg-slate-50 dark:bg-slate-800',
                        column.headerClassName,
                        headerProps.className,
                      )}
                      style={{
                        ...(column.minWidth ? { minWidth: column.minWidth } : undefined),
                        ...headerProps.style,
                      }}
                    >
                      {column.title}
                    </th>
                  )
                })}
              </tr>
            </thead>
            <tbody>
              {loading && dataSource.length === 0 && (
                <tr>
                  <td colSpan={totalColumnCount} className="py-12 text-center">
                    <Loader2 className="mx-auto h-6 w-6 animate-spin text-blue-500" />
                  </td>
                </tr>
              )}
              {dataSource.map((record, index) => {
                const key = getRowKey(record)
                const rowProps = onRow?.(record, index) ?? {}
                const expanded = expandedSet.has(key)
                const canExpand = expandable
                  ? (expandable.rowExpandable?.(record) ?? true)
                  : false
                const selectionDisabled = rowSelection?.getCheckboxProps?.(record).disabled
                return (
                  <Fragment key={key}>
                    <tr
                      {...rowProps}
                      className={cn(
                        typeof rowClassName === 'function'
                          ? rowClassName(record, index)
                          : rowClassName,
                        rowProps.className,
                      )}
                    >
                      {expandable && (
                        <td className="w-10">
                          {canExpand && (
                            <button
                              type="button"
                              onClick={() => expandable.onExpand(!expanded, record)}
                              className="rounded p-1 hover:bg-slate-100 dark:hover:bg-slate-700"
                              title={expanded ? '收起' : '展开'}
                            >
                              {expanded ? (
                                <ChevronDown className="h-4 w-4" />
                              ) : (
                                <ChevronRight className="h-4 w-4" />
                              )}
                            </button>
                          )}
                        </td>
                      )}
                      {rowSelection && (
                        <td className="w-10">
                          <Checkbox
                            checked={selectedSet.has(key)}
                            disabled={selectionDisabled}
                            onChange={() => toggleRow(key)}
                            className="disabled:cursor-not-allowed"
                          />
                        </td>
                      )}
                      {columns.map((column) => {
                        const cellProps = column.onCell?.(record, index) ?? {}
                        return (
                          <td
                            {...cellProps}
                            key={column.key}
                            className={cn(
                              ALIGN_CLASS[column.align ?? 'left'],
                              column.fixed === 'right' &&
                                'sticky right-0 z-20 border-l border-slate-100 bg-white shadow-[-6px_0_8px_-6px_rgba(15,23,42,0.18)] dark:border-slate-700 dark:bg-slate-800',
                              column.className,
                              cellProps.className,
                            )}
                          >
                            {column.render?.(record, index)}
                          </td>
                        )
                      })}
                    </tr>
                    {expandable && expanded && (
                      <tr className="bg-slate-50/60 dark:bg-slate-800/40">
                        <td colSpan={totalColumnCount} className="p-0">
                          {expandable.expandedRowRender(record)}
                        </td>
                      </tr>
                    )}
                  </Fragment>
                )
              })}
            </tbody>
          </table>
        </TableScroll>
      </div>
      {footer}
      {pagination && pagination.total > 0 && (
        <Pager
          page={pagination.page}
          pageSize={pagination.pageSize}
          total={pagination.total}
          totalPages={pagination.totalPages}
          loading={loading}
          pageSizeOptions={pagination.pageSizeOptions}
          onPageChange={pagination.onPageChange}
          onPageSizeChange={pagination.onPageSizeChange}
        />
      )}
    </div>
  )
}
