/**
 * 定时任务管理页面
 * 
 * 功能：
 * 1. 显示定时任务列表（任务名称、间隔时间、是否启用、运行状态）
 * 2. 支持开启/关闭定时任务
 * 3. 支持修改定时任务间隔时间
 * 4. 修改后实时生效
 */
import { useState, useEffect } from 'react'
import { Tag } from '@/components/common/display/Tag'
import { Input } from '@/components/common/form/Input'
import { Button } from '@/components/common/form/Button'
import { Clock, RefreshCw, Loader2, Play, Pause, Edit2, Check, X, Zap } from 'lucide-react'
import { getScheduledTasks, updateScheduledTask, triggerScheduledTask, type ScheduledTask } from '@/api/system/scheduledTasks'
import { useUIStore } from '@/store/uiStore'
import { useAuthStore } from '@/store/authStore'
import { PageLoading } from '@/components/common/feedback/Loading'
import { DataTable, type DataTableColumn } from '@/components/common/display/DataTable'

export function ScheduledTasks() {
  const addToast = useUIStore((s) => s.addToast)
  const isAuthenticated = useAuthStore((s) => s.isAuthenticated)
  const token = useAuthStore((s) => s.token)
  const _hasHydrated = useAuthStore((s) => s._hasHydrated)
  const [loading, setLoading] = useState(true)
  const [tasks, setTasks] = useState<ScheduledTask[]>([])
  
  // 编辑状态
  const [editingTask, setEditingTask] = useState<string | null>(null)
  const [editInterval, setEditInterval] = useState<number>(0)
  const [updating, setUpdating] = useState<string | null>(null)
  const [triggering, setTriggering] = useState<string | null>(null)

  const loadTasks = async () => {
    if (!_hasHydrated || !isAuthenticated || !token) return
    try {
      setLoading(true)
      const result = await getScheduledTasks()
      if (result.success) {
        setTasks(result.data || [])
      }
    } catch {
      addToast({ type: 'error', message: '加载定时任务列表失败' })
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    if (!_hasHydrated || !isAuthenticated || !token) return
    loadTasks()
  }, [_hasHydrated, isAuthenticated, token])

  // 手动触发任务
  const handleTrigger = async (task: ScheduledTask) => {
    setTriggering(task.task_code)
    try {
      const result = await triggerScheduledTask(task.task_code)
      if (result.success) {
        addToast({ type: 'success', message: result.message || `${task.task_name} 已触发执行` })
      } else {
        addToast({ type: 'error', message: result.message || '触发失败' })
      }
    } catch (error: any) {
      addToast({ type: 'error', message: error.response?.data?.detail || '触发失败' })
    } finally {
      setTriggering(null)
    }
  }

  // 切换任务启用状态
  const handleToggleEnabled = async (task: ScheduledTask) => {
    setUpdating(task.task_code)
    try {
      const result = await updateScheduledTask(task.task_code, { enabled: !task.enabled })
      if (result.success) {
        addToast({ type: 'success', message: result.message })
        loadTasks()
      } else {
        addToast({ type: 'error', message: '更新失败' })
      }
    } catch (error: any) {
      addToast({ type: 'error', message: error.response?.data?.detail || '更新失败' })
    } finally {
      setUpdating(null)
    }
  }

  // 开始编辑间隔时间
  const handleStartEdit = (task: ScheduledTask) => {
    setEditingTask(task.task_code)
    setEditInterval(task.interval_seconds)
  }

  // 取消编辑
  const handleCancelEdit = () => {
    setEditingTask(null)
    setEditInterval(0)
  }

  // 保存间隔时间
  const handleSaveInterval = async (taskCode: string) => {
    if (editInterval < 1) {
      addToast({ type: 'error', message: '间隔时间不能小于1秒' })
      return
    }
    
    setUpdating(taskCode)
    try {
      const result = await updateScheduledTask(taskCode, { interval_seconds: editInterval })
      if (result.success) {
        addToast({ type: 'success', message: result.message })
        setEditingTask(null)
        loadTasks()
      } else {
        addToast({ type: 'error', message: '更新失败' })
      }
    } catch (error: any) {
      addToast({ type: 'error', message: error.response?.data?.detail || '更新失败' })
    } finally {
      setUpdating(null)
    }
  }

  if (loading && tasks.length === 0) {
    return <PageLoading />
  }

  const columns: DataTableColumn<ScheduledTask>[] = [
    {
      key: 'task_name',
      title: '任务名称',
      render: (task) => (
        <span className="font-medium text-slate-900 dark:text-white">{task.task_name}</span>
      ),
    },
    {
      key: 'task_code',
      title: '任务代码',
      render: (task) => (
        <span className="font-mono text-sm text-slate-500 dark:text-slate-400">{task.task_code}</span>
      ),
    },
    {
      key: 'interval_seconds',
      title: '执行间隔',
      render: (task) => (
        editingTask === task.task_code ? (
          <div className="flex items-center gap-2">
            <Input
              type="number"
              min="1"
              value={editInterval}
              onChange={(e) => setEditInterval(Number(e.target.value))}
              className="w-20 px-2 py-1"
            />
            <span className="text-sm text-slate-500">秒</span>
            <Button type="ghost"
              onClick={() => handleSaveInterval(task.task_code)}
              disabled={updating === task.task_code}
              className="!p-1 rounded hover:bg-green-50 dark:hover:bg-green-900/20 transition-colors"
              title="保存"
          >
              {updating === task.task_code ? (
                <Loader2 className="w-4 h-4 animate-spin text-green-500" />
              ) : (
                <Check className="w-4 h-4 text-green-500" />
              )}
            </Button>
            <Button type="ghost"
              onClick={handleCancelEdit}
              className="!p-1 rounded hover:bg-red-50 dark:hover:bg-red-900/20 transition-colors"
              title="取消"
          >
              <X className="w-4 h-4 text-red-500" />
            </Button>
          </div>
        ) : (
          <div className="flex items-center gap-2">
            <span className="font-medium">{task.interval_seconds}</span>
            <span className="text-sm text-slate-500">秒</span>
            <Button type="ghost"
              onClick={() => handleStartEdit(task)}
              className="!p-1 rounded hover:bg-slate-100 dark:hover:bg-slate-700 transition-colors"
              title="编辑"
          >
              <Edit2 className="w-3.5 h-3.5 text-slate-400" />
            </Button>
          </div>
        )
      ),
    },
    {
      key: 'enabled',
      title: '启用状态',
      render: (task) => (
        task.enabled ? (
          <Tag color="green" >已启用</Tag>
        ) : (
          <Tag color="slate" >已禁用</Tag>
        )
      ),
    },
    {
      key: 'description',
      title: '描述',
      className: 'max-w-xs truncate text-slate-500 dark:text-slate-400 text-sm',
      render: (task) => task.description || '-',
    },
    {
      key: 'actions',
      title: '操作',
      render: (task) => (
        <div className="flex items-center gap-2">
          <Button type="ghost"
            onClick={() => handleTrigger(task)}
            disabled={triggering === task.task_code}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-sm font-medium transition-colors bg-blue-50 text-blue-600 hover:bg-blue-100 dark:bg-blue-900/20 dark:text-blue-400 dark:hover:bg-blue-900/30"
            title="手动执行一次该任务"
          >
            {triggering === task.task_code ? (
              <Loader2 className="w-4 h-4 animate-spin" />
            ) : (
              <Zap className="w-4 h-4" />
            )}
            执行
          </Button>
          <Button type="ghost"
            onClick={() => handleToggleEnabled(task)}
            disabled={updating === task.task_code}
            className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-sm font-medium transition-colors ${
              task.enabled
                ? 'bg-red-50 text-red-600 hover:bg-red-100 dark:bg-red-900/20 dark:text-red-400 dark:hover:bg-red-900/30'
                : 'bg-green-50 text-green-600 hover:bg-green-100 dark:bg-green-900/20 dark:text-green-400 dark:hover:bg-green-900/30'
            }`}
          >
            {updating === task.task_code ? (
              <Loader2 className="w-4 h-4 animate-spin" />
            ) : task.enabled ? (
              <Pause className="w-4 h-4" />
            ) : (
              <Play className="w-4 h-4" />
            )}
            {task.enabled ? '禁用' : '启用'}
          </Button>
        </div>
      ),
    },
  ]

  return (
    // 页面整体锁定在可视区域内，列表卡片自适应收缩，避免整页上下滚动
    <div className="flex h-[calc(100vh-144px)] min-h-0 flex-col gap-4 overflow-hidden">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4 flex-shrink-0">
        <div>
          <h1 className="page-title">定时任务管理</h1>
          <p className="page-description">管理系统定时任务的执行间隔和启用状态</p>
        </div>
        <div className="flex gap-3">
          <Button type="default" onClick={loadTasks} disabled={loading}>
            {loading ? (
              <Loader2 className="w-4 h-4 animate-spin" />
            ) : (
              <RefreshCw className="w-4 h-4" />
            )}
            刷新
          </Button>
        </div>
      </div>

      {/* Tasks List */}
      <div className="vben-card flex min-h-0 flex-1 flex-col">
        <div className="vben-card-header flex items-center justify-between flex-shrink-0">
          <h2 className="vben-card-title">
            <Clock className="w-4 h-4" />
            定时任务列表
          </h2>
          <Tag color="blue" >{tasks.length} 个任务</Tag>
        </div>
        <DataTable
          columns={columns}
          dataSource={tasks}
          rowKey="task_code"
          loading={loading}
          empty={{ icon: Clock, text: '暂无定时任务' }}
        />
      </div>

      {/* 提示信息 */}
      <div className="vben-card flex-shrink-0">
        <div className="vben-card-body">
          <p className="text-sm text-slate-500 dark:text-slate-400">
            提示：修改定时任务配置后会立即生效。禁用任务后，该任务将不再执行，但调度器仍会按间隔时间检查任务状态。
          </p>
        </div>
      </div>
    </div>
  )
}
