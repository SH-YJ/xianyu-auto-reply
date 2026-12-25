/**
 * 货源广场页面
 * 
 * 功能：展示所有可对接的卡券列表，支持搜索和类型过滤
 * 包含两个Tab：卡券货源（一级分销）和分销商货源（二级分销）
 */
import { useState, useEffect, useCallback, useRef } from 'react'
import { Tag } from '@/components/common/display/Tag'
import { Button } from '@/components/common/form/Button'
import { Input } from '@/components/common/form/Input'
import { CARD_TYPE_LABELS, CARD_TYPE_STYLES } from '@/constants/enums'
import { Search, RefreshCw, PackageSearch, Link, Unlink } from 'lucide-react'
import { getSupplyCards, deleteDockRecord } from '@/api/cards/distribution'
import type { SupplyCard } from '@/api/cards/distribution'
import { useUIStore } from '@/store/uiStore'
import { useAuthStore } from '@/store/authStore'
import { DataTable, type DataTableColumn } from '@/components/common/display/DataTable'
import { Select } from '@/components/common/form/Select'
import { DockModal } from './DockModal'
import { SubSupplyTab } from './SubSupplyTab'
import type { SubSupplyTabRef } from './SubSupplyTab'





export function SupplyManagement() {
  const addToast = useUIStore((s) => s.addToast)
  const user = useAuthStore((s) => s.user)
  const [activeTab, setActiveTab] = useState<'card' | 'sub'>('card')
  const [loading, setLoading] = useState(true)
  const [cards, setCards] = useState<SupplyCard[]>([])
  const [total, setTotal] = useState(0)
  const [page, setPage] = useState(1)
  const [pageSize, setPageSize] = useState(20)
  const [totalPages, setTotalPages] = useState(0)
  const [searchText, setSearchText] = useState('')
  const [typeFilter, setTypeFilter] = useState('')
  const [dockModalOpen, setDockModalOpen] = useState(false)
  const [selectedCard, setSelectedCard] = useState<SupplyCard | null>(null)
  const subSupplyRef = useRef<SubSupplyTabRef>(null)

  // 取消对接
  const handleCancelDock = async (card: SupplyCard) => {
    if (!card.dock_record_id) return
    try {
      const result = await deleteDockRecord(card.dock_record_id)
      if (result.success) {
        addToast({ type: 'success', message: '已取消对接' })
        loadData(page, pageSize)
      } else {
        addToast({ type: 'error', message: result.message || '取消对接失败' })
      }
    } catch {
      addToast({ type: 'error', message: '取消对接失败' })
    }
  }

  // 加载数据
  // search / type 显式传参，避免「重置」时闭包读取到旧的 state 值
  const loadData = useCallback(async (
    p: number = page,
    ps: number = pageSize,
    search: string = searchText,
    type: string = typeFilter,
  ) => {
    setLoading(true)
    try {
      const result = await getSupplyCards(p, ps, search, type)
      setCards(result.list)
      setTotal(result.total)
      setPage(result.page)
      setPageSize(result.page_size)
      setTotalPages(result.total_pages)
    } catch {
      addToast({ type: 'error', message: '加载货源列表失败' })
    } finally {
      setLoading(false)
    }
  }, [searchText, typeFilter, page, pageSize, addToast])

  // 首次挂载初始加载
  useEffect(() => {
    loadData(1, pageSize)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // 点击「查询」或搜索框回车：使用当前草稿的 searchText + typeFilter 回到第 1 页
  const handleSearch = () => {
    loadData(1, pageSize, searchText, typeFilter)
  }

  // 点击「重置」：清空筛选并立即以空值重载（显式传空，规避旧 state）
  const handleReset = () => {
    setSearchText('')
    setTypeFilter('')
    loadData(1, pageSize, '', '')
  }

  const handlePageChange = (newPage: number) => {
    if (newPage < 1 || newPage > totalPages) return
    loadData(newPage, pageSize)
  }

  const handlePageSizeChange = (newSize: number) => {
    setPageSize(newSize)
    loadData(1, newSize)
  }

  const columns: DataTableColumn<SupplyCard>[] = [
    {
      key: 'id',
      title: 'ID',
      headerClassName: 'whitespace-nowrap',
      className: 'text-sm text-gray-500',
      render: (card) => card.id,
    },
    {
      key: 'name',
      title: '名称',
      headerClassName: 'whitespace-nowrap',
      className: 'font-medium text-gray-900 dark:text-white',
      render: (card) => card.name,
    },
    {
      key: 'type',
      title: '类型',
      headerClassName: 'whitespace-nowrap',
      render: (card) => (
        <span className={`inline-block px-2 py-0.5 rounded text-xs font-medium ${CARD_TYPE_STYLES[card.type]?.className || ''}`}>
          {CARD_TYPE_LABELS[card.type] || card.type}
        </span>
      ),
    },
    {
      key: 'price',
      title: '对接价格',
      headerClassName: 'whitespace-nowrap',
      className: 'text-sm',
      render: (card) => (
        card.price ? (
          <span className="text-amber-600 dark:text-amber-400 font-medium">¥{card.price}</span>
        ) : (
          <span className="text-gray-400">-</span>
        )
      ),
    },
    {
      key: 'min_price',
      title: '最低售价',
      headerClassName: 'whitespace-nowrap',
      className: 'text-sm',
      render: (card) => (
        card.min_price ? (
          <span className="text-orange-600 dark:text-orange-400 font-medium">¥{card.min_price}</span>
        ) : (
          <span className="text-gray-400">-</span>
        )
      ),
    },
    {
      key: 'fee_payer',
      title: '手续费支付方',
      headerClassName: 'whitespace-nowrap',
      className: 'text-sm',
      render: (card) => (
        card.fee_payer === 'distributor' ? (
          <span className="text-blue-600 dark:text-blue-400">分销主支付</span>
        ) : card.fee_payer === 'dealer' ? (
          <span className="text-green-600 dark:text-green-400">分销商支付</span>
        ) : (
          <span className="text-gray-400">-</span>
        )
      ),
    },
    {
      key: 'spec',
      title: '规格',
      headerClassName: 'whitespace-nowrap',
      render: (card) => (
        card.is_multi_spec ? (
          <span className="text-xs text-blue-600">{card.spec_name}: {card.spec_value}</span>
        ) : (
          <span className="text-gray-400">-</span>
        )
      ),
    },
    {
      key: 'description',
      title: '描述',
      headerClassName: 'whitespace-nowrap',
      className: 'max-w-[200px]',
      render: (card) => (
        <span className="text-xs text-gray-500 truncate block" title={card.description || ''}>
          {card.description || '-'}
        </span>
      ),
    },
    {
      key: 'created_at',
      title: '发布时间',
      headerClassName: 'whitespace-nowrap',
      className: 'text-xs text-gray-500 whitespace-nowrap',
      render: (card) => (card.created_at ? new Date(card.created_at).toLocaleString('zh-CN') : '-'),
    },
    {
      key: 'actions',
      title: '操作',
      headerClassName: 'whitespace-nowrap',
      render: (card) => (
        card.is_docked ? (
          <Button type="default" size="sm" className="text-red-500 hover:text-red-600"
            onClick={() => handleCancelDock(card)}
          >
            <Unlink className="w-3.5 h-3.5" />
            取消对接
          </Button>
        ) : card.user_id === user?.user_id ? (
          <span className="text-xs text-gray-400">自己的卡券</span>
        ) : (
          <Button type="primary" size="sm"
            onClick={() => { setSelectedCard(card); setDockModalOpen(true) }}
          >
            <Link className="w-3.5 h-3.5" />
            对接
          </Button>
        )
      ),
    },
  ]

  return (
    // 页面整体锁定在可视区域内，列表卡片自适应收缩，避免整页上下滚动
    <div className="flex h-[calc(100vh-144px)] min-h-0 flex-col gap-4">
      {/* 页头 */}
      <div className="page-header flex-between flex-wrap gap-4 flex-shrink-0">
        <div>
          <h1 className="page-title">货源广场</h1>
          <p className="page-description">浏览所有可对接的卡券货源</p>
        </div>
        <div className="flex items-center gap-2">
          {activeTab === 'card' && (
            <Button type="default" onClick={() => loadData(page, pageSize)}>
              <RefreshCw className="w-4 h-4" />
              刷新
            </Button>
          )}
          {activeTab === 'sub' && (
            <Button type="default" onClick={() => subSupplyRef.current?.refresh()}>
              <RefreshCw className="w-4 h-4" />
              刷新
            </Button>
          )}
        </div>
      </div>

      {/* Tab 切换 */}
      <div className="flex-shrink-0 flex border-b border-slate-200 dark:border-slate-700">
        <button
          onClick={() => setActiveTab('card')}
          className={`px-4 py-2 text-sm font-medium border-b-2 transition-colors ${
            activeTab === 'card'
              ? 'border-blue-500 text-blue-600 dark:text-blue-400'
              : 'border-transparent text-gray-500 hover:text-gray-700 dark:hover:text-gray-300'
          }`}
        >
          卡券货源
        </button>
        <button
          onClick={() => setActiveTab('sub')}
          className={`px-4 py-2 text-sm font-medium border-b-2 transition-colors ${
            activeTab === 'sub'
              ? 'border-blue-500 text-blue-600 dark:text-blue-400'
              : 'border-transparent text-gray-500 hover:text-gray-700 dark:hover:text-gray-300'
          }`}
        >
          分销商货源
        </button>
      </div>

      {/* 二级分销货源Tab */}
      {activeTab === 'sub' && <SubSupplyTab ref={subSupplyRef} />}

      {/* 卡券货源Tab - 搜索和过滤 + 表格 + 分页合卡 */}
      {activeTab === 'card' && (<>
      <div
        className="vben-card flex min-h-0 flex-1 flex-col"
      >
        {/* 卡片头：搜索 + 过滤 */}
        <div className="flex-shrink-0 vben-card-header flex-wrap gap-3">
          <div className="flex items-center gap-2">
            <h2 className="vben-card-title">卡券货源列表</h2>
            <Tag color="blue" >{total} 条货源</Tag>
          </div>
          <div className="flex items-center gap-2 flex-wrap justify-end">
            <div className="relative w-full sm:w-72">
              <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-gray-400" />
              <Input
                type="text"
                value={searchText}
                onChange={(e) => setSearchText(e.target.value)}
                onKeyDown={(e) => { if (e.key === 'Enter') handleSearch() }}
                className="pl-9"
                placeholder="搜索卡券名称或描述..."
              />
            </div>
            <Select
              value={typeFilter}
              onChange={(value) => setTypeFilter(value)}
              options={[
                { value: 'api', label: 'API' },
                { value: 'text', label: '文本' },
                { value: 'data', label: '批量' },
                { value: 'image', label: '图片' },
              ]}
              className="w-[120px]"
              placeholder="全部类型"
            />
            {/* 查询 / 重置 按钮组：右对齐，重置仅在有筛选值时显示 */}
            <div className="flex items-center gap-2 ml-auto">
              <Button type="primary" onClick={handleSearch}>
                查询
              </Button>
              {(searchText || typeFilter) && (
                <Button type="default" className="text-red-500" onClick={handleReset}>
                  重置
                </Button>
              )}
            </div>
          </div>
        </div>

        {/* 表格主体：横向 + 纵向滚动，粘性表头 */}
        <DataTable
          columns={columns}
          dataSource={cards}
          rowKey="id"
          loading={loading}
          empty={{
            icon: PackageSearch,
            text: searchText || typeFilter ? '没有匹配的货源' : '暂无可对接的货源',
          }}
          pagination={{
            page,
            pageSize,
            total,
            onPageChange: handlePageChange,
            onPageSizeChange: handlePageSizeChange,
          }}
        />
      </div>
      {/* 对接弹窗 */}
      <DockModal
        isOpen={dockModalOpen}
        onClose={() => setDockModalOpen(false)}
        onSuccess={() => loadData(page, pageSize)}
        card={selectedCard}
      />
      </>)}
    </div>
  )
}