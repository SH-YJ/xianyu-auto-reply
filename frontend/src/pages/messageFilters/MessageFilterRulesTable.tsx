import { Edit2, Filter, ToggleLeft, ToggleRight, Trash2 } from 'lucide-react'
import { Tag } from '@/components/common/display/Tag'
import { Button } from '@/components/common/form/Button'
import { DataTable, type DataTableColumn } from '@/components/common/display/DataTable'
import type { MessageFilter } from '@/types'

interface MessageFilterRulesTableProps {
  loading: boolean
  filters: MessageFilter[]
  paginatedFilters: MessageFilter[]
  selectedIds: number[]
  batchDeleting: boolean
  currentPage: number
  pageSize: number
  getFilterTypeLabel: (filterType: string) => string
  onSelectionChange: (ids: number[]) => void
  onOpenBatchDeleteConfirm: () => void
  onToggle: (filter: MessageFilter) => void
  onEdit: (filter: MessageFilter) => void
  onDelete: (filter: MessageFilter) => void
  onPageChange: (page: number) => void
  onPageSizeChange: (pageSize: number) => void
}

export function MessageFilterRulesTable({
  loading,
  filters,
  paginatedFilters,
  selectedIds,
  batchDeleting,
  currentPage,
  pageSize,
  getFilterTypeLabel,
  onSelectionChange,
  onOpenBatchDeleteConfirm,
  onToggle,
  onEdit,
  onDelete,
  onPageChange,
  onPageSizeChange,
}: MessageFilterRulesTableProps) {
  const columns: DataTableColumn<MessageFilter>[] = [
    {
      key: 'account_id',
      title: '账号',
      render: (filter) => (
        <span className="text-xs text-slate-500 dark:text-slate-400">{filter.account_id}</span>
      ),
    },
    {
      key: 'keyword',
      title: '关键词',
      render: (filter) => (
        <code className="bg-orange-50 dark:bg-orange-900/30 text-orange-600 dark:text-orange-400 px-2 py-1 rounded">
          {filter.keyword}
        </code>
      ),
    },
    {
      key: 'filter_type',
      title: '过滤类型',
      render: (filter) => (
        <Tag color={filter.filter_type === 'skip_reply' ? 'badge-primary' : 'badge-warning'}>
          {getFilterTypeLabel(filter.filter_type)}
        </Tag>
      ),
    },
    {
      key: 'enabled',
      title: '状态',
      render: (filter) => (
        <Tag color={filter.enabled ? 'badge-success' : 'badge-gray'}>
          {filter.enabled ? '已启用' : '已禁用'}
        </Tag>
      ),
    },
    {
      key: 'created_at',
      title: '创建时间',
      className: 'text-sm text-gray-500',
      render: (filter) => filter.created_at || '-',
    },
    {
      key: 'actions',
      title: '操作',
      render: (filter) => (
        <div className="flex items-center gap-1">
          <Button type="ghost"
            onClick={() => onToggle(filter)}
            className="!p-2 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-700 transition-colors"
            title={filter.enabled ? '禁用' : '启用'}
          >
            {filter.enabled ? (
              <ToggleRight className="w-4 h-4 text-green-500" />
            ) : (
              <ToggleLeft className="w-4 h-4 text-gray-400" />
            )}
          </Button>
          <Button type="ghost"
            onClick={() => onEdit(filter)}
            className="!p-2 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-700 transition-colors"
            title="编辑"
          >
            <Edit2 className="w-4 h-4 text-blue-500 dark:text-blue-400" />
          </Button>
          <Button type="ghost"
            onClick={() => onDelete(filter)}
            className="!p-2 rounded-lg hover:bg-red-50 dark:hover:bg-red-900/30 transition-colors"
            title="删除"
          >
            <Trash2 className="w-4 h-4 text-red-500" />
          </Button>
        </div>
      ),
    },
  ]

  return (
    // 由父页面（MessageFilters）锁定视口高度，本组件作为 flex-1 列表卡片自适应收缩
    <div className="vben-card flex min-h-0 flex-1 flex-col">
      <div className="vben-card-header flex-shrink-0">
        <h2 className="vben-card-title flex items-center gap-2">
          <Filter className="w-4 h-4" />
          过滤规则列表
        </h2>
        <div className="flex items-center gap-2">
          {selectedIds.length > 0 && (
            <Button type="danger" className="text-sm"
              onClick={onOpenBatchDeleteConfirm}
              disabled={batchDeleting}
            >
              <Trash2 className="w-4 h-4" />
              {batchDeleting ? '删除中...' : `删除选中 (${selectedIds.length})`}
            </Button>
          )}
          <Tag color="blue" >{filters.length} 条规则</Tag>
        </div>
      </div>
      <DataTable
        columns={columns}
        dataSource={paginatedFilters}
        rowKey="id"
        loading={loading}
        empty={{ icon: Filter, text: '暂无过滤规则，点击上方按钮添加' }}
        rowSelection={{
          selectedKeys: selectedIds,
          onChange: (keys) => onSelectionChange(keys as number[]),
        }}
        pagination={{
          page: currentPage,
          pageSize,
          total: filters.length,
          onPageChange,
          onPageSizeChange,
        }}
      />
    </div>
  )
}
