/**
 * 在线聊天工作台 - 购买前聊天记录导出弹窗
 *
 * 按商品导出指定时间段内、买家下单之前的全部会话消息为 Excel：
 * 1. 商品ID默认预填当前会话的商品（可修改）
 * 2. 起止时间用 DateTimePicker（北京时间，跨度上限 90 天）
 * 3. 启动任务后每秒轮询进度（会话数/消息数/页数），完成后自动触发下载
 *
 * 风控说明（展示给用户的提示）：导出会逐会话从闲鱼服务器拉取聊天记录，
 * 后端已做随机间隔与上限控制，避免批量请求触发风控。
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { AlertTriangle, Download, Loader2 } from 'lucide-react'
import { Modal } from '@/components/common/feedback/Modal'
import { Input } from '@/components/common/form/Input'
import { DateTimePicker } from '@/components/common/form/DateTimePicker'
import { getApiErrorMessage } from '@/utils/apiError'
import {
  downloadChatExport,
  getChatExportStatus,
  startChatExport,
  type ChatExportStatus,
} from '@/api/chat/chatNew'

/** 时间跨度上限（天），与后端 MAX_RANGE_DAYS 一致 */
const MAX_RANGE_DAYS = 90
/** 轮询间隔（毫秒） */
// 导出任务耗时以分钟计，进度 3 秒刷新一次足够，降低无效轮询
const POLL_INTERVAL_MS = 3000

interface ExportChatModalProps {
  open: boolean
  onClose: () => void
  /** 当前账号ID */
  accountId: string
  /** 预填的商品ID（当前会话的商品） */
  defaultItemId?: string
  /** 预填的商品标题（仅展示） */
  defaultItemTitle?: string
}

/** 北京时间的 "YYYY-MM-DDTHH:mm"（DateTimePicker 值格式） */
const pad = (n: number) => String(n).padStart(2, '0')

function toPickerValue(d: Date): string {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`
}

/** Picker 值（北京时间字面量）转 Date（本地时区展示用，仅用于跨度校验） */
function parsePickerValue(value: string): Date | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})/.exec(value)
  if (!m) return null
  return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]))
}

function formatSpan(ms: number): string {
  const minutes = Math.round(ms / 60000)
  if (minutes < 60) return `${minutes} 分钟`
  const hours = Math.floor(minutes / 60)
  const restMinutes = minutes % 60
  if (hours < 24) return restMinutes ? `${hours} 小时 ${restMinutes} 分钟` : `${hours} 小时`
  const days = Math.floor(hours / 24)
  const restHours = hours % 24
  return restHours ? `${days} 天 ${restHours} 小时` : `${days} 天`
}

export function ExportChatModal({
  open,
  onClose,
  accountId,
  defaultItemId,
  defaultItemTitle,
}: ExportChatModalProps) {
  // 表单
  const [itemId, setItemId] = useState('')
  const [startTime, setStartTime] = useState('')
  const [endTime, setEndTime] = useState('')

  // 任务状态
  const [starting, setStarting] = useState(false)
  const [error, setError] = useState('')
  const [status, setStatus] = useState<ChatExportStatus | null>(null)
  const [downloading, setDownloading] = useState(false)

  const pollTimerRef = useRef<ReturnType<typeof setInterval> | null>(null)
  const taskRef = useRef<{ accountId: string; taskId: string } | null>(null)

  // 打开时重置为预填值 + 默认最近7天（北京时间字面量）
  useEffect(() => {
    if (!open) return
    setItemId(defaultItemId || '')
    setError('')
    setStatus(null)
    setDownloading(false)
    taskRef.current = null
    const now = new Date()
    const weekAgo = new Date(now.getTime() - 7 * 24 * 3600 * 1000)
    setStartTime(toPickerValue(weekAgo))
    setEndTime(toPickerValue(now))
  }, [open, defaultItemId])

  // 停止轮询
  const stopPolling = useCallback(() => {
    if (pollTimerRef.current) {
      clearInterval(pollTimerRef.current)
      pollTimerRef.current = null
    }
  }, [])

  // 下载文件
  const downloadFile = useCallback(
    async (dlAccountId: string, taskId: string) => {
      setDownloading(true)
      setError('')
      try {
        const { blob, fileName } = await downloadChatExport(dlAccountId, taskId)
        const url = window.URL.createObjectURL(blob)
        const a = document.createElement('a')
        a.href = url
        a.download = fileName
        document.body.appendChild(a)
        a.click()
        a.remove()
        window.URL.revokeObjectURL(url)
      } catch (e) {
        setError(getApiErrorMessage(e, '下载失败'))
      } finally {
        setDownloading(false)
      }
    },
    [],
  )

  // 轮询任务进度；完成自动下载，失败展示原因
  const startPolling = useCallback(
    (pollAccountId: string, taskId: string) => {
      stopPolling()
      pollTimerRef.current = setInterval(async () => {
        try {
          const next = await getChatExportStatus(pollAccountId, taskId)
          setStatus(next)
          if (next?.status === 'completed') {
            stopPolling()
            void downloadFile(pollAccountId, taskId)
          } else if (next?.status === 'failed') {
            stopPolling()
          }
        } catch (e) {
          // 状态过期（Redis TTL）等错误：停止轮询并展示
          stopPolling()
          setError(getApiErrorMessage(e, '查询导出进度失败'))
        }
      }, POLL_INTERVAL_MS)
    },
    [downloadFile, stopPolling],
  )

  // 弹窗关闭或组件卸载时停止轮询（导出中用户路由切换离开页面）
  useEffect(() => {
    if (!open) stopPolling()
    return () => stopPolling()
  }, [open, stopPolling])

  const validationError = (() => {
    if (!itemId.trim()) return '请填写商品ID'
    const start = parsePickerValue(startTime)
    const end = parsePickerValue(endTime)
    if (!start || !end) return '请选择起止时间'
    if (end.getTime() <= start.getTime()) return '结束时间必须晚于开始时间'
    const span = end.getTime() - start.getTime()
    if (span > MAX_RANGE_DAYS * 24 * 3600 * 1000) {
      return `时间跨度不能超过 ${MAX_RANGE_DAYS} 天（当前 ${formatSpan(span)}）`
    }
    return ''
  })()

  const handleStart = async () => {
    if (validationError || starting) return
    setStarting(true)
    setError('')
    setStatus(null)
    try {
      const res = await startChatExport(
        accountId,
        itemId.trim(),
        startTime,
        endTime,
      )
      if (!res.success || !res.data?.taskId) {
        setError(res.message || '启动导出任务失败')
        return
      }
      taskRef.current = { accountId, taskId: res.data.taskId }
      // 立即拉一次进度再开始轮询
      setStatus({
        taskId: res.data.taskId,
        status: 'running',
        phase: '准备中',
        conversationsTotal: 0,
        conversationsDone: 0,
        messagesCollected: 0,
        pagesFetched: 0,
        message: '',
        fileName: '',
      })
      startPolling(accountId, res.data.taskId)
    } catch (e) {
      setError(getApiErrorMessage(e, '启动导出任务失败'))
    } finally {
      setStarting(false)
    }
  }

  const running = status?.status === 'running'
  const failed = status?.status === 'failed'

  return (
    <Modal
      open={open}
      title="导出购买前聊天记录"
      width={480}
      onCancel={running ? undefined : onClose}
      closable={!running}
      keyboard={!running}
      footer={
        running ? (
          <div className="flex items-center gap-2 text-sm text-slate-500">
            <Loader2 className="h-4 w-4 animate-spin" />
            正在导出，请勿关闭窗口…
          </div>
        ) : (
          undefined /* 使用默认取消/确定按钮 */
        )
      }
      okText="开始导出"
      confirmLoading={starting}
      onOk={handleStart}
    >
      <div className="space-y-4">
        {/* 说明 */}
        <div className="rounded-md bg-blue-50 p-3 text-xs leading-relaxed text-blue-700 dark:bg-blue-900/20 dark:text-blue-300">
          导出<b>「{defaultItemTitle || itemId || '指定商品'}」</b>
          时间段内、买家下单之前的全部会话消息。
          系统将逐会话拉取聊天记录（自动控制频率与总量，避免触发闲鱼风控），
          会话较多时可能需要几分钟，请耐心等待。
        </div>

        {/* 商品ID */}
        <div>
          <label className="mb-1 block text-sm text-slate-600 dark:text-slate-300">
            商品ID <span className="text-red-500">*</span>
          </label>
          <Input
            value={itemId}
            onChange={(e) => setItemId(e.target.value)}
            placeholder="请输入商品ID（已预填当前会话的商品）"
            disabled={running}
          />
        </div>

        {/* 起止时间 */}
        <div className="grid grid-cols-2 gap-3">
          <div>
            <label className="mb-1 block text-sm text-slate-600 dark:text-slate-300">
              开始时间 <span className="text-xs text-slate-400">（北京时间）</span>
            </label>
            <DateTimePicker value={startTime} onChange={setStartTime} disabled={running} />
          </div>
          <div>
            <label className="mb-1 block text-sm text-slate-600 dark:text-slate-300">
              结束时间 <span className="text-xs text-slate-400">（北京时间）</span>
            </label>
            <DateTimePicker value={endTime} onChange={setEndTime} disabled={running} />
          </div>
        </div>

        {/* 校验提示 */}
        {validationError && !running && (
          <div className="text-xs text-red-500">{validationError}</div>
        )}

        {/* 错误提示（含风控中止） */}
        {(error || failed) && (
          <div className="flex items-start gap-2 rounded-md bg-red-50 p-3 text-xs text-red-600 dark:bg-red-900/20 dark:text-red-400">
            <AlertTriangle className="mt-0.5 h-4 w-4 flex-shrink-0" />
            <span>{error || status?.message || '导出失败'}</span>
          </div>
        )}

        {/* 进度展示 */}
        {status && (
          <div className="space-y-2 rounded-md border border-slate-200 p-3 text-xs dark:border-slate-700">
            <div className="flex items-center justify-between">
              <span className="font-medium text-slate-700 dark:text-slate-200">
                {status.phase || '进行中'}
              </span>
              {status.status === 'completed' && (
                <span className="text-green-600 dark:text-green-400">已完成</span>
              )}
            </div>
            <div className="grid grid-cols-3 gap-2 text-slate-600 dark:text-slate-300">
              <span>
                会话 {status.conversationsDone}/{status.conversationsTotal}
              </span>
              <span>消息 {status.messagesCollected} 条</span>
              <span>请求 {status.pagesFetched} 页</span>
            </div>
            {status.status === 'completed' && (
              <button
                type="button"
                disabled={downloading}
                onClick={() => taskRef.current && downloadFile(taskRef.current.accountId, taskRef.current.taskId)}
                className="flex items-center gap-1.5 rounded-md bg-blue-500 px-3 py-1.5 text-xs font-medium text-white transition-colors hover:bg-blue-600 disabled:opacity-60"
              >
                {downloading ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Download className="h-3.5 w-3.5" />
                )}
                {downloading ? '下载中…' : '重新下载 Excel'}
              </button>
            )}
          </div>
        )}
      </div>
    </Modal>
  )
}

export default ExportChatModal
