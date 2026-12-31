﻿﻿﻿﻿﻿import { useEffect, useState, useRef } from 'react'
import type { ReactNode } from 'react'
import { Tag } from '@/components/common/display/Tag'
import { Checkbox } from '@/components/common/form/Checkbox'
import { Button } from '@/components/common/form/Button'
import { Input } from '@/components/common/form/Input'
import { Form } from '@/components/common/form/Form'
import { Modal } from '@/components/common/feedback/Modal'
import { CheckSquare, CircleDashed, Copy, Download, Edit2, ExternalLink, FileText, Loader2, Package, PackageCheck, PackageX, RefreshCw, Search, Send, Settings, ShieldCheck, Ticket, Trash2, X, Plus, MessageSquare, Bot, Unlink, ArrowUpCircle, ArrowDownCircle, Bell, BellOff, Link2, Tag as TagIcon } from 'lucide-react'
import { batchDeleteItems, batchDeleteXianyuItems, batchOfflineItems, deleteItem, fetchAllItemsFromAccessibleAccounts, fetchAllItemsFromAccount, getItemsPaginated, updateItem, updateItemMultiQuantityDelivery, batchDeleteItemDefaultReply, getItemAiPrompt, saveItemAiPrompt, batchDeleteItemAiPrompt, relistItemNow, setItemMessageNotify, setItemRebateLink, type ItemFilterParams } from '@/api/items/items'
import { getVoucherConfigs, getVoucherFaqOptions, type VoucherConfig, type VoucherFaqOption } from '@/api/voucher/voucher'
import { PromptApplyModal } from './PromptApplyModal'
import { getAccountDetails } from '@/api/accounts/accounts'
import { batchClearItemRelations } from '@/api/cards/cards'
import { ItemCardRelationModal } from './ItemCardRelationModal'
import { DeliveryModeModal } from './DeliveryModeModal'
import { ItemDefaultReplyModal } from './ItemDefaultReplyModal'
import { BatchDefaultReplyModal } from './BatchDefaultReplyModal'
import { BatchAiPromptModal } from './BatchAiPromptModal'
import { ItemPriceModal } from './ItemPriceModal'
import { ImagePreviewModal } from '@/components/common/feedback/ImagePreviewModal'
import SellerItemEditModal from './SellerItemEditModal'
import ItemAutoRelistModal from './ItemAutoRelistModal'
import { useUIStore } from '@/store/uiStore'
import { PageLoading } from '@/components/common/feedback/Loading'
import { DataTable, type DataTableColumn } from '@/components/common/display/DataTable'
import { DELIVERY_MODE_META } from '@/constants/enums'
import { useAuthStore } from '@/store/authStore'
import { getApiErrorMessage } from '@/utils/apiError'
import { Select } from '@/components/common/form/Select'
import { ConfirmModal } from '@/components/common/feedback/ConfirmModal'
import type { Account, Item } from '@/types'

type ItemBooleanFilterKey = 'has_default_reply' | 'is_rebate_link' | 'is_multi_spec' | 'multi_quantity_delivery'

// 列配置类型
type ItemColumnKey =
  | 'cookie_id'
  | 'item_id'
  | 'title'
  | 'price'
  | 'cost_price'
  | 'quantity'
  | 'status'
  | 'shelf_time'
  | 'is_polished'
  | 'sku_count'
  | 'multi_spec'
  | 'multi_quantity'
  | 'delivery_mode'
  | 'has_card'
  | 'default_reply'
  | 'ai_prompt'
  | 'auto_relist'
  | 'rebate_link'
  | 'created_at'
  | 'updated_at'

interface ItemColumnConfig {
  key: ItemColumnKey
  label: string
  visible: boolean
  fixed?: boolean // 固定列，不可隐藏
  headerClassName: string
}

const ITEM_COLUMNS_STORAGE_KEY = 'item-columns-config'

// 商品AI设置弹窗的 FAQ 多选选项构建：
// - 仅展示「已通过且启用」的 FAQ，但当前已选中的 FAQ 始终保留（便于回显待审核/停用/驳回项）
// - label 截断标准问题 + 非 active 状态后缀 + 通用标识
// - 已选但选项列表里不存在的 id 追加占位选项 FAQ #id，保证保存不丢失
const FAQ_OPTION_QUESTION_MAX_LEN = 40

const buildAiPromptFaqOptions = (
  faqList: VoucherFaqOption[],
  selectedIds: string[],
): Array<{ value: string; label: string }> => {
  const optionMap = new Map<string, { value: string; label: string }>()
  const selectedSet = new Set(selectedIds)
  for (const faq of faqList) {
    const id = String(faq.id)
    const isActive = faq.review_status === 'approved' && faq.enabled
    if (!isActive && !selectedSet.has(id)) continue
    const question = faq.canonical_question || ''
    const truncated = question.length > FAQ_OPTION_QUESTION_MAX_LEN
      ? `${question.slice(0, FAQ_OPTION_QUESTION_MAX_LEN)}…`
      : question
    let suffix = ''
    if (faq.review_status === 'pending') suffix += '（待审核）'
    else if (faq.review_status === 'rejected') suffix += '（已驳回）'
    if (!faq.enabled) suffix += '（已停用）'
    if (faq.owner_id === null || faq.owner_id === undefined) suffix += ' · 通用'
    optionMap.set(id, { value: id, label: `${truncated}${suffix}` })
  }
  for (const id of selectedIds) {
    if (!optionMap.has(id)) {
      optionMap.set(id, { value: id, label: `FAQ #${id}` })
    }
  }
  return Array.from(optionMap.values())
}

// 平台返回的 item_price 可能不带货币符号（如手动改价后同步回来），统一补齐 ¥
const formatItemPrice = (
  itemPrice: string | number | null | undefined,
  price: string | number | null | undefined,
): string => {
  const raw = itemPrice !== undefined && itemPrice !== null && String(itemPrice).trim() !== ''
    ? String(itemPrice).trim()
    : (price !== undefined && price !== null && String(price).trim() !== '' ? String(price).trim() : '')
  if (!raw) return '-'
  return /^[¥￥]/.test(raw) ? raw : `¥${raw}`
}

// 默认列配置（与表格列顺序保持一致）
const defaultItemColumns: ItemColumnConfig[] = [
  { key: 'cookie_id', label: '账号ID', visible: true, fixed: true, headerClassName: 'min-w-[150px]' },
  { key: 'item_id', label: '商品ID', visible: true, fixed: true, headerClassName: 'min-w-[160px]' },
  { key: 'title', label: '商品标题', visible: true, fixed: true, headerClassName: 'min-w-[260px]' },
  { key: 'price', label: '价格', visible: true, fixed: true, headerClassName: 'min-w-[80px]' },
  { key: 'cost_price', label: '成本价', visible: true, headerClassName: 'min-w-[120px] text-center' },
  { key: 'quantity', label: '库存', visible: true, headerClassName: 'min-w-[80px] text-center' },
  { key: 'status', label: '状态', visible: true, fixed: true, headerClassName: 'min-w-[100px] text-center' },
  { key: 'shelf_time', label: '上架时间', visible: false, headerClassName: 'min-w-[170px]' },
  { key: 'is_polished', label: '是否擦亮', visible: false, headerClassName: 'min-w-[100px] text-center' },
  { key: 'sku_count', label: '规格数', visible: false, headerClassName: 'min-w-[120px] text-center' },
  { key: 'multi_spec', label: '多规格', visible: false, headerClassName: 'min-w-[100px] text-center' },
  { key: 'multi_quantity', label: '多数量发货', visible: false, headerClassName: 'min-w-[120px] text-center' },
  { key: 'delivery_mode', label: '自动发货', visible: true, headerClassName: 'min-w-[120px] text-center' },
  { key: 'has_card', label: '关联卡券', visible: false, headerClassName: 'min-w-[110px] text-center' },
  { key: 'default_reply', label: '默认回复', visible: true, headerClassName: 'min-w-[110px] text-center' },
  { key: 'ai_prompt', label: 'AI设置', visible: true, headerClassName: 'min-w-[110px] text-center' },
  { key: 'auto_relist', label: '自动上架', visible: true, headerClassName: 'min-w-[110px] text-center' },
  { key: 'rebate_link', label: '返利链接', visible: true, headerClassName: 'min-w-[110px] text-center' },
  { key: 'created_at', label: '创建时间', visible: true, headerClassName: 'min-w-[170px]' },
  { key: 'updated_at', label: '更新时间', visible: true, headerClassName: 'min-w-[170px]' },
]
// 自动发货模式行内按钮：短文案 + 图标（样式沿用账号页开关按钮），''=未配置
const DELIVERY_MODE_ICONS: Record<string, React.ComponentType<{ className?: string }> | null> = {
  '': CircleDashed,
  auto_confirm: PackageCheck,
  confirm_before_send: ShieldCheck,
  send_before_confirm: Send,
  only_send_card: Ticket,
}

export function Items() {
  const addToast = useUIStore((s) => s.addToast)
  const isAuthenticated = useAuthStore((s) => s.isAuthenticated)
  const token = useAuthStore((s) => s.token)
  const _hasHydrated = useAuthStore((s) => s._hasHydrated)
  const [loading, setLoading] = useState(true)
  const [items, setItems] = useState<Item[]>([])
  const [accounts, setAccounts] = useState<Account[]>([])
  const [selectedAccount, setSelectedAccount] = useState('')
  const [searchKeyword, setSearchKeyword] = useState('')
  const [selectedIds, setSelectedIds] = useState<Set<string | number>>(new Set())
  const [fetchingType, setFetchingType] = useState<'single' | 'all' | null>(null)
  
  // 分页状态
  const [pagination, setPagination] = useState({
    page: 1,
    pageSize: 100,
    total: 0,
    totalPages: 0,
  })
  const [itemsLoading, setItemsLoading] = useState(false)
  
  // 筛选状态（默认只看在售商品）
  const [filters, setFilters] = useState<ItemFilterParams>({
    has_default_reply: null,
    is_rebate_link: null,
    is_multi_spec: null,
    multi_quantity_delivery: null,
    item_status: 'on_sale',
  })
  // 列显示配置（本地持久化，固定列始终显示）
  const [columns, setColumns] = useState<ItemColumnConfig[]>(() => {
    const saved = localStorage.getItem(ITEM_COLUMNS_STORAGE_KEY)
    if (saved) {
      try {
        const parsed: ItemColumnConfig[] = JSON.parse(saved)
        if (Array.isArray(parsed) && parsed.length === defaultItemColumns.length) {
          // 以默认配置为基准合并可见状态，避免缓存导致列标题/顺序过期
          return defaultItemColumns.map((col) => {
            if (col.fixed) return col
            const savedCol = parsed.find((item) => item.key === col.key)
            return savedCol ? { ...col, visible: savedCol.visible } : col
          })
        }
      } catch {
        // 缓存损坏时回退默认配置
      }
    }
    return defaultItemColumns
  })
  const [columnSettingsOpen, setColumnSettingsOpen] = useState(false)
  const visibleColumns = columns.filter((col) => col.visible)

  // 切换列显示状态
  const toggleColumn = (key: ItemColumnKey) => {
    const nextColumns = columns.map((col) =>
      col.key === key ? { ...col, visible: !col.visible } : col
    )
    setColumns(nextColumns)
    localStorage.setItem(ITEM_COLUMNS_STORAGE_KEY, JSON.stringify(nextColumns))
  }

  // 恢复默认列设置
  const resetColumns = () => {
    setColumns(defaultItemColumns)
    localStorage.setItem(ITEM_COLUMNS_STORAGE_KEY, JSON.stringify(defaultItemColumns))
    addToast({ type: 'success', message: '已恢复默认列设置' })
  }

  // 编辑弹窗状态
  const [editingItem, setEditingItem] = useState<Item | null>(null)
  const [editDetail, setEditDetail] = useState('')
  const [editPrice, setEditPrice] = useState('')
  const [editCostPrice, setEditCostPrice] = useState('')
  const [editSaving, setEditSaving] = useState(false)

  // 成本价行内编辑状态（同一时间只编辑一行）
  const [costPriceEditingId, setCostPriceEditingId] = useState<string | number | null>(null)
  const [costPriceDraft, setCostPriceDraft] = useState('')
  const [costPriceSaving, setCostPriceSaving] = useState(false)

  // 商品编辑弹窗状态（界面同单品发布，提交后同步到闲鱼平台）
  const [sellerEditingItem, setSellerEditingItem] = useState<Item | null>(null)

  // 卖同款弹窗状态：复用商品编辑界面，提交时发布一条全新商品
  const [sellSameSource, setSellSameSource] = useState<Item | null>(null)

  // 自动发货模式选择弹窗
  const [deliveryModeItem, setDeliveryModeItem] = useState<Item | null>(null)

  // 自动上架配置弹窗
  const [autoRelistItem, setAutoRelistItem] = useState<Item | null>(null)
  // 手动上架中的商品ID（用于按钮 loading）
  const [relistingItemId, setRelistingItemId] = useState<string | null>(null)
  // 手动上架/下架确认弹窗
  const [relistConfirm, setRelistConfirm] = useState<{ open: boolean; item: Item | null; action: 'relist' | 'offline' }>({ open: false, item: null, action: 'relist' })
  // 手动下架中的商品ID（用于按钮 loading）
  const [offliningItemId, setOffliningItemId] = useState<string | null>(null)
  // 商品消息通知开关切换中的商品ID
  const [notifyTogglingItemId, setNotifyTogglingItemId] = useState<string | null>(null)
  // 商品返利链接开关切换中的商品ID
  const [rebateTogglingItemId, setRebateTogglingItemId] = useState<string | null>(null)
  // 启用返利链接的二次确认弹窗
  const [rebateLinkConfirm, setRebateLinkConfirm] = useState<{ open: boolean; item: Item | null }>({ open: false, item: null })

  // 切换单个商品是否为返利链接：开启后该商品被下单会自动取消对方订单
  const handleToggleRebateLink = async (item: Item) => {
    if (!item.cookie_id || !item.item_id) {
      return addToast({ type: 'warning', message: '该商品缺少所属账号或商品ID，无法设置返利链接' })
    }
    const nextEnabled = !item.is_rebate_link
    // 开启前二次确认，明确告知会自动取消对方订单
    if (nextEnabled) {
      setRebateLinkConfirm({ open: true, item })
      return
    }
    await applyRebateLink(item, false)
  }

  // 实际提交返利链接开关
  const applyRebateLink = async (item: Item, enabled: boolean) => {
    if (!item.cookie_id || !item.item_id) return
    setRebateLinkConfirm({ open: false, item: null })
    setRebateTogglingItemId(item.item_id)
    try {
      const response = await setItemRebateLink(item.cookie_id, item.item_id, enabled)
      if (!response.success) {
        addToast({ type: 'error', message: response.message || '设置失败' })
        return
      }
      addToast({
        type: 'success',
        message: enabled ? '已启用返利链接：该商品下单后会自动取消对方订单' : '已取消返利链接标记',
      })
      await loadItems()
    } catch (error) {
      addToast({ type: 'error', message: getApiErrorMessage(error, '设置失败，请重试') })
    } finally {
      setRebateTogglingItemId(null)
    }
  }

  // 切换单个商品的消息通知：关闭后该商品的新消息不再推送外部通知
  const handleToggleMessageNotify = async (item: Item) => {
    if (!item.cookie_id || !item.item_id) {
      return addToast({ type: 'warning', message: '该商品缺少所属账号或商品ID，无法设置消息通知' })
    }
    const nextEnabled = item.message_notify_enabled === false
    setNotifyTogglingItemId(item.item_id)
    try {
      const response = await setItemMessageNotify(item.cookie_id, item.item_id, nextEnabled)
      if (!response.success) {
        addToast({ type: 'error', message: response.message || '设置失败' })
        return
      }
      addToast({ type: 'success', message: nextEnabled ? '已开启该商品的消息通知' : '已关闭该商品的消息通知' })
      await loadItems()
    } catch (error) {
      addToast({ type: 'error', message: getApiErrorMessage(error, '设置失败，请重试') })
    } finally {
      setNotifyTogglingItemId(null)
    }
  }

  // 手动上架：直接调用闲鱼重新上架接口恢复在售
  const handleRelistNow = async (item: Item) => {
    if (!item.cookie_id || !item.item_id) {
      return addToast({ type: 'warning', message: '该商品缺少所属账号或商品ID，无法手动上架' })
    }
    setRelistingItemId(item.item_id)
    setRelistConfirm({ open: false, item: null, action: 'relist' })
    try {
      const response = await relistItemNow(item.cookie_id, item.item_id)
      if (!response.success) {
        addToast({ type: 'error', message: response.message || '手动上架失败' })
        return
      }
      addToast({ type: 'success', message: response.message || '商品已重新上架' })
      await loadItems()
    } catch (error) {
      addToast({ type: 'error', message: getApiErrorMessage(error, '手动上架失败，请重试') })
    } finally {
      setRelistingItemId(null)
    }
  }

  // 手动下架：调用闲鱼批量下架接口（传单个商品），成功后标记本地状态为已下架
  const handleOfflineNow = async (item: Item) => {
    if (!item.cookie_id || !item.item_id) {
      return addToast({ type: 'warning', message: '该商品缺少所属账号或商品ID，无法下架' })
    }
    setOffliningItemId(item.item_id)
    setRelistConfirm({ open: false, item: null, action: 'offline' })
    try {
      const response = await batchOfflineItems(item.cookie_id, [item.item_id])
      if (!response.success) {
        addToast({ type: 'error', message: response.message || '下架失败' })
        return
      }
      addToast({ type: 'success', message: response.message || '商品已下架' })
      await loadItems()
    } catch (error) {
      addToast({ type: 'error', message: getApiErrorMessage(error, '下架失败，请重试') })
    } finally {
      setOffliningItemId(null)
    }
  }

  // 卡券关联选择弹窗
  const [relationItem, setRelationItem] = useState<Item | null>(null)

  // 规格明细弹窗状态（鱼小铺多规格商品）
  const [skuDetailItem, setSkuDetailItem] = useState<Item | null>(null)

  // 改价弹窗状态（表单状态已移入 ItemPriceModal，这里仅保留触发对象）
  const [priceModalItem, setPriceModalItem] = useState<Item | null>(null)

  // 图片预览弹窗状态（原 isImagePreviewOpen 与 previewImageUrl 合并为单一触发对象，表单已移入 ImagePreviewModal）
  const [previewImageUrl, setPreviewImageUrl] = useState<string | null>(null)

  // 商品默认回复弹窗状态（表单状态已移入 ItemDefaultReplyModal，这里仅保留触发对象）
  const [defaultReplyItem, setDefaultReplyItem] = useState<Item | null>(null)

  // 批量新增默认回复弹窗状态（表单状态已移入 BatchDefaultReplyModal，这里仅保留开关）
  const [showBatchDefaultReplyModal, setShowBatchDefaultReplyModal] = useState(false)

  // AI设置弹窗状态
  const [aiPromptItem, setAiPromptItem] = useState<Item | null>(null)
  const [aiPromptContent, setAiPromptContent] = useState('')
  const [aiPromptEnabled, setAiPromptEnabled] = useState(false)
  // 绑定的团购券配置ID（'' 表示不使用）
  const [aiPromptVoucherConfigId, setAiPromptVoucherConfigId] = useState('')
  // 可供绑定的团购券配置列表
  const [voucherConfigList, setVoucherConfigList] = useState<VoucherConfig[]>([])
  // 绑定的 FAQ ID 列表（多选，多个商品可共享同一 FAQ）
  const [aiPromptFaqIds, setAiPromptFaqIds] = useState<string[]>([])
  // 当前用户可见的 FAQ 选项列表
  const [faqOptionList, setFaqOptionList] = useState<VoucherFaqOption[]>([])
  const [savingAiPrompt, setSavingAiPrompt] = useState(false)
  // 从模板导入弹窗（应用到商品提示词）
  const [showPromptApplyModal, setShowPromptApplyModal] = useState(false)

  // 批量新增AI提示词弹窗状态（表单状态已移入 BatchAiPromptModal，这里仅保留开关）
  const [showBatchAiPromptModal, setShowBatchAiPromptModal] = useState(false)

  // 确认弹窗状态
  const [deleteItemConfirm, setDeleteItemConfirm] = useState<{ open: boolean; item: Item | null }>({ open: false, item: null })
  const [batchDeleteItemConfirm, setBatchDeleteItemConfirm] = useState(false)
  const [batchOfflineConfirm, setBatchOfflineConfirm] = useState(false)
  const [batchXianyuDeleteConfirm, setBatchXianyuDeleteConfirm] = useState(false)
  const [offlining, setOfflining] = useState(false)
  const [deletingFromXianyu, setDeletingFromXianyu] = useState(false)
  const deletingFromXianyuRef = useRef(false)
  const [batchDeleteDefaultReplyConfirm, setBatchDeleteDefaultReplyConfirm] = useState(false)
  const [deleteAiPromptConfirm, setDeleteAiPromptConfirm] = useState(false)
  const [batchDeleteAiPromptConfirm, setBatchDeleteAiPromptConfirm] = useState(false)
  const [batchClearCardRelationsConfirm, setBatchClearCardRelationsConfirm] = useState(false)
  const [deleting, setDeleting] = useState(false)
  // const hasSearchEffectInitializedRef = useRef(false)  // 已改为手动查询，不再需要
  const skipNextSearchEffectRef = useRef(false)
  // 列表请求序号：过期响应不覆盖最新列表、不提前复位 loading
  const itemsRequestSeqRef = useRef(0)

  const loadItems = async (
    page: number = pagination.page,
    pageSize: number = pagination.pageSize,
    currentFilters: ItemFilterParams = filters,
    currentKeyword: string = searchKeyword,
  ) => {
    if (!_hasHydrated || !isAuthenticated || !token) {
      return
    }
    const seq = ++itemsRequestSeqRef.current
    try {
      setItemsLoading(true)
      const trimmedKeyword = currentKeyword.trim()
      const result = await getItemsPaginated(page, pageSize, selectedAccount || undefined, {
        ...currentFilters,
        keyword: trimmedKeyword || null,
      })
      if (seq !== itemsRequestSeqRef.current) return
      if (result.success) {
        const nextItems = result.data || []
        const visibleIds = new Set(nextItems.map((item) => item.id))
        setItems(nextItems)
        setSelectedIds((previous) => new Set(
          Array.from(previous).filter((id) => visibleIds.has(id)),
        ))
        setPagination({
          page: result.page,
          pageSize: result.page_size,
          total: result.total,
          totalPages: result.total_pages,
        })
      }
    } catch {
      if (seq !== itemsRequestSeqRef.current) return
      addToast({ type: 'error', message: '加载商品列表失败' })
    } finally {
      if (seq === itemsRequestSeqRef.current) {
        setItemsLoading(false)
        setLoading(false)
      }
    }
  }

  // 表格滚动容器：翻页/改每页条数时回到顶部，普通刷新保持当前位置
  const tableScrollRef = useRef<HTMLDivElement | null>(null)
  const scrollTableToTop = () => {
    tableScrollRef.current?.scrollTo({ top: 0 })
  }

  // 分页切换
  const handlePageChange = (newPage: number) => {
    if (newPage >= 1 && newPage <= pagination.totalPages) {
      scrollTableToTop()
      loadItems(newPage, pagination.pageSize, filters)
    }
  }

  // 每页条数切换
  const handlePageSizeChange = (newPageSize: number) => {
    setPagination(prev => ({ ...prev, pageSize: newPageSize }))
    scrollTableToTop()
    loadItems(1, newPageSize, filters)
  }
  
  // 筛选条件变更
  const handleFilterChange = (key: ItemBooleanFilterKey, value: boolean | null) => {
    const newFilters = { ...filters, [key]: value }
    setFilters(newFilters)
    loadItems(1, pagination.pageSize, newFilters)
  }
  
  // 重置筛选条件（状态恢复为默认的「在售」）
  const handleResetFilters = () => {
    const emptyFilters: ItemFilterParams = {
      has_default_reply: null,
      is_rebate_link: null,
      is_multi_spec: null,
      multi_quantity_delivery: null,
      item_status: 'on_sale',
    }
    setFilters(emptyFilters)
    skipNextSearchEffectRef.current = !!searchKeyword.trim()
    setSearchKeyword('')
    loadItems(1, pagination.pageSize, emptyFilters, '')
  }

  // 在售状态筛选变更
  const handleStatusFilterChange = (value: string) => {
    const newFilters: ItemFilterParams = {
      ...filters,
      item_status: value === '' ? null : (value as 'on_sale' | 'off_shelf'),
    }
    setFilters(newFilters)
    loadItems(1, pagination.pageSize, newFilters)
  }

  const handleFetchItems = async () => {
    if (!selectedAccount) {
      addToast({ type: 'warning', message: '请先选择账号后再获取商品' })
      return
    }

    setFetchingType('single')

    try {
      // 使用获取所有页的接口，后端会自动遍历所有页
      const result = await fetchAllItemsFromAccount(selectedAccount)

      if (result.success) {
        const totalCount = (result as { total_count?: number }).total_count || 0
        const savedCount = (result as { saved_count?: number }).saved_count || 0
        addToast({ type: 'success', message: `成功获取商品，共 ${totalCount} 件，保存 ${savedCount} 件` })
        await loadItems()
      } else {
        addToast({ type: 'error', message: result.message || '获取商品失败' })
      }
    } catch {
      addToast({ type: 'error', message: '获取商品失败' })
    } finally {
      setFetchingType(null)
    }
  }

  const handleFetchAllItems = async () => {
    setFetchingType('all')

    try {
      const result = await fetchAllItemsFromAccessibleAccounts()

      if (result.success) {
        const totalCount = result.total_count || 0
        const savedCount = result.saved_count || 0
        const accountCount = result.account_count || 0
        const successAccountCount = result.success_account_count || 0
        const failedAccountCount = result.failed_account_count || 0
        const firstFailedAccount = result.failed_accounts?.[0]
        const message = failedAccountCount > 0
          ? `已获取 ${successAccountCount}/${accountCount} 个账号商品，共 ${totalCount} 件，保存 ${savedCount} 件；失败 ${failedAccountCount} 个账号${firstFailedAccount ? `，例如：${firstFailedAccount}` : ''}`
          : `成功获取 ${accountCount} 个账号商品，共 ${totalCount} 件，保存 ${savedCount} 件`
        addToast({
          type: failedAccountCount > 0 ? 'warning' : 'success',
          message,
        })
        await loadItems()
      } else {
        addToast({ type: 'error', message: result.message || '获取所有账号商品失败' })
      }
    } catch {
      addToast({ type: 'error', message: '获取所有账号商品失败' })
    } finally {
      setFetchingType(null)
    }
  }

  const loadAccounts = async () => {
    if (!_hasHydrated || !isAuthenticated || !token) {
      return
    }
    try {
      const data = await getAccountDetails()
      setAccounts(data)
    } catch {
      // ignore
    }
  }

  useEffect(() => {
    if (!_hasHydrated || !isAuthenticated || !token) return
    loadAccounts()
  }, [_hasHydrated, isAuthenticated, token])

  useEffect(() => {
    if (!_hasHydrated || !isAuthenticated || !token) return
    loadItems(1, pagination.pageSize, filters)
  }, [_hasHydrated, isAuthenticated, token, selectedAccount])

  // 搜索关键词变更时自动触发查询（已改为手动点击查询按钮）
  // useEffect(() => {
  //   if (!hasSearchEffectInitializedRef.current) {
  //     hasSearchEffectInitializedRef.current = true
  //     return
  //   }
  //   if (!_hasHydrated || !isAuthenticated || !token) return
  //   if (skipNextSearchEffectRef.current) {
  //     skipNextSearchEffectRef.current = false
  //     return
  //   }

  //   const timer = window.setTimeout(() => {
  //     loadItems(1, pagination.pageSize, filters, searchKeyword)
  //   }, 300)

  //   return () => {
  //     window.clearTimeout(timer)
  //   }
  // }, [searchKeyword])

  const handleDelete = async (item: Item) => {
    setDeleting(true)
    try {
      await deleteItem(item.cookie_id, item.item_id)
      addToast({ type: 'success', message: '删除成功' })
      setDeleteItemConfirm({ open: false, item: null })
      loadItems()
    } catch {
      addToast({ type: 'error', message: '删除失败' })
    } finally {
      setDeleting(false)
    }
  }

  // 批量选择由公共 DataTable 统一处理（全选仅作用于当前页数据）

  const handleBatchDelete = async () => {
    if (selectedIds.size === 0) {
      addToast({ type: 'warning', message: '请先选择要删除的商品' })
      return
    }
    setDeleting(true)
    try {
      // 将选中的 ID 转换为 { cookie_id, item_id } 格式
      const itemsToDelete = items
        .filter((item) => selectedIds.has(item.id))
        .map((item) => ({ cookie_id: item.cookie_id, item_id: item.item_id }))
      const result = await batchDeleteItems(itemsToDelete)
      if (result.success) {
        addToast({ type: 'success', message: result.message || `成功删除 ${selectedIds.size} 个商品` })
        setSelectedIds(new Set())
        setBatchDeleteItemConfirm(false)
        loadItems()
      } else {
        setBatchDeleteItemConfirm(false)
        addToast({ type: 'error', message: result.message || '删除失败' })
      }
    } catch {
      setBatchDeleteItemConfirm(false)
      addToast({ type: 'error', message: '批量删除失败' })
    } finally {
      setDeleting(false)
    }
  }

  // ==================== 批量下架 ====================

  // 打开批量下架确认框（账号下拉复用顶部「筛选账号」，必须选具体账号）
  const openBatchOffline = () => {
    if (selectedIds.size === 0) {
      addToast({ type: 'warning', message: '请先选择要下架的商品' })
      return
    }
    if (!selectedAccount) {
      addToast({ type: 'warning', message: '请先在顶部「筛选账号」选择具体账号后再下架' })
      return
    }
    setBatchOfflineConfirm(true)
  }

  // 执行批量下架（调用闲鱼接口，使用所选账号的Cookie）
  const handleBatchOffline = async () => {
    const itemIds = items
      .filter((item) => selectedIds.has(item.id))
      .map((item) => item.item_id)
    if (itemIds.length === 0) {
      addToast({ type: 'warning', message: '未找到选中的商品' })
      setBatchOfflineConfirm(false)
      return
    }
    setOfflining(true)
    try {
      const result = await batchOfflineItems(selectedAccount, itemIds)
      const data = result.data as
        | { results?: { item_id: string; success: boolean }[]; fail_count?: number }
        | undefined
      const failCount = data?.fail_count ?? 0
      if (result.success) {
        if (failCount > 0) {
          // 部分成功：用 warning 提示，并列出失败的商品ID（最多展示5个）
          const failedIds = (data?.results || []).filter((r) => !r.success).map((r) => r.item_id)
          const preview = failedIds.slice(0, 5).join('、')
          const suffix = failedIds.length > 5 ? ` 等 ${failedIds.length} 个` : ''
          addToast({
            type: 'warning',
            message: `${result.message || '下架完成'}${preview ? `；失败商品：${preview}${suffix}` : ''}`,
          })
        } else {
          addToast({ type: 'success', message: result.message || '下架成功' })
        }
        setSelectedIds(new Set())
        setBatchOfflineConfirm(false)
        loadItems()
      } else {
        setBatchOfflineConfirm(false)
        addToast({ type: 'error', message: result.message || '下架失败' })
      }
    } catch {
      setBatchOfflineConfirm(false)
      addToast({ type: 'error', message: '批量下架失败' })
    } finally {
      setOfflining(false)
    }
  }

  // ==================== 批量删除闲鱼平台商品 ====================

  const selectedXianyuItems = items.filter((item) => selectedIds.has(item.id))

  const openBatchXianyuDelete = () => {
    if (deletingFromXianyuRef.current) return
    if (selectedIds.size === 0) {
      addToast({ type: 'warning', message: '请先选择要删除的闲鱼商品' })
      return
    }
    if (!selectedAccount) {
      addToast({ type: 'warning', message: '请先在顶部「筛选账号」选择具体账号' })
      return
    }
    if (selectedXianyuItems.length !== selectedIds.size) {
      addToast({ type: 'warning', message: '部分选中商品不在当前列表，请重新勾选' })
      return
    }
    if (selectedXianyuItems.some((item) => item.cookie_id !== selectedAccount)) {
      addToast({ type: 'warning', message: '选中商品包含其他账号，请重新勾选' })
      return
    }
    setBatchXianyuDeleteConfirm(true)
  }

  const handleBatchXianyuDelete = async () => {
    if (deletingFromXianyuRef.current) return
    const itemIds = selectedXianyuItems.map((item) => item.item_id)
    if (!selectedAccount || itemIds.length === 0) {
      addToast({ type: 'warning', message: '未找到可删除的闲鱼商品' })
      setBatchXianyuDeleteConfirm(false)
      return
    }

    deletingFromXianyuRef.current = true
    setDeletingFromXianyu(true)
    try {
      const result = await batchDeleteXianyuItems(selectedAccount, itemIds)
      const data = result.data as
        | {
            results?: {
              item_id: string
              success: boolean
              message?: string
              cookie_saved?: boolean
              cookie_message?: string
            }[]
            fail_count?: number
          }
        | undefined
      const failedResults = (data?.results || []).filter((entry) => !entry.success)
      const cookieFailures = (data?.results || []).filter(
        (entry) => entry.cookie_saved === false,
      )
      if (result.success) {
        if (failedResults.length > 0 || cookieFailures.length > 0) {
          const preview = failedResults
            .slice(0, 3)
            .map((entry) => `${entry.item_id}：${entry.message || '删除失败'}`)
            .join('；')
          const suffix = failedResults.length > 3 ? `；另有 ${failedResults.length - 3} 个失败` : ''
          const cookieWarning = cookieFailures.length > 0
            ? `；Cookie写回失败 ${cookieFailures.length} 个：${cookieFailures[0].cookie_message || '具体原因未知'}`
            : ''
          addToast({
            type: 'warning',
            message: `${result.message || '删除完成'}${preview ? `；${preview}${suffix}` : ''}${cookieWarning}`,
          })
        } else {
          addToast({ type: 'success', message: result.message || '闲鱼商品删除成功' })
        }
        setSelectedIds(new Set())
        // 平台删除成功的商品已同步删除本地库记录，刷新列表移除这些商品
        loadItems()
      } else {
        const firstFailure = failedResults[0]
        addToast({
          type: 'error',
          message: firstFailure?.message || result.message || '删除闲鱼商品失败',
        })
      }
      setBatchXianyuDeleteConfirm(false)
    } catch {
      setBatchXianyuDeleteConfirm(false)
      addToast({ type: 'error', message: '删除闲鱼商品失败' })
    } finally {
      deletingFromXianyuRef.current = false
      setDeletingFromXianyu(false)
    }
  }

  // 切换多数量发货状态
  const handleToggleMultiQuantity = async (item: Item) => {
    try {
      const newStatus = !item.multi_quantity_delivery
      await updateItemMultiQuantityDelivery(item.cookie_id, item.item_id, newStatus)
      addToast({ type: 'success', message: `多数量发货已${newStatus ? '开启' : '关闭'}` })
      loadItems()
    } catch {
      addToast({ type: 'error', message: '操作失败' })
    }
  }

  // 发货模式弹窗保存成功：行内更新该商品的 auto_delivery_mode
  const handleDeliveryModeSaved = (item: Item, mode: string) => {
    setItems((prev) =>
      prev.map((it) => (it.cookie_id === item.cookie_id && it.item_id === item.item_id ? { ...it, auto_delivery_mode: mode } : it)),
    )
  }

  // 打开改价弹窗（价格解析与多规格预填逻辑已移入 ItemPriceModal，挂载时自动预填）
  const handleOpenPriceModal = (item: Item) => {
    setPriceModalItem(item)
  }

  // 打开编辑弹窗
  const handleEdit = (item: Item) => {
    setEditingItem(item)
    setEditDetail(item.item_detail || item.desc || '')
    setEditPrice(item.item_price || item.price || '')
    setEditCostPrice(item.cost_price || '0.00')
  }

  // 保存编辑
  const handleSaveEdit = async () => {
    if (!editingItem) return
    setEditSaving(true)
    try {
      await updateItem(editingItem.cookie_id, editingItem.item_id, {
        item_detail: editDetail,
        price: editPrice,
        cost_price: editCostPrice,
      })
      addToast({ type: 'success', message: '商品信息已更新' })
      setEditingItem(null)
      loadItems()
    } catch {
      addToast({ type: 'error', message: '更新失败' })
    } finally {
      setEditSaving(false)
    }
  }

  // 开始行内编辑成本价
  const handleStartCostPriceEdit = (item: Item) => {
    if (costPriceSaving) return
    setCostPriceEditingId(item.id)
    setCostPriceDraft(String(item.cost_price ?? '0'))
  }

  // 取消行内编辑成本价
  const handleCancelCostPriceEdit = () => {
    if (costPriceSaving) return
    setCostPriceEditingId(null)
    setCostPriceDraft('')
  }

  // 保存行内编辑的成本价：仅写本地商品表，不同步闲鱼平台
  const handleSaveCostPrice = async (item: Item) => {
    if (costPriceSaving) return
    if (!item.cookie_id) {
      addToast({ type: 'warning', message: '该商品缺少所属账号，无法保存成本价' })
      return
    }
    const draft = costPriceDraft.trim()
    const cost = Number(draft)
    if (draft === '' || Number.isNaN(cost) || cost < 0) {
      addToast({ type: 'error', message: '成本价需为不小于 0 的数字' })
      return
    }
    setCostPriceSaving(true)
    try {
      await updateItem(item.cookie_id, item.item_id, { cost_price: cost.toFixed(2) })
      setItems((prev) =>
        prev.map((row) => (row.id === item.id ? { ...row, cost_price: cost.toFixed(2) } : row)),
      )
      setCostPriceEditingId(null)
      setCostPriceDraft('')
      addToast({ type: 'success', message: '成本价已更新' })
    } catch {
      addToast({ type: 'error', message: '成本价更新失败' })
    } finally {
      setCostPriceSaving(false)
    }
  }

  // 打开卡券关联选择弹窗
  const handleOpenDeliveryConfig = (item: Item) => {
    setRelationItem(item)
  }


  // ==================== 商品默认回复 ====================

  // 打开默认回复配置弹窗（配置加载与保存/删除已移入 ItemDefaultReplyModal）
  const handleOpenDefaultReply = (item: Item) => {
    setDefaultReplyItem(item)
  }

  // ==================== 批量新增默认回复 ====================

  // 打开批量新增默认回复弹窗（商品选择、表单状态与保存逻辑已移入 BatchDefaultReplyModal）
  const openBatchDefaultReplyModal = () => {
    if (!selectedAccount) {
      addToast({ type: 'warning', message: '请先选择账号' })
      return
    }
    setShowBatchDefaultReplyModal(true)
  }

  // 批量删除默认回复
  const handleBatchDeleteDefaultReply = async () => {
    if (!selectedAccount) {
      addToast({ type: 'warning', message: '请先选择账号' })
      return
    }
    if (selectedIds.size === 0) {
      addToast({ type: 'warning', message: '请先选择要删除默认回复的商品' })
      return
    }
    
    // 获取选中商品的item_id
    const selectedItemIds = items
      .filter((item) => selectedIds.has(item.id) && item.cookie_id === selectedAccount)
      .map((item) => item.item_id)
    
    if (selectedItemIds.length === 0) {
      addToast({ type: 'warning', message: '请选择当前账号下的商品' })
      return
    }

    setDeleting(true)
    try {
      const result = await batchDeleteItemDefaultReply(selectedAccount, selectedItemIds)
      if (result.success) {
        addToast({ type: 'success', message: result.message || '批量删除成功' })
        setSelectedIds(new Set())
        setBatchDeleteDefaultReplyConfirm(false)
        loadItems()
      } else {
        addToast({ type: 'error', message: result.message || '删除失败' })
      }
    } catch {
      addToast({ type: 'error', message: '删除失败' })
    } finally {
      setDeleting(false)
    }
  }

  // ==================== AI设置 ====================

  // 打开AI设置配置弹窗：先取数，数据就绪后再挂载弹窗，
  // 避免「spinner→内容」高度突变造成的闪动
  const handleOpenAiPrompt = async (item: Item) => {
    // 并行加载商品AI设置、可绑定的团购券配置列表与可见 FAQ 选项
    const [promptOutcome, configsOutcome, faqOptionsOutcome] = await Promise.all([
      getItemAiPrompt(item.cookie_id, item.item_id)
        .then((res) => ({ ok: true as const, res }))
        .catch((error: unknown) => ({ ok: false as const, error })),
      getVoucherConfigs({ page: 1, page_size: 100 })
        .then((res) => ({ ok: true as const, res }))
        .catch((error: unknown) => ({ ok: false as const, error })),
      getVoucherFaqOptions()
        .then((res) => ({ ok: true as const, res }))
        .catch((error: unknown) => ({ ok: false as const, error })),
    ])
    // AI 设置读取失败时不能以默认空值打开弹窗，否则保存会清空原设置并解绑配置/FAQ
    if (!promptOutcome.ok) {
      addToast({ type: 'error', message: getApiErrorMessage(promptOutcome.error, '加载商品AI设置失败') })
      return
    }
    if (!promptOutcome.res?.success) {
      addToast({ type: 'error', message: promptOutcome.res?.message || '加载商品AI设置失败' })
      return
    }
    const data = promptOutcome.res.data
    setAiPromptContent(data?.ai_prompt || '')
    setAiPromptEnabled(Boolean(data?.ai_reply_enabled))
    // 始终保留已绑定配置ID；配置列表加载失败时由下拉占位选项回显，保存不会误清为 null
    setAiPromptVoucherConfigId(
      data?.voucher_config_id !== null && data?.voucher_config_id !== undefined
        ? String(data.voucher_config_id)
        : ''
    )
    setVoucherConfigList(
      configsOutcome.ok && configsOutcome.res?.success ? (configsOutcome.res.data?.list ?? []) : []
    )
    // FAQ 选项加载失败不阻止打开弹窗：绑定 id 仍来自 prompt 响应的 faq_ids
    setFaqOptionList(
      faqOptionsOutcome.ok && faqOptionsOutcome.res?.success
        ? (faqOptionsOutcome.res.data?.list ?? [])
        : []
    )
    setAiPromptFaqIds(
      Array.isArray(data?.faq_ids) ? data.faq_ids.map((id) => String(id)) : []
    )
    setAiPromptItem(item)
  }

  // 关闭AI设置配置弹窗
  const closeAiPrompt = () => {
    setAiPromptItem(null)
    setAiPromptContent('')
    setAiPromptEnabled(false)
    setAiPromptVoucherConfigId('')
    setVoucherConfigList([])
    setAiPromptFaqIds([])
    setFaqOptionList([])
  }

  // 保存AI设置配置
  const handleSaveAiPrompt = async () => {
    if (!aiPromptItem) return
    setSavingAiPrompt(true)
    try {
      const parsedVoucherConfigId = aiPromptVoucherConfigId ? Number(aiPromptVoucherConfigId) : null
      const voucherConfigId =
        parsedVoucherConfigId !== null && Number.isFinite(parsedVoucherConfigId)
          ? parsedVoucherConfigId
          : null
      const faqIds = aiPromptFaqIds
        .map((value) => Number(value))
        .filter((value) => Number.isFinite(value) && value > 0)
      const result = await saveItemAiPrompt(
        aiPromptItem.cookie_id,
        aiPromptItem.item_id,
        aiPromptContent,
        aiPromptEnabled,
        voucherConfigId,
        faqIds
      )
      if (result.success) {
        addToast({ type: 'success', message: '商品AI设置已保存' })
        closeAiPrompt()
        loadItems()
      } else {
        addToast({ type: 'error', message: result.message || '保存失败' })
      }
    } catch {
      addToast({ type: 'error', message: '保存失败' })
    } finally {
      setSavingAiPrompt(false)
    }
  }

  // 删除AI提示词配置
  const handleDeleteAiPrompt = async () => {
    if (!aiPromptItem) return
    setSavingAiPrompt(true)
    try {
      const result = await saveItemAiPrompt(
        aiPromptItem.cookie_id,
        aiPromptItem.item_id,
        '',
        aiPromptEnabled,
        null,
        []
      )
      if (result.success) {
        addToast({ type: 'success', message: '商品AI提示词已删除' })
        setDeleteAiPromptConfirm(false)
        closeAiPrompt()
        loadItems()
      } else {
        addToast({ type: 'error', message: result.message || '删除失败' })
      }
    } catch {
      addToast({ type: 'error', message: '删除失败' })
    } finally {
      setSavingAiPrompt(false)
    }
  }

  // 批量删除AI提示词
  const handleBatchDeleteAiPrompt = async () => {
    if (!selectedAccount) {
      addToast({ type: 'warning', message: '请先选择账号' })
      return
    }
    if (selectedIds.size === 0) {
      addToast({ type: 'warning', message: '请先选择要删除AI提示词的商品' })
      return
    }

    // 获取选中商品的item_id
    const selectedItemIds = items
      .filter((item) => selectedIds.has(item.id) && item.cookie_id === selectedAccount)
      .map((item) => item.item_id)

    if (selectedItemIds.length === 0) {
      addToast({ type: 'warning', message: '请选择当前账号下的商品' })
      return
    }

    setDeleting(true)
    try {
      const result = await batchDeleteItemAiPrompt(selectedAccount, selectedItemIds)
      if (result.success) {
        addToast({ type: 'success', message: result.message || '批量删除成功' })
        setSelectedIds(new Set())
        setBatchDeleteAiPromptConfirm(false)
        loadItems()
      } else {
        addToast({ type: 'error', message: result.message || '删除失败' })
      }
    } catch {
      addToast({ type: 'error', message: '删除失败' })
    } finally {
      setDeleting(false)
    }
  }

  // ==================== 批量清空关联卡券 ====================

  const handleBatchClearCardRelations = async () => {
    if (selectedIds.size === 0) {
      addToast({ type: 'warning', message: '请先选择要清空关联卡券的商品' })
      return
    }

    // 获取选中商品的item_id
    const selectedItemIds = items
      .filter((item) => selectedIds.has(item.id))
      .map((item) => item.item_id)

    if (selectedItemIds.length === 0) {
      addToast({ type: 'warning', message: '未找到选中的商品' })
      return
    }

    setDeleting(true)
    try {
      const result = await batchClearItemRelations(selectedItemIds)
      if (result.success) {
        addToast({ type: 'success', message: result.message || '清空关联卡券成功' })
        setSelectedIds(new Set())
        setBatchClearCardRelationsConfirm(false)
        loadItems()
      } else {
        addToast({ type: 'error', message: result.message || '清空失败' })
      }
    } catch {
      addToast({ type: 'error', message: '清空关联卡券失败' })
    } finally {
      setDeleting(false)
    }
  }

  // ==================== 批量新增AI提示词 ====================

  // 打开批量新增AI提示词弹窗（表单状态已移入 BatchAiPromptModal，挂载时自动初始化）
  const openBatchAiPromptModal = () => {
    if (!selectedAccount) {
      addToast({ type: 'warning', message: '请先选择账号' })
      return
    }
    setShowBatchAiPromptModal(true)
  }

  // ==================== 批量发货配置 ====================

  const filteredItems = items

  if (loading) {
    return <PageLoading />
  }

  // 单元格内容（td 的类名/title 由列配置与 onCell 提供）
  const renderItemCell = (item: Item, key: ItemColumnKey): ReactNode => {
    switch (key) {
      case 'cookie_id': {
        const account = accounts.find(acc => acc.id === item.cookie_id)
        return account?.note ? `${item.cookie_id} (${account.note})` : item.cookie_id
      }
      case 'item_id':
        return (
          <a
            href={`https://www.goofish.com/item?id=${item.item_id}`}
            target="_blank"
            rel="noopener noreferrer"
            className="hover:text-blue-500 flex items-center gap-1"
          >
            {item.item_id}
            <ExternalLink className="w-3 h-3" />
          </a>
        )
      case 'title':
        return (
          <div
            className="font-medium line-clamp-2 cursor-help"
            title={item.item_title || item.title || '-'}
          >
            {item.item_title || item.title || '-'}
          </div>
        )
      case 'price':
        return formatItemPrice(item.item_price, item.price)
      case 'cost_price':
        return costPriceEditingId === item.id ? (
          <div className="flex items-center justify-center gap-1">
            <Input
              type="number"
              min="0"
              step="0.01"
              value={costPriceDraft}
              onChange={(event) => setCostPriceDraft(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter') handleSaveCostPrice(item)
                if (event.key === 'Escape') handleCancelCostPriceEdit()
              }}
              disabled={costPriceSaving}
              autoFocus
              className="w-[72px] px-2 py-1 text-xs border-blue-300 dark:border-blue-700"
            />
            <Button type="ghost"
              onClick={() => handleSaveCostPrice(item)}
              disabled={costPriceSaving}
              className="!p-1 rounded hover:bg-green-100 dark:hover:bg-green-900/30 disabled:opacity-50"
              title="保存成本价"
          >
              {costPriceSaving
                ? <Loader2 className="w-3 h-3 animate-spin text-green-600" />
                : <CheckSquare className="w-3 h-3 text-green-600" />}
            </Button>
            <Button type="ghost"
              onClick={handleCancelCostPriceEdit}
              disabled={costPriceSaving}
              className="!p-1 rounded hover:bg-gray-100 dark:hover:bg-slate-700 disabled:opacity-50"
              title="取消"
          >
              <X className="w-3 h-3 text-gray-500" />
            </Button>
          </div>
        ) : (
          <Button type="ghost"
            onClick={() => handleStartCostPriceEdit(item)}
            className="!p-0 hover:bg-transparent text-emerald-600 dark:text-emerald-400 font-medium hover:underline"
            title="点击编辑成本价（仅本地保存）"
          >
            ¥{item.cost_price ?? '0.00'}
          </Button>
        )
      case 'quantity':
        return item.item_quantity !== undefined && item.item_quantity !== null && `${item.item_quantity}` !== ''
          ? item.item_quantity
          : '-'
      case 'status':
        return item.item_status === 'off_shelf' ? (
          <Tag color="gray" >
            {item.item_status_desc || '已下架'}
          </Tag>
        ) : (
          <Tag color="green" >
            在售
          </Tag>
        )
      case 'shelf_time':
        return item.item_shelf_time || '-'
      case 'is_polished':
        return (
          <Tag color={item.is_polished
                ? 'bg-green-100 text-green-700 dark:bg-green-900/30 dark:text-green-400'
                : 'bg-gray-100 text-gray-500 dark:bg-gray-800 dark:text-gray-400'}
            
          >
            {item.is_polished ? '已擦亮' : '未擦亮'}
          </Tag>
        )
      case 'sku_count':
        return item.item_sku_count && item.item_sku_count > 0 ? (
          <Button type="ghost"
            onClick={() => setSkuDetailItem(item)}
            className="px-2 py-1 rounded text-xs font-medium bg-blue-100 text-blue-700 hover:bg-blue-200 dark:bg-blue-900/30 dark:text-blue-400 transition-colors whitespace-nowrap"
            title="点击查看规格明细"
          >
            {item.item_sku_count} 个规格
          </Button>
        ) : (
          <span className="text-gray-400 text-xs">-</span>
        )
      case 'multi_spec':
        // 只读属性：由平台 SKU 明细在同步时自动识别，不提供手动开关
        return (
          <Tag
            color={item.is_multi_spec
              ? 'bg-green-100 text-green-700 dark:bg-green-900/30 dark:text-green-400'
              : 'bg-gray-100 text-gray-500 dark:bg-gray-800 dark:text-gray-400'}
            title="由平台商品 SKU 明细自动识别，只读"
          >
            {item.is_multi_spec ? '是' : '否'}
          </Tag>
        )
      case 'multi_quantity':
        return (
          <Button type="ghost"
            onClick={() => handleToggleMultiQuantity(item)}
            className={`px-2 py-1 rounded text-xs font-medium transition-colors ${
              item.multi_quantity_delivery
                ? 'bg-green-100 text-green-700 hover:bg-green-200 dark:bg-green-900/30 dark:text-green-400'
                : 'bg-gray-100 text-gray-500 hover:bg-gray-200 dark:bg-gray-800 dark:text-gray-400'
            }`}
            title={item.multi_quantity_delivery ? '点击关闭多数量发货' : '点击开启多数量发货'}
          >
            {item.multi_quantity_delivery ? '已开启' : '已关闭'}
          </Button>
        )
      case 'delivery_mode': {
        const mode = item.auto_delivery_mode || ''
        const meta = DELIVERY_MODE_META[mode] || DELIVERY_MODE_META['']
        const Icon = DELIVERY_MODE_ICONS[mode] ?? DELIVERY_MODE_ICONS['']
        return (
          <Button type="ghost"
            onClick={() => setDeliveryModeItem(item)}
            className={`inline-flex items-center gap-1 px-2 py-1 rounded text-xs font-medium whitespace-nowrap transition-colors ${meta.className}`}
            title={mode ? '点击修改自动发货模式' : '未配置，点击设置自动发货模式'}
          >
            {Icon && <Icon className="w-3.5 h-3.5" />}
            {meta.label}
          </Button>
        )
      }
      case 'has_card':
        return (
          <Button type="ghost"
            onClick={() => handleOpenDeliveryConfig(item)}
            className={`px-2 py-1 rounded text-xs font-medium transition-colors flex items-center gap-1 ${
              item.has_card
                ? 'bg-green-100 text-green-700 hover:bg-green-200 dark:bg-green-900/30 dark:text-green-400'
                : 'bg-gray-100 text-gray-500 hover:bg-gray-200 dark:bg-gray-800 dark:text-gray-400'
            }`}
            title={item.has_card ? '已关联卡券' : '点击查看关联卡券'}
          >
            <Settings className="w-3 h-3" />
            {item.has_card ? '已配置' : '未配置'}
          </Button>
        )
      case 'default_reply':
        return (
          <Button type="ghost"
            onClick={() => handleOpenDefaultReply(item)}
            className={`px-2 py-1 rounded text-xs font-medium transition-colors flex items-center gap-1 ${
              item.has_default_reply && item.default_reply_enabled
                ? 'bg-green-100 text-green-700 hover:bg-green-200 dark:bg-green-900/30 dark:text-green-400'
                : item.has_default_reply
                ? 'bg-yellow-100 text-yellow-700 hover:bg-yellow-200 dark:bg-yellow-900/30 dark:text-yellow-400'
                : 'bg-gray-100 text-gray-500 hover:bg-gray-200 dark:bg-gray-800 dark:text-gray-400'
            }`}
            title={item.has_default_reply ? (item.default_reply_enabled ? '已开启默认回复' : '已配置但未启用') : '点击配置默认回复'}
          >
            <MessageSquare className="w-3 h-3" />
            {item.has_default_reply ? (item.default_reply_enabled ? '已配置' : '已关闭') : '未配置'}
          </Button>
        )
      case 'ai_prompt':
        return (
          <Button type="ghost"
            onClick={() => handleOpenAiPrompt(item)}
            className={`px-2 py-1 rounded text-xs font-medium transition-colors flex items-center gap-1 whitespace-nowrap ${
              item.ai_reply_enabled
                ? 'bg-green-100 text-green-700 hover:bg-green-200 dark:bg-green-900/30 dark:text-green-400'
                : item.has_ai_prompt
                ? 'bg-yellow-100 text-yellow-700 hover:bg-yellow-200 dark:bg-yellow-900/30 dark:text-yellow-400'
                : 'bg-gray-100 text-gray-500 hover:bg-gray-200 dark:bg-gray-800 dark:text-gray-400'
            }`}
            title={
              item.ai_reply_enabled
                ? '该商品已开启AI回复，点击修改'
                : item.has_ai_prompt
                ? '已配置提示词但未开启AI回复，点击修改'
                : '点击配置AI设置'
            }
          >
            <Bot className="w-3 h-3" />
            {item.ai_reply_enabled
              ? '已开启'
              : item.has_ai_prompt
              ? '已配置'
              : '未开启'}
          </Button>
        )
      case 'auto_relist':
        return (
          <Button type="ghost"
            onClick={() => {
              if (!item.cookie_id) {
                return addToast({ type: 'warning', message: '该商品缺少所属账号，无法配置自动上架，请先重新同步商品' })
              }
              setAutoRelistItem(item)
            }}
            className={`px-2 py-1 rounded text-xs font-medium transition-colors flex items-center gap-1 whitespace-nowrap mx-auto ${
              item.auto_relist_status === 'error'
                ? 'bg-red-100 text-red-700 hover:bg-red-200 dark:bg-red-900/30 dark:text-red-400'
                : item.auto_relist_enabled
                ? 'bg-green-100 text-green-700 hover:bg-green-200 dark:bg-green-900/30 dark:text-green-400'
                : 'bg-gray-100 text-gray-500 hover:bg-gray-200 dark:bg-gray-800 dark:text-gray-400'
            }`}
            title={
              item.auto_relist_enabled
                ? `自动上架：${item.auto_relist_status_text || '已开启'}`
                : '点击配置自动上架'
            }
          >
            <ArrowUpCircle className="w-3 h-3" />
            {item.auto_relist_status === 'error'
              ? '异常'
              : item.auto_relist_enabled
              ? '已开启'
              : '未配置'}
          </Button>
        )
      case 'rebate_link':
        return (
          <Button type="ghost"
            onClick={() => handleToggleRebateLink(item)}
            disabled={!item.cookie_id || !item.item_id || rebateTogglingItemId === item.item_id}
            className={`px-2 py-1 rounded text-xs font-medium transition-colors flex items-center gap-1 whitespace-nowrap mx-auto disabled:opacity-50 disabled:cursor-not-allowed ${
              item.is_rebate_link
                ? 'bg-blue-100 text-blue-700 hover:bg-blue-200 dark:bg-blue-900/30 dark:text-blue-400'
                : 'bg-gray-100 text-gray-500 hover:bg-gray-200 dark:bg-gray-800 dark:text-gray-400'
            }`}
            title={
              item.is_rebate_link
                ? '返利链接商品：直拍触发默认回复，下单后自动取消订单，点击关闭'
                : '点击启用返利链接（直拍触发默认回复，下单后自动取消订单）'
            }
          >
            {rebateTogglingItemId === item.item_id ? (
              <Loader2 className="w-3 h-3 animate-spin" />
            ) : (
              <Link2 className="w-3 h-3" />
            )}
            {item.is_rebate_link ? '是' : '否'}
          </Button>
        )
      case 'created_at':
        return item.created_at ? new Date(item.created_at).toLocaleString() : '-'
      case 'updated_at':
        return item.updated_at ? new Date(item.updated_at).toLocaleString() : '-'
      default:
        return '-'
    }
  }

  // 单元格类名（对齐方式与原表格一致）
  const ITEM_CELL_CLASS: Record<ItemColumnKey, string> = {
    cookie_id: 'font-medium text-blue-600 dark:text-blue-400',
    item_id: 'text-xs text-gray-500',
    title: 'max-w-[280px]',
    price: 'text-amber-600 font-medium',
    cost_price: 'text-center',
    quantity: 'text-center text-gray-600 dark:text-gray-300',
    status: 'text-center',
    shelf_time: 'text-gray-500 text-xs',
    is_polished: '',
    sku_count: 'text-center',
    multi_spec: '',
    multi_quantity: '',
    delivery_mode: '',
    has_card: '',
    default_reply: '',
    ai_prompt: '',
    auto_relist: 'text-center',
    rebate_link: 'text-center',
    created_at: 'text-gray-500 text-xs',
    updated_at: 'text-gray-500 text-xs',
  }

  const tableColumns: DataTableColumn<Item>[] = [
    ...visibleColumns.map((col) => ({
      key: col.key,
      title: col.label,
      headerClassName: col.headerClassName,
      className: ITEM_CELL_CLASS[col.key],
      render: (item: Item) => renderItemCell(item, col.key),
    })),
    {
      key: 'actions',
      title: '操作',
      fixed: 'right' as const,
      minWidth: 70,
      render: (item) => (
        <div className="flex gap-1">
          <Button type="ghost"
            onClick={() => handleToggleMessageNotify(item)}
            disabled={!item.cookie_id || !item.item_id || notifyTogglingItemId === item.item_id}
            className="table-action-btn hover:!bg-amber-50 disabled:opacity-50 disabled:cursor-not-allowed"
            title={
              item.message_notify_enabled === false
                ? '消息通知已关闭，点击开启'
                : '点击关闭该商品的消息通知'
            }
          >
            {notifyTogglingItemId === item.item_id ? (
              <Loader2 className="w-4 h-4 text-amber-500 animate-spin" />
            ) : item.message_notify_enabled === false ? (
              <BellOff className="w-4 h-4 text-amber-500" />
            ) : (
              <Bell className="w-4 h-4 text-slate-400" />
            )}
          </Button>
          <Button type="ghost"
            onClick={() => {
              // 账号被删后残留的商品没有 cookie_id，无法定位闲鱼账号，退化为仅修改本地商品信息
              if (!item.cookie_id || !item.item_id) return handleEdit(item)
              setSellerEditingItem(item)
            }}
            className="table-action-btn hover:!bg-blue-50"
            title={item.cookie_id ? '编辑（同步到闲鱼）' : '编辑'}
          >
            <Edit2 className="w-4 h-4 text-blue-500" />
          </Button>
          {item.cookie_id && item.item_id && (
            <Button type="ghost"
              onClick={() => setSellSameSource(item)}
              className="table-action-btn hover:!bg-emerald-50"
              title="卖同款（按该商品配置发布一条全新商品）"
            >
              <Copy className="w-4 h-4 text-emerald-500" />
            </Button>
          )}
          {item.cookie_id && item.item_id && (
            <Button type="ghost"
              onClick={() => handleOpenPriceModal(item)}
              className="table-action-btn hover:!bg-amber-50"
              title="改价"
            >
              <TagIcon className="w-4 h-4 text-amber-500" />
            </Button>
          )}
          <Button type="ghost"
            onClick={() => {
              if (!item.cookie_id || !item.item_id) {
                return addToast({
                  type: 'warning',
                  message: `该商品缺少所属账号或商品ID，无法${item.item_status === 'off_shelf' ? '上架' : '下架'}`,
                })
              }
              // 在售 → 下架；已下架 → 上架
              setRelistConfirm({
                open: true,
                item,
                action: item.item_status === 'off_shelf' ? 'relist' : 'offline',
              })
            }}
            disabled={
              !item.cookie_id ||
              !item.item_id ||
              relistingItemId === item.item_id ||
              offliningItemId === item.item_id
            }
            className={`table-action-btn disabled:opacity-50 disabled:cursor-not-allowed ${
              item.item_status === 'off_shelf' ? 'hover:!bg-emerald-50' : 'hover:!bg-amber-50'
            }`}
            title={
              item.item_status === 'off_shelf'
                ? '上架（立即调用闲鱼重新上架）'
                : '下架（从闲鱼下架该商品）'
            }
          >
            {relistingItemId === item.item_id || offliningItemId === item.item_id ? (
              <Loader2 className="w-4 h-4 text-amber-500 animate-spin" />
            ) : item.item_status === 'off_shelf' ? (
              <ArrowUpCircle className="w-4 h-4 text-emerald-500" />
            ) : (
              <ArrowDownCircle className="w-4 h-4 text-amber-500" />
            )}
          </Button>
          <Button type="ghost"
            onClick={() => setDeleteItemConfirm({ open: true, item })}
            className="table-action-btn hover:!bg-red-50"
            title="删除"
          >
            <Trash2 className="w-4 h-4 text-red-500" />
          </Button>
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
          <h1 className="page-title">商品管理</h1>
          <p className="page-description">管理各账号的商品信息</p>
        </div>
        <div className="flex flex-wrap gap-1.5">
          {selectedIds.size > 0 && (
            <>
              <Button type="danger" size="sm" className="whitespace-nowrap" onClick={() => setBatchDeleteItemConfirm(true)}>
                <Trash2 className="w-3.5 h-3.5" />
                删除选中 ({selectedIds.size})
              </Button>
              <Button type="danger" size="sm" className="whitespace-nowrap"
                onClick={openBatchXianyuDelete}
                disabled={deletingFromXianyu}
              >
                <Trash2 className="w-3.5 h-3.5" />
                删除闲鱼商品 ({selectedIds.size})
              </Button>
              <Button type="default" size="sm" className="whitespace-nowrap" onClick={openBatchOffline}>
                <PackageX className="w-3.5 h-3.5" />
                下架选中 ({selectedIds.size})
              </Button>
              <Button type="default" size="sm" className="whitespace-nowrap" onClick={() => setBatchDeleteDefaultReplyConfirm(true)}>
                <Trash2 className="w-3.5 h-3.5" />
                删除默认回复
              </Button>
              <Button type="default" size="sm" className="whitespace-nowrap" onClick={() => setBatchDeleteAiPromptConfirm(true)}>
                <Trash2 className="w-3.5 h-3.5" />
                删除AI提示词
              </Button>
              <Button type="default" size="sm" className="whitespace-nowrap" onClick={() => setBatchClearCardRelationsConfirm(true)}>
                <Unlink className="w-3.5 h-3.5" />
                清空关联卡券
              </Button>
            </>
          )}
          <Button type="primary" size="sm" className="whitespace-nowrap"
            onClick={openBatchDefaultReplyModal}
          >
            <Plus className="w-3.5 h-3.5" />
            新增默认回复
          </Button>
          <Button type="primary" size="sm" className="whitespace-nowrap"
            onClick={openBatchAiPromptModal}
          >
            <Plus className="w-3.5 h-3.5" />
            新增AI提示词
          </Button>
          <Button type="primary" size="sm" className="whitespace-nowrap"
            onClick={handleFetchAllItems}
            disabled={fetchingType !== null}
          >
            {fetchingType === 'all' ? (
              <>
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
                获取全部中...
              </>
            ) : (
              <>
                <Download className="w-3.5 h-3.5" />
                获取所有账号商品
              </>
            )}
          </Button>
          <Button type="primary" size="sm" className="whitespace-nowrap"
            onClick={handleFetchItems}
            disabled={fetchingType !== null}
          >
            {fetchingType === 'single' ? (
              <>
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
                获取中...
              </>
            ) : (
              <>
                <Download className="w-3.5 h-3.5" />
                获取商品
              </>
            )}
          </Button>
          <Button type="default" size="sm" className="whitespace-nowrap" onClick={() => loadItems()}>
            <RefreshCw className="w-3.5 h-3.5" />
            刷新
          </Button>
        </div>
      </div>

      {/* Filters */}
      <div className="vben-card">
        <div className="vben-card-body">
                    <Form layout="vertical" className="items-end flex-wrap flex gap-4">
                        <Form.Item
              label="筛选账号"
              className="w-[200px] shrink-0"
            >
              <Select
                value={selectedAccount}
                onChange={setSelectedAccount}
                options={[
                  ...accounts.map((account) => ({
                    value: account.id,
                    label: account.note ? `${account.id} (${account.note})` : account.id,
                    key: account.pk?.toString() || account.id,
                  })),
                ]}
                placeholder="所有账号"
                allowClear
              />
            </Form.Item>
                        <Form.Item
              label="搜索商品"
              className="min-w-[240px] flex-1"
            >
              <div className="relative">
                <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-gray-400" />
                <Input
                  type="text"
                  value={searchKeyword}
                  onChange={(e) => setSearchKeyword(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      loadItems(1, pagination.pageSize, filters, searchKeyword)
                    }
                  }}
                  placeholder="搜索商品ID、标题或详情..."
                  className="pl-9"
                />
              </div>
            </Form.Item>
                        <Form.Item
              label="状态"
              className="w-[140px]"
            >
              <Select
                value={filters.item_status ?? ''}
                onChange={handleStatusFilterChange}
                options={[
                  { value: 'on_sale', label: '在售' },
                  { value: 'off_shelf', label: '已下架' },
                ]}
                placeholder="全部"
              />
            </Form.Item>
                        <Form.Item
              label="多规格"
              className="w-[140px]"
            >
              <Select
                value={filters.is_multi_spec === null || filters.is_multi_spec === undefined ? '' : String(filters.is_multi_spec)}
                onChange={(value) => handleFilterChange('is_multi_spec', value === '' ? null : value === 'true')}
                options={[
                  { value: 'true', label: '是' },
                  { value: 'false', label: '否' },
                ]}
                placeholder="全部"
              />
            </Form.Item>
                        <Form.Item
              label="多数量发货"
              className="w-[140px]"
            >
              <Select
                value={filters.multi_quantity_delivery === null || filters.multi_quantity_delivery === undefined ? '' : String(filters.multi_quantity_delivery)}
                onChange={(value) => handleFilterChange('multi_quantity_delivery', value === '' ? null : value === 'true')}
                options={[
                  { value: 'true', label: '是' },
                  { value: 'false', label: '否' },
                ]}
                placeholder="全部"
              />
            </Form.Item>
                        <Form.Item
              label="默认回复"
              className="w-[140px]"
            >
              <Select
                value={filters.has_default_reply === null ? '' : String(filters.has_default_reply)}
                onChange={(value) => handleFilterChange('has_default_reply', value === '' ? null : value === 'true')}
                options={[
                  { value: 'true', label: '已配置' },
                  { value: 'false', label: '未配置' },
                ]}
                placeholder="全部"
              />
            </Form.Item>
                        <Form.Item
              label="返利链接"
              className="w-[140px]"
            >
              <Select
                value={filters.is_rebate_link === null ? '' : String(filters.is_rebate_link)}
                onChange={(value) => handleFilterChange('is_rebate_link', value === '' ? null : value === 'true')}
                options={[
                  { value: 'true', label: '是' },
                  { value: 'false', label: '否' },
                ]}
                placeholder="全部"
              />
            </Form.Item>
            {/* 查询/重置按钮统一放在筛选行最右侧 */}
            <div className="flex items-end gap-2 ml-auto shrink-0">
              <Button type="primary" className="whitespace-nowrap"
                onClick={() => loadItems(1, pagination.pageSize, filters, searchKeyword)}
                disabled={itemsLoading}
              >
                <Search className="w-4 h-4" />
                查询
              </Button>
              <Button type="default" className="text-red-500 whitespace-nowrap" onClick={handleResetFilters}>
                重置筛选
              </Button>
            </div>
                    </Form>
        </div>
      </div>

      {/* Items List */}
      <div className="vben-card flex flex-col flex-1 min-h-0">
        <div className="vben-card-header flex-shrink-0">
          <h2 className="vben-card-title ">
            <Package className="w-4 h-4" />
            商品列表
          </h2>
          <div className="flex items-center gap-2">
            <Tag color="blue" >{pagination.total} 个商品</Tag>
            <Button type="ghost"
              onClick={() => setColumnSettingsOpen(true)}
              className="table-action-btn"
              title="列显示设置"
            >
              <Settings className="w-4 h-4" />
            </Button>
          </div>
        </div>
        <div className="relative flex-1 min-h-0 flex flex-col">
          <DataTable
            scrollRef={tableScrollRef}
            columns={tableColumns}
            dataSource={filteredItems}
            rowKey="id"
            loading={itemsLoading}
            empty={{ icon: Package, text: '暂无商品数据' }}
            rowClassName={(item) => (selectedIds.has(item.id) ? 'bg-blue-50' : '')}
            rowSelection={{
              selectedKeys: Array.from(selectedIds),
              onChange: (keys) => setSelectedIds(new Set(keys)),
            }}
            pagination={{
              page: pagination.page,
              pageSize: pagination.pageSize,
              total: pagination.total,
              pageSizeOptions: [10, 20, 50, 100, 500, 1000],
              onPageChange: handlePageChange,
              onPageSizeChange: handlePageSizeChange,
            }}
          />
        </div>
      </div>

      {/* 列显示设置 */}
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
                    className={`flex items-center justify-between p-3 rounded-lg border transition-colors cursor-pointer ${
                      col.visible
                        ? 'border-blue-200 bg-blue-50 dark:border-blue-800 dark:bg-blue-900/20'
                        : 'border-gray-200 dark:border-gray-700 hover:bg-gray-50 dark:hover:bg-gray-700/50'
                    }`}
                  >
                    <div className="flex items-center gap-3">
                      <Checkbox
                        checked={col.visible}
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
              <Button type="default" onClick={resetColumns}>
                恢复默认
              </Button>
              <Button type="primary" onClick={() => setColumnSettingsOpen(false)}>
                确定
              </Button>
            </div>
          </div>
        </div>
      )}

      {/* 自动上架配置弹窗 */}
      {autoRelistItem && (
        <ItemAutoRelistModal
          item={autoRelistItem}
          onClose={() => setAutoRelistItem(null)}
          onSaved={() => loadItems()}
        />
      )}

      {/* 卡券关联选择弹窗 */}
      {relationItem && (        <ItemCardRelationModal
          itemId={relationItem.item_id}
          itemName={relationItem.item_title || relationItem.title || relationItem.item_id}
          itemMultiSpec={Boolean(relationItem.is_multi_spec)}
          onClose={() => setRelationItem(null)}
          onSaved={() => {
            setRelationItem(null)
            loadItems()
          }}
        />
      )}

      {/* 规格明细弹窗（鱼小铺多规格商品） */}
      {skuDetailItem && (
                <Modal
          open
          title={<>规格明细</>}
          onCancel={() => setSkuDetailItem(null)}
          className="max-w-2xl"
          bodyClassName="space-y-4"
          footer={
            <>
              <Button type="default" onClick={() => setSkuDetailItem(null)}>
                关闭
              </Button>
            </>
          }
        >
          {/* 商品信息卡片：标题 + 商品ID + 规格数 */}
          <div className="rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800/60 p-4">
            <div className="font-medium text-slate-900 dark:text-slate-100 line-clamp-2 break-all">
              {skuDetailItem.item_title || skuDetailItem.title || skuDetailItem.item_id}
            </div>
            <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-slate-500 dark:text-slate-400">
              <span>商品ID：{skuDetailItem.item_id}</span>
              <span>共 {(skuDetailItem.item_sku_list || []).length} 个规格</span>
            </div>
          </div>

          <div className="space-y-3 max-h-[52vh] overflow-y-auto pr-1">
            {(skuDetailItem.item_sku_list || []).map((sku, idx) => (
              <div
                key={sku.sku_id || idx}
                className="flex items-center justify-between gap-4 rounded-xl border border-slate-200 dark:border-slate-700 p-3"
              >
                <div
                  className="min-w-0 flex-1 text-sm font-medium text-slate-700 dark:text-slate-200 break-all"
                  title={(sku.specs || []).map((s) => `${s.name}：${s.value}`).join('，')}
                >
                  {(sku.specs || []).length > 0
                    ? (sku.specs || []).map((s) => `${s.name}：${s.value}`).join('，')
                    : '默认规格'}
                </div>
                <div className="flex flex-shrink-0 items-center gap-5 text-right">
                  <div>
                    <div className="text-[11px] text-slate-400">价格</div>
                    <div className="text-amber-600 dark:text-amber-400 font-semibold whitespace-nowrap">
                      {sku.price ? `¥${sku.price}` : '-'}
                    </div>
                  </div>
                  <div>
                    <div className="text-[11px] text-slate-400">库存</div>
                    <div className="font-semibold text-slate-700 dark:text-slate-200 whitespace-nowrap">
                      {sku.quantity !== undefined && `${sku.quantity}` !== '' ? sku.quantity : '-'}
                    </div>
                  </div>
                </div>
              </div>
            ))}
          </div>
        </Modal>
      )}

      {/* 自动发货模式选择弹窗 */}
      {deliveryModeItem?.cookie_id && deliveryModeItem.item_id && (
        <DeliveryModeModal
          cookieId={deliveryModeItem.cookie_id}
          itemId={deliveryModeItem.item_id}
          itemTitle={deliveryModeItem.title}
          currentMode={deliveryModeItem.auto_delivery_mode || ''}
          onSaved={(mode) => handleDeliveryModeSaved(deliveryModeItem, mode)}
          onClose={() => setDeliveryModeItem(null)}
        />
      )}

      {/* 改价弹窗（价格与库存一并提交） */}
      {priceModalItem && (
        <ItemPriceModal
          item={priceModalItem}
          onClose={() => setPriceModalItem(null)}
          onSaved={loadItems}
        />
      )}

      {/* 编辑弹窗 */}
      {editingItem && (              <Modal
        open
        title={<>编辑商品</>}
        onCancel={() => setEditingItem(null)}
        className="max-w-lg"
        bodyClassName="space-y-4"
        footer={
          <>
            <Button type="default"
              onClick={() => setEditingItem(null)}
              disabled={editSaving}
            >
              取消
            </Button>
            <Button type="primary"
              onClick={handleSaveEdit}
              disabled={editSaving}
            >
              {editSaving ? (
                <span className="flex items-center gap-2">
                  <Loader2 className="w-4 h-4 animate-spin" />
                  保存中...
                </span>
              ) : (
                '保存'
              )}
            </Button>
          </>
        }
      >
                <Form.Item
          label="商品ID"
        >
          <Input
            type="text"
            value={editingItem.item_id}
            disabled
            className="bg-slate-100 dark:bg-slate-700"
          />
        </Form.Item>
                <Form.Item
          label="商品标题"
        >
          <Input
            type="text"
            value={editingItem.item_title || editingItem.title || ''}
            disabled
            className="bg-slate-100 dark:bg-slate-700"
          />
        </Form.Item>
                <Form.Item
          label="商品价格(没有同步闲鱼功能)"
        >
          <Input
            type="text"
            value={editPrice}
            onChange={(e) => setEditPrice(e.target.value)}
            placeholder="输入商品价格，如：99.00"
          />
        </Form.Item>
                <Form.Item
          label="成本价（元，仅本地，用于计算订单利润）"
        >
          <Input
            type="number"
            min="0"
            step="0.01"
            value={editCostPrice}
            onChange={(e) => setEditCostPrice(e.target.value)}
            placeholder="0.00"
          />
        </Form.Item>
                <Form.Item
          label="商品详情(没有同步闲鱼功能)"
        >
          <Input.TextArea
            value={editDetail}
            onChange={(e) => setEditDetail(e.target.value)}
            className="h-32 resize-none"
            placeholder="输入商品详情..."
          />
        </Form.Item>
      </Modal>
      )}

      {/* 商品编辑弹窗：界面同单品发布，保存后直接同步到闲鱼平台 */}
      {sellerEditingItem && (
        <SellerItemEditModal
          cookieId={sellerEditingItem.cookie_id}
          itemId={sellerEditingItem.item_id}
          itemTitle={sellerEditingItem.item_title || sellerEditingItem.title || ''}
          initialCostPrice={sellerEditingItem.cost_price || '0.00'}
          onClose={() => setSellerEditingItem(null)}
          onSaved={() => {
            setSellerEditingItem(null)
            loadItems()
          }}
        />
      )}

      {/* 卖同款弹窗：复用商品编辑界面，提交时发布全新商品并复用本地配置 */}
      {sellSameSource && (
        <SellerItemEditModal
          mode="sell-same"
          cookieId={sellSameSource.cookie_id}
          itemId={sellSameSource.item_id}
          itemTitle={sellSameSource.item_title || sellSameSource.title || ''}
          initialCostPrice={sellSameSource.cost_price || '0.00'}
          accounts={accounts}
          onClose={() => setSellSameSource(null)}
          onSaved={() => {
            setSellSameSource(null)
            loadItems()
          }}
        />
      )}


      {/* 商品默认回复配置弹窗 */}
      {defaultReplyItem && (
        <ItemDefaultReplyModal
          item={defaultReplyItem}
          onClose={() => setDefaultReplyItem(null)}
          onSaved={loadItems}
        />
      )}

      {/* 图片预览弹窗 */}
      {previewImageUrl && (
        <ImagePreviewModal images={[previewImageUrl]} onClose={() => setPreviewImageUrl(null)} />
      )}

      {/* AI设置配置弹窗 */}
      {aiPromptItem && (
                <Modal
          open
          title={
            <>
              <div>
                              <h2 className="modal-title flex items-center gap-2">
                                <Bot className="w-5 h-5 text-blue-500" />
                                商品AI设置
                              </h2>
                              <p className="text-sm text-gray-500 mt-1 truncate max-w-[300px]">
                                {aiPromptItem.item_title || aiPromptItem.title || aiPromptItem.item_id}
                              </p>
                            </div>
            </>
          }
          onCancel={closeAiPrompt}
          className="max-w-2xl"
          bodyClassName="space-y-4"
          footer={
            <>
              <Button type="danger"
                onClick={() => setDeleteAiPromptConfirm(true)}
                disabled={savingAiPrompt || (!aiPromptContent && !aiPromptVoucherConfigId && aiPromptFaqIds.length === 0)}
              >
                删除配置
              </Button>
              <div className="flex gap-2">
                <Button type="default" onClick={closeAiPrompt} disabled={savingAiPrompt}>
                  取消
                </Button>
                <Button type="primary"
                  onClick={handleSaveAiPrompt}
                  disabled={savingAiPrompt}
                >
                  {savingAiPrompt ? (
                    <span className="flex items-center gap-2">
                      <Loader2 className="w-4 h-4 animate-spin" />
                      保存中...
                    </span>
                  ) : (
                    '保存'
                  )}
                </Button>
              </div>
            </>
          }
        >
          <label className="flex cursor-pointer items-center justify-between gap-3 rounded-lg border border-gray-200 p-3 dark:border-gray-700">
            <span>
              <span className="block text-sm font-medium text-gray-800 dark:text-gray-200">
                开启该商品的AI回复
              </span>
              <span className="mt-0.5 block text-xs text-gray-500">
                开启后，该商品的买家咨询才会调用AI回复（账号AI总开关需同时开启）
              </span>
            </span>
            <Checkbox
              checked={aiPromptEnabled}
              onChange={(e) => setAiPromptEnabled(e.target.checked)}
            />
          </label>
          <div className="input-group">
            <label className="input-label">团购券配置</label>
            <Select
              value={aiPromptVoucherConfigId}
              onChange={setAiPromptVoucherConfigId}
              options={[
                { value: '', label: '不使用（无团购券配置）' },
                ...voucherConfigList.map((c) => ({ value: String(c.id), label: c.name })),
                // 已绑定配置可能不在前 100 条列表中，补一个占位选项避免回显为空
                ...(aiPromptVoucherConfigId && !voucherConfigList.some((c) => String(c.id) === aiPromptVoucherConfigId)
                  ? [{ value: aiPromptVoucherConfigId, label: `配置 #${aiPromptVoucherConfigId}` }]
                  : []),
              ]}
              placeholder="不使用（无团购券配置）"
            />
            <p className="text-xs text-gray-500 mt-1">
              可复用的团购券配置（适用门店 / 套餐 / 使用规则），在「团购券配置」页面维护
            </p>
          </div>
          <div className="input-group">
            <label className="input-label">关联 FAQ</label>
            <Select
              mode="multiple"
              showSearch
              value={aiPromptFaqIds}
              onChange={setAiPromptFaqIds}
              options={buildAiPromptFaqOptions(faqOptionList, aiPromptFaqIds)}
              placeholder="选择该商品可用的 FAQ（可多选）"
            />
            <p className="text-xs text-gray-500 mt-1">
              可多选，多个商品可共享同一 FAQ；已绑定且「已通过且启用」的 FAQ 会注入 AI 事实数据，AI 检索无商品级命中时会回退全局通用 FAQ，可在「FAQ 管理」维护
            </p>
          </div>
          <div className="input-group">
            <div className="flex items-center justify-between mb-1">
              <label className="input-label mb-0">AI提示词内容</label>
              <Button type="ghost"
                onClick={() => setShowPromptApplyModal(true)}
                className="text-xs text-blue-600 hover:text-blue-700 font-medium flex items-center gap-1"
              >
                <FileText className="w-3.5 h-3.5" />
                从模板导入
              </Button>
            </div>
            <Input.TextArea
              value={aiPromptContent}
              onChange={(e) => setAiPromptContent(e.target.value)}
              className="h-40 resize-none"
              maxLength={3000}
              placeholder="输入商品提示词"
            />
            <p className="text-[10px] text-slate-400 dark:text-slate-500 -mt-1 text-right leading-none">
              {aiPromptContent.length}/3000（发送给AI时按此上限截断）
            </p>
          </div>
          <div className="p-3 bg-blue-50 dark:bg-blue-900/20 rounded-lg text-sm text-blue-600 dark:text-blue-400">
            <strong>说明：</strong>
            <ul className="list-disc list-inside mt-1 space-y-1">
              <li>商品AI提示词会与系统提示词合并使用</li>
              <li>可以用于补充商品特有的回复要求或注意事项</li>
              <li>例如：特殊发货说明、售后政策、使用方法等</li>
            </ul>
          </div>
        </Modal>
      )}

      {/* 从模板导入（商品AI提示词） */}
      {showPromptApplyModal && (
        <PromptApplyModal
          onClose={() => setShowPromptApplyModal(false)}
          onApply={(text) => {
            setAiPromptContent(text)
            setShowPromptApplyModal(false)
          }}
        />
      )}

      {/* 批量新增默认回复弹窗 */}
      {showBatchDefaultReplyModal && (
        <BatchDefaultReplyModal
          selectedAccount={selectedAccount}
          items={items}
          onClose={() => setShowBatchDefaultReplyModal(false)}
          onSaved={loadItems}
        />
      )}

      {/* 批量新增AI提示词弹窗 */}
      {showBatchAiPromptModal && (
        <BatchAiPromptModal
          selectedAccount={selectedAccount}
          items={items}
          onClose={() => setShowBatchAiPromptModal(false)}
          onSaved={loadItems}
        />
      )}

      {/* 上架/下架确认弹窗 */}
      <ConfirmModal
        isOpen={relistConfirm.open}
        title={relistConfirm.action === 'offline' ? '下架确认' : '上架确认'}
        message={
          relistConfirm.action === 'offline'
            ? `确定要下架「${relistConfirm.item?.item_title || relistConfirm.item?.title || relistConfirm.item?.item_id || ''}」吗？系统会直接调用闲鱼接口把该商品下架，下架后仍可重新上架。`
            : `确定要立即上架「${relistConfirm.item?.item_title || relistConfirm.item?.title || relistConfirm.item?.item_id || ''}」吗？系统会直接调用闲鱼接口把该商品恢复在售。`
        }
        confirmText={relistConfirm.action === 'offline' ? '立即下架' : '立即上架'}
        cancelText="取消"
        type="warning"
        loading={Boolean(
          relistConfirm.item?.item_id &&
            (relistingItemId === relistConfirm.item.item_id || offliningItemId === relistConfirm.item.item_id),
        )}
        onConfirm={() => {
          if (!relistConfirm.item) return
          if (relistConfirm.action === 'offline') return handleOfflineNow(relistConfirm.item)
          return handleRelistNow(relistConfirm.item)
        }}
        onCancel={() => setRelistConfirm({ open: false, item: null, action: 'relist' })}
      />

      {/* 启用返利链接确认弹窗 */}
      <ConfirmModal
        isOpen={rebateLinkConfirm.open}
        title="启用返利链接"
        message={`确定要启用「${rebateLinkConfirm.item?.item_title || rebateLinkConfirm.item?.title || rebateLinkConfirm.item?.item_id || ''}」的返利链接吗？启用后，该商品被买家下单时会自动关闭（取消）对方订单。`}
        confirmText="启用"
        cancelText="取消"
        type="warning"
        loading={Boolean(
          rebateLinkConfirm.item?.item_id && rebateTogglingItemId === rebateLinkConfirm.item.item_id,
        )}
        onConfirm={() => {
          if (!rebateLinkConfirm.item) return
          return applyRebateLink(rebateLinkConfirm.item, true)
        }}
        onCancel={() => setRebateLinkConfirm({ open: false, item: null })}
      />

      {/* 删除商品确认弹窗 */}
      <ConfirmModal
        isOpen={deleteItemConfirm.open}
        title="删除确认"
        message="确定要删除这个商品吗？删除后无法恢复。"
        confirmText="删除"
        cancelText="取消"
        type="danger"
        loading={deleting}
        onConfirm={() => deleteItemConfirm.item && handleDelete(deleteItemConfirm.item)}
        onCancel={() => setDeleteItemConfirm({ open: false, item: null })}
      />

      {/* 批量删除商品确认弹窗 */}
      <ConfirmModal
        isOpen={batchDeleteItemConfirm}
        title="批量删除确认"
        message={`确定要删除选中的 ${selectedIds.size} 个商品吗？删除后无法恢复。`}
        confirmText="删除"
        cancelText="取消"
        type="danger"
        loading={deleting}
        onConfirm={handleBatchDelete}
        onCancel={() => setBatchDeleteItemConfirm(false)}
      />

      {/* 批量下架确认弹窗 */}
      <ConfirmModal
        isOpen={batchOfflineConfirm}
        title="批量下架确认"
        message={`确定要用账号「${selectedAccount}」下架选中的 ${selectedIds.size} 个商品吗？下架后商品将从在卖中移除（可在卖家后台重新上架）。`}
        confirmText="下架"
        cancelText="取消"
        type="warning"
        loading={offlining}
        onConfirm={handleBatchOffline}
        onCancel={() => setBatchOfflineConfirm(false)}
      />

      {/* 批量删除闲鱼平台商品确认弹窗 */}
      <ConfirmModal
        isOpen={batchXianyuDeleteConfirm}
        title="删除闲鱼商品确认"
        message={`确定要用账号「${selectedAccount}」删除选中的 ${selectedXianyuItems.length} 个闲鱼平台商品吗？平台删除后无法恢复，本地商品记录和配置会保留。`}
        confirmText="删除闲鱼商品"
        cancelText="取消"
        type="danger"
        loading={deletingFromXianyu}
        onConfirm={handleBatchXianyuDelete}
        onCancel={() => {
          if (!deletingFromXianyuRef.current) {
            setBatchXianyuDeleteConfirm(false)
          }
        }}
      />


      {/* 批量删除默认回复确认弹窗 */}
      <ConfirmModal
        isOpen={batchDeleteDefaultReplyConfirm}
        title="批量删除确认"
        message={`确定要删除选中商品的默认回复配置吗？`}
        confirmText="删除"
        cancelText="取消"
        type="danger"
        loading={deleting}
        onConfirm={handleBatchDeleteDefaultReply}
        onCancel={() => setBatchDeleteDefaultReplyConfirm(false)}
      />

      {/* 删除AI提示词确认弹窗 */}
      <ConfirmModal
        isOpen={deleteAiPromptConfirm}
        title="删除确认"
        message="确定要删除该商品的AI提示词配置吗？"
        confirmText="删除"
        cancelText="取消"
        type="danger"
        loading={savingAiPrompt}
        onConfirm={handleDeleteAiPrompt}
        onCancel={() => setDeleteAiPromptConfirm(false)}
      />

      {/* 批量删除AI提示词确认弹窗 */}
      <ConfirmModal
        isOpen={batchDeleteAiPromptConfirm}
        title="批量删除确认"
        message={`确定要删除选中商品的AI提示词配置吗？`}
        confirmText="删除"
        cancelText="取消"
        type="danger"
        loading={deleting}
        onConfirm={handleBatchDeleteAiPrompt}
        onCancel={() => setBatchDeleteAiPromptConfirm(false)}
      />

      {/* 批量清空关联卡券确认弹窗 */}
      <ConfirmModal
        isOpen={batchClearCardRelationsConfirm}
        title="清空关联卡券确认"
        message={`确定要清空选中的 ${selectedIds.size} 个商品的卡券关联关系吗？此操作不会删除卡券本身，仅解除关联。`}
        confirmText="清空"
        cancelText="取消"
        type="danger"
        loading={deleting}
        onConfirm={handleBatchClearCardRelations}
        onCancel={() => setBatchClearCardRelationsConfirm(false)}
      />
    </div>
  )
}