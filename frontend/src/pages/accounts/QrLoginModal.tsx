/**
 * 扫码登录弹窗组件
 *
 * 功能：
 * 1. 调用 generateQRLogin 生成闲鱼登录二维码并展示
 * 2. 每 2 秒轮询 checkQRLoginStatus，驱动状态机：
 *    loading/ready/scanned/verification_required/success/expired/failed/error
 * 3. 触发人脸验证时展示人脸二维码，保持轮询，手机完成后自动过渡到登录成功
 * 4. 登录成功（或已处理完成）1.5 秒后自动关闭，并通过 onCreated 刷新账号列表
 *
 * 说明：
 * - 由父组件按条件挂载（open 默认 true）；open=true（挂载）时优先复用本地缓存的二维码并开始轮询，
 *   缓存不存在或已超过 5 分钟才调用 generateQRLogin 重新生成
 * - 二维码缓存在 localStorage，5 分钟内重复打开弹窗不会重新请求获取新码；
 *   后端会话在客户端离线约 10 秒后暂停轮询，前端再次查询状态时自动恢复
 * - open=false 或组件卸载时只停止前端轮询（缓存保留）
 * - 原父组件 startQRCodeLogin 中的「管理员默认密码检查」保留在父组件（该检查同时服务其他登录入口）
 */
import { useEffect, useRef, useState } from 'react'
import { Button } from '@/components/common/form/Button'
import { Loader2, Power } from 'lucide-react'
import { generateQRLogin, checkQRLoginStatus } from '@/api/accounts/accounts'
import { useUIStore } from '@/store/uiStore'
import { useAuthStore } from '@/store/authStore'
import { Modal } from '@/components/common/feedback/Modal'

// 二维码本地缓存：5 分钟内重复打开弹窗复用同一张码，避免每次都请求生成接口
const QR_CACHE_PREFIX = 'qr-login-cache:'
// 与后端会话有效期一致（5 分钟）
const QR_CACHE_TTL = 5 * 60 * 1000

interface QrLoginCache {
  session_id: string
  qr_code_url: string
  created_at: number
  user_id?: number
}

const getQrCacheKey = () => `${QR_CACHE_PREFIX}${useAuthStore.getState().user?.user_id ?? 'anon'}`

const readQrCache = (): QrLoginCache | null => {
  try {
    const raw = localStorage.getItem(getQrCacheKey())
    if (!raw) return null
    const cache = JSON.parse(raw) as QrLoginCache
    if (!cache.session_id || !cache.qr_code_url) return null
    if (Date.now() - cache.created_at > QR_CACHE_TTL) {
      localStorage.removeItem(getQrCacheKey())
      return null
    }
    return cache
  } catch {
    return null
  }
}

const writeQrCache = (sessionId: string, qrCodeUrl: string) => {
  try {
    const cache: QrLoginCache = {
      session_id: sessionId,
      qr_code_url: qrCodeUrl,
      created_at: Date.now(),
      user_id: useAuthStore.getState().user?.user_id,
    }
    localStorage.setItem(getQrCacheKey(), JSON.stringify(cache))
  } catch {
    // 本地存储不可用时退化为每次重新生成
  }
}

const clearQrCache = () => {
  try {
    localStorage.removeItem(getQrCacheKey())
  } catch {
    // ignore
  }
}

type QrStatus = 'loading' | 'ready' | 'scanned' | 'verification_required' | 'success' | 'failed' | 'expired' | 'error'

interface Props {
  /** 是否打开；父组件按条件挂载时可不传（默认 true） */
  open?: boolean
  onClose: () => void
  onCreated: () => void | Promise<void>
}

export function QrLoginModal({ open = true, onClose, onCreated }: Props) {
  const addToast = useUIStore((s) => s.addToast)
  const [qrCodeUrl, setQrCodeUrl] = useState('')
  const [qrStatus, setQrStatus] = useState<QrStatus>('loading')
  const [qrErrorMessage, setQrErrorMessage] = useState('')
  // 扫码登录触发人脸验证时的人脸二维码(base64)
  const [qrFaceQrUrl, setQrFaceQrUrl] = useState('')
  const qrCheckIntervalRef = useRef<ReturnType<typeof setInterval> | null>(null)
  const qrSuccessCloseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  // 生成二维码请求序号：快速刷新时丢弃旧响应，避免旧二维码覆盖新状态
  const qrGenerateRequestSeqRef = useRef(0)
  // 当前会话 ID（缓存复用或新生成）
  const qrSessionIdRef = useRef<string | null>(null)
  // 会话是否已走到终态（成功/过期/失败/取消/已处理）
  const qrFinishedRef = useRef(false)
  const mountedRef = useRef(true)

  // 清理扫码检查定时器
  const clearQrCheck = () => {
    if (qrCheckIntervalRef.current) {
      clearInterval(qrCheckIntervalRef.current)
      qrCheckIntervalRef.current = null
    }
  }

  // 清理登录成功后的自动关闭定时器
  const clearQrSuccessCloseTimer = () => {
    if (qrSuccessCloseTimerRef.current) {
      clearTimeout(qrSuccessCloseTimerRef.current)
      qrSuccessCloseTimerRef.current = null
    }
  }

  const startQrCheck = (sessionId: string) => {
    clearQrCheck()
    // 每轮轮询独立在途标记：上一轮状态查询尚未返回时跳过本轮
    let checkInFlight = false
    qrCheckIntervalRef.current = setInterval(async () => {
      if (checkInFlight) return
      checkInFlight = true
      try {
        const result = await checkQRLoginStatus(sessionId)
        // 组件已卸载或会话已切换：丢弃过期响应，不更新状态/不停止轮询
        if (!mountedRef.current || qrSessionIdRef.current !== sessionId) return

        switch (result.status) {
          case 'scanned':
            setQrStatus('scanned')
            break
          case 'processing':
            // 正在处理中，显示已扫描状态
            setQrStatus('scanned')
            break
          case 'success':
          case 'already_processed':
            // 登录成功或已处理完成
            qrFinishedRef.current = true
            clearQrCache()
            setQrStatus('success')
            clearQrCheck()
            addToast({
              type: 'success',
              message: result.account_info?.is_new_account
                ? `新账号 ${result.account_info.account_id} 添加成功`
                : result.account_info?.account_id
                  ? `账号 ${result.account_info.account_id} 登录成功`
                  : '账号登录成功',
            })
            clearQrSuccessCloseTimer()
            qrSuccessCloseTimerRef.current = setTimeout(() => {
              qrSuccessCloseTimerRef.current = null
              if (!mountedRef.current || qrSessionIdRef.current !== sessionId) return
              onClose()
              void onCreated()
            }, 1500)
            break
          case 'expired':
            qrFinishedRef.current = true
            clearQrCache()
            setQrStatus('expired')
            clearQrCheck()
            break
          case 'not_found':
            // 会话在后端已不存在（服务重启/已被清理/已取消），立即停止轮询
            qrFinishedRef.current = true
            qrSessionIdRef.current = null
            clearQrCache()
            setQrStatus('expired')
            clearQrCheck()
            break
          case 'failed':
            qrFinishedRef.current = true
            clearQrCache()
            setQrStatus('failed')
            setQrErrorMessage(result.message || '扫码登录失败')
            clearQrCheck()
            addToast({ type: 'error', message: result.message || '扫码登录失败' })
            break
          case 'cancelled':
            qrFinishedRef.current = true
            clearQrCache()
            clearQrCheck()
            addToast({ type: 'warning', message: '用户取消登录' })
            onClose()
            break
          case 'verification_required':
            // 触发人脸验证：展示人脸二维码，保持轮询，用户手机完成后自动过渡到 success
            setQrStatus('verification_required')
            if (result.face_qr_url) setQrFaceQrUrl(result.face_qr_url)
            break
          case 'error':
            // 状态接口异常：停止轮询但保留缓存，重新打开可继续复用
            qrFinishedRef.current = true
            setQrStatus('error')
            setQrErrorMessage(result.message || '扫码状态查询失败')
            clearQrCheck()
            break
        }
      } catch {
        // 忽略网络错误，继续轮询
      } finally {
        checkInFlight = false
      }
    }, 2000)
  }

  const generateQRCode = async (showErrorToast: boolean) => {
    const seq = ++qrGenerateRequestSeqRef.current
    // 重新生成即作废旧缓存、旧轮询与成功关闭定时器
    clearQrCache()
    clearQrSuccessCloseTimer()
    clearQrCheck()
    qrSessionIdRef.current = null
    qrFinishedRef.current = false
    setQrStatus('loading')
    setQrErrorMessage('')
    setQrFaceQrUrl('')
    try {
      const result = await generateQRLogin()
      // 过期响应（已快速刷新/已卸载/已关闭）：不覆盖当前二维码与状态
      if (seq !== qrGenerateRequestSeqRef.current || !mountedRef.current) return
      if (result.success && result.qr_code_url && result.session_id) {
        qrSessionIdRef.current = result.session_id
        setQrCodeUrl(result.qr_code_url)
        setQrStatus('ready')
        writeQrCache(result.session_id, result.qr_code_url)
        // 开始轮询
        startQrCheck(result.session_id)
      } else {
        setQrStatus('error')
        setQrErrorMessage(result.message || '生成二维码失败')
        if (showErrorToast) {
          addToast({ type: 'error', message: result.message || '生成二维码失败' })
        }
      }
    } catch {
      if (seq !== qrGenerateRequestSeqRef.current || !mountedRef.current) return
      setQrStatus('error')
      setQrErrorMessage('生成二维码失败')
      if (showErrorToast) {
        addToast({ type: 'error', message: '生成二维码失败' })
      }
    }
  }

  const refreshQRCode = async () => {
    await generateQRCode(false)
  }

  // open=true（挂载）时优先复用 5 分钟内的本地缓存，否则生成新二维码
  useEffect(() => {
    if (!open) return
    const cached = readQrCache()
    if (cached) {
      qrSessionIdRef.current = cached.session_id
      qrFinishedRef.current = false
      setQrCodeUrl(cached.qr_code_url)
      setQrStatus('ready')
      startQrCheck(cached.session_id)
      return
    }
    void generateQRCode(true)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open])

  // open=false 时停止前端轮询并作废在途生成请求（缓存保留，供再次打开复用）
  useEffect(() => {
    if (open) return
    qrGenerateRequestSeqRef.current += 1
    clearQrCheck()
    clearQrSuccessCloseTimer()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open])

  // 窗口被最小化/隐藏（含桌面端收进托盘）时暂停前端轮询；后端约 10 秒收不到查询会暂停轮询但保留会话
  useEffect(() => {
    const handleVisibilityChange = () => {
      const sessionId = qrSessionIdRef.current
      if (!sessionId || qrFinishedRef.current) return
      if (document.hidden) {
        clearQrCheck()
      } else {
        // 回到前台时恢复轮询（会话仍有效则无缝继续）
        startQrCheck(sessionId)
      }
    }
    document.addEventListener('visibilitychange', handleVisibilityChange)
    return () => document.removeEventListener('visibilitychange', handleVisibilityChange)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // 卸载（关闭弹窗）时停止前端轮询并清理成功关闭定时器：缓存与会话保留，后端在离线约 10 秒后自动暂停
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      clearQrCheck()
      clearQrSuccessCloseTimer()
    }
  }, [])

  // 用户主动关闭弹窗：停止轮询并清理成功关闭定时器
  const handleClose = () => {
    qrGenerateRequestSeqRef.current += 1
    clearQrCheck()
    clearQrSuccessCloseTimer()
    onClose()
  }

  if (!open) return null

  return (
    <Modal
      open
      title="扫码登录"
      onCancel={handleClose}
      className="max-w-sm"
      bodyClassName="flex flex-col items-center py-6"
      footer={null}
    >

          {qrStatus === 'loading' && (
            <div className="flex flex-col items-center gap-3">
              <Loader2 className="w-10 h-10 text-blue-600 dark:text-blue-400 animate-spin" />
              <p className="text-sm text-slate-500 dark:text-slate-400">正在生成二维码...</p>
            </div>
          )}
          {qrStatus === 'ready' && (
            <div className="flex flex-col items-center gap-3">
              <img src={qrCodeUrl} alt="登录二维码" className="w-44 h-44 rounded-lg border" />
              <p className="text-sm text-slate-600 dark:text-slate-300">请使用闲鱼APP扫描二维码</p>
              <p className="text-xs text-slate-400 dark:text-slate-500">二维码有效期约5分钟</p>
            </div>
          )}
          {qrStatus === 'scanned' && (
            <div className="flex flex-col items-center gap-3">
              <img src={qrCodeUrl} alt="登录二维码" className="w-44 h-44 rounded-lg border opacity-50" />
              <div className=" text-blue-600 dark:text-blue-400 text-sm">
                <Loader2 className="w-4 h-4 animate-spin" />
                <span>已扫描，等待确认...</span>
              </div>
            </div>
          )}
          {qrStatus === 'verification_required' && (
            <div className="flex flex-col items-center gap-3">
              <p className="text-sm font-medium text-amber-600 dark:text-amber-400">需要人脸验证</p>
              {qrFaceQrUrl ? (
                <img src={qrFaceQrUrl} alt="人脸验证二维码" className="w-44 h-44 rounded-lg border" />
              ) : (
                <div className="flex flex-col items-center gap-2 py-6">
                  <Loader2 className="w-8 h-8 text-amber-500 animate-spin" />
                  <p className="text-xs text-slate-400 dark:text-slate-500">正在获取人脸验证二维码…</p>
                </div>
              )}
              <p className="text-sm text-slate-600 dark:text-slate-300 text-center">请使用手机闲鱼APP扫描二维码完成人脸验证</p>
              <div className="flex items-center gap-1.5 text-blue-600 dark:text-blue-400 text-xs">
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
                <span>验证完成后将自动登录，请勿关闭窗口</span>
              </div>
            </div>
          )}
          {qrStatus === 'success' && (
            <div className="flex flex-col items-center gap-3 text-green-600">
              <div className="w-14 h-14 rounded-full bg-green-100 flex items-center justify-center">
                <Power className="w-7 h-7" />
              </div>
              <p className="font-medium">登录成功！</p>
            </div>
          )}
          {qrStatus === 'expired' && (
            <div className="flex flex-col items-center gap-3">
              <p className="text-sm text-slate-500 dark:text-slate-400">二维码已过期</p>
              <Button type="primary" size="sm" onClick={refreshQRCode}>
                刷新二维码
              </Button>
            </div>
          )}
          {qrStatus === 'error' && (
            <div className="flex flex-col items-center gap-3">
              <p className="text-sm text-red-500">{qrErrorMessage || '生成二维码失败'}</p>
              <Button type="primary" size="sm" onClick={refreshQRCode}>
                重新生成
              </Button>
            </div>
          )}
          {qrStatus === 'failed' && (
            <div className="flex flex-col items-center gap-3">
              <p className="text-sm text-red-500">{qrErrorMessage || '登录失败'}</p>
              <Button type="primary" size="sm" onClick={refreshQRCode}>
                重新登录
              </Button>
            </div>
          )}
    </Modal>
  )
}
