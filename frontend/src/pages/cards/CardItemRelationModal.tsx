/**
 * 卡券关联商品弹窗
 *
 * 功能：左侧待选商品列表（服务端分页 + 查询 + 滚动加载更多 + 全选），
 * 点击即移到右侧已选列表、右侧点 × 移回；保存时写入关联表。
 * 布局与交互统一走 RelationTransferModal（与「商品关联卡券」共用同一套穿梭框）。
 *
 * 性能：左侧采用轻量服务端分页（滚动到底逐页加载），点击查询或回车后搜索；
 * 已选商品数据用 itemCache 累积，供右侧渲染，无需一次性拉取全部。
 * 选中态以 getCardItemIds 为准（含已删除商品的孤儿关联），保存时不丢失。
 */
import { useState, useEffect, useMemo, useCallback, type UIEvent } from 'react'
import { Package } from 'lucide-react'
import { getAllSelectableItemKeys, getItemsByCardId } from '@/api/items/items'
import { getCardItemIds, updateCardItems } from '@/api/cards/cards'
import { RelationTransferModal, type TransferEntry } from '@/components/common/business/RelationTransferModal'
import { useUIStore } from '@/store/uiStore'
import { getApiErrorMessage } from '@/utils/apiError'
import { useSelectableItems, selectableToLight, type LightItem } from './useSelectableItems'

interface CardItemRelationModalProps {
  /** 卡券ID */
  cardId: number
  /** 卡券名称（用于弹窗标题） */
  cardName: string
  /** 关闭回调 */
  onClose: () => void
  /** 保存成功回调 */
  onSaved: () => void
  /** 是否只读模式（仅查看，不可编辑） */
  readonly?: boolean
}

export function CardItemRelationModal({ cardId, cardName, onClose, onSaved, readonly = false }: CardItemRelationModalProps) {
  const addToast = useUIStore((s) => s.addToast)
  const [saving, setSaving] = useState(false)
  const [associatedLoading, setAssociatedLoading] = useState(true)
  const [associatedReady, setAssociatedReady] = useState(false)

  // 选中态与已选商品数据缓存（累积：已关联 + 已加载页 + 全选结果）
  const [selectedItemIds, setSelectedItemIds] = useState<Set<string>>(new Set())
  const [itemCache, setItemCache] = useState<Map<string, LightItem>>(new Map())

  // 输入条件由查询按钮或回车生效。
  const [leftSearch, setLeftSearch] = useState('')
  const [rightSearch, setRightSearch] = useState('')
  const [selectAllLoading, setSelectAllLoading] = useState(false)

  // 合并一批商品进缓存
  const mergeCache = useCallback((items: LightItem[]) => {
    if (items.length === 0) return
    setItemCache(prev => {
      const next = new Map(prev)
      for (const it of items) next.set(it.item_id, it)
      return next
    })
  }, [])

  const { items: leftItems, total: leftTotal, loading, loadingMore: leftLoadingMore,
    hasMore, appliedSearch, errorMessage, loadFirstPage, loadMore } = useSelectableItems(mergeCache)

  // 首次加载：已关联商品（右侧展示 + 初始选中态）
  useEffect(() => {
    let active = true
    setAssociatedLoading(true)
    setAssociatedReady(false)
    Promise.all([getCardItemIds(cardId), getItemsByCardId(cardId)]).then(([ids, details]) => {
      if (!active) return
      if (!ids.success || details.success === false) {
        const message = !ids.success ? ids.message : details.message
        addToast({ type: 'error', message: message || '加载已关联商品失败' })
        return
      }
      setSelectedItemIds(new Set(ids.data?.item_ids || []))
      mergeCache((details.list || []).map(selectableToLight))
      setAssociatedReady(true)
    }, error => {
      if (active) addToast({ type: 'error', message: getApiErrorMessage(error, '加载已关联商品失败') })
    }).finally(() => { if (active) setAssociatedLoading(false) })
    return () => { active = false }
  }, [cardId, addToast, mergeCache])

  const handleLeftScroll = (e: UIEvent<HTMLDivElement>) => {
    const el = e.currentTarget
    if (el.scrollHeight - el.scrollTop - el.clientHeight < 200 && hasMore) {
      loadMore()
    }
  }

  // 左侧点击 → 加入右侧
  const addItem = (itemId: string) => {
    if (selectedItemIds.has(itemId)) return
    setSelectedItemIds(prev => {
      const next = new Set(prev)
      next.add(itemId)
      return next
    })
  }

  // 右侧点 × → 移回左侧
  const removeItem = (itemId: string) => {
    setSelectedItemIds(prev => {
      const next = new Set(prev)
      next.delete(itemId)
      return next
    })
  }

  // 全选/取消全选当前筛选结果（拉取全部匹配项，避免只操作已加载的部分）
  const handleSelectAll = (select: boolean) => {
    setSelectAllLoading(true)
    return getAllSelectableItemKeys(appliedSearch).then(res => {
      if (res.success === false) {
        addToast({ type: 'error', message: res.message || '全选加载失败' })
        return
      }
      const items = (res.list || []).map(selectableToLight)
      mergeCache(items)
      const ids = items.map(i => i.item_id)
      setSelectedItemIds(prev => {
        const next = new Set(prev)
        if (select) {
          ids.forEach(id => next.add(id))
        } else {
          ids.forEach(id => next.delete(id))
        }
        return next
      })
    }, error => addToast({ type: 'error', message: getApiErrorMessage(error, '全选加载失败') }))
      .finally(() => setSelectAllLoading(false))
  }

  // 右侧已选商品列表（从缓存按选中ID取，缺失则用ID兜底展示，保证孤儿关联可见可移除）
  const selectedItems = useMemo(() => {
    const items: LightItem[] = []
    for (const id of selectedItemIds) {
      items.push(itemCache.get(id) || { item_id: id, title: id, price: null })
    }
    return items
  }, [selectedItemIds, itemCache])

  // 左侧「全选」按钮：以当前已加载项是否全部选中作为标签依据
  const allLoadedSelected = leftItems.length > 0 && leftItems.every(i => selectedItemIds.has(i.item_id))

  // 保存
  const handleSave = () => {
    setSaving(true)
    return updateCardItems(cardId, Array.from(selectedItemIds)).then(result => {
      if (!result.success) {
        addToast({ type: 'error', message: result.message || '保存失败' })
        return
      }
      addToast({ type: 'success', message: '关联商品保存成功' })
      onSaved()
      onClose()
    }, error => addToast({ type: 'error', message: getApiErrorMessage(error, '保存失败') }))
      .finally(() => setSaving(false))
  }

  const toEntry = (item: LightItem): TransferEntry => ({
    key: item.item_id,
    title: item.title,
    subtitle: `ID: ${item.item_id}${item.price ? ` | ¥${item.price}` : ''}`,
    searchText: `${item.title} ${item.item_id}`,
  })

  return (
    <RelationTransferModal
      title={readonly ? '查看关联商品' : '关联商品'}
      description={`卡券: ${cardName}`}
      icon={<Package className="w-5 h-5 text-blue-500" />}
      emptyIcon={<Package className="w-8 h-8 mb-2" />}
      leftTitle="待选商品"
      rightTitle={readonly ? '已关联商品' : '已选商品'}
      leftPlaceholder="搜索商品名称或ID..."
      rightPlaceholder="搜索已选商品..."
      leftTotal={leftTotal}
      left={{
        entries: leftItems.map(toEntry),
        search: leftSearch,
        onSearchChange: setLeftSearch,
        onScroll: handleLeftScroll,
        onLoadMore: loadMore,
        loading,
        loadingMore: leftLoadingMore,
        errorText: errorMessage || undefined,
        onRetry: loadMore,
      }}
      leftSearchSubmit={() => { void loadFirstPage(leftSearch) }}
      leftSearchReset={appliedSearch ? () => { setLeftSearch(''); void loadFirstPage('') } : undefined}
      leftSearching={selectAllLoading}
      leftEmptyText={errorMessage || '暂无商品'}
      selectAll={{
        loading: selectAllLoading,
        allSelected: allLoadedSelected,
        disabled: loading || associatedLoading || !associatedReady || leftTotal === 0,
        onToggle: () => handleSelectAll(!allLoadedSelected),
      }}
      right={{
        entries: selectedItems.map(toEntry),
        search: rightSearch,
        onSearchChange: setRightSearch,
      }}
      rightCount={selectedItemIds.size}
      rightLoading={associatedLoading}
      rightErrorText={!associatedReady && !associatedLoading ? '已关联商品加载失败，请关闭后重试' : undefined}
      rightEmptyText={readonly ? '暂无关联商品' : '请在左侧勾选商品'}
      rightNoMatchText="无匹配结果"
      selectedKeys={selectedItemIds}
      onAdd={addItem}
      onRemove={removeItem}
      readonly={readonly}
      saving={saving}
      saveDisabled={loading || selectAllLoading || !associatedReady}
      saveLabel={`保存 (${selectedItemIds.size} 个商品)`}
      onSave={handleSave}
      onClose={onClose}
    />
  )
}