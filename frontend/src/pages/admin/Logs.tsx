import { useState, useEffect, useRef } from 'react'
import { Tag } from '@/components/common/display/Tag'
import { Button } from '@/components/common/form/Button'
import { FileText, RefreshCw, Trash2, AlertCircle, AlertTriangle, Info } from 'lucide-react'
import { getSystemLogs, clearSystemLogs, type SystemLog } from '@/api/system/admin'
import { useUIStore } from '@/store/uiStore'
import { useAuthStore } from '@/store/authStore'
import { Loading } from '@/components/common/feedback/Loading'
import { Select } from '@/components/common/form/Select'
import { ConfirmModal } from '@/components/common/feedback/ConfirmModal'
import { cn } from '@/utils/cn'

const limitOptions = [
  { value: 50, label: '50 条' },
  { value: 100, label: '100 条' },
  { value: 200, label: '200 条' },
  { value: 500, label: '500 条' },
]

export function Logs() {
  const addToast = useUIStore((s) => s.addToast)
  const isAuthenticated = useAuthStore((s) => s.isAuthenticated)
  const token = useAuthStore((s) => s.token)
  const _hasHydrated = useAuthStore((s) => s._hasHydrated)
  const [loading, setLoading] = useState(true)
  const [logs, setLogs] = useState<SystemLog[]>([])
  const [levelFilter, setLevelFilter] = useState('')
  const [limit, setLimit] = useState(100)

  // 清空确认弹窗状态
  const [clearConfirm, setClearConfirm] = useState(false)
  const [clearing, setClearing] = useState(false)

  // 请求序号：筛选条件快速切换时丢弃过期响应，避免旧请求覆盖新结果
  const requestSeqRef = useRef(0)

  // 从后端按级别获取最近 N 条日志（级别筛选交给后端，避免只在最后 N 行里过滤导致筛不到数据）
  const loadLogs = async () => {
    if (!_hasHydrated || !isAuthenticated || !token) return
    const seq = ++requestSeqRef.current
    try {
      setLoading(true)
      const result = await getSystemLogs({ limit, level: levelFilter || undefined })
      // 已有更新的请求发出时，本次结果作废
      if (seq !== requestSeqRef.current) return
      if (result.success) {
        setLogs(result.data || [])
      }
    } catch {
      if (seq !== requestSeqRef.current) return
      addToast({ type: 'error', message: '加载系统日志失败' })
    } finally {
      if (seq === requestSeqRef.current) setLoading(false)
    }
  }

  // 级别或条数变化时，重新向后端请求对应数据
  useEffect(() => {
    if (!_hasHydrated) return
    if (!isAuthenticated || !token) return
    loadLogs()
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [_hasHydrated, isAuthenticated, token, limit, levelFilter])

  // 后端已按级别筛选，这里直接展示返回结果
  const filteredLogs = logs

  const handleClear = async () => {
    setClearing(true)
    try {
      await clearSystemLogs()
      addToast({ type: 'success', message: '日志已清空' })
      setClearConfirm(false)
      loadLogs()
    } catch {
      addToast({ type: 'error', message: '清空失败' })
    } finally {
      setClearing(false)
    }
  }

  const getLevelIcon = (level: string) => {
    switch (level) {
      case 'error':
        return <AlertCircle className="w-4 h-4 text-red-500" />
      case 'warning':
        return <AlertTriangle className="w-4 h-4 text-amber-500" />
      default:
        return <Info className="w-4 h-4 text-blue-500" />
    }
  }

  const getLevelBadge = (level: string) => {
    switch (level) {
      case 'error':
        return <Tag color="red" >错误</Tag>
      case 'warning':
        return <Tag color="amber" >警告</Tag>
      default:
        return <Tag color="blue" >信息</Tag>
    }
  }

  // 日志里的时间已是本地时间字符串（无时区标记），直接按本地时间格式化，避免时区偏移
  const formatLogTime = (value: string): string => {
    if (!value) return '-'
    const parsed = new Date(value)
    if (Number.isNaN(parsed.getTime())) return value
    return parsed.toLocaleString()
  }

  return (
    // 页面锁定在可视区域内，日志列表卡片自适应铺满剩余高度，滚动只发生在列表内部
    <div className="flex h-[calc(100vh-144px)] min-h-0 flex-col gap-4">
      {/* Header */}
      <div className="page-header flex-between flex-wrap gap-4 flex-shrink-0">
        <div>
          <h1 className="page-title">系统日志</h1>
          <p className="page-description">查看系统运行日志</p>
        </div>
        <div className="flex gap-2">
          <Button type="danger" onClick={() => setClearConfirm(true)}>
            <Trash2 className="w-4 h-4" />
            清空日志
          </Button>
          <Button type="default" className="disabled:opacity-60" onClick={loadLogs} disabled={loading}>
            <RefreshCw className={cn('w-4 h-4', loading && 'animate-spin')} />
            {loading ? '刷新中...' : '刷新'}
          </Button>
        </div>
      </div>

      {/* Filter */}
      <div className="flex flex-wrap items-center gap-4 flex-shrink-0">
        <div className="flex gap-2">
          {['', 'info', 'warning', 'error'].map((level) => (
            <Button type="ghost"
              key={level}
              onClick={() => setLevelFilter(level)}
              className={cn(
                'px-4 py-2 rounded-lg text-sm font-medium transition-colors',
                levelFilter === level
                  ? 'bg-blue-500 text-white'
                  : 'bg-slate-100 dark:bg-slate-700 text-slate-600 dark:text-slate-300 hover:bg-slate-200 dark:hover:bg-slate-600'
              )}
            >
              {level === '' ? '全部' : level === 'info' ? '信息' : level === 'warning' ? '警告' : '错误'}
            </Button>
          ))}
        </div>
        <div className="flex items-center gap-2">
          <span className="text-sm text-slate-500 dark:text-slate-400">显示条数:</span>
          <Select
            value={String(limit)}
            onChange={(value) => setLimit(Number(value))}
            options={limitOptions.map((opt) => ({ value: String(opt.value), label: opt.label }))}
          />
        </div>
      </div>

      {/* Logs List */}
      <div className="vben-card flex min-h-0 flex-1 flex-col">
        <div className="vben-card-header flex-shrink-0">
          <h2 className="vben-card-title flex items-center gap-2">
            <FileText className="w-4 h-4" />
            日志列表
          </h2>
          <Tag color="blue" >{filteredLogs.length} 条记录</Tag>
        </div>
        {/* 外层 relative 承载居中浮层，内层负责滚动，浮层不随内容滚动 */}
        <div className="relative flex-1 min-h-0">
          <div className="h-full overflow-y-auto">
            {filteredLogs.length === 0 ? (
              loading ? (
                <div className="flex h-full min-h-[200px] items-center justify-center">
                  <Loading size="md" text="加载中..." />
                </div>
              ) : (
                <div className="flex h-full min-h-[200px] flex-col items-center justify-center text-slate-500 dark:text-slate-400">
                  <FileText className="w-12 h-12 text-slate-300 dark:text-slate-600 mb-4" />
                  <p>暂无日志记录</p>
                </div>
              )
            ) : (
              <div className="divide-y divide-slate-100 dark:divide-slate-700">
                {filteredLogs.map((log) => (
                  <div key={log.id} className="px-6 py-4 hover:bg-slate-50 dark:hover:bg-slate-700/50 transition-colors">
                    <div className="flex items-start gap-3">
                      <div className="mt-0.5">{getLevelIcon(log.level)}</div>
                      <div className="flex-1 min-w-0">
                        <div className="flex items-center gap-2 mb-1 flex-wrap">
                          {getLevelBadge(log.level)}
                          <Tag color="slate" >
                            {log.module}
                          </Tag>
                          <span className="text-xs text-slate-400 dark:text-slate-500">
                            {formatLogTime(log.created_at)}
                          </span>
                        </div>
                        <p className="text-sm text-slate-700 dark:text-slate-300 whitespace-pre-wrap break-all">{log.message}</p>
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* 已有数据时刷新/切换筛选：列表中央浮层，复用统一加载组件 */}
          {loading && filteredLogs.length > 0 && (
            <div className="absolute inset-0 z-10 flex items-center justify-center bg-white/70 dark:bg-slate-900/70 backdrop-blur-[1px]">
              <Loading size="md" text="加载中..." />
            </div>
          )}
        </div>
      </div>

      {/* 清空确认弹窗 */}
      <ConfirmModal
        isOpen={clearConfirm}
        title="清空确认"
        message="确定要清空所有系统日志吗？此操作不可恢复！"
        confirmText="清空"
        cancelText="取消"
        type="danger"
        loading={clearing}
        onConfirm={handleClear}
        onCancel={() => setClearConfirm(false)}
      />
    </div>
  )
}
