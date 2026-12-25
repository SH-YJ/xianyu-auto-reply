/**
 * 下级分销商管理页面
 * 
 * 功能：一级分销商查看和管理自己的二级分销商列表
 */
import { useState, useEffect, useCallback } from 'react'
import { Tag } from '@/components/common/display/Tag'
import { Button } from '@/components/common/form/Button'
import { Input } from '@/components/common/form/Input'
import { Search, RefreshCw, Users, Eye } from 'lucide-react'
import { getSubDealers } from '@/api/cards/distribution'
import type { Dealer } from '@/api/cards/distribution'
import { useUIStore } from '@/store/uiStore'
import { DataTable, type DataTableColumn } from '@/components/common/display/DataTable'
import { SubDealerDetailModal } from './SubDealerDetailModal'

export function SubDealerManagement() {
  const addToast = useUIStore((s) => s.addToast)
  const [loading, setLoading] = useState(true)
  const [dealers, setDealers] = useState<Dealer[]>([])
  const [total, setTotal] = useState(0)
  const [page, setPage] = useState(1)
  const [pageSize, setPageSize] = useState(20)
  const [totalPages, setTotalPages] = useState(0)
  const [searchText, setSearchText] = useState('')
  const [detailModalOpen, setDetailModalOpen] = useState(false)
  const [selectedDealer, setSelectedDealer] = useState<Dealer | null>(null)

  // 加载数据
  const loadData = useCallback(async (p: number = page, ps: number = pageSize) => {
    setLoading(true)
    try {
      const result = await getSubDealers(p, ps, searchText)
      setDealers(result.list)
      setTotal(result.total)
      setPage(result.page)
      setPageSize(result.page_size)
      setTotalPages(result.total_pages)
    } catch {
      addToast({ type: 'error', message: '加载下级分销商列表失败' })
    } finally {
      setLoading(false)
    }
  }, [searchText, page, pageSize, addToast])

  useEffect(() => {
    loadData(1, pageSize)
  }, [])

  // 点击查询/回车时以当前搜索条件回到第1页
  const handleSearch = () => {
    loadData(1, pageSize)
  }

  // 查看对接明细
  const handleViewDetails = (dealer: Dealer) => {
    setSelectedDealer(dealer)
    setDetailModalOpen(true)
  }

  const handlePageChange = (newPage: number) => {
    if (newPage < 1 || newPage > totalPages) return
    loadData(newPage, pageSize)
  }

  const handlePageSizeChange = (newSize: number) => {
    setPageSize(newSize)
    loadData(1, newSize)
  }

  const columns: DataTableColumn<Dealer>[] = [
    {
      key: 'user_id',
      title: '用户ID',
      headerClassName: 'whitespace-nowrap',
      className: 'text-sm text-gray-500',
      render: (dealer) => dealer.user_id,
    },
    {
      key: 'username',
      title: '用户名',
      headerClassName: 'whitespace-nowrap',
      className: 'font-medium text-gray-900 dark:text-white',
      render: (dealer) => dealer.username,
    },
    {
      key: 'email',
      title: '邮箱',
      headerClassName: 'whitespace-nowrap',
      className: 'text-sm text-gray-500',
      render: (dealer) => dealer.email || '-',
    },
    {
      key: 'dock_count',
      title: '对接数量',
      headerClassName: 'whitespace-nowrap',
      render: (dealer) => (
        <Tag color="blue" >
          {dealer.dock_count} 个卡券
        </Tag>
      ),
    },
    {
      key: 'last_dock_time',
      title: '最近对接时间',
      headerClassName: 'whitespace-nowrap',
      className: 'text-xs text-gray-500 whitespace-nowrap',
      render: (dealer) => (dealer.last_dock_time ? new Date(dealer.last_dock_time).toLocaleString('zh-CN') : '-'),
    },
    {
      key: 'actions',
      title: '操作',
      headerClassName: 'whitespace-nowrap',
      render: (dealer) => (
        <Button type="ghost"
          onClick={() => handleViewDetails(dealer)}
          className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg text-xs font-medium text-blue-600 dark:text-blue-400 bg-blue-50 dark:bg-blue-900/20 hover:bg-blue-100 dark:hover:bg-blue-900/40 transition-colors"
          title="查看对接明细"
        >
          <Eye className="w-3.5 h-3.5" />
          查看明细
        </Button>
      ),
    },
  ]

  return (
    // 页面锁定在可视区域内，列表卡片自适应撑满剩余高度，滚动交给表格内部
    <div className="flex h-[calc(100vh-144px)] min-h-0 flex-col gap-4 overflow-hidden">
      {/* 页头 */}
      <div className="page-header flex-between flex-wrap gap-4 flex-shrink-0">
        <div>
          <h1 className="page-title">下级分销商</h1>
          <p className="page-description">管理对接了您的卡券的二级分销商</p>
        </div>
        <Button type="default" onClick={() => loadData(page, pageSize)}>
          <RefreshCw className="w-4 h-4" />
          刷新
        </Button>
      </div>

      {/* 搜索 */}
      <div className="vben-card flex-shrink-0">
        <div className="vben-card-body">
          <div className="flex flex-wrap items-center gap-3">
            <div className="relative flex-1 min-w-[200px] max-w-md">
              <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-gray-400" />
              <Input
                type="text"
                value={searchText}
                onChange={(e) => setSearchText(e.target.value)}
                onKeyDown={(e) => { if (e.key === 'Enter') handleSearch() }}
                className="pl-9"
                placeholder="搜索用户名..."
              />
            </div>
            <span className="text-sm text-gray-500">
              共 {total} 位下级分销商
            </span>
            <Button type="primary" className="ml-auto" onClick={handleSearch}>
              <Search className="w-4 h-4" />
              查询
            </Button>
          </div>
        </div>
      </div>

      {/* 表格 */}
      <div className="vben-card flex min-h-0 flex-1 flex-col">
        <div className="vben-card-body flex min-h-0 flex-1 flex-col p-0">
          <DataTable
            columns={columns}
            dataSource={dealers}
            rowKey="user_id"
            loading={loading}
            empty={{
              icon: Users,
              text: searchText ? '没有匹配的下级分销商' : '暂无下级分销商，请先在对接商品中开放二级对接',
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
      </div>
      {/* 对接明细弹窗 */}
      <SubDealerDetailModal
        isOpen={detailModalOpen}
        onClose={() => setDetailModalOpen(false)}
        dealer={selectedDealer}
        onDataChange={() => loadData(page, pageSize)}
      />
    </div>
  )
}
