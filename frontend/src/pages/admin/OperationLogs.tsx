import { useEffect, useState } from 'react'
import { Tag } from '@/components/common/display/Tag'
import { Input } from '@/components/common/form/Input'
import { Button } from '@/components/common/form/Button'
import { Form } from '@/components/common/form/Form'
import { ScrollText, RefreshCw, Search, Loader2, X } from 'lucide-react'
import { getOperationLogs, type OperationLogItem } from '@/api/system/admin'
import { useUIStore } from '@/store/uiStore'
import { DataTable, type DataTableColumn } from '@/components/common/display/DataTable'
import { OPERATION_ACTION_META } from '@/constants/enums'
import { PageLoading } from '@/components/common/feedback/Loading'
import { Select } from '@/components/common/form/Select'
import { getApiErrorMessage } from '@/utils/request'

const MODULE_OPTIONS = [
  { value: 'accounts', label: '账号管理' },
  { value: 'items', label: '商品管理' },
  { value: 'orders', label: '订单管理' },
  { value: 'cards', label: '卡券管理' },
  { value: 'group-buy-codes', label: '团购券码' },
  { value: 'online-chat-new', label: '在线聊天' },
  { value: 'keywords', label: '关键词回复' },
  { value: 'prompt-templates', label: '提示词模板' },
  { value: 'message-filters', label: '消息过滤' },
  { value: 'blacklist', label: '黑名单管理' },
  { value: 'product-publish', label: '商品发布' },
  { value: 'product-monitor', label: '商品监控' },
  { value: 'distribution', label: '分销管理' },
  { value: 'notification-channels', label: '通知渠道' },
  { value: 'message-notifications', label: '消息通知' },
  { value: 'admin', label: '管理员功能' },
  { value: 'settings', label: '系统设置' },
]

const ACTION_OPTIONS = [
  { value: 'create', label: '新增' },
  { value: 'update', label: '修改' },
  { value: 'delete', label: '删除' },
  { value: 'other', label: '其他' },
]

const SUCCESS_OPTIONS = [
  { value: 'true', label: '成功' },
  { value: 'false', label: '失败' },
]

export function OperationLogs() {
  const addToast = useUIStore((s) => s.addToast)
  const [logs, setLogs] = useState<OperationLogItem[]>([])
  const [total, setTotal] = useState(0)
  const [loading, setLoading] = useState(true)
  const [page, setPage] = useState(1)
  const [pageSize, setPageSize] = useState(20)

  const [module, setModule] = useState('')
  const [action, setAction] = useState('')
  const [success, setSuccess] = useState('')
  const [keyword, setKeyword] = useState('')
  const [appliedKeyword, setAppliedKeyword] = useState('')

  const loadLogs = async (targetPage = page) => {
    setLoading(true)
    try {
      const result = await getOperationLogs({
        page: targetPage,
        pageSize,
        module: module || undefined,
        action: action || undefined,
        success: success === '' ? undefined : success === 'true',
        keyword: appliedKeyword || undefined,
      })
      if (result.success && result.data) {
        setLogs(result.data.logs)
        setTotal(result.data.total)
      } else {
        addToast({ type: 'error', message: result.message || '加载操作日志失败' })
      }
    } catch (error) {
      addToast({ type: 'error', message: getApiErrorMessage(error, '加载操作日志失败') })
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    loadLogs(page)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [page, pageSize, module, action, success, appliedKeyword])

  const handleSearch = () => {
    setAppliedKeyword(keyword.trim())
    setPage(1)
  }

  const handleReset = () => {
    setKeyword('')
    setAppliedKeyword('')
    setModule('')
    setAction('')
    setSuccess('')
    setPage(1)
  }

  if (loading && logs.length === 0) {
    return <PageLoading />
  }

  const columns: DataTableColumn<OperationLogItem>[] = [
    {
      key: 'created_at',
      title: '时间',
      className: 'whitespace-nowrap text-slate-500 dark:text-slate-400',
      render: (log) => (log.created_at ? log.created_at.replace('T', ' ').slice(0, 19) : '-'),
    },
    {
      key: 'operator_name',
      title: '操作者',
      className: 'font-medium',
      render: (log) => log.operator_name || (log.owner_id ? `#${log.owner_id}` : '未登录'),
    },
    {
      key: 'module',
      title: '模块',
      className: 'text-slate-500 dark:text-slate-400',
      render: (log) => log.module || '-',
    },
    {
      key: 'action',
      title: '动作',
      render: (log) => (
        <Tag color={OPERATION_ACTION_META[log.action]?.className || 'badge-gray'}>
          {OPERATION_ACTION_META[log.action]?.label || log.action}
        </Tag>
      ),
    },
    {
      key: 'request',
      title: '请求',
      className: 'max-w-[280px]',
      render: (log) => (
        <div className="truncate font-mono text-xs text-slate-500 dark:text-slate-400" title={log.request_path || ''}>
          {log.http_method} {log.request_path}
        </div>
      ),
    },
    {
      key: 'target',
      title: '目标',
      className: 'text-slate-500 dark:text-slate-400',
      render: (log) => log.target || '-',
    },
    {
      key: 'success',
      title: '结果',
      render: (log) => (
        <>
          <Tag color={log.success ? 'badge-success' : 'badge-warning'}>
            {log.success ? '成功' : '失败'}
          </Tag>
          {!log.success && log.message && (
            <span className="ml-1 text-xs text-slate-400">{log.message}</span>
          )}
        </>
      ),
    },
    {
      key: 'duration_ms',
      title: '耗时',
      className: 'tabular-nums text-slate-500 dark:text-slate-400',
      render: (log) => (log.duration_ms != null ? `${log.duration_ms}ms` : '-'),
    },
    {
      key: 'client_ip',
      title: 'IP',
      className: 'text-slate-500 dark:text-slate-400',
      render: (log) => log.client_ip || '-',
    },
  ]

  return (
    <div className="flex h-[calc(100vh-144px)] min-h-0 flex-col gap-4">
      <div className="flex-shrink-0 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
        <div>
          <h1 className="page-title">操作审计日志</h1>
          <p className="page-description">记录系统用户的写操作，用于事后追溯</p>
        </div>
        <div className="flex gap-3">
          <Button type="default" onClick={() => loadLogs(page)} disabled={loading}>
            {loading ? <Loader2 className="w-4 h-4 animate-spin" /> : <RefreshCw className="w-4 h-4" />}
            刷新
          </Button>
        </div>
      </div>

      {/* 筛选区 */}
      <div className="vben-card flex-shrink-0 p-4">
                <Form layout="vertical" className="items-end flex-wrap flex gap-3">
                    <Form.Item
            label="模块"
            className="w-[150px] shrink-0"
          >
            <Select value={module} onChange={setModule} options={MODULE_OPTIONS} placeholder="全部模块" />
          </Form.Item>
                    <Form.Item
            label="动作"
            className="w-[130px] shrink-0"
          >
            <Select value={action} onChange={setAction} options={ACTION_OPTIONS} placeholder="全部动作" />
          </Form.Item>
                    <Form.Item
            label="结果"
            className="w-[130px]"
          >
            <Select value={success} onChange={setSuccess} options={SUCCESS_OPTIONS} placeholder="全部结果" />
          </Form.Item>
                    <Form.Item
            label="关键字"
            className="min-w-[200px] flex-1"
          >
            <div className="relative">
              <Search className="absolute left-2.5 top-1/2 -translate-y-1/2 w-4 h-4 text-slate-400 pointer-events-none" />
              <Input
                type="text"
                value={keyword}
                onChange={(e) => setKeyword(e.target.value)}
                onKeyDown={(e) => e.key === 'Enter' && handleSearch()}
                placeholder="操作者 / 路径"
                className="w-full pl-8 pr-8"
              />
              {keyword && (
                <Button type="ghost"
                  
                  onClick={() => setKeyword('')}
                  className="!p-1 absolute right-2 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600 dark:hover:text-slate-200"
                >
                  <X className="w-4 h-4" />
                </Button>
              )}
            </div>
          </Form.Item>
          <div className="flex gap-2">
            <Button type="primary" onClick={handleSearch}>
              <Search className="w-4 h-4" />
              查询
            </Button>
            <Button type="default" onClick={handleReset}>重置</Button>
          </div>
                </Form>
      </div>

      <div className="vben-card flex min-h-0 flex-1 flex-col">
        <div className="vben-card-header flex-shrink-0 flex items-center justify-between">
          <h2 className="vben-card-title">
            <ScrollText className="w-4 h-4" />
            操作记录
          </h2>
          <Tag color="blue" className="whitespace-nowrap">{total} 条</Tag>
        </div>
        <DataTable
          columns={columns}
          dataSource={logs}
          rowKey="id"
          loading={loading}
          empty={{ icon: ScrollText, text: '暂无操作记录' }}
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
    </div>
  )
}

export default OperationLogs