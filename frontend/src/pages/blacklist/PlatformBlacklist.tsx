/**
 * 闲鱼黑名单Tab页（仅展示，无操作）
 */
import { useState, useEffect, useCallback, type MutableRefObject } from 'react'
import { getPlatformBlacklist, type PlatformBlacklistItem } from '@/api/chat/blacklist'
import { useUIStore } from '@/store/uiStore'
import { useAuthStore } from '@/store/authStore'
import { PageLoading } from '@/components/common/feedback/Loading'
import { DataTable, type DataTableColumn } from '@/components/common/display/DataTable'
import { getApiErrorMessage } from '@/utils/request'

interface Props {
  onRefreshRef: MutableRefObject<() => void>
}

export function PlatformBlacklist({ onRefreshRef }: Props) {
  const addToast = useUIStore((s) => s.addToast)
  const _hasHydrated = useAuthStore((s) => s._hasHydrated)
  const isAuthenticated = useAuthStore((s) => s.isAuthenticated)
  const token = useAuthStore((s) => s.token)
  const [loading, setLoading] = useState(true)
  const [items, setItems] = useState<PlatformBlacklistItem[]>([])
  const [total, setTotal] = useState(0)
  const [page, setPage] = useState(1)
  const [pageSize, setPageSize] = useState(20)


  const loadData = useCallback(async () => {
    if (!_hasHydrated || !isAuthenticated || !token) return
    setLoading(true)
    try {
      const res = await getPlatformBlacklist({ page, page_size: pageSize })
      if (res.success) {
        setItems(res.data)
        setTotal(res.total)
      }
    } catch (error) {
      addToast({ type: 'error', message: getApiErrorMessage(error, '加载闲鱼黑名单失败') })
    } finally {
      setLoading(false)
    }
  }, [_hasHydrated, isAuthenticated, token, page, pageSize, addToast])

  useEffect(() => {
    loadData()
  }, [loadData])

  // 暴露刷新方法
  useEffect(() => {
    onRefreshRef.current = loadData
  }, [onRefreshRef, loadData])

  if (loading && items.length === 0) {
    return <PageLoading />
  }

  const columns: DataTableColumn<PlatformBlacklistItem>[] = [
    {
      key: 'id',
      title: 'ID',
      headerClassName: 'px-3 py-2 font-medium text-slate-600 dark:text-slate-300',
      className: 'px-3 py-2 text-slate-700 dark:text-slate-300',
      render: (item) => item.id,
    },
    {
      key: 'owner',
      title: '拉黑用户',
      headerClassName: 'px-3 py-2 font-medium text-slate-600 dark:text-slate-300',
      className: 'px-3 py-2 text-slate-700 dark:text-slate-300',
      render: (item) => item.owner_username || item.owner_id,
    },
    {
      key: 'buyer_id',
      title: '买家ID',
      headerClassName: 'px-3 py-2 font-medium text-slate-600 dark:text-slate-300',
      className: 'px-3 py-2 text-slate-700 dark:text-slate-300',
      render: (item) => item.buyer_id,
    },
    {
      key: 'buyer_nick',
      title: '买家昵称',
      headerClassName: 'px-3 py-2 font-medium text-slate-600 dark:text-slate-300',
      className: 'px-3 py-2 text-slate-700 dark:text-slate-300',
      render: (item) => item.buyer_nick || '-',
    },
    {
      key: 'created_at',
      title: '创建时间',
      headerClassName: 'px-3 py-2 font-medium text-slate-600 dark:text-slate-300',
      className: 'px-3 py-2 text-slate-500 dark:text-slate-400 text-xs whitespace-nowrap',
      render: (item) => (item.created_at ? new Date(item.created_at).toLocaleString() : '-'),
    },
    {
      key: 'updated_at',
      title: '更新时间',
      headerClassName: 'px-3 py-2 font-medium text-slate-600 dark:text-slate-300',
      className: 'px-3 py-2 text-slate-500 dark:text-slate-400 text-xs whitespace-nowrap',
      render: (item) => (item.updated_at ? new Date(item.updated_at).toLocaleString() : '-'),
    },
  ]

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-4">
      {/* 表格 */}
      <DataTable
        className="bg-white dark:bg-slate-800 rounded-lg border border-slate-200 dark:border-slate-700"
        columns={columns}
        dataSource={items}
        rowKey="id"
        loading={loading}
        empty={{ text: '暂无数据' }}
        rowClassName="hover:bg-slate-50 dark:hover:bg-slate-700/30"
        pagination={{
          page,
          pageSize,
          total,
          onPageChange: setPage,
          onPageSizeChange: (nextPageSize) => {
            setPageSize(nextPageSize)
            setPage(1)
          },
        }}
      />
    </div>
  )
}
