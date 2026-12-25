/**
 * 商品关联卡券选择弹窗
 *
 * 功能：左侧待选卡券列表（服务端分页 + 搜索 + 滚动加载更多 + 全选），
 * 点击即移到右侧已选列表、右侧点 × 移回；保存时写入关联表。
 * 布局与交互统一走 RelationTransferModal（与「卡券关联商品」共用同一套穿梭框）。
 *
 * 性能：卡券可达上万条，左侧改为服务端真分页（滚动到底逐页加载），搜索走后端
 * （防抖）；已选卡券数据用 cardCache 累积，供右侧渲染，无需一次性拉取全部。
 */
import { useState, useEffect, useMemo, useRef, type UIEvent } from 'react'
import { Tag } from '@/components/common/display/Tag'
import { Button } from '@/components/common/form/Button'
import { CARD_TYPE_LABELS } from '@/constants/enums'
import { Loader2, Ticket, Eye } from 'lucide-react'
import {
  getCard,
  getCardsByItemId,
  getSelectableCards,
  getAllSelectableCardKeys,
  updateItemCards,
  type CardData,
  type CardRelationItem,
  type SelectableCard,
} from '@/api/cards/cards'
import { getItemsPaginated } from '@/api/items/items'
import { CardDetailModal } from '@/pages/cards/CardDetailModal'
import { RelationTransferModal, type TransferEntry } from '@/components/common/business/RelationTransferModal'
import { useUIStore } from '@/store/uiStore'

// 统一卡券项（自有卡券 + 对接记录）
interface UnifiedCardItem {
  id?: number
  name: string
  type: string
  source: 'own' | 'dock_l1' | 'dock_l2'
  dockName?: string
  dockRecordId?: number
  is_multi_spec?: boolean
  spec_name?: string
  spec_value?: string
  enabled?: boolean
  price?: string | null
  uniqueKey: string  // 'own_{cardId}' | 'dock_{dockRecordId}'
}



// 左侧每次向后端请求的行数
const REQUEST_PAGE_SIZE = 50
// 搜索防抖时长（毫秒）
const SEARCH_DEBOUNCE = 300

// SelectableCard → UnifiedCardItem
const toUnified = (sc: SelectableCard): UnifiedCardItem => ({
  id: sc.id,
  name: sc.name,
  type: sc.type,
  source: sc.source,
  dockName: sc.dock_name ?? undefined,
  dockRecordId: sc.dock_record_id ?? undefined,
  is_multi_spec: sc.is_multi_spec,
  spec_name: sc.spec_name,
  spec_value: sc.spec_value,
  enabled: sc.enabled,
  price: sc.price ?? null,
  uniqueKey: sc.unique_key,
})

// 同来源同规格分组键：与发货侧「按来源唯一匹配」口径一致
// - 多规格卡券按 spec_name + spec_value 区分（一个商品不同规格各一张是正常用法）
// - 通用卡券同来源共用一个分组，只能选一张
const cardGroupKey = (card: UnifiedCardItem): string => {
  const source = card.source || 'own'
  if (card.is_multi_spec) {
    const name = (card.spec_name || '').trim().toLowerCase()
    const value = (card.spec_value || '').trim().toLowerCase()
    return `${source}|spec|${name}|${value}`
  }
  return `${source}|general`
}

interface ItemCardRelationModalProps {
  /** 商品ID */
  itemId: string
  /** 商品名称（用于弹窗标题） */
  itemName: string
  /** 商品是否为多规格（未传时弹窗内自动查询商品信息判断） */
  itemMultiSpec?: boolean
  /** 关闭回调 */
  onClose: () => void
  /** 保存成功回调 */
  onSaved: () => void
}

export function ItemCardRelationModal({ itemId, itemName, itemMultiSpec, onClose, onSaved }: ItemCardRelationModalProps) {
  const [isMultiSpecItem, setIsMultiSpecItem] = useState<boolean>(Boolean(itemMultiSpec))
  const [itemSpecChecked, setItemSpecChecked] = useState<boolean>(itemMultiSpec !== undefined)

  // 确认商品是否多规格：优先用传入值，未传时按商品ID反查一次
  useEffect(() => {
    if (itemMultiSpec !== undefined) {
      setIsMultiSpecItem(itemMultiSpec)
      setItemSpecChecked(true)
      return
    }
    let cancelled = false
    getItemsPaginated(1, 10, undefined, { keyword: itemId })
      .then(r => {
        if (cancelled) return
        const hit = (r.data || []).find(i => i.item_id === itemId) || (r.data || [])[0]
        setIsMultiSpecItem(Boolean(hit?.is_multi_spec))
        setItemSpecChecked(true)
      })
      .catch(() => {
        if (!cancelled) setItemSpecChecked(true)
      })
    return () => { cancelled = true }
  }, [itemId, itemMultiSpec])
  const addToast = useUIStore((s) => s.addToast)
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)

  // 左侧：服务端分页列表
  const [leftItems, setLeftItems] = useState<UnifiedCardItem[]>([])
  const [leftPage, setLeftPage] = useState(1)
  const [leftTotal, setLeftTotal] = useState(0)
  const [leftLoadingMore, setLeftLoadingMore] = useState(false)
  const loadingMoreRef = useRef(false)  // 防止滚动触发并发加载

  // 选中状态与已选卡券数据缓存（累积：已关联 + 已加载页 + 全选结果）
  const [selectedKeys, setSelectedKeys] = useState<Set<string>>(new Set())
  const [cardCache, setCardCache] = useState<Map<string, UnifiedCardItem>>(new Map())

  // 搜索：leftSearch 为输入值，appliedSearch 为防抖后真正生效的查询词
  const [leftSearch, setLeftSearch] = useState('')
  const [appliedSearch, setAppliedSearch] = useState('')
  const [rightSearch, setRightSearch] = useState('')

  const [viewingCard, setViewingCard] = useState<CardData | null>(null)
  const [detailLoadingKey, setDetailLoadingKey] = useState<string | null>(null)
  const [selectAllLoading, setSelectAllLoading] = useState(false)

  // 合并一批卡券进缓存
  const mergeCache = (items: UnifiedCardItem[]) => {
    if (items.length === 0) return
    setCardCache(prev => {
      const next = new Map(prev)
      for (const it of items) next.set(it.uniqueKey, it)
      return next
    })
  }

  // 首次加载：已关联卡券（右侧展示 + 初始选中态）
  useEffect(() => {
    loadAssociated()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // 搜索输入防抖 → 生效查询词
  useEffect(() => {
    const t = setTimeout(() => setAppliedSearch(leftSearch.trim()), SEARCH_DEBOUNCE)
    return () => clearTimeout(t)
  }, [leftSearch])

  // 生效查询词或商品规格判断完成后 → 按对应口径重置并加载第一页
  useEffect(() => {
    if (!itemSpecChecked) return
    loadFirstPage(appliedSearch)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [appliedSearch, itemSpecChecked])

  // 加载商品已关联的卡券：喂给缓存并作为初始选中项
  const loadAssociated = async () => {
    try {
      const relResult = await getCardsByItemId(itemId)
      const existing: CardData[] = relResult?.data || []
      const keys = new Set<string>()
      const cacheItems: UnifiedCardItem[] = []
      for (const ec of existing) {
        if (ec.id === undefined) continue
        let key: string
        let source: UnifiedCardItem['source']
        if (ec.card_source && ec.card_source !== 'own' && ec.dock_record_id) {
          key = `dock_${ec.dock_record_id}`
          source = ec.card_source
        } else {
          key = `own_${ec.id}`
          source = 'own'
        }
        keys.add(key)
        cacheItems.push({
          id: ec.id,
          name: ec.name,
          type: ec.type,
          source,
          dockRecordId: ec.dock_record_id ?? undefined,
          is_multi_spec: ec.is_multi_spec,
          spec_name: ec.spec_name,
          spec_value: ec.spec_value,
          enabled: ec.enabled,
          price: ec.price ?? null,
          uniqueKey: key,
        })
      }
      mergeCache(cacheItems)
      setSelectedKeys(keys)
    } catch {
      addToast({ type: 'error', message: '加载已关联卡券失败' })
    }
  }

  // 加载/重置到第一页
  const loadFirstPage = async (search: string) => {
    setLoading(true)
    try {
      const res = await getSelectableCards(itemId, 1, REQUEST_PAGE_SIZE, search, itemSpecChecked && !isMultiSpecItem)
      const items = (res.list || []).map(toUnified)
      setLeftItems(items)
      setLeftPage(1)
      setLeftTotal(res.total || 0)
      mergeCache(items)
    } catch {
      addToast({ type: 'error', message: '加载卡券失败' })
    } finally {
      setLoading(false)
    }
  }

  // 滚动到底部：加载下一页并追加
  const loadMore = async () => {
    if (loadingMoreRef.current || loading) return
    if (leftItems.length >= leftTotal) return
    loadingMoreRef.current = true
    setLeftLoadingMore(true)
    try {
      const nextPage = leftPage + 1
      const res = await getSelectableCards(itemId, nextPage, REQUEST_PAGE_SIZE, appliedSearch, itemSpecChecked && !isMultiSpecItem)
      const items = (res.list || []).map(toUnified)
      setLeftItems(prev => [...prev, ...items])
      setLeftPage(nextPage)
      setLeftTotal(res.total || 0)
      mergeCache(items)
    } catch {
      addToast({ type: 'error', message: '加载更多失败' })
    } finally {
      loadingMoreRef.current = false
      setLeftLoadingMore(false)
    }
  }

  const handleLeftScroll = (e: UIEvent<HTMLDivElement>) => {
    const el = e.currentTarget
    if (el.scrollHeight - el.scrollTop - el.clientHeight < 200) {
      loadMore()
    }
  }

  // 找到已选列表里与待选卡券冲突的卡券（同来源同规格多张会让自动发货整组跳过）
  const findGroupConflict = (key: string): UnifiedCardItem | undefined => {
    const card = cardCache.get(key)
    if (!card) return undefined
    const groupKey = cardGroupKey(card)
    for (const otherKey of selectedKeys) {
      if (otherKey === key) continue
      const other = cardCache.get(otherKey)
      // 同一张卡券的多条对接记录视为同一张卡（发货侧按 card_id 去重），不算冲突
      if (other && other.id === card.id) continue
      if (other && cardGroupKey(other) === groupKey) return other
    }
    return undefined
  }

  // 左侧点击 → 加入右侧（先判断商品是否多规格，再做同来源同规格唯一校验）
  const addCard = (key: string) => {
    if (selectedKeys.has(key)) return
    const target = cardCache.get(key)
    if (itemSpecChecked && !isMultiSpecItem && target?.is_multi_spec) {
      addToast({
        type: 'warning',
        message: `当前商品是单规格商品，不能绑定多规格卡券「${target.name}」：单规格订单不带规格信息，多规格卡无法匹配发货`,
      })
      return
    }
    const conflict = findGroupConflict(key)
    if (conflict) {
      addToast({
        type: 'warning',
        message: `与已选的「${conflict.name}」同来源且规格相同，同一来源同一规格只能配置一张卡券，请先移除它`,
      })
      return
    }
    setSelectedKeys(prev => {
      const next = new Set(prev)
      next.add(key)
      return next
    })
  }

  // 右侧点 × → 移回左侧
  const removeCard = (key: string) => {
    setSelectedKeys(prev => {
      const next = new Set(prev)
      next.delete(key)
      return next
    })
  }

  // 全选/取消全选当前筛选结果（拉取全部匹配项，避免只操作已加载的部分）
  const handleSelectAll = async (select: boolean) => {
    setSelectAllLoading(true)
    try {
      const res = await getAllSelectableCardKeys(appliedSearch, itemSpecChecked && !isMultiSpecItem)
      const items = (res.list || []).map(toUnified)
      mergeCache(items)
      const keys = items.map(i => i.uniqueKey)
      if (!select) {
        setSelectedKeys(prev => {
          const next = new Set(prev)
          keys.forEach(k => next.delete(k))
          return next
        })
        return
      }
      // 选中：按「同来源同规格唯一」过滤，分组已被占用的跳过（发货侧只认唯一匹配）
      const lookup = new Map(cardCache)
      for (const it of items) lookup.set(it.uniqueKey, it)
      const occupied = new Map<string, string>()
      const pickedCardIds = new Set<number>()
      for (const k of selectedKeys) {
        const c = lookup.get(k)
        if (!c) continue
        occupied.set(cardGroupKey(c), c.name)
        if (c.id !== undefined) pickedCardIds.add(c.id)
      }
      const next = new Set(selectedKeys)
      let skipped = 0
      let skippedSingleSpec = 0
      for (const k of keys) {
        const c = lookup.get(k)
        if (!c || next.has(k)) continue
        if (itemSpecChecked && !isMultiSpecItem && c.is_multi_spec) {
          skippedSingleSpec++
          continue
        }
        // 同一张卡券的多条对接记录只加一条（发货侧按 card_id 去重）
        if (c.id !== undefined && pickedCardIds.has(c.id)) continue
        const groupKey = cardGroupKey(c)
        if (occupied.has(groupKey)) {
          skipped++
          continue
        }
        occupied.set(groupKey, c.name)
        if (c.id !== undefined) pickedCardIds.add(c.id)
        next.add(k)
      }
      setSelectedKeys(next)
      const msgs: string[] = []
      if (skipped > 0) {
        msgs.push(`已跳过 ${skipped} 张与已选卡券同来源同规格的卡券`)
      }
      if (skippedSingleSpec > 0) {
        msgs.push(`已跳过 ${skippedSingleSpec} 张多规格卡券（当前为单规格商品）`)
      }
      if (msgs.length) {
        addToast({ type: 'warning', message: msgs.join('；') })
      }
    } catch {
      addToast({ type: 'error', message: '全选加载失败' })
    } finally {
      setSelectAllLoading(false)
    }
  }

  // 按需拉取卡券完整详情后再打开详情弹窗
  const openCardDetail = async (card: UnifiedCardItem) => {
    if (card.id === undefined) return
    setDetailLoadingKey(card.uniqueKey)
    try {
      const full = await getCard(card.id)
      setViewingCard(full)
    } catch {
      addToast({ type: 'error', message: '加载卡券详情失败' })
    } finally {
      setDetailLoadingKey(null)
    }
  }

  // 右侧已选卡券列表（从缓存按选中键取，过滤由穿梭框组件按搜索词完成）
  const selectedCards = useMemo(() => {
    const cards: UnifiedCardItem[] = []
    for (const key of selectedKeys) {
      const c = cardCache.get(key)
      if (c) cards.push(c)
    }
    return cards
  }, [selectedKeys, cardCache])

  // 左侧「全选」按钮：已加载项都被选中（或所属分组已有一张被选中）即视为全选完成
  const occupiedGroups = useMemo(() => {
    const set = new Set<string>()
    for (const key of selectedKeys) {
      const card = cardCache.get(key)
      if (card) set.add(cardGroupKey(card))
    }
    return set
  }, [selectedKeys, cardCache])

  const allLoadedSelected = leftItems.length > 0 && leftItems.every(c =>
    selectedKeys.has(c.uniqueKey) || occupiedGroups.has(cardGroupKey(c))
  )

  // 保存
  const handleSave = async () => {
    if (itemSpecChecked && !isMultiSpecItem) {
      const incompatible = selectedCards.filter(c => c.is_multi_spec)
      if (incompatible.length > 0) {
        addToast({
          type: 'error',
          message: `当前商品是单规格商品，不能绑定多规格卡券（如「${incompatible[0].name}」），请先在右侧移除后再保存`,
        })
        return
      }
    }
    setSaving(true)
    try {
      const cardItems: CardRelationItem[] = []
      for (const key of selectedKeys) {
        const card = cardCache.get(key)
        if (card && card.id !== undefined) {
          cardItems.push({
            card_id: card.id,
            source: card.source,
            dock_record_id: card.dockRecordId ?? null,
          })
        }
      }
      const result = await updateItemCards(itemId, cardItems)
      if (result.success) {
        addToast({ type: 'success', message: result.message || '关联卡券保存成功' })
        onSaved()
        onClose()
      } else {
        addToast({ type: 'error', message: result.message || '保存失败' })
      }
    } catch {
      addToast({ type: 'error', message: '保存失败' })
    } finally {
      setSaving(false)
    }
  }

  // 卡券来源标签
  const sourceBadge = (source: UnifiedCardItem['source']) => {
    if (source === 'own') {
      return <Tag color="green" className="mr-1">自有</Tag>
    }
    if (source === 'dock_l1') {
      return <Tag color="blue" className="mr-1">一级对接</Tag>
    }
    return <Tag color="purple" className="mr-1">二级对接</Tag>
  }

  // 卡券副标题（来源标签 + 类型/对接名 + 规格 + 禁用）
  const cardSubtitle = (card: UnifiedCardItem, showDisabled: boolean) => (
    <>
      {sourceBadge(card.source)}
      {card.source === 'own' && (CARD_TYPE_LABELS[card.type] || card.type)}
      {card.source !== 'own' && card.dockName && card.dockName}
      {card.is_multi_spec && ` | ${card.spec_name}: ${card.spec_value}`}
      {showDisabled && !card.enabled && ' | 已禁用'}
    </>
  )

  // 查看详情按钮（自有卡券才有）
  const detailButton = (card: UnifiedCardItem) => {
    if (card.source !== 'own') return undefined
    return (
      <Button type="ghost"
        onClick={(e) => { e.stopPropagation(); openCardDetail(card) }}
        disabled={detailLoadingKey === card.uniqueKey}
        className="!p-1 hover:bg-blue-100 dark:hover:bg-blue-900/30 rounded transition-colors flex-shrink-0 disabled:opacity-50"
        title="查看详情"
          >
        {detailLoadingKey === card.uniqueKey ? (
          <Loader2 className="w-4 h-4 text-blue-500 animate-spin" />
        ) : (
          <Eye className="w-4 h-4 text-blue-500" />
        )}
      </Button>
    )
  }

  const toEntry = (card: UnifiedCardItem, showDisabled: boolean): TransferEntry => ({
    key: card.uniqueKey,
    title: card.name,
    subtitle: cardSubtitle(card, showDisabled),
    trailing: detailButton(card),
    searchText: `${card.name} ${card.type} ${card.dockName || ''}`,
  })

  return (
    <>
      <RelationTransferModal
        title="关联卡券"
        description={`商品: ${itemName}`}
        icon={<Ticket className="w-5 h-5 text-blue-500" />}
        emptyIcon={<Ticket className="w-8 h-8 mb-2" />}
        leftTitle="待选卡券"
        rightTitle="已选卡券"
        leftPlaceholder="搜索卡券名称、类型或对接名..."
        rightPlaceholder="搜索已选卡券..."
        leftTotal={leftTotal}
        left={{
          entries: leftItems.map(c => toEntry(c, true)),
          search: leftSearch,
          onSearchChange: setLeftSearch,
          onScroll: handleLeftScroll,
          onLoadMore: loadMore,
          loading,
          loadingMore: leftLoadingMore,
        }}
        leftEmptyText="暂无卡券"
        selectAll={{
          loading: selectAllLoading,
          allSelected: allLoadedSelected,
          disabled: leftTotal === 0,
          onToggle: () => handleSelectAll(!allLoadedSelected),
        }}
        right={{
          entries: selectedCards.map(c => toEntry(c, false)),
          search: rightSearch,
          onSearchChange: setRightSearch,
        }}
        rightCount={selectedKeys.size}
        rightEmptyText="请在左侧勾选卡券"
        rightNoMatchText="无匹配结果"
        selectedKeys={selectedKeys}
        onAdd={addCard}
        onRemove={removeCard}
        saving={saving}
        saveDisabled={loading}
        saveLabel={`保存 (${selectedKeys.size} 个卡券)`}
        onSave={handleSave}
        onClose={onClose}
      />

      {/* 卡券详情弹窗 */}
      {viewingCard && (
        <CardDetailModal
          card={viewingCard}
          onClose={() => setViewingCard(null)}
          zIndex={70}
        />
      )}
    </>
  )
}