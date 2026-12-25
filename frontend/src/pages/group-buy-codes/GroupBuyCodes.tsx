/**
 * 团购券码管理页面
 *
 * 功能：
 * 1. 按账号/商品/状态/券码关键字分页查询
 * 2. 批量导入券码（同一账号 + 商品下，一行一个）
 * 3. 删除未核销的券码
 * 4. 明细行预览券码图片，下载/复制后券码标记为已导出（不参与发货）
 *
 * 券码与商品绑定，一个商品可拥有多个券码；发货（聊天工作台的测试发送）
 * 成功后券码标记为已核销。
 */
import { useEffect, useMemo, useRef, useState } from 'react'
import { Tag } from '@/components/common/display/Tag'
import { PlatformTag } from '@/components/common/business/PlatformTag'
import { Button } from '@/components/common/form/Button'
import { Input } from '@/components/common/form/Input'
import { Form } from '@/components/common/form/Form'
import { GROUP_BUY_CODE_STATUS_META, GROUP_BUY_PLATFORM_OPTIONS, getGroupBuyPlatformLabel } from '@/constants/enums'
import {
  QrCode, Plus, Search, Trash2, RefreshCw, Copy, Loader2,
  FileCheck, X, Eye,
} from 'lucide-react'
import { getAccountDetails } from '@/api/accounts/accounts'
import { getItemsPaginated } from '@/api/items/items'
import { getRefundRecord, type RefundRecord } from '@/api/orders/orders'
import {
  getGroupBuyCodes,
  getGroupBuyCodeSummary,
  deleteGroupBuyCode,
  batchDeleteGroupBuyCodes,
  batchUpdateGroupBuyCodePlatform,
  reviewRefundCode,
  type GroupBuyCode,
  type GroupBuyCodeSummaryRow,
} from '@/api/cards/groupBuyCodes'
import type { AccountDetail } from '@/types'
import { useUIStore } from '@/store/uiStore'
import { useAuthStore } from '@/store/authStore'
import { ConfirmModal } from '@/components/common/feedback/ConfirmModal'
import { Modal } from '@/components/common/feedback/Modal'
import { DataTable, type DataTableColumn } from '@/components/common/display/DataTable'
import { Select } from '@/components/common/form/Select'
import { copyToClipboard } from '@/utils/clipboard'
import { GroupBuyCodeImportModal, type GroupBuyCodeImportPreset } from './GroupBuyCodeImportModal'
import { GroupBuyCodePreviewModal } from './GroupBuyCodePreviewModal'



// 汇总规格行的状态条：各状态按张数占该规格总数的比例分段着色（顺序与行尾的状态文案一致）
const STATUS_SEGMENTS: {
  key: 'available' | 'sending' | 'delivered' | 'refundPending' | 'voided' | 'exported'
  color: string
}[] = [
  { key: 'available', color: 'bg-emerald-500' },
  { key: 'sending', color: 'bg-amber-500' },
  { key: 'delivered', color: 'bg-gray-400' },
  { key: 'refundPending', color: 'bg-red-500' },
  { key: 'voided', color: 'bg-slate-600 dark:bg-slate-500' },
  { key: 'exported', color: 'bg-violet-500' },
]

// 规格筛选下拉的特殊值：不区分规格（spec_name/spec_value 均为空的券码）
const SPEC_NONE = '__none__'

/** 规格下拉 value → 后端查询参数（''=不过滤，SPEC_NONE=只取无规格券码，`名:值`=成对精确匹配） */
function parseSpecFilter(value: string): { spec_name?: string; spec_value?: string; unspec_only?: boolean } {
  if (!value) return {}
  if (value === SPEC_NONE) return { unspec_only: true }
  const idx = value.indexOf(':')
  if (idx <= 0 || idx === value.length - 1) return {}
  return { spec_name: value.slice(0, idx), spec_value: value.slice(idx + 1) }
}

export function GroupBuyCodes() {
  const addToast = useUIStore((s) => s.addToast)
  const isAuthenticated = useAuthStore((s) => s.isAuthenticated)
  const token = useAuthStore((s) => s.token)
  const _hasHydrated = useAuthStore((s) => s._hasHydrated)

  const [accounts, setAccounts] = useState<AccountDetail[]>([])
  const [loading, setLoading] = useState(true)
  const [codes, setCodes] = useState<GroupBuyCode[]>([])
  const [total, setTotal] = useState(0)

  // 已应用筛选条件
  const [accountFilter, setAccountFilter] = useState('')
  const [itemFilter, setItemFilter] = useState('')
  const [statusFilter, setStatusFilter] = useState('')
  const [searchText, setSearchText] = useState('')
  const [platformFilter, setPlatformFilter] = useState('')
  // 规格筛选：''=全部规格，SPEC_NONE=不区分规格，否则为 `规格名:规格值`
  const [specFilter, setSpecFilter] = useState('')
  // 草稿筛选条件（点查询后生效）
  const [accountDraft, setAccountDraft] = useState('')
  const [itemDraft, setItemDraft] = useState('')
  const [statusDraft, setStatusDraft] = useState('')
  const [searchDraft, setSearchDraft] = useState('')
  const [platformDraft, setPlatformDraft] = useState('')
  const [specDraft, setSpecDraft] = useState('')

  // 商品筛选选项（跟随筛选区的账号加载）
  const [itemOptions, setItemOptions] = useState<{ value: string; label: string }[]>([])
  const [itemsLoading, setItemsLoading] = useState(false)

  const [page, setPage] = useState(1)
  const [pageSize, setPageSize] = useState(100)

  // 视图 Tab：summary=按商品汇总（库存全景），list=明细表
  const [viewTab, setViewTab] = useState<'summary' | 'list'>('summary')
  const [summaryRows, setSummaryRows] = useState<GroupBuyCodeSummaryRow[]>([])
  const [summaryLoading, setSummaryLoading] = useState(false)

  const [importOpen, setImportOpen] = useState(false)
  // 导入弹窗的快速导入目标：null=常规导入（弹窗内自选账号/商品），否则锁定为该账号+商品+规格
  const [importPreset, setImportPreset] = useState<GroupBuyCodeImportPreset | null>(null)
  // 正在预览图片的券码（明细行打开，null=关闭）
  const [previewTarget, setPreviewTarget] = useState<GroupBuyCode | null>(null)
  const [deleteTarget, setDeleteTarget] = useState<GroupBuyCode | null>(null)
  const [selectedIds, setSelectedIds] = useState<Set<number>>(new Set())
  const [batchDeleteOpen, setBatchDeleteOpen] = useState(false)
  const [deleting, setDeleting] = useState(false)
  // 批量补设平台弹窗（给已导入的存量券码设置/清空平台）
  const [batchPlatformOpen, setBatchPlatformOpen] = useState(false)
  const [batchPlatformValue, setBatchPlatformValue] = useState('')
  const [batchPlatformSaving, setBatchPlatformSaving] = useState(false)
  // 退款待审核人工审核弹窗：一个弹窗内放「审核通过/作废」两个动作
  const [reviewTarget, setReviewTarget] = useState<GroupBuyCode | null>(null)
  const [reviewing, setReviewing] = useState(false)
  // 审核弹窗展示的退款理由（拉平台退款记录，失败静默）
  const [refundReason, setRefundReason] = useState<{ loading: boolean; text: string; statusDesc: string }>({ loading: false, text: '', statusDesc: '' })

  // 请求序号：快速翻页/连续查询时丢弃过期响应，避免旧数据覆盖新数据
  const requestSeqRef = useRef(0)

  const accountOptions = [
    ...accounts.map((account) => ({
      value: account.id,
      label: account.note ? `${account.id} (${account.note})` : account.id,
      key: account.pk?.toString() || account.id,
    })),
  ]

  const loadCodes = async (
    nextPage = page,
    nextPageSize = pageSize,
    filters?: { accountId?: string; itemId?: string; status?: string; search?: string; spec?: string; platform?: string },
  ) => {
    if (!_hasHydrated || !isAuthenticated || !token) return
    const accountId = filters?.accountId ?? accountFilter
    const itemId = filters?.itemId ?? itemFilter
    const status = filters?.status ?? statusFilter
    const search = filters?.search ?? searchText
    const platform = filters?.platform ?? platformFilter
    const specParams = parseSpecFilter(filters?.spec ?? specFilter)
    const seq = ++requestSeqRef.current
    try {
      setLoading(true)
      const result = await getGroupBuyCodes({
        page: nextPage,
        page_size: nextPageSize,
        account_id: accountId || undefined,
        item_id: itemId || undefined,
        status: status || undefined,
        search: search || undefined,
        platform: platform || undefined,
        ...specParams,
      })
      if (seq !== requestSeqRef.current) return
      setCodes(result.list || [])
      setTotal(result.total || 0)
      // 数据变更后清理不再有效的选中项
      setSelectedIds((prev) => {
        const ids = new Set((result.list || []).map((c) => c.id))
        const next = new Set(Array.from(prev).filter((id) => ids.has(id)))
        return next.size === prev.size ? prev : next
      })
    } catch {
      if (seq !== requestSeqRef.current) return
      addToast({ type: 'error', message: '加载团购券码失败' })
    } finally {
      if (seq === requestSeqRef.current) setLoading(false)
    }
  }

  useEffect(() => {
    if (!_hasHydrated || !isAuthenticated || !token) return
    getAccountDetails()
      .then(setAccounts)
      .catch(() => addToast({ type: 'error', message: '加载账号列表失败' }))
  }, [_hasHydrated, isAuthenticated, token]) // eslint-disable-line react-hooks/exhaustive-deps

  // 筛选区账号变化时，加载该账号下的商品选项（未选账号时不拉取，避免全量商品请求）
  useEffect(() => {
    if (!_hasHydrated || !isAuthenticated || !token || !accountDraft) {
      setItemOptions([])
      return
    }
    let cancelled = false
    setItemsLoading(true)
    getItemsPaginated(1, 500, accountDraft, { item_status: 'on_sale' })
      .then((res) => {
        if (cancelled) return
        setItemOptions(
          (res.data || []).map((item) => ({
            value: item.item_id,
            label: item.title ? `${item.title} (${item.item_id})` : item.item_id,
            key: item.item_id,
          })),
        )
      })
      .catch(() => {
        if (!cancelled) setItemOptions([])
      })
      .finally(() => {
        if (!cancelled) setItemsLoading(false)
      })
    return () => { cancelled = true }
  }, [_hasHydrated, isAuthenticated, token, accountDraft])

  useEffect(() => {
    loadCodes()
  }, [_hasHydrated, isAuthenticated, token]) // eslint-disable-line react-hooks/exhaustive-deps

  // 加载按商品汇总数据（切换到汇总 Tab 时拉取）
  const loadSummary = async () => {
    if (!_hasHydrated || !isAuthenticated || !token) return
    try {
      setSummaryLoading(true)
      const rows = await getGroupBuyCodeSummary()
      setSummaryRows(rows)
    } catch {
      addToast({ type: 'error', message: '加载按商品汇总失败' })
    } finally {
      setSummaryLoading(false)
    }
  }

  useEffect(() => {
    if (viewTab === 'summary') loadSummary()
  }, [_hasHydrated, isAuthenticated, token, viewTab]) // eslint-disable-line react-hooks/exhaustive-deps

  // 汇总数据按已应用筛选过滤（账号/商品/状态/搜索），与明细视图同一套筛选口径；
  // 汇总行是聚合数据量很小，拉全量后在客户端过滤，点「查询」后即时生效
  const filteredSummaryRows = useMemo(() => {
    const keyword = searchText.trim().toLowerCase()
    if (!accountFilter && !itemFilter && !statusFilter && !platformFilter && !keyword) return summaryRows
    return summaryRows.filter((row) => {
      if (accountFilter && row.account_id !== accountFilter) return false
      if (itemFilter && row.item_id !== itemFilter) return false
      if (statusFilter && row.status !== statusFilter) return false
      if (platformFilter && (row.platform || '') !== platformFilter) return false
      if (keyword && !`${row.item_title || ''} ${row.item_id}`.toLowerCase().includes(keyword)) return false
      return true
    })
  }, [summaryRows, accountFilter, itemFilter, statusFilter, platformFilter, searchText])

  // 汇总数据透视：按 账号+商品 分组，组内按规格聚合各状态数量
  const summaryGroups = useMemo(() => {
    const map = new Map<string, {
      accountId: string
      accountLabel: string
      itemId: string
      title: string
      // 导入时落库用的原始标题（可能为空），title 是带兜底文案的展示标题
      itemTitle: string
      specs: {
        key: string
        specName: string
        specValue: string
        specLabel: string
        /** 该规格池下出现过的平台名（去重） */
        platforms: string[]
        available: number
        sending: number
        delivered: number
        refundPending: number
        voided: number
        exported: number
        total: number
      }[]
    }>()
    for (const row of filteredSummaryRows) {
      const groupKey = `${row.account_id}|${row.item_id}`
      let group = map.get(groupKey)
      if (!group) {
        const account = accounts.find((acc) => acc.id === row.account_id)
        group = {
          accountId: row.account_id,
          accountLabel: account?.note ? `${row.account_id} (${account.note})` : row.account_id,
          itemId: row.item_id,
          title: row.item_title || '未命名商品',
          itemTitle: row.item_title,
          specs: [],
        }
        map.set(groupKey, group)
      }
      const specKey = `${row.spec_name}|${row.spec_value}`
      let spec = group.specs.find((s) => s.key === specKey)
      if (!spec) {
        spec = {
          key: specKey,
          specName: row.spec_name,
          specValue: row.spec_value,
          specLabel: row.spec_name || row.spec_value ? `${row.spec_name}:${row.spec_value}` : '不区分规格',
          platforms: [],
          available: 0,
          sending: 0,
          delivered: 0,
          refundPending: 0,
          voided: 0,
          exported: 0,
          total: 0,
        }
        group.specs.push(spec)
      }
      if (row.platform && !spec.platforms.includes(row.platform)) {
        spec.platforms.push(row.platform)
      }
      if (row.status === 'available') spec.available += row.count
      else if (row.status === 'sending') spec.sending += row.count
      else if (row.status === 'delivered') spec.delivered += row.count
      else if (row.status === 'refund_pending') spec.refundPending += row.count
      else if (row.status === 'voided') spec.voided += row.count
      else if (row.status === 'exported') spec.exported += row.count
      spec.total += row.count
    }
    return Array.from(map.values())
  }, [filteredSummaryRows, accounts])

  // 汇总行点击 → 切到明细 Tab 并自动填好 账号+商品+规格 筛选（spec 传 SPEC_NONE 表示不区分规格，
  // `名:值` 表示该规格；不传则不限规格）
  const jumpToDetail = (accountId: string, itemId: string, spec = '') => {
    setAccountDraft(accountId)
    setItemDraft(itemId)
    setStatusDraft('')
    setSearchDraft('')
    setPlatformDraft('')
    setSpecDraft(spec)
    setAccountFilter(accountId)
    setItemFilter(itemId)
    setStatusFilter('')
    setSearchText('')
    setPlatformFilter('')
    setSpecFilter(spec)
    setPage(1)
    setViewTab('list')
    loadCodes(1, pageSize, { accountId, itemId, status: '', search: '', spec, platform: '' })
  }

  // 规格行快速导入：账号 + 商品 + 规格锁定为该行（「不区分规格」行即只按商品），弹窗内只粘贴券码
  const openQuickImport = (preset: GroupBuyCodeImportPreset) => {
    setImportPreset(preset)
    setImportOpen(true)
  }

  // 切换筛选账号时清空商品与规格选择，避免商品/规格不属于新账号
  const handleAccountDraftChange = (value: string) => {
    setAccountDraft(value)
    setItemDraft('')
    setSpecDraft('')
  }

  // 切换筛选商品时清空规格选择，规格属于具体商品
  const handleItemDraftChange = (value: string) => {
    setItemDraft(value)
    setSpecDraft('')
  }

  // 规格筛选选项：从汇总数据中取当前账号+商品的规格组合（汇总在页面初始化时已加载）；
  // 无规格组合（key '|'）跳过——「不区分规格」选项已静态内置，避免重复
  const specOptions = useMemo(() => {
    if (!accountDraft || !itemDraft) return []
    const seen = new Set<string>()
    const options: { value: string; label: string }[] = []
    for (const row of summaryRows) {
      if (row.account_id !== accountDraft || row.item_id !== itemDraft) continue
      const key = `${row.spec_name}|${row.spec_value}`
      if (key === '|' || seen.has(key)) continue
      seen.add(key)
      options.push({
        value: key.replace('|', ':'),
        label: `${row.spec_name}:${row.spec_value}`,
      })
    }
    return options
  }, [summaryRows, accountDraft, itemDraft])

  // 平台筛选下拉选项：常用平台（value 为简写）+ 当前汇总数据里已存在的其他平台
  const platformFilterOptions = useMemo(() => {
    const seen = new Set(GROUP_BUY_PLATFORM_OPTIONS.map((o) => o.value))
    const extra: { value: string; label: string }[] = []
    for (const row of summaryRows) {
      if (row.platform && !seen.has(row.platform)) {
        seen.add(row.platform)
        extra.push({ value: row.platform, label: getGroupBuyPlatformLabel(row.platform) })
      }
    }
    return [
      ...GROUP_BUY_PLATFORM_OPTIONS,
      ...extra,
    ]
  }, [summaryRows])

  const handleSearch = () => {
    setAccountFilter(accountDraft)
    setItemFilter(itemDraft)
    setStatusFilter(statusDraft)
    setSearchText(searchDraft)
    setPlatformFilter(platformDraft)
    setSpecFilter(specDraft)
    setPage(1)
    loadCodes(1, pageSize, {
      accountId: accountDraft,
      itemId: itemDraft,
      status: statusDraft,
      search: searchDraft,
      spec: specDraft,
      platform: platformDraft,
    })
  }

  const handleResetFilter = () => {
    setAccountDraft('')
    setItemDraft('')
    setStatusDraft('')
    setSearchDraft('')
    setPlatformDraft('')
    setSpecDraft('')
    setAccountFilter('')
    setItemFilter('')
    setStatusFilter('')
    setSearchText('')
    setPlatformFilter('')
    setSpecFilter('')
    setPage(1)
    loadCodes(1, pageSize, { accountId: '', itemId: '', status: '', search: '', spec: '', platform: '' })
  }

  const handlePageChange = (nextPage: number) => {
    setPage(nextPage)
    loadCodes(nextPage)
  }

  // 每页条数切换
  const handlePageSizeChange = (value: number) => {
    const nextSize = value || 100
    setPageSize(nextSize)
    setPage(1)
    loadCodes(1, nextSize)
  }

  const handleCopyCode = async (code: GroupBuyCode) => {
    const ok = await copyToClipboard(code.code)
    addToast({ type: ok ? 'success' : 'error', message: ok ? '券码已复制' : '复制失败' })
  }

  const handleBatchDelete = async () => {
    if (deleting || selectedIds.size === 0) return
    setDeleting(true)
    setBatchDeleteOpen(false)
    try {
      const res = await batchDeleteGroupBuyCodes(Array.from(selectedIds))
      addToast({ type: res.success ? 'success' : 'error', message: res.message || '操作完成' })
      setSelectedIds(new Set())
      loadCodes()
      loadSummary()
    } catch {
      addToast({ type: 'error', message: '批量删除失败' })
    } finally {
      setDeleting(false)
    }
  }

  const handleBatchPlatform = async () => {
    if (batchPlatformSaving || selectedIds.size === 0) return
    setBatchPlatformSaving(true)
    try {
      const res = await batchUpdateGroupBuyCodePlatform(Array.from(selectedIds), batchPlatformValue)
      addToast({ type: res.success ? 'success' : 'error', message: res.message || '设置完成' })
      if (res.success) {
        setBatchPlatformOpen(false)
        setSelectedIds(new Set())
        loadCodes()
        loadSummary()
      }
    } catch (e: any) {
      addToast({ type: 'error', message: e?.message || '设置平台失败' })
    } finally {
      setBatchPlatformSaving(false)
    }
  }

  const handleDelete = async () => {
    if (!deleteTarget) return
    try {
      const res = await deleteGroupBuyCode(deleteTarget.id)
      addToast({ type: res.success ? 'success' : 'error', message: res.message || '操作完成' })
      if (res.success) { loadCodes(); loadSummary() }
    } catch {
      addToast({ type: 'error', message: '删除失败' })
    } finally {
      setDeleteTarget(null)
    }
  }

  // 审核弹窗打开时拉取该订单的退款理由（供审核决策参考）
  const openReview = (code: GroupBuyCode) => {
    setReviewTarget(code)
    setRefundReason({ loading: true, text: '', statusDesc: '' })
    if (!code.order_no) {
      setRefundReason({ loading: false, text: '', statusDesc: '' })
      return
    }
    getRefundRecord(code.order_no)
      .then(res => {
        const refunds: RefundRecord[] = res.data?.refunds || []
        const latest = refunds[refunds.length - 1]
        setRefundReason({
          loading: false,
          text: latest?.reasonText || '',
          statusDesc: latest?.statusDesc || '',
        })
      })
      .catch(() => setRefundReason({ loading: false, text: '', statusDesc: '' }))
  }

  const handleReview = async (action: 'approve' | 'void') => {
    if (!reviewTarget || reviewing) return
    setReviewing(true)
    try {
      const res = await reviewRefundCode(reviewTarget.id, action)
      addToast({ type: res.success ? 'success' : 'error', message: res.message || '操作完成' })
      if (res.success) {
        setReviewTarget(null)
        loadCodes()
        loadSummary()
      }
    } catch {
      addToast({ type: 'error', message: '审核操作失败' })
    } finally {
      setReviewing(false)
    }
  }

  // 券码明细表列配置（账号列文案依赖账号备注，统一在这里算）
  const accountLabelOf = (code: GroupBuyCode) => {
    const account = accounts.find((acc) => acc.id === code.account_id)
    return account?.note ? `${code.account_id} (${account.note})` : code.account_id
  }

  const columns: DataTableColumn<GroupBuyCode>[] = [
    {
      key: 'account_id',
      title: '账号',
      className: 'align-top font-medium text-blue-600 dark:text-blue-400 max-w-[220px] truncate',
      headerClassName: 'whitespace-nowrap min-w-[180px]',
      onCell: (code) => ({ title: accountLabelOf(code) }),
      render: (code) => accountLabelOf(code),
    },
    {
      key: 'code',
      title: '券码',
      className: 'align-top w-[320px] min-w-[320px] max-w-[320px]',
      headerClassName: 'whitespace-nowrap w-[320px] min-w-[320px]',
      render: (code) => (
        <div className="flex flex-col gap-0.5">
          <span className="font-mono text-sm break-all">{code.code}</span>
          {code.qr_content && code.qr_content !== code.code && (
            <span className="font-mono text-xs text-gray-400 truncate" title={`二维码内容：${code.qr_content}`}>
              二维码：{code.qr_content}
            </span>
          )}
        </div>
      ),
    },
    {
      key: 'item',
      title: '绑定商品',
      className: 'align-top max-w-[260px]',
      headerClassName: 'whitespace-nowrap min-w-[220px]',
      render: (code) => (
        <div className="flex flex-col gap-0.5">
          <span className="text-sm break-words" title={code.item_title || code.item_id}>
            {code.item_title || '未命名商品'}
          </span>
          <span className="text-[11px] text-gray-400">{code.item_id}</span>
        </div>
      ),
    },
    {
      key: 'spec',
      title: '规格',
      className: 'align-top',
      headerClassName: 'whitespace-nowrap',
      render: (code) => (
        code.spec_name || code.spec_value ? (
          <Tag color="purple"
            className="whitespace-nowrap"
            title={`${code.spec_name}:${code.spec_value}`}
          >
            {code.spec_name}:{code.spec_value}
          </Tag>
        ) : (
          <span className="text-xs text-gray-400">-</span>
        )
      ),
    },
    {
      key: 'platform',
      title: '平台',
      width: 110,
      className: 'align-top whitespace-nowrap',
      headerClassName: 'whitespace-nowrap',
      render: (code) => (
        code.platform ? (
          <PlatformTag platform={code.platform} />
        ) : (
          <span className="text-xs text-gray-400">-</span>
        )
      ),
    },
    {
      key: 'status',
      title: '状态',
      width: 110,
      minWidth: 110,
      className: 'align-top whitespace-nowrap',
      headerClassName: 'whitespace-nowrap',
      render: (code) => {
        const meta = GROUP_BUY_CODE_STATUS_META[code.status] || GROUP_BUY_CODE_STATUS_META.available
        return <span className={`${meta.className} text-xs whitespace-nowrap inline-block`}>{meta.label}</span>
      },
    },
    {
      key: 'order_no',
      title: '订单号',
      className: 'text-xs text-gray-500 align-top max-w-[180px] truncate',
      headerClassName: 'whitespace-nowrap min-w-[150px]',
      onCell: (code) => ({ title: code.order_no || '' }),
      render: (code) => code.order_no || '-',
    },
    {
      key: 'delivered_at',
      title: '核销时间',
      width: 180,
      className: 'text-xs text-gray-500 align-top whitespace-nowrap',
      headerClassName: 'whitespace-nowrap',
      render: (code) => (code.delivered_at ? new Date(code.delivered_at).toLocaleString() : '-'),
    },
    {
      key: 'remark',
      title: '备注',
      width: 160,
      className: 'text-xs text-gray-500 align-top max-w-[180px] truncate',
      headerClassName: 'whitespace-nowrap',
      onCell: (code) => ({ title: code.remark }),
      render: (code) => code.remark || '-',
    },
    {
      key: 'created_at',
      title: '创建时间',
      width: 180,
      className: 'text-xs text-gray-500 align-top whitespace-nowrap',
      headerClassName: 'whitespace-nowrap',
      render: (code) => (code.created_at ? new Date(code.created_at).toLocaleString() : '-'),
    },
    {
      key: 'actions',
      title: '操作',
      fixed: 'right',
      className: 'w-[150px] min-w-[150px] align-top',
      headerClassName: 'whitespace-nowrap w-[150px] min-w-[150px]',
      // 固定列自带白底，选中行需要显式覆盖才能和整行高亮保持一致
      onCell: (code) => ({
        className: selectedIds.has(code.id) ? 'bg-blue-50 dark:bg-blue-900/20' : undefined,
      }),
      render: (code) => (
        <div className="flex items-center gap-1">
          <Button type="ghost"
            onClick={() => setPreviewTarget(code)}
            title="预览券码图片"
            className="!p-1.5 rounded text-blue-600 hover:bg-blue-50 dark:text-blue-400 dark:hover:bg-blue-900/20"
          >
            <Eye className="w-4 h-4" />
          </Button>
          <Button type="ghost"
            onClick={() => handleCopyCode(code)}
            title="复制券码"
            className="!p-1.5 rounded text-gray-500 hover:bg-gray-100 dark:hover:bg-slate-700 hover:text-blue-600"
          >
            <Copy className="w-4 h-4" />
          </Button>
          {code.status === 'refund_pending' ? (
            <Button type="ghost"
              onClick={() => openReview(code)}
              title="审核退款券码"
              className="!p-1.5 rounded text-amber-500 hover:bg-amber-50"
          >
              <FileCheck className="w-4 h-4" />
            </Button>
          ) : (
            <Button type="ghost"
              onClick={() => setDeleteTarget(code)}
              disabled={code.status === 'delivered'}
              title={code.status === 'delivered' ? '已核销的券码不可删除' : '删除券码'}
              className="!p-1.5 rounded text-red-500 hover:bg-red-50 disabled:text-gray-300 disabled:cursor-not-allowed"
            >
              <Trash2 className="w-4 h-4" />
            </Button>
          )}
        </div>
      ),
    },
  ]

  return (
    // 页面整体锁定在可视区域内，筛选区换行时由列表卡片自适应收缩，避免整页上下滚动
    <div className="flex flex-col gap-4 h-[calc(100vh-144px)] min-h-0">
      {/* Header */}
      <div className="page-header flex-between flex-wrap gap-4">
        <div>
          <h1 className="page-title">团购券码</h1>
          <p className="page-description">券码与商品绑定，可批量导入；聊天工作台测试发送后自动标记核销</p>
        </div>
        <div className="flex flex-wrap gap-1.5">
          {selectedIds.size > 0 && (
            <Button type="default" size="sm" className="whitespace-nowrap"
              onClick={() => { setBatchPlatformValue(''); setBatchPlatformOpen(true) }}
            >
              设置平台 ({selectedIds.size})
            </Button>
          )}
          {selectedIds.size > 0 && (
            <Button type="danger" size="sm" className="whitespace-nowrap"
              onClick={() => setBatchDeleteOpen(true)}
              disabled={deleting}
            >
              {deleting ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Trash2 className="w-3.5 h-3.5" />}
              删除选中 ({selectedIds.size})
            </Button>
          )}
          <Button type="primary" size="sm" className="whitespace-nowrap"
            onClick={() => { setImportPreset(null); setImportOpen(true) }}
          >
            <Plus className="w-4 h-4" />
            导入券码
          </Button>
          <Button type="default" size="sm" className="whitespace-nowrap"
            onClick={() => { loadCodes(); loadSummary() }}
            title="刷新券码与汇总数据"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading || summaryLoading ? 'animate-spin' : ''}`} />
            刷新
          </Button>
        </div>
      </div>

      {/* 筛选区域 */}
      <div className="vben-card">
        <div className="vben-card-body">
                    <Form layout="vertical" className="items-end flex-wrap flex gap-4">
                        <Form.Item
              label="账号"
              className="w-[200px] shrink-0"
            >
              <Select value={accountDraft} onChange={handleAccountDraftChange} options={accountOptions} allowClear />
            </Form.Item>
                        <Form.Item
              label="商品"
              className="w-[240px] shrink-0"
            >
              <Select
                showSearch
                searchPlaceholder="搜索商品"
                value={itemDraft}
                onChange={handleItemDraftChange}
                options={itemOptions}
                disabled={!accountDraft || itemsLoading}
                placeholder={itemsLoading ? '商品加载中...' : '全部商品'}
              />
            </Form.Item>
                        <Form.Item
              label="规格"
              className="w-[180px]"
            >
              <Select
                value={specDraft}
                onChange={setSpecDraft}
                options={[
                  { value: SPEC_NONE, label: '不区分规格' },
                  ...specOptions,
                ]}
                disabled={!accountDraft || !itemDraft || specOptions.length === 0}
                placeholder={!accountDraft || !itemDraft ? '先选账号与商品' : '全部规格'}
              />
            </Form.Item>
                        <Form.Item label="平台" className="w-[140px]">
              <Select
                value={platformDraft}
                onChange={setPlatformDraft}
                options={platformFilterOptions}
                placeholder="全部平台"
              />
            </Form.Item>
                        <Form.Item
              label="状态" className="w-[140px] shrink-0">
              <Select
                value={statusDraft}
                onChange={setStatusDraft}
                options={[
                  { value: 'available', label: '待使用' },
                  { value: 'sending', label: '发放中' },
                  { value: 'delivered', label: '已核销' },
                  { value: 'refund_pending', label: '退款待审核' },
                  { value: 'voided', label: '已作废' },
                  { value: 'exported', label: '已导出' },
                ]}
                placeholder="全部状态"
              />
            </Form.Item>
                        <Form.Item
              label="搜索券码"
              className="min-w-[240px] flex-1"
            >
              <div className="relative">
                <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-gray-400" />
                <Input
                  type="text"
                  value={searchDraft}
                  onChange={(e) => setSearchDraft(e.target.value)}
                  onKeyDown={(e) => { if (e.key === 'Enter') handleSearch() }}
                  placeholder="搜索券码/商品/备注..."
                  className="pl-9"
                />
              </div>
            </Form.Item>
            {/* 查询/重置按钮统一放在筛选行最右侧 */}
            <div className="flex items-end gap-2 ml-auto shrink-0">
              <Button type="primary" className="whitespace-nowrap" onClick={handleSearch} disabled={loading}>
                <Search className="w-4 h-4" />
                查询
              </Button>
              <Button type="default" className="text-red-500 whitespace-nowrap" onClick={handleResetFilter}>
                重置筛选
              </Button>
            </div>
                    </Form>
        </div>
      </div>

      {/* 券码列表（按商品汇总 / 明细 两种视图） */}
      <div className="vben-card flex flex-col flex-1 min-h-0">
        <div className="vben-card-header flex-shrink-0">
          <h2 className="vben-card-title">
            <QrCode className="w-4 h-4" />
            {viewTab === 'summary' ? '按商品汇总' : '券码明细'}
          </h2>
          <div className="flex items-center gap-3">
            {viewTab === 'list' && (
              <Tag color="blue" >{total} 个券码</Tag>
            )}
            <div className="flex items-center gap-1">
              <Button type="ghost"
                onClick={() => setViewTab('summary')}
                className={`px-3 py-1.5 rounded-lg text-sm font-medium transition-colors ${
                  viewTab === 'summary'
                    ? 'bg-blue-50 text-blue-600 dark:bg-blue-900/30 dark:text-blue-300'
                    : 'text-gray-500 hover:bg-gray-100 dark:hover:bg-slate-700'
                }`}
              >
                按商品汇总
              </Button>
              <Button type="ghost"
                onClick={() => setViewTab('list')}
                className={`px-3 py-1.5 rounded-lg text-sm font-medium transition-colors ${
                  viewTab === 'list'
                    ? 'bg-blue-50 text-blue-600 dark:bg-blue-900/30 dark:text-blue-300'
                    : 'text-gray-500 hover:bg-gray-100 dark:hover:bg-slate-700'
                }`}
              >
                明细
              </Button>
            </div>
          </div>
        </div>
        {viewTab === 'summary' && (
          <div className="relative flex-1 min-h-0 animate-slide-up">
            <div className="absolute inset-0 overflow-y-auto">
              {summaryLoading ? (
                <div className="flex justify-center py-8">
                  <RefreshCw className="w-6 h-6 animate-spin text-blue-500" />
                </div>
              ) : summaryGroups.length === 0 ? (
                <div className="empty-state py-8">
                  <QrCode className="empty-state-icon" />
                  <p className="text-gray-500">
                    {summaryRows.length > 0 ? '没有符合筛选条件的商品汇总，请调整筛选条件' : '暂无券码数据，点击右上角「导入券码」开始'}
                  </p>
                </div>
              ) : (
                <div className="p-4 space-y-3">
                  {summaryGroups.map((group) => {
                    const groupAvailable = group.specs.reduce((sum, s) => sum + s.available, 0)
                    return (
                      <div key={`${group.accountId}|${group.itemId}`} className="rounded-lg border border-slate-200 dark:border-slate-700 p-3">
                        <div className="flex items-center justify-between gap-3">
                          <div className="min-w-0">
                            <button
                              onClick={() => jumpToDetail(group.accountId, group.itemId)}
                              className="block max-w-full text-left text-sm font-medium text-gray-900 dark:text-white truncate hover:text-blue-600 dark:hover:text-blue-400 hover:underline transition-colors"
                              title={`查看「${group.title}」的券码明细`}
                            >
                              {group.title}
                            </button>
                            <div className="text-xs text-gray-400 mt-0.5">{group.accountLabel} · {group.itemId}</div>
                          </div>
                          <div className="flex items-center gap-3 shrink-0">
                            <span className="text-sm font-medium whitespace-nowrap text-gray-500 dark:text-gray-400">
                              待使用 {groupAvailable}
                            </span>
                          </div>
                        </div>
                        <div className="mt-2 space-y-1.5">
                          {group.specs.map((spec) => (
                            // 整行点击跳明细；行尾的快速导入是同级按钮，避免按钮嵌套
                            <div key={spec.key} className="flex items-center gap-2 text-xs">
                              <button
                                onClick={() => jumpToDetail(
                                  group.accountId,
                                  group.itemId,
                                  spec.key === '|' ? SPEC_NONE : spec.key.replace('|', ':'),
                                )}
                                className="flex items-center gap-2 flex-1 min-w-0 text-left"
                              >
                                <Tag color={spec.key === '|'
                                      ? 'bg-gray-100 text-gray-500 dark:bg-slate-700 dark:text-gray-300'
                                      : 'bg-purple-50 text-purple-600 dark:bg-purple-900/20 dark:text-purple-300'}
                                  
                                 className="whitespace-nowrap">
                                  {spec.specLabel}
                                </Tag>
                                {spec.platforms.map((plat) => (
                                  <PlatformTag key={plat} platform={plat} />
                                ))}
                                {/* 各状态按张数占比分段着色；min-w 保证占比很小的状态也看得见 */}
                                <div className="flex-1 flex gap-px h-1.5 rounded overflow-hidden">
                                  {STATUS_SEGMENTS.map((seg) => spec[seg.key] > 0 && (
                                    <span
                                      key={seg.key}
                                      className={`${seg.color} basis-0 min-w-[3px]`}
                                      style={{ flexGrow: spec[seg.key] }}
                                    />
                                  ))}
                                </div>
                                <span className="whitespace-nowrap text-gray-500 dark:text-gray-400">
                                  待使用 {spec.available} · 发放中 {spec.sending} · 已核销 {spec.delivered}
                                  {spec.refundPending > 0 && ` · 退款待审核 ${spec.refundPending}`}
                                  {spec.voided > 0 && ` · 作废 ${spec.voided}`}
                                  {spec.exported > 0 && ` · 已导出 ${spec.exported}`}
                                </span>
                              </button>
                              <Button type="ghost"
                                onClick={() => openQuickImport({
                                  accountId: group.accountId,
                                  itemId: group.itemId,
                                  itemTitle: group.itemTitle,
                                  specName: spec.specName,
                                  specValue: spec.specValue,
                                  platform: spec.platforms.length === 1 ? spec.platforms[0] : '',
                                })}
                                className="shrink-0 flex items-center gap-1 px-2 py-1 rounded text-blue-600 dark:text-blue-400 hover:bg-blue-50 dark:hover:bg-blue-900/20 whitespace-nowrap"
                                title={spec.key === '|' ? '快速导入该商品的券码' : `快速导入「${spec.specLabel}」的券码`}
                              >
                                <Plus className="w-3.5 h-3.5" />
                                快速导入
                              </Button>
                            </div>
                          ))}
                        </div>
                      </div>
                    )
                  })}
                </div>
              )}
            </div>
          </div>
        )}
        {viewTab === 'list' && (
          <div className="flex min-h-0 flex-1 flex-col animate-slide-up">
            <DataTable
              columns={columns}
              dataSource={codes}
              rowKey="id"
              loading={loading}
              empty={{
                icon: QrCode,
                text: accountFilter || statusFilter || platformFilter || searchText ? '没有匹配的券码' : '暂无券码数据',
              }}
              scrollX={1820}
              rowClassName={(code) => (selectedIds.has(code.id) ? 'bg-blue-50 dark:bg-blue-900/10' : '')}
              rowSelection={{
                selectedKeys: Array.from(selectedIds),
                onChange: (keys) => setSelectedIds(new Set(keys as number[])),
                getCheckboxProps: (code) => ({
                  disabled: code.status === 'delivered' || code.status === 'refund_pending',
                }),
              }}
              pagination={{
                page,
                pageSize,
                total,
                pageSizeOptions: [10, 20, 50, 100, 500, 1000],
                onPageChange: handlePageChange,
                onPageSizeChange: handlePageSizeChange,
              }}
            />
          </div>
        )}
      </div>

      {importOpen && (
        <GroupBuyCodeImportModal
          accounts={accounts}
          preset={importPreset ?? undefined}
          onClose={() => setImportOpen(false)}
          onImported={() => { setPage(1); loadCodes(1); loadSummary() }}
        />
      )}

      {previewTarget && (
        <GroupBuyCodePreviewModal
          key={previewTarget.id}
          code={previewTarget}
          onClose={() => setPreviewTarget(null)}
          onExported={() => { loadCodes(); loadSummary() }}
        />
      )}

      <ConfirmModal
        isOpen={!!deleteTarget}
        title="删除券码"
        message={`确定要删除券码「${deleteTarget?.code || ''}」吗？此操作不可恢复。`}
        onConfirm={handleDelete}
        onCancel={() => setDeleteTarget(null)}
      />

      {batchPlatformOpen && (
        <Modal
          open
          title={`设置券码平台（已选 ${selectedIds.size} 个）`}
          onCancel={() => !batchPlatformSaving && setBatchPlatformOpen(false)}
          footer={
            <>
              <Button type="default" onClick={() => setBatchPlatformOpen(false)} disabled={batchPlatformSaving}>
                取消
              </Button>
              <Button type="primary" onClick={handleBatchPlatform} loading={batchPlatformSaving}>
                确定
              </Button>
            </>
          }
        >
          <Form.Item label="券码平台" help="选择「清空平台」并点「确定」可清除所选券码的平台（票夹图将不显示平台 Logo）">
            <Select
              value={batchPlatformValue}
              onChange={(val) => setBatchPlatformValue(val || '')}
              options={[
                { value: '', label: '清空平台（不显示 Logo）' },
                ...GROUP_BUY_PLATFORM_OPTIONS,
              ]}
            />
          </Form.Item>
        </Modal>
      )}

      <ConfirmModal
        isOpen={batchDeleteOpen}
        title="批量删除确认"
        message={`确定要删除选中的 ${selectedIds.size} 个券码吗？已核销/退款待审核的券码会自动跳过，删除后无法恢复。`}
        onConfirm={handleBatchDelete}
        onCancel={() => setBatchDeleteOpen(false)}
      />

      {/* 退款券码审核弹窗：一个弹窗内完成 通过/作废 */}
      {reviewTarget && (
        <div className="fixed inset-0 z-[200] flex items-center justify-center">
          <div className="absolute inset-0 bg-black/50 backdrop-blur-sm" onClick={() => !reviewing && setReviewTarget(null)} />
          <div className="relative w-full max-w-sm mx-4 bg-white dark:bg-slate-800 rounded-2xl shadow-2xl border border-slate-200 dark:border-slate-700">
            <Button type="ghost"
              onClick={() => setReviewTarget(null)}
              disabled={reviewing}
              className="absolute top-3 right-3 !p-1 text-slate-400 hover:text-slate-600 dark:hover:text-slate-300 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-700 transition-colors"
          >
              <X className="w-4 h-4" />
            </Button>
            <div className="p-6 text-center">
              <div className="flex justify-center mb-4">
                <FileCheck className="w-6 h-6 text-amber-500" />
              </div>
              <h3 className="text-lg font-semibold text-slate-900 dark:text-white mb-2">退款券码审核</h3>
              <div className="text-slate-600 dark:text-slate-400">
                <p>
                  券码：<span className="font-mono text-slate-800 dark:text-slate-200 break-all">{reviewTarget.code}</span>
                </p>
                <p className="mt-1 text-xs">
                  已核销绑定订单 #{reviewTarget.order_no || '-'}，买家申请退款。请选择审核结果：
                </p>
                {refundReason.loading ? (
                  <p className="mt-2 text-xs text-slate-400">退款理由获取中...</p>
                ) : refundReason.text ? (
                  <p className="mt-2 text-xs text-left rounded-md bg-slate-50 dark:bg-slate-700/50 px-2.5 py-1.5">
                    <span className="font-medium text-slate-700 dark:text-slate-200">退款理由：</span>
                    {refundReason.text}
                    {refundReason.statusDesc && (
                      <span className="ml-1 text-slate-400">（{refundReason.statusDesc}）</span>
                    )}
                  </p>
                ) : null}
              </div>
            </div>
            <div className="flex gap-3 px-6 pb-6">
              <Button type="ghost"
                onClick={() => handleReview('approve')}
                disabled={reviewing}
                title="审核通过：清空发放绑定，券码退回可用池重新销售"
                className="flex-1 px-3 py-2.5 rounded-lg font-medium transition-colors bg-emerald-500 hover:bg-emerald-600 text-white flex items-center justify-center gap-1.5 disabled:opacity-50 disabled:cursor-not-allowed"
              >
                {reviewing && <Loader2 className="w-4 h-4 animate-spin" />}
                通过
              </Button>
              <Button type="ghost"
                onClick={() => handleReview('void')}
                disabled={reviewing}
                title="审核不通过：券码作废，保留发放记录可追溯"
                className="flex-1 px-3 py-2.5 rounded-lg font-medium transition-colors bg-red-500 hover:bg-red-600 text-white disabled:opacity-50 disabled:cursor-not-allowed"
              >
                作废
              </Button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}