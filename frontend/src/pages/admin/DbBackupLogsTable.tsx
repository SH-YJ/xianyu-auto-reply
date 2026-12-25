/**
 * 数据库备份日志表格。
 *
 * 提供当前页全选、单条选择、下载和删除入口，滚动行为由公共 table-scroll 类负责。
 */
import { Database, Download, Loader2, Trash2 } from 'lucide-react'
import { Button } from '@/components/common/form/Button'

import type { DbBackupLog } from '@/api/logs/dbBackupLogs'
import { formatDateTime } from '@/utils/date'
import { DataTable, type DataTableColumn } from '@/components/common/display/DataTable'
import { DB_BACKUP_STATUS_META, getEnumMeta } from '@/constants/enums'

interface DbBackupLogsTableProps {
  logs: DbBackupLog[]
  selectedIds: Set<number>
  downloadingId: number | null
  onSelectionChange: (ids: number[]) => void
  onDownload: (log: DbBackupLog) => void
  onDelete: (log: DbBackupLog) => void
}

function formatFileSize(size: number | null): string {
  if (size === null || size === undefined) return '-'
  if (size < 1024) return `${size} B`
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`
  if (size < 1024 * 1024 * 1024) return `${(size / 1024 / 1024).toFixed(2)} MB`
  return `${(size / 1024 / 1024 / 1024).toFixed(2)} GB`
}

function formatDuration(ms: number | null): string {
  if (ms === null || ms === undefined) return '-'
  if (ms < 1000) return `${ms} ms`
  return `${(ms / 1000).toFixed(1)} s`
}

function renderStatus(status: string) {
  const meta = getEnumMeta(DB_BACKUP_STATUS_META, status, {
    label: status || '-',
    className: 'bg-gray-100 text-gray-700 dark:bg-gray-700 dark:text-gray-300',
  })
  return (
    <span className={`inline-block text-xs px-2 py-1 rounded whitespace-nowrap ${meta.className}`}>
      {meta.label}
    </span>
  )
}

export function DbBackupLogsTable({
  logs,
  selectedIds,
  downloadingId,
  onSelectionChange,
  onDownload,
  onDelete,
}: DbBackupLogsTableProps) {
  const columns: DataTableColumn<DbBackupLog>[] = [
    {
      key: 'status',
      title: '状态',
      align: 'center',
      headerClassName: 'min-w-[100px]',
      className: 'whitespace-nowrap',
      render: (log) => renderStatus(log.status),
    },
    {
      key: 'file_name',
      title: '备份文件名',
      align: 'center',
      headerClassName: 'min-w-[280px]',
      className: 'font-medium text-blue-600 dark:text-blue-400 max-w-[300px]',
      render: (log) => <span className="block truncate" title={log.file_name || ''}>{log.file_name || '-'}</span>,
    },
    {
      key: 'file_size',
      title: '文件大小',
      align: 'center',
      headerClassName: 'min-w-[100px]',
      className: 'text-slate-600 dark:text-slate-300 whitespace-nowrap',
      render: (log) => formatFileSize(log.file_size),
    },
    {
      key: 'table_count',
      title: '表数量',
      align: 'center',
      headerClassName: 'min-w-[80px]',
      className: 'text-slate-600 dark:text-slate-300',
      render: (log) => log.table_count ?? '-',
    },
    {
      key: 'total_rows',
      title: '数据行数',
      align: 'center',
      headerClassName: 'min-w-[100px]',
      className: 'text-slate-600 dark:text-slate-300',
      render: (log) => log.total_rows ?? '-',
    },
    {
      key: 'duration_ms',
      title: '耗时',
      align: 'center',
      headerClassName: 'min-w-[90px]',
      className: 'text-slate-500 dark:text-slate-400 whitespace-nowrap',
      render: (log) => formatDuration(log.duration_ms),
    },
    {
      key: 'error_message',
      title: '错误详情',
      align: 'center',
      headerClassName: 'min-w-[250px]',
      className: 'max-w-[260px] text-slate-500 dark:text-slate-400',
      render: (log) => <span className="block truncate cursor-help" title={log.error_message || ''}>{log.error_message || '-'}</span>,
    },
    {
      key: 'created_at',
      title: '备份时间',
      align: 'center',
      headerClassName: 'min-w-[155px]',
      className: 'text-slate-500 dark:text-slate-400 text-sm whitespace-nowrap',
      render: (log) => formatDateTime(log.created_at),
    },
    {
      key: 'actions',
      title: '操作',
      align: 'center',
      headerClassName: 'min-w-[140px]',
      className: 'whitespace-nowrap',
      render: (log) => (
        <div className="inline-flex items-center gap-1.5">
          {log.downloadable ? (
            <Button type="ghost"
              onClick={() => onDownload(log)}
              disabled={downloadingId === log.id}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-sm font-medium transition-colors bg-blue-50 text-blue-600 hover:bg-blue-100 dark:bg-blue-900/20 dark:text-blue-400 dark:hover:bg-blue-900/30 disabled:opacity-50 disabled:cursor-not-allowed"
              title="下载备份文件"
            >
              {downloadingId === log.id ? <Loader2 className="w-4 h-4 animate-spin" /> : <Download className="w-4 h-4" />}
              下载
            </Button>
          ) : (
            <span className="text-xs text-slate-400 dark:text-slate-500">不可下载</span>
          )}
          <Button type="ghost"
            onClick={() => onDelete(log)}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-sm font-medium transition-colors bg-red-50 text-red-600 hover:bg-red-100 dark:bg-red-900/20 dark:text-red-400 dark:hover:bg-red-900/30"
            title="删除备份日志"
          >
            <Trash2 className="w-4 h-4" />
            删除
          </Button>
        </div>
      ),
    },
  ]

  return (
    <DataTable
      columns={columns}
      dataSource={logs}
      rowKey="id"
      empty={{ icon: Database, text: '暂无数据库备份日志' }}
      rowClassName={(log) => (selectedIds.has(log.id) ? 'bg-blue-50 dark:bg-blue-900/10' : '')}
      rowSelection={{
        selectedKeys: Array.from(selectedIds),
        onChange: (keys) => onSelectionChange(keys as number[]),
      }}
    />
  )
}
