/**
 * 账号密码登录弹窗组件
 *
 * 功能：
 * 1. 输入闲鱼账号/密码发起协议登录（可选显示浏览器窗口，仅 Windows 源码部署）
 * 2. 每 2 秒轮询 checkPasswordLoginStatus 驱动状态机：idle/processing/verification_required/success/failed
 * 3. 需要验证时展示人脸二维码（协议登录）或截图/验证链接（浏览器兜底路，保持兼容）
 * 4. 登录成功 1.5 秒后自动关闭，并通过 onCreated 刷新账号列表
 *
 * 会话取消语义（自父组件 closeModal/卸载清理迁移，逐字保留）：
 * - 用户在未到 success 状态时关闭弹窗：标记 pwdLoginClosedRef + 递增 pwdLoginRequestIdRef +
 *   取消当前会话（cancelPwdSession），并停止轮询与成功关闭定时器
 * - 组件卸载（如离开页面）且会话仍活跃、尚未标记关闭：同样标记关闭并直接调用
 *   cancelPasswordLogin 取消会话（不弹 toast，与原父组件卸载清理一致）
 * - 已通过 handleClose 标记关闭时，卸载清理不再重复取消会话（避免双重 cancel 请求）
 * - 原父组件成功关闭定时器中的 activeModalRef 守卫由「卸载清理必取消定时器」等价实现：
 *   定时器能触发即代表弹窗仍在打开中
 */
import { useEffect, useRef, useState } from 'react'
import { Checkbox } from '@/components/common/form/Checkbox'
import { Button } from '@/components/common/form/Button'
import { Input } from '@/components/common/form/Input'
import { Form } from '@/components/common/form/Form'
import type { FormEvent } from 'react'
import { X, Loader2, Key, CheckCircle, AlertCircle } from 'lucide-react'
import { passwordLogin, checkPasswordLoginStatus, cancelPasswordLogin } from '@/api/accounts/accounts'
import FieldHint from '@/components/common/form/FieldHint'
import { Modal } from '@/components/common/feedback/Modal'
import { useUIStore } from '@/store/uiStore'
import { useAuthStore } from '@/store/authStore'

type PwdStatus = 'idle' | 'processing' | 'verification_required' | 'success' | 'failed'

interface Props {
  /** 是否打开；父组件按条件挂载时可不传（默认 true） */
  open?: boolean
  onClose: () => void
  onCreated: () => void | Promise<void>
}

export function PasswordLoginModal({ open = true, onClose, onCreated }: Props) {
  const addToast = useUIStore((s) => s.addToast)
  const [pwdAccount, setPwdAccount] = useState('')
  const [pwdPassword, setPwdPassword] = useState('')
  const [pwdPasswordVisible, setPwdPasswordVisible] = useState(false)
  const [pwdLoading, setPwdLoading] = useState(false)
  const [pwdShowBrowser, setPwdShowBrowser] = useState(false)
  const [pwdSessionId, setPwdSessionId] = useState('')
  const [pwdStatus, setPwdStatus] = useState<PwdStatus>('idle')
  const [pwdErrorMessage, setPwdErrorMessage] = useState('')
  const [pwdVerificationUrl, setPwdVerificationUrl] = useState('')
  const [pwdScreenshotPath, setPwdScreenshotPath] = useState('')
  // 协议登录触发人脸时的人脸二维码(base64 data-url)
  const [pwdFaceQrUrl, setPwdFaceQrUrl] = useState('')
  // 静态人脸目录受鉴权保护，<img> 无法携带请求头，需通过 token 查询参数鉴权
  const pwdScreenshotSrc =
    pwdScreenshotPath &&
    pwdScreenshotPath.startsWith('/static/uploads/face/') &&
    !pwdScreenshotPath.includes('token=')
      ? `${pwdScreenshotPath}${pwdScreenshotPath.includes('?') ? '&' : '?'}token=${encodeURIComponent(useAuthStore.getState().token || '')}`
      : pwdScreenshotPath
  const pwdCheckIntervalRef = useRef<ReturnType<typeof setInterval> | null>(null)
  const pwdSuccessCloseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const pwdLoginClosedRef = useRef(false)
  const pwdLoginRequestIdRef = useRef(0)
  const pwdSessionIdRef = useRef('')

  // 清理密码登录检查定时器
  const clearPwdCheck = () => {
    if (pwdCheckIntervalRef.current) {
      clearInterval(pwdCheckIntervalRef.current)
      pwdCheckIntervalRef.current = null
    }
  }

  const clearPwdSuccessCloseTimer = () => {
    if (pwdSuccessCloseTimerRef.current) {
      clearTimeout(pwdSuccessCloseTimerRef.current)
      pwdSuccessCloseTimerRef.current = null
    }
  }

  const cancelPwdSession = async (sessionId?: string) => {
    const targetSessionId = sessionId || pwdSessionId
    if (!targetSessionId) return

    try {
      await cancelPasswordLogin(targetSessionId)
    } catch {
      addToast({ type: 'error', message: '取消账号密码登录会话失败' })
    } finally {
      setPwdSessionId((currentSessionId) => (
        !currentSessionId || currentSessionId === targetSessionId ? '' : currentSessionId
      ))
      if (pwdSessionIdRef.current === targetSessionId) {
        pwdSessionIdRef.current = ''
      }
    }
  }

  const startPwdCheck = (sessionId: string) => {
    clearPwdCheck()
    const pwdCheckRequestId = pwdLoginRequestIdRef.current
    pwdCheckIntervalRef.current = setInterval(async () => {
      try {
        const result = await checkPasswordLoginStatus(sessionId)
        if (
          pwdLoginClosedRef.current ||
          pwdLoginRequestIdRef.current !== pwdCheckRequestId ||
          (pwdSessionIdRef.current && pwdSessionIdRef.current !== sessionId)
        ) {
          return
        }

        switch (result.status) {
          case 'processing':
            setPwdStatus('processing')
            break
          case 'verification_required':
            setPwdStatus('verification_required')
            clearPwdSuccessCloseTimer()
            // 协议登录：人脸二维码；浏览器兜底路：截图/验证链接（保持兼容）
            if (result.face_qr_url) setPwdFaceQrUrl(result.face_qr_url)
            if (result.verification_url) setPwdVerificationUrl(result.verification_url)
            if (result.screenshot_path) setPwdScreenshotPath(result.screenshot_path)
            break
          case 'success':
            setPwdStatus('success')
            clearPwdCheck()
            pwdSessionIdRef.current = ''
            setPwdSessionId('')
            addToast({
              type: 'success',
              message: result.is_new_account
                ? `新账号 ${result.account_id} 添加成功`
                : `账号 ${result.account_id} 登录成功`,
            })
            clearPwdSuccessCloseTimer()
            const successRequestId = pwdLoginRequestIdRef.current
            pwdSuccessCloseTimerRef.current = setTimeout(() => {
              pwdSuccessCloseTimerRef.current = null
              if (pwdLoginRequestIdRef.current !== successRequestId) return
              if (pwdSessionIdRef.current) return
              onClose()
              void onCreated()
            }, 1500)
            break
          case 'failed':
          case 'not_found':
            setPwdStatus('failed')
            setPwdErrorMessage(result.error || result.message || '登录失败')
            clearPwdCheck()
            addToast({ type: 'error', message: result.error || result.message || '登录失败' })
            break
        }
      } catch {
        // 忽略网络错误，继续轮询
      }
    }, 2000)
  }

  const handlePasswordLogin = async (e: FormEvent) => {
    e.preventDefault()
    if (!pwdAccount.trim() || !pwdPassword.trim()) {
      addToast({ type: 'warning', message: '请输入账号和密码' })
      return
    }

    pwdLoginClosedRef.current = false
    const pwdLoginRequestId = pwdLoginRequestIdRef.current + 1
    pwdLoginRequestIdRef.current = pwdLoginRequestId
    const isCurrentPwdLoginRequest = () => (
      pwdLoginRequestIdRef.current === pwdLoginRequestId && !pwdLoginClosedRef.current
    )
    setPwdLoading(true)
    setPwdStatus('processing')
    setPwdErrorMessage('')
    setPwdVerificationUrl('')
    setPwdScreenshotPath('')
    setPwdFaceQrUrl('')
    try {
      clearPwdCheck()
      clearPwdSuccessCloseTimer()
      if (pwdSessionId) {
        await cancelPwdSession(pwdSessionId)
      }
      if (!isCurrentPwdLoginRequest()) return

      const result = await passwordLogin({
        account_id: pwdAccount.trim(),
        account: pwdAccount.trim(),
        password: pwdPassword,
        show_browser: pwdShowBrowser,
      })
      if (!isCurrentPwdLoginRequest()) {
        if (result.session_id) {
          await cancelPwdSession(result.session_id)
        }
        return
      }
      if (result.success && result.session_id) {
        pwdSessionIdRef.current = result.session_id
        setPwdSessionId(result.session_id)
        addToast({ type: 'info', message: '登录任务已启动，请等待...' })
        // 开始轮询状态
        startPwdCheck(result.session_id)
      } else {
        setPwdStatus('failed')
        setPwdErrorMessage(result.message || '登录失败')
        addToast({ type: 'error', message: result.message || '登录失败' })
      }
    } catch {
      if (!isCurrentPwdLoginRequest()) return
      setPwdStatus('failed')
      setPwdErrorMessage('登录请求失败')
      addToast({ type: 'error', message: '登录请求失败' })
    } finally {
      if (isCurrentPwdLoginRequest()) {
        setPwdLoading(false)
      }
    }
  }

  // 用户主动关闭弹窗（未到 success 时标记关闭并取消会话，语义自父组件 closeModal 迁移）
  const handleClose = () => {
    if (pwdStatus !== 'success') {
      pwdLoginClosedRef.current = true
      pwdLoginRequestIdRef.current += 1
      if (pwdSessionId) {
        void cancelPwdSession(pwdSessionId)
      }
    }
    clearPwdCheck()
    clearPwdSuccessCloseTimer()
    onClose()
  }

  // 组件卸载时清理（自父组件「组件卸载时清理」迁移）：会话仍活跃且未标记关闭时取消会话，并停止定时器
  useEffect(() => {
    return () => {
      if (!pwdLoginClosedRef.current) {
        const activePwdSessionId = pwdSessionIdRef.current
        if (activePwdSessionId) {
          pwdLoginClosedRef.current = true
          pwdLoginRequestIdRef.current += 1
          void cancelPasswordLogin(activePwdSessionId).finally(() => {
            if (pwdSessionIdRef.current === activePwdSessionId) {
              pwdSessionIdRef.current = ''
            }
          })
        }
      }
      clearPwdCheck()
      clearPwdSuccessCloseTimer()
    }
  }, [])

  if (!open) return null

  return (
    <Modal
      open
      title="账号密码登录"
      onCancel={handleClose}
      className="max-w-sm"
      footer={pwdStatus === 'idle' ? (
        <>

              <Button type="default" onClick={handleClose} disabled={pwdLoading}>
                取消
              </Button>
              <Button type="primary" onClick={handlePasswordLogin} disabled={pwdLoading}>
                {pwdLoading ? (
                  <span className="flex items-center gap-2 justify-center">
                    <Loader2 className="w-4 h-4 animate-spin" />
                    登录中...
                  </span>
                ) : (
                  '登录'
                )}
              </Button>
        </>
      ) : null}
    >
        {/* 登录状态显示 */}
        {pwdStatus === 'processing' && (
          <div className="flex flex-col items-center py-6">
            <Loader2 className="w-10 h-10 text-blue-600 dark:text-blue-400 animate-spin" />
            <p className="mt-3 text-sm text-slate-600 dark:text-slate-300">正在登录，请稍候...</p>
            <p className="mt-1 text-xs text-slate-400">可能需要进行滑块验证</p>
          </div>
        )}
        {pwdStatus === 'verification_required' && (
          <div className="flex flex-col items-center py-6">
            <div className="w-14 h-14 rounded-full bg-amber-100 dark:bg-amber-900/30 flex items-center justify-center mb-3">
              <Key className="w-7 h-7 text-amber-600 dark:text-amber-400" />
            </div>
            <p className="text-sm font-medium text-slate-700 dark:text-slate-200">需要人脸验证</p>
            {/* 协议登录：展示人脸二维码，扫码认证后自动登录 */}
            {pwdFaceQrUrl ? (
              <>
                <img src={pwdFaceQrUrl} alt="人脸验证二维码" className="mt-3 w-44 h-44 rounded-lg border" />
                <p className="mt-2 text-xs text-slate-500 dark:text-slate-400">请使用闲鱼App扫一扫完成人脸认证，认证后将自动登录</p>
              </>
            ) : (
              <>
                {pwdScreenshotPath && (
                  <img src={pwdScreenshotSrc} alt="验证截图" className="mt-3 max-w-full rounded-lg border" />
                )}
                {pwdVerificationUrl && (
                  <a href={pwdVerificationUrl} target="_blank" rel="noopener noreferrer" className="mt-3 text-blue-600 hover:underline text-sm">
                    点击打开验证链接
                  </a>
                )}
                <p className="mt-2 text-xs text-slate-400">请在手机上完成验证后等待</p>
              </>
            )}
          </div>
        )}
        {pwdStatus === 'success' && (
          <div className="flex flex-col items-center py-6">
            <div className="w-14 h-14 rounded-full bg-green-100 dark:bg-green-900/30 flex items-center justify-center">
              <CheckCircle className="w-7 h-7 text-green-600 dark:text-green-400" />
            </div>
            <p className="mt-3 font-medium text-green-600 dark:text-green-400">登录成功！</p>
          </div>
        )}
        {pwdStatus === 'failed' && (
          <div className="flex flex-col items-center py-6">
            <div className="w-14 h-14 rounded-full bg-red-100 dark:bg-red-900/30 flex items-center justify-center">
              <X className="w-7 h-7 text-red-600 dark:text-red-400" />
            </div>
            <p className="mt-3 font-medium text-red-600 dark:text-red-400">登录失败</p>
            <div className="mt-4 w-full rounded-lg border border-red-200 bg-red-50 px-3 py-3 text-left dark:border-red-800/70 dark:bg-red-900/20">
              <div className="flex items-start gap-2">
                <AlertCircle className="mt-0.5 h-4 w-4 flex-shrink-0 text-red-600 dark:text-red-400" />
                <div className="min-w-0">
                  <p className="text-sm font-medium text-red-700 dark:text-red-300">失败原因</p>
                  <p className="mt-1 break-words text-sm leading-5 text-red-700 dark:text-red-200">
                    {pwdErrorMessage || '登录失败，请稍后重试'}
                  </p>
                </div>
              </div>
            </div>
            <Button type="default" size="sm" className="mt-4"
              onClick={() => {
                clearPwdCheck()
                clearPwdSuccessCloseTimer()
                if (pwdSessionId) {
                  void cancelPwdSession(pwdSessionId)
                }
                setPwdErrorMessage('')
                setPwdVerificationUrl('')
                setPwdScreenshotPath('')
                setPwdFaceQrUrl('')
                setPwdStatus('idle')
              }}
            >
              重试
            </Button>
          </div>
        )}
        {/* 登录表单 */}
        {pwdStatus === 'idle' && (
          <>
            <div className="space-y-4">
                            <Form.Item
                label="账号(一般是手机号)"
              >
                <Input
                  type="text"
                  value={pwdAccount}
                  onChange={(e) => setPwdAccount(e.target.value)}
                  placeholder="请输入闲鱼账号/手机号"
                  autoFocus
                />
              </Form.Item>
                            <Form.Item
                label="密码"
              >
                <div className="relative">
                  <Input.Password
                    value={pwdPassword}
                    onChange={(e) => setPwdPassword(e.target.value)}
                    className="pr-10"
                    placeholder="请输入密码" visible={pwdPasswordVisible} onVisibleChange={setPwdPasswordVisible} />
                </div>
              </Form.Item>
              <label className="flex items-center gap-2 text-sm text-slate-600 dark:text-slate-300">
                <Checkbox
                  checked={pwdShowBrowser}
                  onChange={(e) => setPwdShowBrowser(e.target.checked)}
                />
                显示浏览器(只有Windows源码部署用)
              </label>
              <FieldHint>登录过程可能需要进行人脸验证，请确保手机畅通</FieldHint>
            </div>
          </>
        )}
    </Modal>
  )
}
