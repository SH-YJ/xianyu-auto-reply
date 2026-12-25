/**
 * 卡券管理页面
 * 
 * 功能：
 * 1. 展示所有卡券列表（分页）
 * 2. 支持启用/禁用卡券
 * 3. 支持删除卡券（单个和批量）
 * 4. 支持搜索过滤
 * 5. 界面风格与商品管理页面保持一致
 */
import { useState, useEffect } from 'react'
import { Tag } from '@/components/common/display/Tag'
import { Button } from '@/components/common/form/Button'
import { Input } from '@/components/common/form/Input'
import { Form } from '@/components/common/form/Form'
import { CARD_TYPE_BADGE, CARD_TYPE_LABELS } from '@/constants/enums'
import {
  Ticket, RefreshCw, Trash2, Search, Power, PowerOff, Image,
  Edit2, Copy, Eye, Plus, Link
} from 'lucide-react'
import { getCards, updateCard, deleteCard, batchDeleteCards, type CardData, type CardPaginatedResult } from '@/api/cards/cards'
import { useUIStore } from '@/store/uiStore'
import { useAuthStore } from '@/store/authStore'
import { PageLoading } from '@/components/common/feedback/Loading'
import { DataTable, type DataTableColumn } from '@/components/common/display/DataTable'
import { Modal } from '@/components/common/feedback/Modal'
import { ConfirmModal } from '@/components/common/feedback/ConfirmModal'
import { Select } from '@/components/common/form/Select'
import { CardDetailModal } from './CardDetailModal'
import { CardFormModal, cardToFormData, cardToCopyFormData, emptyCardFormData } from './CardFormModal'
import { CardItemRelationModal } from './CardItemRelationModal'





export function Cards() {
  const addToast = useUIStore((s) => s.addToast)
  const isAuthenticated = useAuthStore((s) => s.isAuthenticated)
  const token = useAuthStore((s) => s.token)
  const _hasHydrated = useAuthStore((s) => s._hasHydrated)
  const [loading, setLoading] = useState(true)
  const [cards, setCards] = useState<CardData[]>([])
  const [total, setTotal] = useState(0)
  // 已应用的查询条件（仅在点「查询」或回车时更新，用于实际发起请求）
  const [searchText, setSearchText] = useState('')
  const [typeFilter, setTypeFilter] = useState<string>('')
  // 草稿状态：承接输入框/下拉的即时输入，不触发查询
  const [searchDraft, setSearchDraft] = useState('')
  const [typeDraft, setTypeDraft] = useState<string>('')
  const [selectedIds, setSelectedIds] = useState<Set<number>>(new Set())
  const [deleteConfirm, setDeleteConfirm] = useState<{ open: boolean; card: CardData | null }>({ open: false, card: null })
  const [batchDeleteConfirm, setBatchDeleteConfirm] = useState(false)
  const [isImagePreviewOpen, setIsImagePreviewOpen] = useState(false)
  const [previewImageUrl, setPreviewImageUrl] = useState('')
  // 查看明细弹窗
  const [detailCard, setDetailCard] = useState<CardData | null>(null)
  // 编辑/复制弹窗
  const [showFormModal, setShowFormModal] = useState(false)
  const [editingCardId, setEditingCardId] = useState<number | null>(null)
  const [formInitialData, setFormInitialData] = useState(emptyCardFormData)

  // 关联商品弹窗
  const [relationCard, setRelationCard] = useState<CardData | null>(null)
  const [relationReadonly, setRelationReadonly] = useState(false)

  // 分页状态
  const [page, setPage] = useState(1)
  const [pageSize, setPageSize] = useState(20)

  // 加载卡券列表（后端分页）
  const loadCards = async (p?: number, ps?: number, s?: string, t?: string) => {
    if (!_hasHydrated || !isAuthenticated || !token) return
    const currentPage = p ?? page
    const currentPageSize = ps ?? pageSize
    const currentSearch = s ?? searchText
    const currentType = t ?? typeFilter
    try {
      setLoading(true)
      const result: CardPaginatedResult = await getCards({
        page: currentPage,
        page_size: currentPageSize,
        search: currentSearch || undefined,
        type: currentType || undefined,
      })
      setCards(result.list || [])
      setTotal(result.total || 0)
    } catch {
      addToast({ type: 'error', message: '加载卡券列表失败' })
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    loadCards()
  }, [_hasHydrated, isAuthenticated, token])

  // 点击「查询」或搜索框回车：将草稿值应用为查询条件并从第 1 页加载
  const handleSearch = () => {
    setSearchText(searchDraft)
    setTypeFilter(typeDraft)
    setPage(1)
    loadCards(1, pageSize, searchDraft, typeDraft)
  }

  // 重置筛选：清空草稿与已应用条件，并从第 1 页重新加载
  const handleResetFilter = () => {
    setSearchDraft('')
    setTypeDraft('')
    setSearchText('')
    setTypeFilter('')
    setPage(1)
    loadCards(1, pageSize, '', '')
  }

  // 当前页数据即后端返回的列表
  const pagedCards = cards

  // 切换启用/禁用
  const handleToggleEnabled = async (card: CardData) => {
    if (!card.id) return
    try {
      const res = await updateCard(String(card.id), { enabled: !card.enabled })
      // 后端失败返回 HTTP 200 + {success:false}，不抛异常
      if (res.success === false) {
        addToast({ type: 'error', message: res.message || '操作失败' })
        return
      }
      addToast({ type: 'success', message: `卡券已${card.enabled ? '禁用' : '启用'}` })
      loadCards()
    } catch {
      addToast({ type: 'error', message: '操作失败' })
    }
  }

  // 删除卡券
  const handleDelete = async () => {
    if (!deleteConfirm.card?.id) return
    try {
      const res = await deleteCard(String(deleteConfirm.card.id))
      if (res.success === false) {
        addToast({ type: 'error', message: res.message || '删除失败' })
        return
      }
      addToast({ type: 'success', message: '卡券已删除' })
      setDeleteConfirm({ open: false, card: null })
      loadCards()
    } catch {
      addToast({ type: 'error', message: '删除失败' })
    }
  }

  // 批量删除
  const handleBatchDelete = async () => {
    try {
      const res = await batchDeleteCards(Array.from(selectedIds))
      if (res.success === false) {
        addToast({ type: 'error', message: res.message || '批量删除失败' })
        return
      }
      addToast({ type: 'success', message: `成功删除 ${selectedIds.size} 张卡券` })
      setSelectedIds(new Set())
      setBatchDeleteConfirm(false)
      loadCards()
    } catch {
      addToast({ type: 'error', message: '批量删除失败' })
    }
  }

  // 打开新建弹窗
  const openCreateModal = () => {
    setEditingCardId(null)
    setFormInitialData(emptyCardFormData)
    setShowFormModal(true)
  }

  // 打开编辑弹窗
  const openEditModal = (card: CardData) => {
    setEditingCardId(card.id ?? null)
    setFormInitialData(cardToFormData(card))
    setShowFormModal(true)
  }

  // 打开复制弹窗
  const openCopyModal = (card: CardData) => {
    setEditingCardId(null)
    setFormInitialData(cardToCopyFormData(card))
    setShowFormModal(true)
    addToast({ type: 'info', message: '已复制卡券配置，请填写新的卡券名称' })
  }

  // 关闭编辑/复制弹窗
  const closeFormModal = () => {
    setShowFormModal(false)
    setEditingCardId(null)
    setFormInitialData(emptyCardFormData)
  }

  if (loading && cards.length === 0) {
    return <PageLoading />
  }

  const columns: DataTableColumn<CardData>[] = [
    {
      key: 'id',
      title: 'ID',
      headerClassName: 'whitespace-nowrap w-16',
      className: 'text-xs text-gray-500 align-top',
      render: (card) => card.id,
    },
    {
      key: 'name',
      title: '名称',
      headerClassName: 'whitespace-nowrap min-w-[250px]',
      className: 'align-top min-w-[200px] max-w-[280px]',
      // 名称列：主名称 + 可选的规格/备注副标题
      render: (card) => (
        <div className="flex flex-col gap-0.5">
          <span className="font-medium text-slate-900 dark:text-slate-100 break-words" title={card.name}>
            {card.name}
          </span>
          {card.is_multi_spec && (card.spec_name || card.spec_value) && (
            <span className="text-[11px] text-blue-600 dark:text-blue-400">
              规格：{card.spec_name} = {card.spec_value}
            </span>
          )}
          {card.description && (
            <span
              className="text-[11px] text-slate-500 dark:text-slate-400 truncate max-w-[260px]"
              title={card.description}
            >
              备注：{card.description}
            </span>
          )}
        </div>
      ),
    },
    {
      key: 'type',
      title: '类型',
      headerClassName: 'whitespace-nowrap',
      className: 'align-top',
      // 类型徽章
      render: (card) => (
        <Tag color={CARD_TYPE_BADGE[card.type]?.className || 'badge-gray'}>
          {CARD_TYPE_LABELS[card.type] || card.type}
        </Tag>
      ),
    },
    {
      key: 'content',
      title: '内容预览',
      headerClassName: 'whitespace-nowrap min-w-[300px]',
      className: 'max-w-[220px] align-top',
      render: (card) => (
        card.type === 'image' ? (
          card.image_url ? (
            <Button type="ghost"
              onClick={() => {
                setPreviewImageUrl(card.image_url || '')
                setIsImagePreviewOpen(true)
              }}
              className="px-2 py-1 text-xs font-medium bg-purple-100 text-purple-700 hover:bg-purple-200 dark:bg-purple-900/30 dark:text-purple-400 rounded transition-colors inline-flex items-center gap-1"
            >
              <Image className="w-3 h-3" />
              查看原图
            </Button>
          ) : (
            <span className="text-gray-400 text-sm">暂无图片</span>
          )
        ) : card.type === 'group_buy' ? (
          <span className="text-xs text-slate-700 dark:text-slate-300">
            {typeof card.group_buy_available === 'number' ? (
              <span className={card.group_buy_available > 0 ? 'font-medium text-emerald-600 dark:text-emerald-400' : 'font-medium text-red-500'}>
                可用 {card.group_buy_available} 张
              </span>
            ) : '-'}
          </span>
        ) : (
          <code className="text-xs bg-gray-100 dark:bg-gray-800 px-2 py-1 rounded truncate block max-w-[220px]">
            {card.type === 'text' && (card.text_content || '-')}
            {card.type === 'data' && (card.data_content ? `剩余 ${card.data_content.split('\n').filter((line: string) => line.trim()).length} 条` : '-')}
            {card.type === 'api' && (card.api_config?.url || '-')}
            {!['text', 'data', 'api', 'image'].includes(card.type) && '-'}
          </code>
        )
      ),
    },
    {
      key: 'delivery',
      title: '发货设置',
      headerClassName: 'whitespace-nowrap',
      className: 'align-top text-xs',
      // 发货设置：发货次数 + 延时
      render: (card) => (
        <div className="flex flex-col gap-0.5">
          <span className="text-slate-700 dark:text-slate-300">
            已发货 <span className="font-medium">{card.delivery_count || 0}</span> 次
          </span>
          <span className="text-slate-500 dark:text-slate-400">
            延时 {card.delay_seconds || 0} 秒
          </span>
        </div>
      ),
    },
    {
      key: 'dock',
      title: '对接信息',
      headerClassName: 'whitespace-nowrap',
      className: 'align-top text-xs',
      // 对接信息：可对接时展示价格；不可对接则灰色显示
      render: (card) => (
        card.is_dockable ? (
          <div className="flex flex-col gap-0.5">
            <span className="text-slate-700 dark:text-slate-300">
              对接价：
              {card.price ? (
                <span className="text-amber-600 dark:text-amber-400 font-medium">¥{card.price}</span>
              ) : (
                <span className="text-gray-400">-</span>
              )}
            </span>
            <span className="text-slate-500 dark:text-slate-400">
              最低价：
              {card.min_price ? (
                <span className="text-orange-600 dark:text-orange-400 font-medium">¥{card.min_price}</span>
              ) : (
                <span className="text-gray-400">-</span>
              )}
            </span>
            {card.fee_payer === 'distributor' ? (
              <span className="text-blue-600 dark:text-blue-400">手续费：分销主支付</span>
            ) : card.fee_payer === 'dealer' ? (
              <span className="text-green-600 dark:text-green-400">手续费：分销商支付</span>
            ) : null}
          </div>
        ) : (
          <Tag color="slate" >不对接</Tag>
        )
      ),
    },
    {
      key: 'enabled',
      title: '状态',
      headerClassName: 'whitespace-nowrap',
      className: 'align-top',
      render: (card) => (
        card.enabled ? (
          <Tag color="green" >启用</Tag>
        ) : (
          <Tag color="slate" >禁用</Tag>
        )
      ),
    },
    {
      key: 'time',
      title: '时间',
      headerClassName: 'whitespace-nowrap',
      className: 'align-top text-gray-500 text-[11px] whitespace-nowrap',
      // 时间：创建 + 更新（副标题）
      render: (card) => (
        <div className="flex flex-col gap-0.5">
          <span title="创建时间">
            创建：{card.created_at ? new Date(card.created_at).toLocaleString('zh-CN') : '-'}
          </span>
          <span className="text-gray-400" title="更新时间">
            更新：{card.updated_at ? new Date(card.updated_at).toLocaleString('zh-CN') : '-'}
          </span>
        </div>
      ),
    },
    {
      key: 'actions',
      title: '操作',
      fixed: 'right',
      headerClassName: 'whitespace-nowrap',
      render: (card) => (
        <div className="flex gap-1">
          <Button type="ghost"
            onClick={() => setDetailCard(card)}
            className="table-action-btn hover:!bg-blue-50"
            title="查看明细"
          >
            <Eye className="w-4 h-4 text-blue-500" />
          </Button>
          <Button type="ghost"
            onClick={() => openEditModal(card)}
            className="table-action-btn hover:!bg-blue-50"
            title="编辑"
          >
            <Edit2 className="w-4 h-4 text-blue-500" />
          </Button>
          <Button type="ghost"
            onClick={() => openCopyModal(card)}
            className="table-action-btn hover:!bg-cyan-50"
            title="复制"
          >
            <Copy className="w-4 h-4 text-cyan-500" />
          </Button>
          <Button type="ghost"
            onClick={() => { setRelationReadonly(false); setRelationCard(card) }}
            className="table-action-btn hover:!bg-green-50 disabled:opacity-40 disabled:cursor-not-allowed"
            title="管理关联商品（适用发货商品）"
          >
            <Link className="w-4 h-4 text-green-500" />
          </Button>
          <Button type="ghost"
            onClick={() => handleToggleEnabled(card)}
            className="table-action-btn hover:!bg-blue-50"
            title={card.enabled ? '禁用' : '启用'}
          >
            {card.enabled ? (
              <Power className="w-4 h-4 text-green-500" />
            ) : (
              <PowerOff className="w-4 h-4 text-gray-400" />
            )}
          </Button>
          <Button type="ghost"
            onClick={() => setDeleteConfirm({ open: true, card })}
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
    // 页面整体锁定在可视区域内，列表卡片自适应收缩，避免整页上下滚动
    <div className="flex h-[calc(100vh-144px)] min-h-0 flex-col gap-4">
      {/* 页头（与商品管理一致） */}
      <div className="page-header flex-between flex-wrap gap-4 flex-shrink-0">
        <div>
          <h1 className="page-title">卡券管理</h1>
          <p className="page-description">管理所有卡券信息</p>
        </div>
        <div className="flex flex-wrap gap-2">
          {selectedIds.size > 0 && (
            <Button type="danger" onClick={() => setBatchDeleteConfirm(true)}>
              <Trash2 className="w-4 h-4" />
              删除选中 ({selectedIds.size})
            </Button>
          )}
          {selectedIds.size === 1 && (
            <Button type="default" className="disabled:opacity-50 disabled:cursor-not-allowed"
              onClick={() => {
                const card = cards.find(c => selectedIds.has(c.id!))
                if (card) { setRelationReadonly(false); setRelationCard(card) }
              }}
            >
              <Link className="w-4 h-4" />
              关联商品
            </Button>
          )}
          <Button type="primary" onClick={openCreateModal}>
            <Plus className="w-4 h-4" />
            新建卡券
          </Button>
          <Button type="default" onClick={() => loadCards()}>
            <RefreshCw className="w-4 h-4" />
            刷新
          </Button>
        </div>
      </div>

      {/* 筛选区域（与商品管理一致） */}
      <div className="vben-card flex-shrink-0">
        <div className="vben-card-body">
                    <Form layout="vertical" className="items-end flex-wrap flex gap-4">
                        <Form.Item
              label="搜索卡券"
            >
              <div className="relative">
                <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-gray-400" />
                <Input
                  type="text"
                  value={searchDraft}
                  onChange={e => setSearchDraft(e.target.value)}
                  onKeyDown={e => { if (e.key === 'Enter') handleSearch() }}
                  placeholder="搜索卡券名称或描述..."
                  className="pl-9"
                />
              </div>
            </Form.Item>
                        <Form.Item
              label="卡券类型" className="w-[176px] shrink-0">
              <Select
                value={typeDraft}
                onChange={setTypeDraft}
                className="w-44"
                options={[
                  { value: 'text', label: '文本卡券' },
                  { value: 'api', label: 'API卡券' },
                  { value: 'data', label: '批量数据' },
                  { value: 'image', label: '图片卡券' },
                  { value: 'group_buy', label: '团购券码' },
                ]}
                placeholder="全部"
              />
            </Form.Item>
            <div className="flex items-end gap-2 ml-auto">
              <Button type="primary" onClick={handleSearch}>
                <Search className="w-4 h-4" />
                查询
              </Button>
              {(searchDraft || typeDraft) && (
                <Button type="default" className="text-red-500" onClick={handleResetFilter}>
                  重置筛选
                </Button>
              )}
            </div>
                    </Form>
        </div>
      </div>

      {/* 卡券列表（与商品管理表格一致） */}
      <div className="vben-card flex min-h-0 flex-1 flex-col">
        <div className="vben-card-header flex-shrink-0">
          <h2 className="vben-card-title">
            <Ticket className="w-4 h-4" />
            卡券列表
          </h2>
          <Tag color="blue" >{total} 张卡券</Tag>
        </div>
        <DataTable
          columns={columns}
          dataSource={pagedCards}
          rowKey={(card) => card.id ?? ''}
          loading={loading}
          scrollX={1080}
          empty={{
            icon: Ticket,
            text: searchText || typeFilter ? '没有匹配的卡券' : '暂无卡券数据',
          }}
          rowSelection={{
            selectedKeys: Array.from(selectedIds),
            onChange: (keys) => setSelectedIds(new Set(keys as number[])),
          }}
          rowClassName={(card) => (card.id && selectedIds.has(card.id) ? 'bg-blue-50' : '')}
          pagination={{
            page,
            pageSize,
            total,
            onPageChange: (nextPage) => {
              setPage(nextPage)
              loadCards(nextPage)
            },
            onPageSizeChange: (nextPageSize) => {
              setPageSize(nextPageSize)
              setPage(1)
              loadCards(1, nextPageSize)
            },
          }}
        />
      </div>

      {/* 关联商品弹窗 */}
      {relationCard && (
        <CardItemRelationModal
          cardId={relationCard.id!}
          cardName={relationCard.name}
          onClose={() => { setRelationCard(null); setRelationReadonly(false) }}
          onSaved={loadCards}
          readonly={relationReadonly}
        />
      )}

      {/* 查看明细弹窗 */}
      {detailCard && (
        <CardDetailModal card={detailCard} onClose={() => setDetailCard(null)} />
      )}

      {/* 编辑/复制弹窗 */}
      {showFormModal && (
        <CardFormModal
          cardId={editingCardId}
          initialData={formInitialData}
          onClose={closeFormModal}
          onSaved={loadCards}
        />
      )}

      {/* 图片预览弹窗 */}
      {isImagePreviewOpen && (
        <Modal
          open
          title="图片预览"
          onCancel={() => setIsImagePreviewOpen(false)}
          className="max-w-2xl"
          bodyClassName="flex items-center justify-center"
          footer={null}
        >
          <img src={previewImageUrl} alt="卡券图片" className="max-w-full max-h-[60vh] object-contain rounded" />
        </Modal>
      )}

      {/* 删除确认弹窗 */}
      <ConfirmModal
        isOpen={deleteConfirm.open}
        title="删除卡券"
        message={`确定要删除卡券"${deleteConfirm.card?.name}"吗？此操作不可恢复。`}
        onConfirm={handleDelete}
        onCancel={() => setDeleteConfirm({ open: false, card: null })}
      />
      <ConfirmModal
        isOpen={batchDeleteConfirm}
        title="批量删除卡券"
        message={`确定要删除选中的 ${selectedIds.size} 张卡券吗？此操作不可恢复。`}
        onConfirm={handleBatchDelete}
        onCancel={() => setBatchDeleteConfirm(false)}
      />
    </div>
  )
}
