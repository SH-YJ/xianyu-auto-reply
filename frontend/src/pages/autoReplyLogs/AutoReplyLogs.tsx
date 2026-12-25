import { useEffect, useMemo, useState } from 'react'
import { Tag } from '@/components/common/display/Tag'
import { Button } from '@/components/common/form/Button'
import { Input } from '@/components/common/form/Input'
import { Form } from '@/components/common/form/Form'
import {
  AUTO_REPLY_STRATEGY_LABELS,
  AUTO_REPLY_DEFAULT_SCOPE_LABELS,
  AUTO_REPLY_MODE_LABELS,
  AUTO_REPLY_MATCHED_RULE_TYPE_LABELS,
  AUTO_REPLY_DECISION_REASON_LABELS,
  AUTO_REPLY_SEND_STATUS_LABELS,
  AUTO_REPLY_SEND_STATUS_CLASSES,
} from '@/constants/enums'
import { Calendar, MessageSquare, RefreshCw } from 'lucide-react'
import { getAccountDetails } from '@/api/accounts/accounts'
import { getAutoReplyLogs, type AutoReplyLogItem } from '@/api/chat/autoReplyLogs'
import { DatePicker } from '@/components/common/form/DatePicker'
import { Select } from '@/components/common/form/Select'
import { PageLoading } from '@/components/common/feedback/Loading'
import { DataTable, type DataTableColumn } from '@/components/common/display/DataTable'
import { useUIStore } from '@/store/uiStore'
import { getApiErrorMessage } from '@/utils/request'
import type { AccountDetail } from '@/types'

const PAGE_SIZE_OPTIONS = [10, 20, 50, 100]











function formatDateTime(value?: string | null) {
  if (!value) {
    return '-'
  }
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) {
    return value
  }
  return date.toLocaleString('zh-CN', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  })
}

function buildStrategyLabel(log: AutoReplyLogItem) {
  if (log.reply_strategy === 'default' && log.default_reply_scope) {
    return AUTO_REPLY_DEFAULT_SCOPE_LABELS[log.default_reply_scope] || `默认回复(${log.default_reply_scope})`
  }
  return AUTO_REPLY_STRATEGY_LABELS[log.reply_strategy] || log.reply_strategy || '-'
}

function buildReplyModeLabel(value?: string | null) {
  if (!value) {
    return '-'
  }
  return AUTO_REPLY_MODE_LABELS[value] || value
}

function buildMatchedRuleTypeLabel(value?: string | null) {
  if (!value) {
    return '-'
  }
  return AUTO_REPLY_MATCHED_RULE_TYPE_LABELS[value] || value
}

function buildDecisionReasonLabel(value?: string | null) {
  if (!value) {
    return '-'
  }
  return AUTO_REPLY_DECISION_REASON_LABELS[value] || value
}





function buildSendStatusLabel(value?: string | null) {
  const key = value || 'unknown'
  const label = AUTO_REPLY_SEND_STATUS_LABELS[key] || key
  const cls = AUTO_REPLY_SEND_STATUS_CLASSES[key] || AUTO_REPLY_SEND_STATUS_CLASSES.unknown
  return <span className={`font-medium ${cls}`}>{label}</span>
}

function renderText(value?: string | null) {
  if (!value) {
    return '-'
  }
  return value
}

export function AutoReplyLogs() {
  const addToast = useUIStore((s) => s.addToast)
  const today = new Date().toISOString().split('T')[0]
  const [loading, setLoading] = useState(true)
  const [accountsLoading, setAccountsLoading] = useState(true)
  const [logs, setLogs] = useState<AutoReplyLogItem[]>([])
  const [accounts, setAccounts] = useState<AccountDetail[]>([])
  const [selectedAccount, setSelectedAccount] = useState('')
  const [selectedItemId, setSelectedItemId] = useState('')
  const [selectedRuleType, setSelectedRuleType] = useState('')
  const [selectedSendStatus, setSelectedSendStatus] = useState('')
  const [messageType, setMessageType] = useState('auto_reply')
  const [startDate, setStartDate] = useState(today)
  const [endDate, setEndDate] = useState(today)
  const [page, setPage] = useState(1)
  const [pageSize, setPageSize] = useState(20)
  const [total, setTotal] = useState(0)
  const [totalPages, setTotalPages] = useState(0)

  const accountOptions = useMemo(
    () => [
      ...accounts.map((account) => ({
        value: account.id,
        label: account.note ? `${account.id} (${account.note})` : account.id,
        key: account.pk?.toString() || account.id,
      })),
    ],
    [accounts]
  )

  const loadAccounts = async () => {
    try {
      setAccountsLoading(true)
      const data = await getAccountDetails()
      setAccounts(data)
    } catch (error) {
      addToast({ type: 'error', message: getApiErrorMessage(error, '加载账号列表失败') })
    } finally {
      setAccountsLoading(false)
    }
  }

  const loadLogs = async (nextPage: number = page, nextPageSize: number = pageSize) => {
    try {
      setLoading(true)
      const result = await getAutoReplyLogs({
        account_id: selectedAccount || undefined,
        item_id: selectedItemId.trim() || undefined,
        start_date: startDate || undefined,
        end_date: endDate || undefined,
        matched_rule_type: messageType === 'auto_delivery' ? undefined : (selectedRuleType || undefined),
        send_status: selectedSendStatus || undefined,
        message_type: messageType,
        page: nextPage,
        page_size: nextPageSize,
      })
      if (result.success) {
        setLogs(result.data || [])
        setPage(result.page)
        setPageSize(result.page_size)
        setTotal(result.total)
        setTotalPages(result.total_pages)
        return
      }
      setLogs([])
      setTotal(0)
      setTotalPages(0)
      addToast({ type: 'error', message: result.message || '加载消息日志失败' })
    } catch (error) {
      setLogs([])
      setTotal(0)
      setTotalPages(0)
      addToast({ type: 'error', message: getApiErrorMessage(error, '加载消息日志失败') })
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    loadAccounts()
  }, [])

  useEffect(() => {
    loadLogs(1, pageSize)
  }, [])

  const handleSearch = () => {
    loadLogs(1, pageSize)
  }

  const handlePageChange = (nextPage: number) => {
    if (nextPage < 1 || nextPage > totalPages) {
      return
    }
    loadLogs(nextPage, pageSize)
  }

  const handlePageSizeChange = (nextPageSize: number) => {
    loadLogs(1, nextPageSize)
  }

  if ((loading && logs.length === 0) || accountsLoading) {
    return <PageLoading />
  }

  const columns: DataTableColumn<AutoReplyLogItem>[] = [
    {
      key: 'owner',
      title: '所属用户',
      className: 'align-top min-w-[140px]',
      render: (log) => (
        <>
          <div>{renderText(log.owner_username)}</div>
          <div className="text-xs text-slate-500 dark:text-slate-400">{renderText(log.owner_id?.toString())}</div>
        </>
      ),
    },
    {
      key: 'account',
      title: '账号',
      className: 'align-top min-w-[180px]',
      render: (log) => (
        <>
          <div className="font-medium text-blue-600 dark:text-blue-400">{renderText(log.account_id)}</div>
          <div className="text-xs text-slate-500 dark:text-slate-400">{renderText(log.account_name)}</div>
        </>
      ),
    },
    {
      key: 'sender',
      title: '发送方',
      className: 'align-top min-w-[180px]',
      render: (log) => (
        <>
          <div>{renderText(log.sender_user_name)}</div>
          <div className="text-xs text-slate-500 dark:text-slate-400">{renderText(log.sender_user_id)}</div>
        </>
      ),
    },
    {
      key: 'item_title',
      title: '商品',
      className: 'align-top min-w-[220px]',
      render: (log) => <div className="font-medium">{renderText(log.item_title)}</div>,
    },
    {
      key: 'item_id',
      title: '商品 ID',
      className: 'align-top min-w-[180px] break-all',
      render: (log) => renderText(log.item_id),
    },
    {
      key: 'order_no',
      title: '订单号',
      className: 'align-top min-w-[180px] break-all',
      render: (log) => renderText(log.order_no),
    },
    {
      key: 'strategy',
      title: '策略',
      className: 'align-top whitespace-nowrap',
      render: (log) => buildStrategyLabel(log),
    },
    {
      key: 'reply_mode',
      title: '回复类型',
      className: 'align-top whitespace-nowrap',
      render: (log) => buildReplyModeLabel(log.reply_mode),
    },
    {
      key: 'matched_keyword',
      title: '命中关键词',
      className: 'align-top min-w-[160px] break-all',
      render: (log) => renderText(log.matched_keyword),
    },
    {
      key: 'matched_rule_type',
      title: '规则类型',
      className: 'align-top whitespace-nowrap',
      render: (log) => buildMatchedRuleTypeLabel(log.matched_rule_type),
    },
    {
      key: 'source_message_time',
      title: '收到消息时间',
      className: 'align-top whitespace-nowrap',
      render: (log) => formatDateTime(log.source_message_time),
    },
    {
      key: 'source_message',
      title: '收到消息',
      className: 'align-top min-w-[260px] max-w-[320px] whitespace-pre-wrap break-words',
      render: (log) => renderText(log.source_message),
    },
    {
      key: 'reply_text',
      title: '回复内容',
      className: 'align-top min-w-[300px] max-w-[360px] whitespace-pre-wrap break-words',
      render: (log) => (
        <>
          <div>{renderText(log.reply_text)}</div>
          {log.reply_image_url ? (
            <div className="mt-1 text-xs text-blue-600 dark:text-blue-400 break-all">{log.reply_image_url}</div>
          ) : null}
        </>
      ),
    },
    {
      key: 'send_status',
      title: '发送状态',
      className: 'align-top whitespace-nowrap',
      render: (log) => buildSendStatusLabel(log.send_status),
    },
    {
      key: 'send_fail_reason',
      title: '发送失败原因',
      className: 'align-top min-w-[220px] max-w-[320px] whitespace-pre-wrap break-words text-red-600 dark:text-red-400',
      render: (log) => renderText(log.send_fail_reason),
    },
    {
      key: 'ai_model',
      title: 'AI模型',
      className: 'align-top min-w-[180px]',
      render: (log) => (
        <>
          <div>{renderText(log.ai_model_name)}</div>
          <div className="text-xs text-slate-500 dark:text-slate-400">{renderText(log.ai_provider_name)}</div>
        </>
      ),
    },
    {
      key: 'chat_id',
      title: '会话ID',
      className: 'align-top min-w-[180px] break-all',
      render: (log) => renderText(log.chat_id),
    },
    {
      key: 'source_message_id',
      title: '消息ID',
      className: 'align-top min-w-[180px] break-all',
      render: (log) => renderText(log.source_message_id),
    },
    {
      key: 'decision_reason',
      title: '决策原因',
      className: 'align-top min-w-[180px] break-all',
      render: (log) => buildDecisionReasonLabel(log.decision_reason),
    },
    {
      key: 'created_at',
      title: '创建时间',
      className: 'align-top whitespace-nowrap',
      render: (log) => formatDateTime(log.created_at),
    },
  ]

  return (
    // 页面整体锁定在可视区域内，列表卡片自适应收缩，避免整页上下滚动
    <div className="flex h-[calc(100vh-144px)] min-h-0 flex-col gap-4">
      <div className="page-header flex-between flex-shrink-0">
        <div>
          <h1 className="page-title">消息日志</h1>
          <p className="page-description">查看账号自动回复成功明细，口径与账号管理今日回复一致</p>
        </div>
        <Button type="default" onClick={() => loadLogs()} disabled={loading}>
          <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} />
          刷新
        </Button>
      </div>

      <div className="vben-card flex-shrink-0">
        <div className="vben-card-body">
                    <Form layout="vertical" className="items-end flex-wrap flex gap-4">
                        <Form.Item
              label="筛选账号"
              className="w-[220px] shrink-0"
            >
              <Select
                value={selectedAccount}
                onChange={setSelectedAccount}
                options={accountOptions}
                placeholder="全部账号"
                allowClear
              />
            </Form.Item>
                        <Form.Item
              label="商品 ID"
              className="min-w-[220px]"
            >
              <Input
                type="text"
                value={selectedItemId}
                onChange={(e) => setSelectedItemId(e.target.value)}
                placeholder="请输入商品 ID"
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
                        <Form.Item
              label="消息类型"
              className="w-[160px]"
            >
              <Select
                value={messageType}
                onChange={setMessageType}
                options={[
                  { value: 'auto_reply', label: '自动回复' },
                  { value: 'auto_delivery', label: '自动发货' },
                ]}
                placeholder="全部类型"
              />
            </Form.Item>
            {messageType !== 'auto_delivery' && (
                            <Form.Item
                label="规则类型"
                className="w-[160px]"
              >
                <Select
                  value={selectedRuleType}
                  onChange={setSelectedRuleType}
                  options={[
                    { value: 'keyword_item', label: '商品关键词' },
                    { value: 'keyword_common', label: '通用关键词' },
                    { value: 'ai', label: 'AI回复' },
                    { value: 'default_item', label: '商品默认回复' },
                    { value: 'default_account', label: '账号默认回复' },
                  ]}
                  placeholder="全部类型"
                />
              </Form.Item>
            )}
                        <Form.Item
              label="发送状态"
              className="w-[160px]"
            >
              <Select
                value={selectedSendStatus}
                onChange={setSelectedSendStatus}
                options={[
                  { value: 'success', label: '发送成功' },
                  { value: 'failed', label: '发送失败' },
                  { value: 'unknown', label: '待确认' },
                  { value: 'timeout', label: '超时' },
                  { value: 'paused', label: '暂停回复' },
                ]}
                placeholder="全部状态"
              />
            </Form.Item>
            <Button type="primary" onClick={handleSearch}>
              <Calendar className="w-4 h-4" />
              查询
            </Button>
                    </Form>
        </div>
      </div>

      <div className="vben-card flex min-h-0 flex-1 flex-col">
        <div className="vben-card-header flex-shrink-0 flex-between">
          <h2 className="vben-card-title">
            <MessageSquare className="w-4 h-4 text-blue-500" />
            回复明细
          </h2>
          <Tag color="blue" >{total} 条记录</Tag>
        </div>
        <DataTable
          columns={columns}
          dataSource={logs}
          rowKey="id"
          loading={loading}
          scrollX={1900}
          empty={{ text: '暂无消息日志' }}
          pagination={{
            page,
            pageSize,
            total,
            pageSizeOptions: PAGE_SIZE_OPTIONS,
            onPageChange: handlePageChange,
            onPageSizeChange: handlePageSizeChange,
          }}
        />
      </div>
    </div>
  )
}