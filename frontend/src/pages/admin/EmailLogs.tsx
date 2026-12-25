/**
 * 邮件发送日志页面
 *
 * 功能：
 * 1. 展示系统每一次触发邮件发送的尝试（成功 / 失败 / 被限流或配置缺失都会有一条记录）
 * 2. 支持按收件邮箱关键字、触发操作、发送结果、时间区间筛选与后端分页
 * 3. 仅管理员可访问，菜单权限仅管理员（后端同样按管理员权限限制）
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { Tag } from '@/components/common/display/Tag'
import { Button } from '@/components/common/form/Button'
import { Input } from '@/components/common/form/Input'
import { Form } from '@/components/common/form/Form'
import { Loader2, Mail, RefreshCw, RotateCcw, Search } from 'lucide-react'

import {
  getEmailLogOptions,
  getEmailLogs,
  type EmailLog,
  type EmailLogOption,
  type EmailLogQuery,
} from '@/api/logs/emailLogs'
import { DataTable, type DataTableColumn } from '@/components/common/display/DataTable'
import { DatePicker } from '@/components/common/form/DatePicker'
import { PageLoading } from '@/components/common/feedback/Loading'
import { Select } from '@/components/common/form/Select'
import { useAuthStore } from '@/store/authStore'
import { useUIStore } from '@/store/uiStore'
import { formatDateTime } from '@/utils/date'
import { getApiErrorMessage } from '@/utils/request'

type LogFilters = Omit<EmailLogQuery, 'page' | 'page_size'>

export function EmailLogs() {
  const addToast = useUIStore((s) => s.addToast)
  const isAuthenticated = useAuthStore((s) => s.isAuthenticated)
  const token = useAuthStore((s) => s.token)
  const _hasHydrated = useAuthStore((s) => s._hasHydrated)

  const [loading, setLoading] = useState(true)
  const [logs, setLogs] = useState<EmailLog[]>([])

  // 查询条件
  const [recipientEmail, setRecipientEmail] = useState('')
  const [clientIp, setClientIp] = useState('')
  const [triggerOperation, setTriggerOperation] = useState('')
  const [sendResult, setSendResult] = useState('')
  const [startDate, setStartDate] = useState('')
  const [endDate, setEndDate] = useState('')
  const [appliedFilters, setAppliedFilters] = useState<LogFilters>({})
  const requestIdRef = useRef(0)

  // 筛选枚举（中文名称来自后端数据字典）
  const [triggerOperations, setTriggerOperations] = useState<EmailLogOption[]>([])
  const [sendResults, setSendResults] = useState<EmailLogOption[]>([])

  // 分页
  const [currentPage, setCurrentPage] = useState(1)
  const [pageSize, setPageSize] = useState(20)
  const [total, setTotal] = useState(0)

  const loadLogs = useCallback(
    async (
      nextPage: number,
      nextPageSize: number,
      filters: LogFilters = appliedFilters,
    ) => {
      if (!_hasHydrated || !isAuthenticated || !token) return
      const requestId = ++requestIdRef.current
      try {
        setLoading(true)
        const result = await getEmailLogs({
          page: nextPage,
          page_size: nextPageSize,
          ...filters,
        })
        if (requestId !== requestIdRef.current) return
        if (result.success) {
          setLogs(result.data?.list || [])
          setTotal(result.data?.total || 0)
          setCurrentPage(result.data?.page || nextPage)
          setPageSize(result.data?.page_size || nextPageSize)
        } else {
          setLogs([])
          setTotal(0)
          setCurrentPage(nextPage)
          setPageSize(nextPageSize)
          addToast({ type: 'error', message: result.message || '加载邮件发送日志失败' })
        }
      } catch (error) {
        if (requestId !== requestIdRef.current) return
        addToast({ type: 'error', message: getApiErrorMessage(error, '加载邮件发送日志失败') })
      } finally {
        if (requestId === requestIdRef.current) setLoading(false)
      }
    },
    [
      _hasHydrated,
      isAuthenticated,
      token,
      appliedFilters,
      addToast,
    ],
  )

  // 加载筛选枚举（失败时提示用户，不静默）
  const loadOptions = useCallback(async () => {
    if (!_hasHydrated || !isAuthenticated || !token) return
    try {
      const result = await getEmailLogOptions()
      if (result.success) {
        setTriggerOperations(result.data?.trigger_operations || [])
        setSendResults(result.data?.send_results || [])
      } else {
        addToast({ type: 'error', message: result.message || '加载邮件日志筛选项失败' })
      }
    } catch (error) {
      addToast({ type: 'error', message: getApiErrorMessage(error, '加载邮件日志筛选项失败') })
    }
  }, [_hasHydrated, isAuthenticated, token, addToast])

  // 初始化：加载枚举与第一页
  useEffect(() => {
    if (!_hasHydrated || !isAuthenticated || !token) return
    loadOptions()
    loadLogs(1, pageSize, {})
    // 仅在认证态变更时初始化加载
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [_hasHydrated, isAuthenticated, token])

  const handleSearch = () => {
    const filters = {
      recipient_email: recipientEmail.trim() || undefined,
      client_ip: clientIp.trim() || undefined,
      trigger_operation: triggerOperation || undefined,
      send_result: sendResult || undefined,
      start_date: startDate || undefined,
      end_date: endDate || undefined,
    }
    setAppliedFilters(filters)
    loadLogs(1, pageSize, filters)
  }

  const handleReset = () => {
    setRecipientEmail('')
    setClientIp('')
    setTriggerOperation('')
    setSendResult('')
    setStartDate('')
    setEndDate('')
    setAppliedFilters({})
    loadLogs(1, pageSize, {})
  }

  const handlePageChange = (nextPage: number) => {
    loadLogs(nextPage, pageSize, appliedFilters)
  }

  const handlePageSizeChange = (nextPageSize: number) => {
    loadLogs(1, nextPageSize, appliedFilters)
  }

  const renderSendResult = (success: boolean) => {
    const value = success ? 'success' : 'failure'
    const label = sendResults.find((option) => option.value === value)?.label || value
    return (
      <span
        className={
          success
            ? 'inline-block text-xs px-2 py-1 rounded whitespace-nowrap bg-green-100 text-green-700 dark:bg-green-900/30 dark:text-green-400'
            : 'inline-block text-xs px-2 py-1 rounded whitespace-nowrap bg-red-100 text-red-700 dark:bg-red-900/30 dark:text-red-400'
        }
      >
        {label}
      </span>
    )
  }

  // 触发操作中文名称统一取后端数据字典，未命中时回退展示原始值
  const renderTriggerOperation = (operation: string) => {
    const matched = triggerOperations.find((option) => option.value === operation)
    return matched?.label || operation || '-'
  }

  if (loading && logs.length === 0) {
    return <PageLoading />
  }

  const columns: DataTableColumn<EmailLog>[] = [
    {
      key: 'id',
      title: 'ID',
      minWidth: 70,
      className: 'whitespace-nowrap',
      render: (log) => log.id,
    },
    {
      key: 'owner_id',
      title: '触发用户',
      minWidth: 80,
      className: 'whitespace-nowrap',
      render: (log) => log.owner_id ?? '-',
    },
    {
      key: 'recipient_email',
      title: '收件邮箱',
      minWidth: 200,
      className: 'whitespace-nowrap',
      render: (log) => log.recipient_email || '-',
    },
    {
      key: 'trigger_operation',
      title: '触发操作',
      minWidth: 140,
      className: 'whitespace-nowrap',
      render: (log) => renderTriggerOperation(log.trigger_operation),
    },
    {
      key: 'success',
      title: '发送结果',
      minWidth: 90,
      className: 'whitespace-nowrap',
      render: (log) => renderSendResult(log.success),
    },
    {
      key: 'client_ip',
      title: '客户端IP',
      minWidth: 130,
      className: 'whitespace-nowrap',
      render: (log) => log.client_ip || '-',
    },
    {
      key: 'result_message',
      title: '结果说明',
      minWidth: 240,
      className: 'max-w-[320px] text-slate-500 dark:text-slate-400',
      render: (log) => (
        <span className="block truncate cursor-help" title={log.result_message || ''}>
          {log.result_message || '-'}
        </span>
      ),
    },
    {
      key: 'created_at',
      title: '发生时间',
      minWidth: 170,
      className: 'text-slate-500 dark:text-slate-400 text-sm whitespace-nowrap',
      render: (log) => formatDateTime(log.created_at),
    },
  ]

  return (
    // 页面整体锁定在可视区域内，列表卡片自适应收缩，避免整页上下滚动
    <div className="flex h-[calc(100vh-144px)] min-h-0 flex-col gap-4">
      {/* Header */}
      <div className="flex-shrink-0 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
        <div>
          <h1 className="page-title">邮件日志</h1>
          <p className="page-description">
            查看系统每一次触发邮件发送的结果（成功 / 失败 / 被限流或配置缺失，仅管理员可见）
          </p>
        </div>
        <div className="flex gap-3 flex-wrap">
          <Button type="default" onClick={() => loadLogs(currentPage, pageSize)} disabled={loading}>
            {loading ? <Loader2 className="w-4 h-4 animate-spin" /> : <RefreshCw className="w-4 h-4" />}
            刷新
          </Button>
        </div>
      </div>

      {/* 查询条件 */}
      <div className="vben-card flex-shrink-0">
        <div className="vben-card-body">
                    <Form layout="vertical" className="items-end flex-wrap flex gap-4">
                        <Form.Item
              label="收件邮箱"
              className="min-w-[200px]"
            >
              <Input
                type="text"
                value={recipientEmail}
                onChange={(event) => setRecipientEmail(event.target.value)}
                placeholder="邮箱关键字"
              />
            </Form.Item>
                        <Form.Item
              label="客户端 IP"
              htmlFor="email-log-client-ip"
              className="min-w-[200px]"
            >
              <Input
                id="email-log-client-ip"
                type="text"
                value={clientIp}
                onChange={(event) => setClientIp(event.target.value)}
                placeholder="完整 IP 或地址片段"
              />
            </Form.Item>
                        <Form.Item
              label="触发操作"
              className="w-[170px]"
            >
              <Select
                value={triggerOperation}
                onChange={setTriggerOperation}
                options={[
                  ...triggerOperations.map((option) => ({
                    value: option.value,
                    label: option.label,
                    key: option.value,
                  })),
                ]}
                placeholder="全部操作"
              />
            </Form.Item>
                        <Form.Item
              label="发送结果"
              className="w-[140px]"
            >
              <Select
                value={sendResult}
                onChange={setSendResult}
                options={[
                  ...sendResults.map((option) => ({
                    value: option.value,
                    label: option.label,
                    key: option.value,
                  })),
                ]}
                placeholder="全部结果"
              />
            </Form.Item>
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
            <Button type="primary" onClick={handleSearch} disabled={loading}>
              <Search className="w-4 h-4" />
              查询
            </Button>
            <Button type="default" onClick={handleReset} disabled={loading}>
              <RotateCcw className="w-4 h-4" />
              重置
            </Button>
                    </Form>
        </div>
      </div>

      {/* 日志列表 */}
      <div className="vben-card flex min-h-0 flex-1 flex-col">
        <div className="vben-card-header flex-shrink-0">
          <h2 className="vben-card-title">
            <Mail className="w-4 h-4 text-blue-500" />
            邮件发送记录
          </h2>
          <Tag color="blue" >{total} 条记录</Tag>
        </div>

        {/* 表格容器：固定高度 + 内部滚动 + 表头吸顶 */}
        <DataTable
          columns={columns}
          dataSource={logs}
          rowKey="id"
          loading={loading}
          empty={{ icon: Mail, text: '暂无邮件发送日志' }}
          pagination={{
            page: currentPage,
            pageSize,
            total,
            onPageChange: handlePageChange,
            onPageSizeChange: handlePageSizeChange,
          }}
        />
      </div>
    </div>
  )
}
