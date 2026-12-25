﻿﻿﻿﻿/**
 * 发布日志页面
 *
 * 功能：
 * 1. 分页展示商品发布历史记录
 * 2. 按账号/状态过滤
 * 3. 显示发布结果
 * 4. 成功的记录可直接跳转查看商品
 */
import { useState, useEffect } from 'react'
import { Tag } from '@/components/common/display/Tag'
import { Button } from '@/components/common/form/Button'
import { Form } from '@/components/common/form/Form'
import { motion } from 'framer-motion'
import { ScrollText, RefreshCw, ExternalLink, Trash2 } from 'lucide-react'
import { useUIStore } from '@/store/uiStore'
import { useAuthStore } from '@/store/authStore'
import { clearPublishLogs, getPublishLogs, type PublishLog } from '@/api/publish/productPublish'
import { getAccountDetails } from '@/api/accounts/accounts'
import { PageLoading } from '@/components/common/feedback/Loading'
import { DataTable, type DataTableColumn } from '@/components/common/display/DataTable'
import { PUBLISH_LOG_STATUS_META, PUBLISH_ADDRESS_SOURCE_META } from '@/constants/enums'
import { Select } from '@/components/common/form/Select'

export function PublishLogs() {
  const addToast = useUIStore((s) => s.addToast)
  const user = useAuthStore((s) => s.user)
  const isAdmin = Boolean(user?.is_admin)
  const [loading, setLoading] = useState(true)
  const [tableLoading, setTableLoading] = useState(false)
  const [logs, setLogs] = useState<PublishLog[]>([])
  const [total, setTotal] = useState(0)
  const [page, setPage] = useState(1)
  const [pageSize, setPageSize] = useState(20)
  const [accounts, setAccounts] = useState<any[]>([])
  const [filterAccount, setFilterAccount] = useState('')
  const [filterStatus, setFilterStatus] = useState('')
  const [showClearConfirm, setShowClearConfirm] = useState(false)
  const [clearing, setClearing] = useState(false)

  const load = async (p = page, size = pageSize, account = filterAccount, status = filterStatus) => {
    setTableLoading(true)
    try {
      const res = await getPublishLogs(p, size, account || undefined, status || undefined)
      if (res.success) {
        setLogs(res.data.list)
        setTotal(res.data.total)
      } else {
        addToast({ type: 'error', message: res.message || '加载失败' })
      }
    } catch {
      addToast({ type: 'error', message: '网络错误，请重试' })
    } finally {
      setLoading(false)
      setTableLoading(false)
    }
  }

  useEffect(() => {
    getAccountDetails().then(list => setAccounts(list)).catch(() => {})
  }, [])

  useEffect(() => { load(page, pageSize) }, [page, pageSize])

  // 点击「查询」：用当前筛选值从第一页加载
  const handleSearch = () => {
    if (page === 1) load(1, pageSize)
    else setPage(1)
  }

  // 点击「重置」：清空筛选条件并重新加载
  const handleReset = () => {
    setFilterAccount('')
    setFilterStatus('')
    if (page === 1) load(1, pageSize, '', '')
    else setPage(1)
  }

  const handlePageSizeChange = (size: number) => { setPageSize(size); setPage(1) }

  const handleClearLogs = async () => {
    try {
      setClearing(true)
      const result = await clearPublishLogs()
      if (result.success) {
        addToast({ type: 'success', message: result.message || '清空成功' })
        setShowClearConfirm(false)
        if (page === 1) {
          await load(1, pageSize)
        } else {
          setPage(1)
        }
      } else {
        addToast({ type: 'error', message: result.message || '清空失败' })
      }
    } catch (error: any) {
      addToast({ type: 'error', message: error?.message || '清空失败' })
    } finally {
      setClearing(false)
    }
  }

  const formatDate = (d: string) =>
    d ? new Date(d).toLocaleString('zh-CN', { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }) : '-'

  if (loading) return <PageLoading />

  const columns: DataTableColumn<PublishLog>[] = [
    ...(isAdmin
      ? [{
          key: 'username',
          title: '所属用户',
          className: 'text-sm text-slate-600 dark:text-slate-400 whitespace-nowrap',
          render: (log: PublishLog) => log.username || '-',
        }]
      : []),
    {
      key: 'account',
      title: '账号',
      className: 'text-sm font-medium text-blue-600 dark:text-blue-400 whitespace-nowrap',
      render: (log) => {
        const account = accounts.find((a) => a.id === log.account_id)
        return account?.note || log.account_id
      },
    },
    {
      key: 'title',
      title: '商品标题',
      className: 'max-w-[200px]',
      render: (log) => (
        <span className="truncate block text-slate-800 dark:text-slate-100" title={log.title}>
          {log.title}
        </span>
      ),
    },
    {
      key: 'price',
      title: '价格',
      className: 'text-amber-600 whitespace-nowrap font-medium',
      render: (log) => (log.price ? `¥${log.price}` : '-'),
    },
    {
      key: 'address',
      title: '所在地',
      className: 'max-w-[220px]',
      render: (log) => {
        if (!log.resolved_address_text) return <span className="text-slate-400">-</span>
        const addressSource = log.address_source
          ? (PUBLISH_ADDRESS_SOURCE_META[log.address_source] ?? { label: log.address_source, className: 'badge-gray' })
          : null
        return (
          <div className="space-y-1">
            <span className="truncate block text-slate-800 dark:text-slate-100" title={log.resolved_address_text}>
              {log.resolved_address_text}
            </span>
            {addressSource && <span className={addressSource.className}>{addressSource.label}</span>}
          </div>
        )
      },
    },
    {
      key: 'status',
      title: '状态',
      render: (log) => {
        const s = PUBLISH_LOG_STATUS_META[log.status] ?? { label: log.status, className: 'badge-gray' }
        return <span className={s.className}>{s.label}</span>
      },
    },
    {
      key: 'result',
      title: '结果 / 错误',
      className: 'max-w-[200px]',
      render: (log) => (
        log.item_url ? (
          <a href={log.item_url} target="_blank" rel="noopener noreferrer"
            className="flex items-center gap-1 text-sm text-blue-500 hover:underline">
            <ExternalLink className="w-3 h-3" />查看商品
          </a>
        ) : log.error_message ? (
          <span className="text-xs text-red-500 truncate block" title={log.error_message}>
            {log.error_message}
          </span>
        ) : (
          <span className="text-slate-400">-</span>
        )
      ),
    },
    {
      key: 'created_at',
      title: '发布时间',
      className: 'text-sm text-slate-500 whitespace-nowrap',
      render: (log) => formatDate(log.created_at),
    },
  ]

  return (
    // 页面整体锁定在可视区域内，列表卡片自适应收缩，避免整页上下滚动
    <div className="flex h-[calc(100vh-144px)] min-h-0 flex-col gap-3 sm:gap-4">
      {/* 标题栏 */}
      <div className="flex-shrink-0 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
        <div>
          <h1 className="page-title">发布日志</h1>
          <p className="page-description">查看所有商品发布记录及结果</p>
        </div>
        <div className="flex gap-2">
          <Button type="danger"
            onClick={() => setShowClearConfirm(true)}
            title="清空10天前的日志"
            disabled={tableLoading || clearing}
          >
            <Trash2 className="w-4 h-4" />
            清空日志
          </Button>
          <Button type="default" onClick={() => load(page, pageSize)} disabled={tableLoading || clearing}>
            <RefreshCw className={`w-4 h-4 ${tableLoading ? 'animate-spin' : ''}`} />刷新
          </Button>
        </div>
      </div>

      {/* 筛选栏 */}
      <motion.div initial={{ opacity: 0, y: 20 }} animate={{ opacity: 1, y: 0 }} className="vben-card flex-shrink-0">
        <div className="vben-card-body">
                    <Form layout="vertical" className="items-end flex-wrap flex gap-4">
                        <Form.Item
              label="筛选账号" className="w-[200px] shrink-0">
              <Select value={filterAccount}
                allowClear
                placeholder="所有账号"
                onChange={e => setFilterAccount(e)}
                options={[
                  ...accounts.map((a: any) => ({
                    value: String(a.id),
                    label: a.note ? `${a.note} (${a.id})` : a.id,
                    key: String(a.id),
                  })),
                ]} />
            </Form.Item>
                        <Form.Item
              label="发布状态" className="w-[160px] shrink-0">
              <Select value={filterStatus}
                onChange={e => setFilterStatus(e)}
                options={[
                  ...Object.entries(PUBLISH_LOG_STATUS_META).map(([k, v]) => ({ value: k, label: v.label, key: k })),
                ]}
                placeholder="所有状态"
              />
            </Form.Item>
            <div className="flex items-end gap-2 ml-auto">
              <Button type="primary" onClick={handleSearch} disabled={tableLoading}>
                查询
              </Button>
              {(filterAccount || filterStatus) && (
                <Button type="default" className="text-red-500" onClick={handleReset} disabled={tableLoading}>
                  重置
                </Button>
              )}
            </div>
                    </Form>
        </div>
      </motion.div>

      {/* 日志表格 */}
      <motion.div
        initial={{ opacity: 0, y: 20 }} animate={{ opacity: 1, y: 0 }}
        transition={{ delay: 0.05 }}
        className="vben-card flex min-h-0 flex-1 flex-col"
      >
        <div className="vben-card-header flex-shrink-0">
          <h2 className="vben-card-title"><ScrollText className="w-4 h-4" />发布记录</h2>
          <Tag color="blue" >共 {total} 条</Tag>
        </div>
        <DataTable
          columns={columns}
          dataSource={logs}
          rowKey="id"
          loading={tableLoading}
          empty={{ icon: ScrollText, text: '暂无发布记录' }}
          pagination={{
            page,
            pageSize,
            total,
            onPageChange: setPage,
            onPageSizeChange: handlePageSizeChange,
          }}
        />
      </motion.div>

      {showClearConfirm && (
        <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-4">
          <div className="bg-white dark:bg-slate-800 rounded-lg shadow-xl max-w-md w-full p-6">
            <h3 className="text-lg font-semibold mb-4">确认清空日志</h3>
            <p className="text-slate-600 dark:text-slate-400 mb-6">
              此操作将清空10天前的发布日志数据，最近10天的日志将被保留。确定要继续吗？
            </p>
            <div className="flex justify-end gap-3">
              <Button type="default"
                onClick={() => setShowClearConfirm(false)}
                disabled={clearing}
              >
                取消
              </Button>
              <Button type="danger"
                onClick={handleClearLogs}
                disabled={clearing}
              >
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

export default PublishLogs
