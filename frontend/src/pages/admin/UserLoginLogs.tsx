/**
 * 用户登录日志页面
 *
 * 功能：
 * 1. 展示系统用户登录本系统的每一次尝试（成功 / 失败都会有一条记录）
 * 2. 支持按关键字（登录账号）、客户端 IP、登录方式、时间区间筛选与后端分页
 * 3. 仅管理员可访问，可查看全部用户的登录记录（由后端按权限限制）
 */
import { useEffect, useState } from 'react'
import { Tag } from '@/components/common/display/Tag'
import { Button } from '@/components/common/form/Button'
import { Input } from '@/components/common/form/Input'
import { Form } from '@/components/common/form/Form'
import { Loader2, LogIn, RefreshCw, RotateCcw, Search } from 'lucide-react'

import { getUserLoginLogs, LOGIN_METHOD_LABELS, type UserLoginLog } from '@/api/logs/userLoginLogs'
import { DataTable, type DataTableColumn } from '@/components/common/display/DataTable'
import { DatePicker } from '@/components/common/form/DatePicker'
import { PageLoading } from '@/components/common/feedback/Loading'
import { Select } from '@/components/common/form/Select'
import { useAuthStore } from '@/store/authStore'
import { useUIStore } from '@/store/uiStore'
import { getApiErrorMessage } from '@/utils/request'

// 登录方式下拉选项（中文名称统一来自 api 模块，避免页面硬编码）
const LOGIN_METHOD_OPTIONS = Object.entries(LOGIN_METHOD_LABELS).map(([value, label]) => ({ value, label }))

export function UserLoginLogs() {
  const addToast = useUIStore((s) => s.addToast)
  const isAuthenticated = useAuthStore((s) => s.isAuthenticated)
  const token = useAuthStore((s) => s.token)
  const _hasHydrated = useAuthStore((s) => s._hasHydrated)

  const [loading, setLoading] = useState(true)
  const [logs, setLogs] = useState<UserLoginLog[]>([])

  // 查询条件
  const [keyword, setKeyword] = useState('')
  const [clientIp, setClientIp] = useState('')
  const [loginMethod, setLoginMethod] = useState('')
  const [startDate, setStartDate] = useState('')
  const [endDate, setEndDate] = useState('')

  // 分页
  const [currentPage, setCurrentPage] = useState(1)
  const [pageSize, setPageSize] = useState(20)
  const [total, setTotal] = useState(0)

  const loadLogs = async (
    nextPage: number = currentPage,
    nextPageSize: number = pageSize,
    // 支持显式传入筛选条件（重置时传空对象），避免用到闭包里的旧状态
    overrideFilters?: { keyword?: string; client_ip?: string; login_method?: string; start_date?: string; end_date?: string },
  ) => {
    if (!_hasHydrated || !isAuthenticated || !token) return
    const filters = overrideFilters ?? {
      keyword: keyword.trim() || undefined,
      login_method: loginMethod || undefined,
      start_date: startDate || undefined,
      end_date: endDate || undefined,
    }
    try {
      setLoading(true)
      const result = await getUserLoginLogs({
        page: nextPage,
        pageSize: nextPageSize,
        ...filters,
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
        addToast({ type: 'error', message: result.message || '加载用户登录日志失败' })
      }
    } catch (error) {
      addToast({ type: 'error', message: getApiErrorMessage(error, '加载用户登录日志失败') })
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    if (!_hasHydrated || !isAuthenticated || !token) return
    loadLogs(1, pageSize)
    // 仅在认证态变更时初始化加载
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [_hasHydrated, isAuthenticated, token])

  // 查询按钮
  const handleSearch = () => {
    loadLogs(1, pageSize, {
      keyword: keyword.trim() || undefined,
      client_ip: clientIp.trim() || undefined,
      login_method: loginMethod || undefined,
      start_date: startDate || undefined,
      end_date: endDate || undefined,
    })
  }

  // 重置按钮
  const handleReset = () => {
    setKeyword('')
    setClientIp('')
    setLoginMethod('')
    setStartDate('')
    setEndDate('')
    // 重置后按空条件重新查询（显式传空筛选，避免用到闭包里的旧状态）
    loadLogs(1, pageSize, {})
  }

  // 分页计算
  const totalPages = Math.ceil(total / pageSize)

  const handlePageChange = (nextPage: number) => {
    if (nextPage < 1 || nextPage > totalPages) return
    loadLogs(nextPage, pageSize)
  }

  const handlePageSizeChange = (nextPageSize: number) => {
    loadLogs(1, nextPageSize)
  }

  const renderResult = (success: boolean) => (
    <span
      className={
        success
          ? 'inline-block text-xs px-2 py-1 rounded whitespace-nowrap bg-green-100 text-green-700 dark:bg-green-900/30 dark:text-green-400'
          : 'inline-block text-xs px-2 py-1 rounded whitespace-nowrap bg-red-100 text-red-700 dark:bg-red-900/30 dark:text-red-400'
      }
    >
      {success ? '成功' : '失败'}
    </span>
  )

  const renderLoginMethod = (method: string) => LOGIN_METHOD_LABELS[method] || method || '-'

  if (loading && logs.length === 0) {
    return <PageLoading />
  }

  const columns: DataTableColumn<UserLoginLog>[] = [
    {
      key: 'owner_id',
      title: '用户ID',
      minWidth: 80,
      className: 'whitespace-nowrap',
      render: (log) => log.owner_id ?? '-',
    },
    {
      key: 'login_account',
      title: '登录账号',
      minWidth: 160,
      className: 'whitespace-nowrap',
      render: (log) => log.login_account || '-',
    },
    {
      key: 'login_method',
      title: '登录方式',
      minWidth: 110,
      className: 'whitespace-nowrap',
      render: (log) => renderLoginMethod(log.login_method),
    },
    {
      key: 'success',
      title: '登录结果',
      minWidth: 80,
      className: 'whitespace-nowrap',
      render: (log) => renderResult(log.success),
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
      minWidth: 220,
      className: 'max-w-[320px] text-slate-500 dark:text-slate-400',
      render: (log) => (
        <span className="block truncate cursor-help" title={log.result_message || ''}>
          {log.result_message || '-'}
        </span>
      ),
    },
    {
      key: 'created_at',
      title: '时间',
      minWidth: 170,
      className: 'text-slate-500 dark:text-slate-400 text-sm whitespace-nowrap',
      render: (log) => (log.created_at ? new Date(log.created_at).toLocaleString() : '-'),
    },
  ]

  return (
    // 页面整体锁定在可视区域内，列表卡片自适应收缩，避免整页上下滚动
    <div className="flex h-[calc(100vh-144px)] min-h-0 flex-col gap-4">
      {/* Header */}
      <div className="flex-shrink-0 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
        <div>
          <h1 className="page-title">用户登录日志</h1>
          <p className="page-description">
            查看系统用户登录本系统的每一次尝试结果（仅管理员可见）
          </p>
        </div>
        <div className="flex gap-3 flex-wrap">
          <Button type="default" onClick={() => loadLogs()} disabled={loading}>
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
              label="关键字"
              className="min-w-[200px]"
            >
              <Input
                type="text"
                value={keyword}
                onChange={(e) => setKeyword(e.target.value)}
                placeholder="登录账号 / 用户ID"
              />
            </Form.Item>
                        <Form.Item
              label="客户端 IP"
              htmlFor="user-login-client-ip"
              className="min-w-[200px]"
            >
              <Input
                id="user-login-client-ip"
                type="text"
                value={clientIp}
                onChange={(e) => setClientIp(e.target.value)}
                placeholder="完整 IP 或地址片段"
              />
            </Form.Item>
                        <Form.Item
              label="登录方式" className="w-[150px] shrink-0">
              <Select
                value={loginMethod}
                onChange={setLoginMethod}
                options={[
                  ...LOGIN_METHOD_OPTIONS.map((opt) => ({
                    value: opt.value,
                    label: opt.label,
                    key: opt.value,
                  })),
                ]}
                placeholder="全部方式"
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
            <Button type="primary" onClick={handleSearch}>
              <Search className="w-4 h-4" />
              查询
            </Button>
            <Button type="default" onClick={handleReset}>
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
            <LogIn className="w-4 h-4 text-blue-500" />
            登录记录
          </h2>
          <Tag color="blue" >{total} 条记录</Tag>
        </div>

        {/* 表格容器：固定高度 + 内部滚动 + 表头吸顶；无数据时空状态居中 */}
        <DataTable
          columns={columns}
          dataSource={logs}
          rowKey="id"
          loading={loading}
          empty={{ icon: LogIn, text: '暂无用户登录日志' }}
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