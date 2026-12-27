/**
 * 商品数据页面
 *
 * 展示生意参谋商品明细数据（曝光/浏览/询单/支付等指标），
 * 支持多账号切换、近1/7/30天与自定义日期范围（最多30天）、分页与列排序。
 */
import { useEffect, useState, useCallback, useRef } from 'react'
import { Checkbox } from '@/components/common/form/Checkbox'
import { Button } from '@/components/common/form/Button'
import { RefreshCw, Package, Settings, Image as ImageIcon, X } from 'lucide-react'
import { getAccountDetails } from '@/api/accounts/accounts'
import {
  getItemList,
  type ItemDataItem,
  type ItemListRequest,
} from '@/api/analytics/data_analysis'
import { useUIStore } from '@/store/uiStore'
import { DateRangePicker } from '@/components/common/form/DateRangePicker'
import { DataTable, type DataTableColumn } from '@/components/common/display/DataTable'
import { Select } from '@/components/common/form/Select'
import type { AccountDetail } from '@/types'

/** 时间范围选项 */
const DATE_TYPE_OPTIONS = [
  { value: 'recent1d', label: '近1天' },
  { value: 'recent7d', label: '近7天' },
  { value: 'recent30d', label: '近30天' },
  { value: 'customDate', label: '自定义' },
] as const

type DateTypeValue = typeof DATE_TYPE_OPTIONS[number]['value']

// 列配置类型
type ItemDataColumnKey =
  | 'info'
  | 'showPv'
  | 'showUv'
  | 'ipv'
  | 'ipvUv'
  | 'chatUv'
  | 'payByrCnt'
  | 'payOrdCnt'
  | 'payAmt'
  | 'ipvPayUcvr'
  | 'crtRfdByrCnt'
  | 'crtRfdOrdCnt'
  | 'crtRfdAmt'
  | 'succRfdByrCnt'
  | 'succRfdOrdCnt'
  | 'succRfdAmt'
  | 'daysOnShelf'
  | 'postDt'

interface ItemDataColumnConfig {
  key: ItemDataColumnKey
  label: string
  visible: boolean
  fixed?: boolean // 固定列，不可隐藏
  sortable?: boolean
}

const ITEM_DATA_COLUMNS_STORAGE_KEY = 'item-data-columns-config'

// 默认列配置（与表格列顺序保持一致）
const defaultItemDataColumns: ItemDataColumnConfig[] = [
  { key: 'info', label: '商品信息', visible: true, fixed: true },
  { key: 'showPv', label: '商品曝光次数', visible: true, sortable: true },
  { key: 'showUv', label: '商品曝光人数', visible: true, sortable: true },
  { key: 'ipv', label: '商品浏览次数', visible: true, sortable: true },
  { key: 'ipvUv', label: '商品浏览人数', visible: true, sortable: true },
  { key: 'chatUv', label: '询单人数', visible: true, sortable: true },
  { key: 'payByrCnt', label: '支付人数', visible: true, sortable: true },
  { key: 'payOrdCnt', label: '支付订单数', visible: true, sortable: true },
  { key: 'payAmt', label: '支付金额', visible: true, sortable: true },
  { key: 'ipvPayUcvr', label: '浏览支付转化率', visible: true, sortable: true },
  { key: 'crtRfdByrCnt', label: '发起退款人数', visible: true, sortable: true },
  { key: 'crtRfdOrdCnt', label: '发起退款订单数', visible: true, sortable: true },
  { key: 'crtRfdAmt', label: '发起退款金额', visible: true, sortable: true },
  { key: 'succRfdByrCnt', label: '成功退款人数', visible: true, sortable: true },
  { key: 'succRfdOrdCnt', label: '成功退款订单数', visible: true, sortable: true },
  { key: 'succRfdAmt', label: '成功退款金额', visible: true, sortable: true },
  { key: 'daysOnShelf', label: '上架天数', visible: false, sortable: true },
  { key: 'postDt', label: '上架日期', visible: false },
]

/** 自定义日期跨度校验（含首尾最多30天），非法返回错误文案 */
const validateCustomRange = (start: string, end: string): string | null => {
  if (!start || !end) return '请选择开始日期和结束日期'
  if (start > end) return '开始日期不能晚于结束日期'
  const startMs = Date.parse(`${start}T00:00:00Z`)
  const endMs = Date.parse(`${end}T00:00:00Z`)
  if (Number.isNaN(startMs) || Number.isNaN(endMs)) return '日期格式错误'
  if ((endMs - startMs) / 86400000 + 1 > 30) return '自定义日期范围最多可选30天'
  return null
}

/** 取行内数值：询单人数、转化率按百分比数值排序 */
const numericValue = (row: ItemDataItem, key: ItemDataColumnKey): number => {
  if (key === 'chatUv') return Number(row.chatUv ?? 0)
  if (key === 'ipvPayUcvr') return parseFloat(String(row.ipvPayUcvr ?? '')) || 0
  const value = row[key]
  if (typeof value === 'number') return value
  return parseFloat(String(value ?? '')) || 0
}

/** 金额/整数统一展示 */
const formatMetric = (row: ItemDataItem, key: ItemDataColumnKey): string => {
  if (key === 'payAmt' || key === 'crtRfdAmt' || key === 'succRfdAmt') {
    const raw = String(row[key] ?? '').trim()
    return raw ? `¥${raw}` : '-'
  }
  if (key === 'ipvPayUcvr') {
    const raw = String(row.ipvPayUcvr ?? '').trim()
    return raw || '-'
  }
  if (key === 'daysOnShelf') {
    return row.daysOnShelf === undefined || row.daysOnShelf === null ? '-' : String(row.daysOnShelf)
  }
  if (key === 'postDt') {
    const raw = String(row.postDt ?? '').trim()
    if (raw.length !== 8) return raw || '-'
    return `${raw.slice(0, 4)}-${raw.slice(4, 6)}-${raw.slice(6, 8)}`
  }
  const value = numericValue(row, key)
  return String(value)
}

/** 商品数据账号选择的本地存储键 */
const ITEM_DATA_ACCOUNT_KEY = 'item-data-account-id'

export function ItemData() {
  const addToast = useUIStore((s) => s.addToast)
  const [accounts, setAccounts] = useState<AccountDetail[]>([])
  // 记住上次选择的账号（本地持久化），账号不存在时自动清除
  const [selectedAccountId, setSelectedAccountIdState] = useState<number | null>(() => {
    const saved = localStorage.getItem(ITEM_DATA_ACCOUNT_KEY)
    return saved ? Number(saved) || null : null
  })
  const setSelectedAccountId = (value: number | null) => {
    setSelectedAccountIdState(value)
    if (value) localStorage.setItem(ITEM_DATA_ACCOUNT_KEY, String(value))
    else localStorage.removeItem(ITEM_DATA_ACCOUNT_KEY)
  }
  const [dateType, setDateType] = useState<DateTypeValue>('recent1d')
  const [customStartDate, setCustomStartDate] = useState('')
  const [customEndDate, setCustomEndDate] = useState('')
  const [loading, setLoading] = useState(false)
  const [rows, setRows] = useState<ItemDataItem[]>([])
  const [hasSearched, setHasSearched] = useState(false)

  // 分页状态（服务端分页）
  const [page, setPage] = useState(1)
  const [pageSize, setPageSize] = useState(20)
  const [total, setTotal] = useState(0)

  // 排序状态：与商品/订单页一致，↓→↑→无，仅当前页客户端排序
  const [sortKey, setSortKey] = useState<ItemDataColumnKey | null>(null)
  const [sortDir, setSortDir] = useState<'asc' | 'desc' | 'none'>('none')

  // 列显示配置（本地持久化，固定列始终显示）
  const [columns, setColumns] = useState<ItemDataColumnConfig[]>(() => {
    const saved = localStorage.getItem(ITEM_DATA_COLUMNS_STORAGE_KEY)
    if (saved) {
      try {
        const parsed: ItemDataColumnConfig[] = JSON.parse(saved)
        if (Array.isArray(parsed) && parsed.length === defaultItemDataColumns.length) {
          // 以默认配置为基准合并可见状态，避免缓存导致列标题/顺序过期
          return defaultItemDataColumns.map((col) => {
            if (col.fixed) return col
            const savedCol = parsed.find((item) => item.key === col.key)
            return savedCol ? { ...col, visible: savedCol.visible } : col
          })
        }
      } catch {
        // 缓存损坏时回退默认配置
      }
    }
    return defaultItemColumnsSnapshot()
  })
  const [columnSettingsOpen, setColumnSettingsOpen] = useState(false)

  // 表格滚动容器：翻页/切筛选回顶部，普通刷新保持位置
  const tableScrollRef = useRef<HTMLDivElement>(null)
  // 请求序号：快速切换账号/日期/分页时只让最新请求更新状态与 loading
  const requestSeqRef = useRef(0)

  function defaultItemColumnsSnapshot(): ItemDataColumnConfig[] {
    return defaultItemDataColumns.map((col) => ({ ...col }))
  }

  const persistColumns = (next: ItemDataColumnConfig[]) => {
    setColumns(next)
    localStorage.setItem(ITEM_DATA_COLUMNS_STORAGE_KEY, JSON.stringify(next))
  }

  /** 加载账号列表 */
  useEffect(() => {
    const loadAccounts = async () => {
      try {
        const data = await getAccountDetails()
        // 商品数据指标来自鱼小铺卖家后台，账号筛选只保留鱼小铺账号（未检测/普通账号不出现在下拉里）
        const fishShopAccounts = data.filter((acc) => acc.account_type === 'fish_shop')
        setAccounts(fishShopAccounts)
        // 上次选的账号已不存在（被删除/无权限/非鱼小铺）时清除记忆
        const saved = Number(localStorage.getItem(ITEM_DATA_ACCOUNT_KEY) || '')
        if (saved && !fishShopAccounts.some((acc) => acc.pk === saved)) {
          setSelectedAccountId(null)
        }
      } catch {
        addToast({ type: 'error', message: '加载账号列表失败' })
      }
    }
    loadAccounts()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  /** 拉取商品数据（服务端分页） */
  const fetchData = useCallback(async (targetPage: number, targetPageSize: number) => {
    if (!selectedAccountId) return

    if (dateType === 'customDate') {
      const error = validateCustomRange(customStartDate, customEndDate)
      if (error) {
        addToast({ type: 'error', message: error })
        return
      }
    }

    const seq = ++requestSeqRef.current
    setLoading(true)
    try {
      const params: ItemListRequest = {
        account_id: selectedAccountId,
        date_type: dateType,
        date_range: dateType === 'customDate'
          ? `${customStartDate.replace(/-/g, '')}|${customEndDate.replace(/-/g, '')}`
          : '',
        page: targetPage,
        page_size: targetPageSize,
      }
      const result = await getItemList(params)
      if (seq !== requestSeqRef.current) return
      if (result.success && result.data) {
        // mtop 返回为 {code, data: {list}} 双层包裹，兼容直接挂 list 的形态
        const inner = result.data.data ?? result.data
        const list = Array.isArray(inner.list) ? inner.list : []
        setRows(list)
        // 接口未返回总数时按页满与否估算，保证分页控件可翻下一页
        const rawTotal = inner.total ?? inner.totalCount ?? result.data.total ?? result.data.totalCount
        if (typeof rawTotal === 'number' && rawTotal >= 0) {
          setTotal(rawTotal)
        } else if (list.length === targetPageSize) {
          setTotal(targetPage * targetPageSize + 1)
        } else {
          setTotal((targetPage - 1) * targetPageSize + list.length)
        }
        setHasSearched(true)
      } else {
        addToast({ type: 'error', message: result.message || '获取数据失败' })
        setRows([])
        setTotal(0)
      }
    } catch {
      if (seq !== requestSeqRef.current) return
      addToast({ type: 'error', message: '获取数据失败，请稍后重试' })
      setRows([])
      setTotal(0)
    } finally {
      if (seq === requestSeqRef.current) setLoading(false)
    }
  }, [selectedAccountId, dateType, customStartDate, customEndDate, addToast])

  /** 账号或预设时间范围变化时回到第一页重新获取 */
  useEffect(() => {
    if (selectedAccountId && dateType !== 'customDate') {
      fetchData(1, pageSize)
      setPage(1)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedAccountId, dateType])

  /** 查询按钮（自定义日期或手动刷新时使用） */
  const handleQuery = () => {
    fetchData(1, pageSize)
    setPage(1)
  }

  const handlePageChange = (next: number) => {
    setPage(next)
    fetchData(next, pageSize)
    tableScrollRef.current?.scrollTo({ top: 0 })
  }

  const handlePageSizeChange = (next: number) => {
    setPageSize(next)
    setPage(1)
    fetchData(1, next)
  }

  /** 排序：↓→↑→无，仅当前页客户端排序 */
  const handleSort = (key: ItemDataColumnKey) => {
    setSortKey(key)
    setSortDir((prev) => (prev === 'desc' ? 'asc' : prev === 'asc' ? 'none' : 'desc'))
  }

  const sortedRows = (() => {
    if (sortDir === 'none' || !sortKey) return rows
    const direction = sortDir === 'asc' ? 1 : -1
    return [...rows].sort((a, b) => (numericValue(a, sortKey) - numericValue(b, sortKey)) * direction)
  })()

  const visibleColumns = columns.filter((col) => col.visible)

  const toggleColumn = (key: ItemDataColumnKey) => {
    persistColumns(columns.map((col) => (
      col.key === key && !col.fixed ? { ...col, visible: !col.visible } : col
    )))
  }

  const tableColumns: DataTableColumn<ItemDataItem>[] = visibleColumns.map((col) => ({
    key: col.key,
    title: col.sortable ? (
      <Button type="ghost"
        className="inline-flex items-center gap-1 hover:text-blue-600 dark:hover:text-blue-400"
        title="按该指标排序（仅当前页）"
        onClick={() => handleSort(col.key)}
      >
        {col.label}
        <span className="text-xs">
          {sortKey === col.key && sortDir !== 'none'
            ? (sortDir === 'desc' ? '↓' : '↑')
            : '⇅'}
        </span>
      </Button>
    ) : col.label,
    className: col.fixed ? '' : 'text-center text-gray-600 dark:text-gray-300',
    render: (row: ItemDataItem) => (
      col.key === 'info' ? (
        <div className="flex items-center gap-3 min-w-[320px]">
          {row.itmPicUrl ? (
            <img
              src={row.itmPicUrl}
              alt=""
              className="w-12 h-12 rounded object-cover flex-shrink-0 bg-gray-100 dark:bg-slate-700"
              loading="lazy"
            />
          ) : (
            <div className="w-12 h-12 rounded flex items-center justify-center flex-shrink-0 bg-gray-100 dark:bg-slate-700">
              <ImageIcon className="w-5 h-5 text-gray-400" />
            </div>
          )}
          <div className="min-w-0 text-left">
            <p className="text-sm text-gray-800 dark:text-gray-200 truncate max-w-[260px]" title={row.itmName}>
              {row.itmName || '-'}
            </p>
            <p className="text-xs text-gray-400 mt-0.5">商品ID {row.itmId}</p>
            <p className="text-xs text-gray-500 dark:text-gray-400 mt-0.5">¥{row.itmPrice ?? '-'}</p>
          </div>
        </div>
      ) : (
        formatMetric(row, col.key)
      )
    ),
  }))

  return (
    // 页面锁定在可视区域内，商品数据卡片自适应撑满剩余高度，滚动交给表格内部
    <div className="flex h-[calc(100vh-144px)] min-h-0 flex-col gap-4 overflow-hidden">
      {/* 顶部操作栏 */}
      <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3 bg-white dark:bg-slate-800 rounded-lg p-4 shadow-sm flex-shrink-0">
        <h2 className="text-lg font-semibold text-gray-800 dark:text-gray-200">
          商品数据
        </h2>
        <div className="flex flex-wrap items-center gap-3">
          {/* 账号选择 */}
          <Select
            className="w-56"
            value={String(selectedAccountId ?? '')}
            onChange={(value) => setSelectedAccountId(value === '' ? null : Number(value))}
            options={[
...[...accounts].sort((a, b) => (a.enabled === b.enabled ? 0 : a.enabled ? -1 : 1)).map((acc) => ({
                value: String(acc.pk),
                label: `${acc.note || acc.id || `账号${acc.pk}`}${acc.enabled ? '' : '（已禁用）'}`,
                key: String(acc.pk),
              })),
            ]}
              placeholder="请选择"
          />

          {/* 时间范围选择 */}
          <div className="flex rounded-md overflow-hidden border border-gray-300 dark:border-gray-600">
            {DATE_TYPE_OPTIONS.map((opt) => (
              <Button type="ghost"
                key={opt.value}
                className={`px-3 py-1.5 text-sm transition-colors ${
                  dateType === opt.value
                    ? 'bg-blue-500 text-white'
                    : 'bg-white dark:bg-slate-700 text-gray-700 dark:text-gray-200 hover:bg-gray-100 dark:hover:bg-slate-600'
                }`}
                onClick={() => setDateType(opt.value)}
              >
                {opt.label}
              </Button>
            ))}
          </div>

          {/* 自定义日期范围选择器 */}
          {dateType === 'customDate' && (
            <div className="flex items-center gap-2">
              <DateRangePicker
                className="w-60"
                startValue={customStartDate}
                endValue={customEndDate}
                maxDays={30}
                onChange={(start, end) => {
                  setCustomStartDate(start)
                  setCustomEndDate(end)
                }}
              />
              <Button type="ghost"
                className="px-3 py-1.5 text-sm bg-blue-500 text-white rounded-md hover:bg-blue-600 transition-colors disabled:opacity-50"
                onClick={handleQuery}
                disabled={loading || !selectedAccountId || !customStartDate || !customEndDate}
              >
                查询
              </Button>
            </div>
          )}

          {/* 刷新按钮 */}
          <Button type="ghost"
            className="!p-1.5 rounded-md border border-gray-300 dark:border-gray-600 bg-white dark:bg-slate-700 text-gray-600 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-slate-600 transition-colors disabled:opacity-50"
            onClick={handleQuery}
            disabled={loading || !selectedAccountId || (dateType === 'customDate' && (!customStartDate || !customEndDate))}
            title="刷新数据"
          >
            <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} />
          </Button>
        </div>
      </div>


      {/* 商品数据表 */}
      <div className="bg-white dark:bg-slate-800 rounded-lg shadow-sm flex min-h-0 flex-1 flex-col">
        <div className="flex items-center justify-between px-4 py-3 border-b border-gray-100 dark:border-slate-700 flex-shrink-0">
          <h3 className="text-sm font-medium text-gray-700 dark:text-gray-300">
            商品数据{total > 0 ? `（共 ${total} 条）` : ''}
          </h3>
          <Button type="ghost"
            className="!p-1.5 rounded-md text-gray-500 dark:text-gray-400 hover:bg-gray-100 dark:hover:bg-slate-700 transition-colors"
            onClick={() => setColumnSettingsOpen(!columnSettingsOpen)}
            title="列显示设置"
          >
            <Settings className="w-4 h-4" />
          </Button>
        </div>

        <DataTable
          scrollRef={tableScrollRef}
          columns={tableColumns}
          dataSource={sortedRows}
          rowKey="itmId"
          loading={loading}
          empty={{
            icon: Package,
            text: !selectedAccountId ? '请先选择一个账号' : hasSearched ? '暂无商品数据' : '请点击查询获取数据',
            description: !selectedAccountId ? '需要账号已开通卖家数据罗盘（生意参谋）' : undefined,
          }}
          scrollX={1100}
          pagination={{
            page,
            pageSize,
            total,
            onPageChange: handlePageChange,
            onPageSizeChange: handlePageSizeChange,
          }}
        />
      </div>

      {/* 列显示设置弹窗（与商品管理/订单页一致） */}
      {columnSettingsOpen && (
        <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50" onClick={() => setColumnSettingsOpen(false)}>
          <div className="bg-white dark:bg-slate-800 rounded-xl shadow-xl w-full max-w-md mx-4" onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <h3 className="modal-title">列显示设置</h3>
              <Button type="ghost" onClick={() => setColumnSettingsOpen(false)} className="modal-close">
                <X className="w-5 h-5" />
              </Button>
            </div>
            <div className="modal-body max-h-[60vh] overflow-y-auto">
              <div className="space-y-2">
                {columns.map((col) => (
                  <label
                    key={col.key}
                    className={`flex items-center justify-between p-3 rounded-lg border transition-colors ${
                      col.visible
                        ? 'border-blue-200 bg-blue-50 dark:border-blue-800 dark:bg-blue-900/20'
                        : 'border-gray-200 dark:border-gray-700 hover:bg-gray-50 dark:hover:bg-gray-700/50'
                    } ${col.fixed ? 'cursor-not-allowed opacity-70' : 'cursor-pointer'}`}
                  >
                    <div className="flex items-center gap-3">
                      <Checkbox
                        checked={col.fixed ? true : col.visible}
                        onChange={() => !col.fixed && toggleColumn(col.key)}
                        disabled={col.fixed}
                        className="disabled:opacity-50 disabled:cursor-not-allowed"
                      />
                      <span className={`text-sm ${col.fixed ? 'font-medium' : ''}`}>
                        {col.label}
                        {col.fixed && <span className="ml-2 text-xs text-gray-400">(固定)</span>}
                      </span>
                    </div>
                  </label>
                ))}
              </div>
            </div>
            <div className="modal-footer flex justify-between">
              <Button type="default" onClick={() => persistColumns(defaultItemDataColumns.map((col) => ({ ...col })))}>
                恢复默认
              </Button>
              <Button type="primary" onClick={() => setColumnSettingsOpen(false)}>
                确定
              </Button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
