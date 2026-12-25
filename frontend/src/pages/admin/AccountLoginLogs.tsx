/**
 * 账号登录日志页面
 *
 * 功能：
 * 1. 显示账号密码登录日志列表（每次 try_password_login_refresh 调用一条）
 * 2. 支持按账号、时间范围、登录状态筛选与分页查询
 * 3. 管理员支持「清理10天前」与「清空全部」两种清理操作
 */
import { useEffect, useMemo, useState } from 'react'
import { Tag } from '@/components/common/display/Tag'
import { Button } from '@/components/common/form/Button'
import { Form } from '@/components/common/form/Form'
import {
  Calendar,
  KeyRound,
  Loader2,
  RefreshCw,
  Trash2,
} from 'lucide-react'

import { clearAccountLoginLogs, getAccountLoginLogs, type AccountLoginLog } from '@/api/system/admin'
import { getAccountDetails } from '@/api/accounts/accounts'
import { ConfirmModal } from '@/components/common/feedback/ConfirmModal'
import { DataTable, type DataTableColumn } from '@/components/common/display/DataTable'
import { DatePicker } from '@/components/common/form/DatePicker'
import { PageLoading } from '@/components/common/feedback/Loading'
import { Select } from '@/components/common/form/Select'
import { useAuthStore } from '@/store/authStore'
import { useUIStore } from '@/store/uiStore'
import type { Account } from '@/types'
import { getApiErrorMessage } from '@/utils/request'
import { PermissionGate } from '@/components/common/feedback/PermissionGate'
import { ACCOUNT_STATUS_META, LOGIN_STATUS_META, LOGIN_FAILURE_REASON_LABELS, getEnumMeta } from '@/constants/enums'

export function AccountLoginLogs() {
  const addToast = useUIStore((s) => s.addToast)
  const isAuthenticated = useAuthStore((s) => s.isAuthenticated)
  const token = useAuthStore((s) => s.token)
  const _hasHydrated = useAuthStore((s) => s._hasHydrated)

  const [loading, setLoading] = useState(true)
  const [logs, setLogs] = useState<AccountLoginLog[]>([])
  const [accounts, setAccounts] = useState<Account[]>([])
  const [selectedAccount, setSelectedAccount] = useState('')

  // 时间筛选 - 默认当天
  const today = new Date().toISOString().split('T')[0]
  const [startDate, setStartDate] = useState(today)
  const [endDate, setEndDate] = useState(today)

  // 登录状态筛选
  const [selectedStatus, setSelectedStatus] = useState('')

  // 分页
  const [currentPage, setCurrentPage] = useState(1)
  const [pageSize, setPageSize] = useState(20)
  const [total, setTotal] = useState(0)

  // 清理确认弹窗
  type ClearMode = 'older_than_10d' | 'all' | null
  const [clearMode, setClearMode] = useState<ClearMode>(null)
  const [clearing, setClearing] = useState(false)

  const loadLogs = async (nextPage: number = currentPage, nextPageSize: number = pageSize) => {
    if (!_hasHydrated || !isAuthenticated || !token) return
    try {
      setLoading(true)
      const result = await getAccountLoginLogs({
        page: nextPage,
        pageSize: nextPageSize,
        cookie_id: selectedAccount || undefined,
        start_date: startDate || undefined,
        end_date: endDate || undefined,
        login_status: selectedStatus || undefined,
      })
      if (result.success) {
        setLogs(result.data || [])
        setCurrentPage(nextPage)
        setPageSize(nextPageSize)
        setTotal(result.total || 0)
      } else {
        setLogs([])
        setCurrentPage(nextPage)
        setPageSize(nextPageSize)
        setTotal(0)
        addToast({ type: 'error', message: result.message || '加载账号登录日志失败' })
      }
    } catch (error) {
      addToast({ type: 'error', message: getApiErrorMessage(error, '加载账号登录日志失败') })
    } finally {
      setLoading(false)
    }
  }

  const loadAccounts = async () => {
    if (!_hasHydrated || !isAuthenticated || !token) return
    try {
      const data = await getAccountDetails()
      setAccounts(data)
    } catch (error) {
      addToast({ type: 'error', message: getApiErrorMessage(error, '加载账号列表失败') })
    }
  }

  useEffect(() => {
    if (!_hasHydrated || !isAuthenticated || !token) return
    loadAccounts()
    loadLogs(1, pageSize)
    // 仅在认证态变更时初始化加载
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [_hasHydrated, isAuthenticated, token])

  // 查询按钮
  const handleSearch = () => {
    loadLogs(1, pageSize)
  }

  // 分页计算
  const totalPages = Math.ceil(total / pageSize)

  const handlePageChange = (nextPage: number) => {
    if (nextPage < 1 || nextPage > totalPages) {
      return
    }
    loadLogs(nextPage, pageSize)
  }

  const handlePageSizeChange = (nextPageSize: number) => {
    loadLogs(1, nextPageSize)
  }

  const handleClear = async () => {
    if (!clearMode) return
    setClearing(true)
    try {
      if (clearMode === 'older_than_10d') {
        await clearAccountLoginLogs({ days: 10 })
        addToast({ type: 'success', message: '已清理 10 天前的账号登录日志' })
      } else {
        await clearAccountLoginLogs()
        addToast({ type: 'success', message: '已清空所有账号登录日志' })
      }
      setClearMode(null)
      loadLogs(1, pageSize)
    } catch (error) {
      addToast({ type: 'error', message: getApiErrorMessage(error, '清理失败') })
    } finally {
      setClearing(false)
    }
  }

  // 账号 cookie_id -> note 的映射，避免渲染时重复 find
  const accountNoteMap = useMemo(() => {
    const map = new Map<string, string>()
    accounts.forEach((acc) => {
      if (acc.note) map.set(acc.id, acc.note)
    })
    return map
  }, [accounts])

  const renderStatus = (status: string) => {
    const meta = LOGIN_STATUS_META[status] || {
      label: status || '-',
      className: 'bg-gray-100 text-gray-700 dark:bg-gray-700 dark:text-gray-300',
    }
    return (
      <span className={`inline-block text-xs px-2 py-1 rounded whitespace-nowrap ${meta.className}`}>
        {meta.label}
      </span>
    )
  }

  const renderAccountStatus = (status: string) => {
    const meta = getEnumMeta(ACCOUNT_STATUS_META, status)
    return (
      <span className={`inline-block text-xs px-2 py-1 rounded whitespace-nowrap ${meta.className}`}>
        {meta.label}
      </span>
    )
  }

  const renderFailureReason = (reason: string | null) => {
    if (!reason) return '-'
    return LOGIN_FAILURE_REASON_LABELS[reason] || reason
  }

  const renderDuration = (ms: number | null) => {
    if (ms === null || ms === undefined) return '-'
    if (ms < 1000) return `${ms} ms`
    return `${(ms / 1000).toFixed(1)} s`
  }

  if (loading && logs.length === 0) {
    return <PageLoading />
  }

  const columns: DataTableColumn<AccountLoginLog>[] = [
    {
      key: 'cookie_id',
      title: '账号ID',
      minWidth: 130,
      className: 'font-medium text-blue-600 dark:text-blue-400',
      render: (log) => {
        const note = accountNoteMap.get(log.cookie_id)
        return note ? `${log.cookie_id} (${note})` : log.cookie_id
      },
    },
    {
      key: 'account_status',
      title: '账号状态',
      minWidth: 80,
      render: (log) => renderAccountStatus(log.account_status),
    },
    {
      key: 'disable_reason',
      title: '禁用原因',
      minWidth: 120,
      className: 'text-slate-500 dark:text-slate-400 max-w-[160px]',
      render: (log) => (
        <span className="block truncate cursor-help" title={log.disable_reason || ''}>
          {log.disable_reason || '-'}
        </span>
      ),
    },
    {
      key: 'username',
      title: '登录用户名',
      minWidth: 110,
      className: 'text-slate-600 dark:text-slate-300',
      render: (log) => log.username || '-',
    },
    {
      key: 'trigger_reason',
      title: '触发原因',
      minWidth: 120,
      className: 'text-slate-500 dark:text-slate-400',
      render: (log) => log.trigger_reason || '-',
    },
    {
      key: 'login_status',
      title: '状态',
      minWidth: 100,
      className: 'whitespace-nowrap',
      render: (log) => renderStatus(log.login_status),
    },
    {
      key: 'failure_reason',
      title: '失败原因',
      minWidth: 130,
      className: 'text-slate-500 dark:text-slate-400',
      render: (log) => renderFailureReason(log.failure_reason),
    },
    {
      key: 'updated_cookie_names',
      title: '更新Cookie',
      minWidth: 180,
      className: 'text-slate-500 dark:text-slate-400',
      render: (log) => (
        log.updated_cookie_names ? (
          <span
            className="text-xs text-blue-600 dark:text-blue-400 font-mono cursor-help"
            title={log.updated_cookie_names}
          >
            {log.updated_cookie_names.length > 40
              ? `${log.updated_cookie_names.slice(0, 40)}...`
              : log.updated_cookie_names}
          </span>
        ) : (
          '-'
        )
      ),
    },
    {
      key: 'error_message',
      title: '错误详情',
      minWidth: 250,
      className: 'max-w-[260px] text-slate-500 dark:text-slate-400',
      render: (log) => (
        <span
          className="block truncate cursor-help"
          title={log.error_message || ''}
        >
          {log.error_message || '-'}
        </span>
      ),
    },
    {
      key: 'duration_ms',
      title: '耗时',
      minWidth: 70,
      className: 'text-slate-500 dark:text-slate-400 whitespace-nowrap',
      render: (log) => renderDuration(log.duration_ms),
    },
    {
      key: 'created_at',
      title: '时间',
      minWidth: 155,
      className: 'text-slate-500 dark:text-slate-400 text-sm whitespace-nowrap',
      render: (log) => new Date(log.created_at).toLocaleString(),
    },
  ]

  return (
    // 页面整体锁定在可视区域内，列表卡片自适应收缩，避免整页上下滚动
    <div className="flex h-[calc(100vh-144px)] min-h-0 flex-col gap-4">
      {/* Header */}
      <div className="flex-shrink-0 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
        <div>
          <h1 className="page-title">账号登录日志</h1>
          <p className="page-description">查看账号密码登录每一次尝试的结果与失败原因</p>
        </div>
        <div className="flex gap-3 flex-wrap">
          <PermissionGate adminOnly>
            <>
              <Button type="default"
                onClick={() => setClearMode('older_than_10d')}
              >
                <Trash2 className="w-4 h-4" />
                清理10天前
              </Button>
              <Button type="danger" onClick={() => setClearMode('all')}>
                <Trash2 className="w-4 h-4" />
                清空全部
              </Button>
            </>
          </PermissionGate>
          <Button type="default" onClick={() => loadLogs()} disabled={loading}>
            {loading ? (
              <Loader2 className="w-4 h-4 animate-spin" />
            ) : (
              <RefreshCw className="w-4 h-4" />
            )}
            刷新
          </Button>
        </div>
      </div>

      {/* Filter */}
      <div className="vben-card flex-shrink-0">
        <div className="vben-card-body">
                    <Form layout="vertical" className="items-end flex-wrap flex gap-4">
                        <Form.Item
              label="开始日期"
            >
              <DatePicker value={startDate} onChange={setStartDate} />
            </Form.Item>
                        <Form.Item
              label="结束日期"
            >
              <DatePicker value={endDate} onChange={setEndDate} />
            </Form.Item>
                        <Form.Item
              label="登录状态" className="w-[160px] shrink-0">
              <Select
                value={selectedStatus}
                onChange={setSelectedStatus}
                options={[
                  { value: 'success', label: '成功' },
                  { value: 'failed', label: '失败' },
                  { value: 'skipped_cooldown', label: '冷却跳过' },
                  { value: 'no_credentials', label: '未配置账密' },
                ]}
                placeholder="全部状态"
              />
            </Form.Item>
                        <Form.Item
              label="筛选账号"
              className="w-[200px]"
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
                placeholder="全部账号"
                allowClear
              />
            </Form.Item>
            <Button type="primary" onClick={handleSearch}>
              <Calendar className="w-4 h-4" />
              查询
            </Button>
                    </Form>
        </div>
      </div>

      {/* Logs List */}
      <div className="vben-card flex min-h-0 flex-1 flex-col">
        <div className="vben-card-header flex-shrink-0">
          <h2 className="vben-card-title">
            <KeyRound className="w-4 h-4 text-blue-500" />
            登录尝试记录
          </h2>
          <Tag color="blue" >{total} 条记录</Tag>
        </div>
        <DataTable
          columns={columns}
          dataSource={logs}
          rowKey="id"
          loading={loading}
          empty={{ icon: KeyRound, text: '暂无账号登录日志' }}
          pagination={{
            page: currentPage,
            pageSize,
            total,
            onPageChange: handlePageChange,
            onPageSizeChange: handlePageSizeChange,
          }}
        />
      </div>

      {/* 清理确认弹窗 */}
      <PermissionGate adminOnly>
        <ConfirmModal
          isOpen={clearMode !== null}
          title={clearMode === 'older_than_10d' ? '清理确认' : '清空确认'}
          message={
            clearMode === 'older_than_10d'
              ? '将删除 10 天前的全部账号登录日志（保留最近 10 天数据），此操作不可恢复，是否继续？'
              : '将清空全部账号登录日志（包含历史所有数据），此操作不可恢复，是否继续？'
          }
          confirmText={clearMode === 'older_than_10d' ? '清理' : '清空'}
          cancelText="取消"
          type="danger"
          loading={clearing}
          onConfirm={handleClear}
          onCancel={() => (clearing ? null : setClearMode(null))}
        />
      </PermissionGate>
    </div>
  )
}
