/**
 * 商品定时发布规则列表页。
 *
 * 支持规则新建、按名称查询、分页展示及启用规则的自动执行。
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { Tag } from '@/components/common/display/Tag'
import { Button } from '@/components/common/form/Button'
import { Input } from '@/components/common/form/Input'
import { Form } from '@/components/common/form/Form'
import { CalendarClock, Plus, Search, TimerReset } from 'lucide-react'
import { getScheduledPublishRules, type ScheduledPublishRule } from '@/api/publish/scheduledPublish'
import { Loading } from '@/components/common/feedback/Loading'
import { DataTable, type DataTableColumn } from '@/components/common/display/DataTable'
import { useUIStore } from '@/store/uiStore'
import { getApiErrorMessage } from '@/utils/apiError'
import { ScheduledPublishRuleModal } from './ScheduledPublishRuleModal'
import { ScheduledPublishRecordsModal } from './ScheduledPublishRecordsModal'

const formatInterval = (minutes: number): string => `${minutes}分钟`

const formatDateTime = (value?: string | null): string => value ? value.replace('T', ' ') : '-'

const formatTimeRange = (start: string, end: string): string =>
  start && end ? `${start} - ${end}` : '配置待补全'

const formatIntervalRange = (minimum: number, maximum: number): string =>
  minimum > 0 && maximum > 0
    ? `${formatInterval(minimum)} - ${formatInterval(maximum)}`
    : '配置待补全'

export function ScheduledPublishRules() {
  const addToast = useUIStore((s) => s.addToast)
  const [rules, setRules] = useState<ScheduledPublishRule[]>([])
  const [page, setPage] = useState(1)
  const [pageSize, setPageSize] = useState(20)
  const [total, setTotal] = useState(0)
  const [totalPages, setTotalPages] = useState(0)
  const [keywordDraft, setKeywordDraft] = useState('')
  const [appliedKeyword, setAppliedKeyword] = useState('')
  const [loading, setLoading] = useState(true)
  const [showCreateModal, setShowCreateModal] = useState(false)
  const [editingRule, setEditingRule] = useState<ScheduledPublishRule | null>(null)
  const [recordsModal, setRecordsModal] = useState<{
    rule: ScheduledPublishRule
    type: 'publish' | 'trigger'
  } | null>(null)
  const requestSequenceRef = useRef(0)

  const loadRules = useCallback(async (
    nextPage: number,
    nextPageSize = pageSize,
    keyword = appliedKeyword,
  ) => {
    const requestSequence = requestSequenceRef.current + 1
    requestSequenceRef.current = requestSequence
    setLoading(true)
    try {
      const response = await getScheduledPublishRules(nextPage, nextPageSize, keyword)
      if (requestSequence !== requestSequenceRef.current) return
      if (!response.success || !response.data) {
        setRules([])
        setPage(nextPage)
        setTotal(0)
        setTotalPages(0)
        addToast({ type: 'error', message: response.message || '定时发布规则查询失败' })
        return
      }
      setRules(response.data.list)
      setPage(response.data.page)
      setPageSize(response.data.page_size)
      setTotal(response.data.total)
      setTotalPages(response.data.total_pages)
    } catch (error) {
      if (requestSequence !== requestSequenceRef.current) return
      setRules([])
      setPage(nextPage)
      setTotal(0)
      setTotalPages(0)
      addToast({ type: 'error', message: getApiErrorMessage(error, '定时发布规则查询失败') })
    } finally {
      if (requestSequence === requestSequenceRef.current) setLoading(false)
    }
  }, [addToast, appliedKeyword, pageSize])

  useEffect(() => {
    void loadRules(1, 20, '')
    return () => { requestSequenceRef.current += 1 }
  }, []) // eslint-disable-line react-hooks/exhaustive-deps

  const handleSearch = () => {
    const keyword = keywordDraft.trim()
    setAppliedKeyword(keyword)
    void loadRules(1, pageSize, keyword)
  }

  const handleReset = () => {
    setKeywordDraft('')
    setAppliedKeyword('')
    void loadRules(1, pageSize, '')
  }

  const columns: DataTableColumn<ScheduledPublishRule>[] = [
    {
      key: 'rule_name',
      title: '规则名称',
      className: 'max-w-52 font-medium text-slate-900 dark:text-slate-100',
      render: (rule) => rule.rule_name,
    },
    {
      key: 'accounts',
      title: '账号',
      render: (rule) => (
        <>
          <div className="flex max-w-72 flex-wrap gap-1">
            {rule.account_names.slice(0, 3).map((name, index) => <Tag color="blue" key={`${rule.id}-account-${index}`} >{name}</Tag>)}
            {rule.account_names.length > 3 && <Tag color="slate" >+{rule.account_names.length - 3}</Tag>}
          </div>
          <p className="mt-1 text-xs text-slate-400">共 {rule.account_ids.length} 个账号</p>
        </>
      ),
    },
    {
      key: 'materials',
      title: '素材',
      render: (rule) => (
        <div className="max-w-80 space-y-1">
          {rule.material_titles.slice(0, 2).map((title, index) => <p key={`${rule.id}-material-${index}`} className="truncate text-sm">{title}</p>)}
          {rule.material_titles.length > 2 && <p className="text-xs text-slate-400">另有 {rule.material_titles.length - 2} 条素材</p>}
        </div>
      ),
    },
    {
      key: 'trigger_range',
      title: '触发时间范围',
      render: (rule) => (
        <Tag color="blue" ><CalendarClock className="mr-1 h-3.5 w-3.5" />{formatTimeRange(rule.trigger_start_time, rule.trigger_end_time)}</Tag>
      ),
    },
    {
      key: 'interval_range',
      title: '随机时间范围',
      render: (rule) => (
        <Tag color="amber" ><TimerReset className="mr-1 h-3.5 w-3.5" />{formatIntervalRange(rule.interval_min_minutes, rule.interval_max_minutes)}</Tag>
      ),
    },
    {
      key: 'created_at',
      title: '创建时间',
      className: 'whitespace-nowrap text-slate-500 dark:text-slate-400',
      render: (rule) => formatDateTime(rule.created_at),
    },
    {
      key: 'actions',
      title: '操作',
      render: (rule) => (
        <div className="flex min-w-max flex-wrap gap-x-3 gap-y-1">
          <Button type="link" className="text-sm" onClick={() => setEditingRule(rule)}>修改</Button>
          <Button type="link" className="text-sm" onClick={() => setRecordsModal({ rule, type: 'publish' })}>发布记录</Button>
          <Button type="link" className="text-sm" onClick={() => setRecordsModal({ rule, type: 'trigger' })}>触发记录</Button>
        </div>
      ),
    },
  ]

  return (
    // 页面整体锁定在可视区域内，列表卡片自适应收缩，避免整页上下滚动
    <div className="flex h-[calc(100vh-144px)] min-h-0 flex-col gap-3 sm:gap-4">
      <div className="flex-shrink-0 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h1 className="page-title">定时发布</h1>
          <p className="page-description">配置多账号、多素材的定时发布规则，系统将按规则自动执行商品发布</p>
        </div>
        <Button type="primary" onClick={() => setShowCreateModal(true)}>
          <Plus className="h-4 w-4" />新建定时发布规则
        </Button>
      </div>

      <div className="vben-card flex-shrink-0 p-4">
                <Form layout="vertical" className="items-end flex-wrap flex gap-4">
                    <Form.Item
            label="规则名称"
            className="w-full sm:w-72"
          >
            <div className="relative">
              <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
              <Input
                className="pl-9"
                value={keywordDraft}
                onChange={(event) => setKeywordDraft(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') {
                    event.preventDefault()
                    handleSearch()
                  }
                }}
                placeholder="输入规则名称关键词"
                maxLength={120}
              />
            </div>
          </Form.Item>
          <div className="ml-auto flex gap-2">
            {appliedKeyword && <Button type="default" onClick={handleReset}>重置</Button>}
            <Button type="primary" onClick={handleSearch} disabled={loading}>查询</Button>
          </div>
                </Form>
      </div>

      <div className="vben-card relative flex min-h-0 flex-1 flex-col overflow-hidden">
        {loading && (
          <div className="absolute inset-0 z-20 flex items-center justify-center bg-white/80 backdrop-blur-sm dark:bg-slate-900/80">
            <Loading text="正在查询定时发布规则..." />
          </div>
        )}
        <DataTable
          columns={columns}
          dataSource={rules}
          rowKey="id"
          loading={loading}
          empty={{ icon: CalendarClock, text: appliedKeyword ? '没有符合查询条件的定时发布规则' : '暂无定时发布规则，请点击右上角新建' }}
          scrollX={1250}
          pagination={{
            page,
            pageSize,
            total,
            totalPages,
            onPageChange: (nextPage) => void loadRules(nextPage),
            onPageSizeChange: (nextPageSize) => void loadRules(1, nextPageSize),
          }}
        />
      </div>

      {showCreateModal && (
        <ScheduledPublishRuleModal
          onClose={() => setShowCreateModal(false)}
          onSaved={() => void loadRules(1)}
        />
      )}
      {editingRule && (
        <ScheduledPublishRuleModal
          rule={editingRule}
          onClose={() => setEditingRule(null)}
          onSaved={() => void loadRules(page)}
        />
      )}
      {recordsModal && (
        <ScheduledPublishRecordsModal
          rule={recordsModal.rule}
          type={recordsModal.type}
          onClose={() => setRecordsModal(null)}
        />
      )}
    </div>
  )
}
