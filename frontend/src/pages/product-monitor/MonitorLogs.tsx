/**
 * 商品监控 - 监控日志页面
 *
 * 功能：
 * 1. 分页查看监控执行日志
 * 2. 支持按监控任务筛选
 * 3. 配置「远程过风控」远程服务URL与秘钥（保存到个人设置，每个用户单独一份）
 */
import { useEffect, useState } from 'react'
import { Tag } from '@/components/common/display/Tag'
import { Button } from '@/components/common/form/Button'
import { Input } from '@/components/common/form/Input'
import { Form } from '@/components/common/form/Form'
import { ChevronDown, ChevronUp, Copy, Info, Loader2, RefreshCw, RotateCcw, ScrollText, Search, Settings, Trash2 } from 'lucide-react'
import {
  getListingMonitorLogs,
  getListingMonitorTaskOptions,
  copyListingMonitorLogCookies,
  clearListingMonitorLogs,
  getMonitorRemoteRiskConfig,
  saveMonitorRemoteRiskConfig,
  MONITOR_TYPE_LABELS,
  MONITOR_TYPE_OPTIONS,
  type ListingMonitorLog,
  type ListingMonitorTaskOption,
  type MonitorType,
} from '@/api/monitor/listingMonitor'
import { PageLoading } from '@/components/common/feedback/Loading'
import { DataTable, type DataTableColumn } from '@/components/common/display/DataTable'
import { Select } from '@/components/common/form/Select'
import { useUIStore } from '@/store/uiStore'
import { getApiErrorMessage } from '@/utils/apiError'
import { copyToClipboard } from '@/utils/clipboard'
import { MONITOR_LOG_STATUS_META, getEnumMeta } from '@/constants/enums'

export function MonitorLogs() {
  const addToast = useUIStore((s) => s.addToast)

  const [loading, setLoading] = useState(true)
  const [tableLoading, setTableLoading] = useState(false)
  const [logs, setLogs] = useState<ListingMonitorLog[]>([])
  const [taskOptions, setTaskOptions] = useState<ListingMonitorTaskOption[]>([])
  const [taskId, setTaskId] = useState<number | ''>('')
  const [statusFilter, setStatusFilter] = useState('')
  const [typeFilter, setTypeFilter] = useState<MonitorType | ''>('')
  const [page, setPage] = useState(1)
  const [pageSize, setPageSize] = useState(20)
  const [total, setTotal] = useState(0)
  const [selectedIds, setSelectedIds] = useState<Set<number>>(new Set())
  const [copying, setCopying] = useState(false)
  const [showClearConfirm, setShowClearConfirm] = useState(false)
  const [clearing, setClearing] = useState(false)

  // 远程过风控配置（保存在个人设置中，每个用户单独一份）
  const [configExpanded, setConfigExpanded] = useState(false)
  const [remoteUrl, setRemoteUrl] = useState('')
  const [remoteSecret, setRemoteSecret] = useState('')
  const [configLoading, setConfigLoading] = useState(true)
  const [savingConfig, setSavingConfig] = useState(false)

  const loadRemoteRiskConfig = async () => {
    try {
      setConfigLoading(true)
      const result = await getMonitorRemoteRiskConfig()
      if (!result.success || !result.data) {
        addToast({ type: 'error', message: result.message || '加载远程过风控配置失败' })
        return
      }
      setRemoteUrl(result.data.url || '')
      setRemoteSecret(result.data.secret_key || '')
    } catch (error) {
      addToast({ type: 'error', message: getApiErrorMessage(error, '加载远程过风控配置失败') })
    } finally {
      setConfigLoading(false)
    }
  }

  const handleSaveRemoteRiskConfig = async () => {
    const url = remoteUrl.trim()
    const secret = remoteSecret.trim()
    // 只填一项时远程过风控无法生效，先提示用户补全（两项都留空表示不启用）
    if ((url && !secret) || (!url && secret)) {
      addToast({ type: 'warning', message: '远程服务URL与秘钥需要同时填写，或同时留空表示不启用' })
      return
    }
    try {
      setSavingConfig(true)
      const result = await saveMonitorRemoteRiskConfig(url, secret)
      if (!result.success) {
        addToast({ type: 'error', message: result.message || '保存远程过风控配置失败' })
        return
      }
      setRemoteUrl(result.data?.url || '')
      setRemoteSecret(result.data?.secret_key || '')
      addToast({ type: 'success', message: result.message || '远程过风控配置已保存' })
    } catch (error) {
      addToast({ type: 'error', message: getApiErrorMessage(error, '保存远程过风控配置失败') })
    } finally {
      setSavingConfig(false)
    }
  }

  const loadTaskOptions = async () => {
    try {
      const result = await getListingMonitorTaskOptions()
      if (result.success && result.data) {
        setTaskOptions(result.data.list || [])
      }
    } catch (error) {
      addToast({ type: 'error', message: getApiErrorMessage(error, '加载监控任务列表失败') })
    }
  }

  const loadLogs = async (
    nextPage = page,
    nextPageSize = pageSize,
    // 可选筛选覆盖：重置时传入清空后的值，避免读到尚未提交的旧 state
    filters?: { taskId: number | ''; statusFilter: string; typeFilter: MonitorType | '' },
  ) => {
    try {
      setTableLoading(true)
      const activeTaskId = filters ? filters.taskId : taskId
      const activeStatus = filters ? filters.statusFilter : statusFilter
      const activeType = filters ? filters.typeFilter : typeFilter
      const result = await getListingMonitorLogs(nextPage, nextPageSize, {
        monitorTaskId: activeTaskId === '' ? undefined : activeTaskId,
        status: activeStatus || undefined,
        monitorType: activeType === '' ? undefined : activeType,
      })
      if (!result.success || !result.data) {
        setLogs([])
        setTotal(0)
        addToast({ type: 'error', message: result.message || '加载监控日志失败' })
        return
      }
      setLogs(result.data.list || [])
      setTotal(result.data.total || 0)
      const currentIdSet = new Set((result.data.list || []).map((item) => item.id))
      setSelectedIds((prev) => new Set(Array.from(prev).filter((id) => currentIdSet.has(id))))
    } catch (error) {
      addToast({ type: 'error', message: getApiErrorMessage(error, '加载监控日志失败') })
    } finally {
      setLoading(false)
      setTableLoading(false)
    }
  }

  useEffect(() => {
    void loadTaskOptions()
    void loadRemoteRiskConfig()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // 仅翻页 / 改每页大小时自动加载；筛选下拉改动不再即时触发，统一由「查询」按钮触发
  useEffect(() => {
    void loadLogs(page, pageSize)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [page, pageSize])

  // 点击「查询」：回到第一页并用当前筛选条件加载（第一页直接加载，否则借分页副作用触发）
  const handleSearch = () => {
    if (page === 1) {
      void loadLogs(1, pageSize)
    } else {
      setPage(1)
    }
  }

  // 点击「重置」：清空全部筛选条件并回到第一页重新加载（用清空后的值直接加载，规避 state 异步更新）
  const handleReset = () => {
    setTaskId('')
    setTypeFilter('')
    setStatusFilter('')
    if (page === 1) {
      // 已在第一页：state 更新是异步的，直接用清空后的值加载
      void loadLogs(1, pageSize, { taskId: '', statusFilter: '', typeFilter: '' })
    } else {
      // 非第一页：回到第一页，state 提交后由分页副作用用清空后的筛选重新加载
      setPage(1)
    }
  }

  const handleCopyCookies = async () => {
    const ids = Array.from(selectedIds)
    if (ids.length === 0) {
      addToast({ type: 'warning', message: '请先勾选要复制的监控日志' })
      return
    }
    setCopying(true)
    try {
      const result = await copyListingMonitorLogCookies(ids)
      if (!result.success || !result.data) {
        addToast({ type: 'error', message: result.message || '复制账号Cookies失败' })
        return
      }
      const list = result.data.list || []
      if (list.length === 0) {
        addToast({ type: 'warning', message: '选中的日志没有可复制的账号信息' })
        return
      }
      const json = JSON.stringify(list, null, 2)
      const ok = await copyToClipboard(json)
      if (!ok) {
        addToast({ type: 'error', message: '复制失败，请手动复制或检查浏览器权限' })
        return
      }
      addToast({ type: 'success', message: `已复制 ${list.length} 个账号的Cookies到剪贴板` })
    } catch (error) {
      addToast({ type: 'error', message: getApiErrorMessage(error, '复制账号Cookies失败') })
    } finally {
      setCopying(false)
    }
  }

  const handleClearLogs = async () => {
    setClearing(true)
    try {
      const result = await clearListingMonitorLogs()
      if (result.success) {
        addToast({ type: 'success', message: result.message || '清空成功' })
        setShowClearConfirm(false)
        // 清空后回到第一页：已在第一页则直接刷新，否则由分页副作用触发重新加载
        if (page === 1) {
          loadLogs(1, pageSize)
        } else {
          setPage(1)
        }
      } else {
        addToast({ type: 'error', message: result.message || '清空监控日志失败' })
      }
    } catch (error) {
      addToast({ type: 'error', message: getApiErrorMessage(error, '清空监控日志失败') })
    } finally {
      setClearing(false)
    }
  }

  if (loading) {
    return <PageLoading />
  }

  const columns: DataTableColumn<ListingMonitorLog>[] = [
    {
      key: 'created_at',
      title: '执行时间',
      className: 'whitespace-nowrap text-slate-500 dark:text-slate-400',
      render: (item) => (item.created_at ? new Date(item.created_at).toLocaleString('zh-CN') : '-'),
    },
    {
      key: 'monitor_type',
      title: '监控类型',
      className: 'whitespace-nowrap',
      render: (item) => (item.monitor_type ? (MONITOR_TYPE_LABELS[item.monitor_type] || item.monitor_type) : '-'),
    },
    {
      key: 'trigger_type',
      title: '触发方式',
      className: 'whitespace-nowrap',
      render: (item) =>
        item.trigger_type === 'manual' ? (
          <Tag color="purple" >手动</Tag>
        ) : (
          <Tag color="slate" >自动</Tag>
        ),
    },
    {
      key: 'keyword',
      title: '关键字',
      className: 'max-w-[160px]',
      render: (item) => (
        <span className="truncate block" title={item.keyword || ''}>{item.keyword || '-'}</span>
      ),
    },
    {
      key: 'accounts',
      title: '使用账号',
      className: 'max-w-[200px]',
      render: (item) => {
        const accounts = item.used_account_ids && item.used_account_ids.length > 0 ? item.used_account_ids.join('，') : (item.account_id || '-')
        return <span className="truncate block" title={accounts}>{accounts}</span>
      },
    },
    {
      key: 'pages',
      title: '页数',
      render: (item) => item.pages,
    },
    {
      key: 'fetched_count',
      title: '获取',
      render: (item) => item.fetched_count,
    },
    {
      key: 'inserted_count',
      title: '新增',
      className: 'text-green-600 dark:text-green-400',
      render: (item) => item.inserted_count,
    },
    {
      key: 'updated_count',
      title: '更新',
      className: 'text-blue-600 dark:text-blue-400',
      render: (item) => item.updated_count,
    },
    {
      key: 'status',
      title: '状态',
      className: 'whitespace-nowrap',
      render: (item) => {
        const statusInfo = getEnumMeta(MONITOR_LOG_STATUS_META, item.status, { label: item.status, className: 'bg-slate-100 text-slate-500' })
        return (
          <span className={`inline-flex items-center px-2 py-0.5 rounded-full text-xs ${statusInfo.className}`}>{statusInfo.label}</span>
        )
      },
    },
    {
      key: 'message',
      title: '说明',
      className: 'max-w-[260px]',
      render: (item) => (
        <span className="truncate block" title={item.message || ''}>{item.message || '-'}</span>
      ),
    },
  ]

  return (
    // 页面整体锁定在可视区域内，列表卡片自适应收缩，避免整页上下滚动
    <div className="flex h-[calc(100vh-144px)] min-h-0 flex-col gap-4 overflow-hidden">
      <div className="flex-shrink-0 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
        <div>
          <h1 className="page-title">监控日志</h1>
          <p className="page-description">查看每次商品监控任务执行的获取、新增、更新数量与使用的账号。</p>
        </div>
        <div className="flex gap-3 flex-wrap">
          {selectedIds.size > 0 && (
            <Button type="default" onClick={() => void handleCopyCookies()} disabled={copying || tableLoading}>
              {copying ? <Loader2 className="w-4 h-4 animate-spin" /> : <Copy className="w-4 h-4" />}
              复制账号Cookies ({selectedIds.size})
            </Button>
          )}
          <Button type="default" onClick={() => loadLogs(page, pageSize)} disabled={tableLoading}>
            {tableLoading ? <Loader2 className="w-4 h-4 animate-spin" /> : <RefreshCw className="w-4 h-4" />}
            刷新
          </Button>
          <Button type="danger"
            onClick={() => setShowClearConfirm(true)}
            disabled={tableLoading || clearing}
            title="清空10天前的日志"
          >
            <Trash2 className="w-4 h-4" />
            清空日志
          </Button>
        </div>
      </div>

      {/* 远程过风控配置（个人设置，每个用户单独一份；两项都填写后采集触发风控时自动调用远程服务） */}
      <div className="vben-card flex-shrink-0">
        <div className="vben-card-body !py-3">
          <Button type="ghost"
            onClick={() => setConfigExpanded((v) => !v)}
            aria-expanded={configExpanded}
            className="flex items-center gap-2 text-sm font-medium text-slate-700 dark:text-slate-200 hover:text-blue-600 dark:hover:text-blue-400 transition-colors"
          >
            <Settings className="w-4 h-4 text-blue-500 dark:text-blue-400" />
            远程过风控配置
            {configExpanded ? (
              <ChevronUp className="w-4 h-4 text-slate-400 dark:text-slate-500" />
            ) : (
              <ChevronDown className="w-4 h-4 text-slate-400 dark:text-slate-500" />
            )}
            <span className="text-xs font-normal text-slate-400 dark:text-slate-500">
              {configExpanded ? '收起' : '展开'}
            </span>
            {!configLoading && (
              <Tag color={remoteUrl && remoteSecret
                    ? 'bg-green-100 text-green-700 dark:bg-green-900/30 dark:text-green-400'
                    : 'bg-slate-100 text-slate-500 dark:bg-slate-700 dark:text-slate-400'}
                
              >
                {remoteUrl && remoteSecret ? '已启用' : '未配置'}
              </Tag>
            )}
          </Button>

          {configExpanded && (
            <div className="mt-3 pt-3 border-t border-slate-100 dark:border-slate-700/60">
              <div className="flex items-start gap-2 mb-4 px-3 py-2.5 rounded-lg bg-blue-50 dark:bg-blue-500/10 border border-blue-100 dark:border-blue-500/20">
                <Info className="w-4 h-4 mt-0.5 shrink-0 text-blue-500 dark:text-blue-400" />
                <div className="text-xs leading-relaxed text-blue-700 dark:text-blue-300 space-y-0.5">
                  <p>填写后，商品监控采集触发风控（验证/被挤爆）时会调用远程服务过风控，取回的校验值会合并到账号 Cookie 并更新到数据库，再自动用同一账号重试采集，减少换号与冷却等待。</p>
                  <p>秘钥填写远程服务为当前用户生成的 32 位秘钥（以请求头方式提交）；配置保存在您的个人设置中，仅对本人的监控任务生效，两项都留空表示不启用。</p>
                  <p>为控制远程调用量，每个监控任务单次执行最多调用远程 3 次，超出后按原有「冷却并切换账号」处理，实际调用情况会记录在下方日志的「说明」列。</p>
                </div>
              </div>
                            <Form layout="vertical" className="items-end flex-wrap flex gap-4">
                                <Form.Item
                  label="远程服务URL"
                  className="flex-1 min-w-[260px]"
                >
                  <Input
                    type="text"
                    value={remoteUrl}
                    onChange={(e) => setRemoteUrl(e.target.value)}
                    disabled={configLoading}
                    placeholder="例如：https://your-host/api/v1/risk/pass"
                  />
                </Form.Item>
                                <Form.Item
                  label="秘钥"
                  className="flex-1 min-w-[260px]"
                >
                  <Input.Password
                    value={remoteSecret}
                    onChange={(event) => setRemoteSecret(event.target.value)}
                    disabled={configLoading}
                    placeholder="远程服务生成的 32 位秘钥"
                  />
                </Form.Item>
                <Button type="primary"
                  onClick={() => void handleSaveRemoteRiskConfig()}
                  disabled={configLoading || savingConfig}
                >
                  {savingConfig ? <Loader2 className="w-4 h-4 animate-spin" /> : null}
                  保存
                </Button>
                            </Form>
            </div>
          )}
        </div>
      </div>

      <div className="vben-card flex-shrink-0">
        <div className="vben-card-body">
                    <Form layout="vertical" className="items-end flex-wrap flex gap-3">
                        <Form.Item
              label="监控任务" className="w-[220px] shrink-0">
              <Select
                value={taskId === '' ? '' : String(taskId)}
                onChange={(value) => setTaskId(value === '' ? '' : Number(value))}
                options={[
                  ...taskOptions.map((opt) => ({
                    value: String(opt.id),
                    label: `#${opt.id} ${opt.keyword}（${MONITOR_TYPE_LABELS[opt.monitor_type] || opt.monitor_type}）`,
                    key: String(opt.id),
                  })),
                ]}
                placeholder="全部任务"
              />
            </Form.Item>
                        <Form.Item
              label="监控类型" className="w-[140px] shrink-0">
              <Select
                value={typeFilter}
                onChange={(value) => setTypeFilter(value === '' ? '' : (value as MonitorType))}
                options={[
                  ...MONITOR_TYPE_OPTIONS.map((opt) => ({ value: opt.value, label: opt.label, key: opt.value })),
                ]}
                placeholder="全部类型"
              />
            </Form.Item>
                        <Form.Item
              label="执行状态" className="w-[160px] shrink-0">
              <Select
                value={statusFilter}
                onChange={(value) => setStatusFilter(value)}
                options={[
                  { value: 'success', label: '成功' },
                  { value: 'partial', label: '部分成功' },
                  { value: 'failed', label: '失败' },
                ]}
                placeholder="全部状态"
              />
            </Form.Item>
            <div className="ml-auto flex items-end gap-2">
              <Button type="primary" onClick={handleSearch} disabled={tableLoading}>
                <Search className="w-4 h-4" />查询
              </Button>
              {(taskId !== '' || typeFilter !== '' || statusFilter !== '') && (
                <Button type="default" className="text-red-500" onClick={handleReset} disabled={tableLoading}>
                  <RotateCcw className="w-4 h-4" />重置
                </Button>
              )}
            </div>
                    </Form>
        </div>
      </div>

      <div className="vben-card flex min-h-0 flex-1 flex-col">
        <div className="vben-card-header flex items-center justify-between">
          <h2 className="vben-card-title">
            <ScrollText className="w-4 h-4" />
            日志列表
          </h2>
          <Tag color="blue" >共 {total} 条</Tag>
        </div>

        <DataTable
          columns={columns}
          dataSource={logs}
          rowKey="id"
          loading={tableLoading}
          empty={{ icon: ScrollText, text: '暂无监控日志' }}
          scrollX={900}
          rowSelection={{
            selectedKeys: Array.from(selectedIds),
            onChange: (keys) => setSelectedIds(new Set(keys as number[])),
          }}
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

      {showClearConfirm && (
        <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-4">
          <div className="bg-white dark:bg-slate-800 rounded-lg shadow-xl max-w-md w-full p-6">
            <h3 className="text-lg font-semibold mb-4">确认清空日志</h3>
            <p className="text-slate-600 dark:text-slate-400 mb-6">
              此操作将清空10天前的监控日志数据，最近10天的日志将被保留。确定要继续吗？
            </p>
            <div className="flex justify-end gap-3">
              <Button type="default" onClick={() => setShowClearConfirm(false)} disabled={clearing}>
                取消
              </Button>
              <Button type="danger" onClick={handleClearLogs} disabled={clearing}>
                {clearing ? (
                  <>
                    <span className="flex items-center gap-2">
                      <RefreshCw className="w-4 h-4 animate-spin" />
                      清空中...
                    </span>
                  </>
                ) : (
                  <>
                    <Trash2 className="w-4 h-4" />
                    确认清空
                  </>
                )}
              </Button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}

export default MonitorLogs
