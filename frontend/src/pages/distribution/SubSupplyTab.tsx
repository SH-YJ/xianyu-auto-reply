/**
 * 二级分销货源Tab组件
 * 
 * 功能：展示一级分销商开放的可对接记录列表，供二级分销商对接
 */
import { useState, useEffect, useCallback, forwardRef, useImperativeHandle } from 'react'
import { Tag } from '@/components/common/display/Tag'
import { Button } from '@/components/common/form/Button'
import { Input } from '@/components/common/form/Input'
import { Search, PackageSearch, Link } from 'lucide-react'
import { getSubSupplyRecords } from '@/api/cards/distribution'
import type { SubSupplyRecord } from '@/api/cards/distribution'
import { useUIStore } from '@/store/uiStore'
import { DataTable, type DataTableColumn } from '@/components/common/display/DataTable'
import { SubDockModal } from './SubDockModal'

export interface SubSupplyTabRef {
  refresh: () => void
}

export const SubSupplyTab = forwardRef<SubSupplyTabRef>(function SubSupplyTab(_props, ref) {
  const addToast = useUIStore((s) => s.addToast)
  const [loading, setLoading] = useState(true)
  const [records, setRecords] = useState<SubSupplyRecord[]>([])
  const [total, setTotal] = useState(0)
  const [page, setPage] = useState(1)
  const [pageSize, setPageSize] = useState(20)
  const [totalPages, setTotalPages] = useState(0)
  const [searchText, setSearchText] = useState('')
  const [dockModalOpen, setDockModalOpen] = useState(false)
  const [selectedRecord, setSelectedRecord] = useState<SubSupplyRecord | null>(null)

  // 加载数据
  const loadData = useCallback(async (p: number = page, ps: number = pageSize) => {
    setLoading(true)
    try {
      const result = await getSubSupplyRecords(p, ps, searchText)
      setRecords(result.list)
      setTotal(result.total)
      setPage(result.page)
      setPageSize(result.page_size)
      setTotalPages(result.total_pages)
    } catch {
      addToast({ type: 'error', message: '加载分销商货源失败' })
    } finally {
      setLoading(false)
    }
  }, [searchText, page, pageSize, addToast])

  useImperativeHandle(ref, () => ({
    refresh: () => loadData(page, pageSize),
  }), [loadData, page, pageSize])

  useEffect(() => {
    loadData(1, pageSize)
  }, [])

  // 点击「查询」或回车时才发起查询，回到第 1 页
  const handleSearch = () => {
    loadData(1, pageSize)
  }

  const handlePageChange = (newPage: number) => {
    if (newPage < 1 || newPage > totalPages) return
    loadData(newPage, pageSize)
  }

  const handlePageSizeChange = (newSize: number) => {
    setPageSize(newSize)
    loadData(1, newSize)
  }

  const columns: DataTableColumn<SubSupplyRecord>[] = [
    {
      key: 'id',
      title: 'ID',
      headerClassName: 'whitespace-nowrap',
      className: 'text-sm text-gray-500',
      render: (record) => record.id,
    },
    {
      key: 'source_username',
      title: '上级分销商',
      headerClassName: 'whitespace-nowrap',
      className: 'font-medium text-gray-900 dark:text-white',
      render: (record) => record.source_username,
    },
    {
      key: 'card_name',
      title: '卡券名称',
      headerClassName: 'whitespace-nowrap',
      className: 'text-sm text-gray-600 dark:text-gray-400',
      render: (record) => record.card_name,
    },
    {
      key: 'dock_name',
      title: '对接名称',
      headerClassName: 'whitespace-nowrap',
      className: 'text-sm',
      render: (record) => record.dock_name,
    },
    {
      key: 'sub_dock_price',
      title: '对接价格',
      headerClassName: 'whitespace-nowrap',
      className: 'text-sm',
      render: (record) => (
        record.sub_dock_price ? (
          <span className="text-amber-600 dark:text-amber-400 font-medium">¥{record.sub_dock_price}</span>
        ) : record.card_price ? (
          <span className="text-amber-600 dark:text-amber-400 font-medium">¥{record.card_price}</span>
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
      render: (record) => (
        record.min_price ? (
          <span className="text-orange-600 dark:text-orange-400 font-medium">¥{record.min_price}</span>
        ) : (
          <span className="text-gray-400">-</span>
        )
      ),
    },
    {
      key: 'spec',
      title: '规格',
      headerClassName: 'whitespace-nowrap',
      render: (record) => (
        record.is_multi_spec ? (
          <span className="text-xs text-blue-600">{record.spec_name}: {record.spec_value}</span>
        ) : (
          <span className="text-gray-400">-</span>
        )
      ),
    },
    {
      key: 'actions',
      title: '操作',
      headerClassName: 'whitespace-nowrap',
      render: (record) => (
        record.is_docked ? (
          <Tag color="green" >
            已对接
          </Tag>
        ) : (
          <Button type="primary" size="sm"
            onClick={() => { setSelectedRecord(record); setDockModalOpen(true) }}
          >
            <Link className="w-3.5 h-3.5" />
            对接
          </Button>
        )
      ),
    },
  ]

  return (
    <>
      <div
        className="vben-card flex min-h-0 flex-1 flex-col"
      >
        {/* 卡片头：搜索 */}
        <div className="flex-shrink-0 vben-card-header flex-wrap gap-3">
          <div className="flex items-center gap-2">
            <h2 className="vben-card-title">分销商货源列表</h2>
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
                placeholder="搜索对接名称或卡券名称..."
              />
            </div>
            <Button type="primary" size="sm" onClick={handleSearch}>
              <Search className="w-4 h-4" />
              查询
            </Button>
          </div>
        </div>

        {/* 表格主体：横向 + 纵向滚动，粘性表头 */}
        <DataTable
          columns={columns}
          dataSource={records}
          rowKey="id"
          loading={loading}
          empty={{
            icon: PackageSearch,
            text: searchText ? '没有匹配的分销商货源' : '暂无可对接的分销商货源',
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

      {/* 二级对接弹窗 */}
      <SubDockModal
        isOpen={dockModalOpen}
        onClose={() => setDockModalOpen(false)}
        onSuccess={() => loadData(page, pageSize)}
        record={selectedRecord}
      />
    </>
  )
})
