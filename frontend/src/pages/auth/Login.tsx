import { useState, useEffect } from 'react'
import { Checkbox } from '@/components/common/form/Checkbox'
import { Button } from '@/components/common/form/Button'
import { Input } from '@/components/common/form/Input'
import { Form } from '@/components/common/form/Form'
import { useNavigate, Link } from 'react-router-dom'
import { motion } from 'framer-motion'
import { MessageSquare, User, Lock, Mail, KeyRound } from 'lucide-react'
import { AuthNavbar } from '@/components/common/business/AuthNavbar'
import { getDefaultLoginBrandingSettings } from '@/api/system/settings'
import { login, verifyToken, getRegistrationStatus, generateCaptcha, verifyCaptcha, sendVerificationCode, getLoginCaptchaStatus, getLoginBrandingSettings } from '@/api/auth/auth'
import { useAuthStore } from '@/store/authStore'
import { useUIStore } from '@/store/uiStore'
import { isValidEmail } from '@/utils/email'
import { cn } from '@/utils/cn'
import { ButtonLoading } from '@/components/common/feedback/Loading'
import { GeetestCaptcha, type GeetestResult } from '@/components/common/business/GeetestCaptcha'
import { POPUP_ANNOUNCEMENT_SHOWN_KEY } from '@/components/common/business/PopupAnnouncementModal'

type LoginType = 'username' | 'email-password' | 'email-code'

/** 记住账号：仅保存在当前浏览器 localStorage，不涉及服务端，不保存密码 */
const REMEMBER_KEY = 'login_remember'

type RememberedLogin = { type: 'username' | 'email-password'; account: string }

const encodeText = (value: string) => btoa(String.fromCharCode(...new TextEncoder().encode(value)))

const decodeText = (value: string) => {
  try {
    return new TextDecoder().decode(Uint8Array.from(atob(value), (c) => c.charCodeAt(0)))
  } catch {
    return ''
  }
}

const CREDENTIAL_KEYS = ['password', 'geetest_challenge', 'geetest_validate', 'geetest_seccode'] as const

const loadRememberedLogin = (): RememberedLogin | null => {
  try {
    const raw = localStorage.getItem(REMEMBER_KEY)
    if (!raw) return null
    let data: Record<string, unknown>
    try {
      data = JSON.parse(raw)
    } catch {
      // 记录不是合法 JSON（含历史遗留的潜在凭据字段）时直接移除该键
      localStorage.removeItem(REMEMBER_KEY)
      return null
    }
    // 兼容旧版本记录：无论 type 是否合法都清除历史遗留的凭据字段（剥离在 type 校验之前，
    // 避免非法 type 的旧记录把密码长期滞留在 localStorage）
    const hasCredentials = CREDENTIAL_KEYS.some((key) =>
      Object.prototype.hasOwnProperty.call(data, key),
    )
    const type = data?.type
    if (type !== 'username' && type !== 'email-password') {
      // type 非法：剥离过凭据的记录无法收敛出合法登录态，直接移除整个键
      if (hasCredentials || data?.account !== undefined) {
        localStorage.removeItem(REMEMBER_KEY)
      }
      return null
    }
    const account = decodeText(typeof data?.account === 'string' ? data.account : '')
    if (!account) return null
    if (hasCredentials) {
      localStorage.setItem(REMEMBER_KEY, JSON.stringify({ type, account: encodeText(account) }))
    }
    return { type, account }
  } catch {
    return null
  }
}

export function Login() {
  const navigate = useNavigate()
  const setAuth = useAuthStore((s) => s.setAuth)
  const isAuthenticated = useAuthStore((s) => s.isAuthenticated)
  const addToast = useUIStore((s) => s.addToast)

  // 记住的账号（进入页面时自动填充）
  const [rememberedLogin] = useState(() => loadRememberedLogin())
  const [loginType, setLoginType] = useState<LoginType>(rememberedLogin?.type ?? 'username')
  const [loading, setLoading] = useState(false)
  const [showPassword, setShowPassword] = useState(false)
  const [registrationEnabled, setRegistrationEnabled] = useState(true)
  const [loginCaptchaEnabled, setLoginCaptchaEnabled] = useState<boolean | null>(null)
  const [loginBranding, setLoginBranding] = useState(() => getDefaultLoginBrandingSettings())
  const [rememberMe, setRememberMe] = useState(!!rememberedLogin)

  // Form states
  const [username, setUsername] = useState(rememberedLogin?.type === 'username' ? rememberedLogin.account : '')
  const [password, setPassword] = useState('')
  const [email, setEmail] = useState(rememberedLogin?.type === 'email-password' ? rememberedLogin.account : '')
  const [emailPassword, setEmailPassword] = useState('')
  const [emailForCode, setEmailForCode] = useState('')
  const [captchaCode, setCaptchaCode] = useState('')
  const [verificationCode, setVerificationCode] = useState('')

  // Captcha states
  const [captchaImage, setCaptchaImage] = useState('')
  const [sessionId] = useState(() => `session_${Math.random().toString(36).substr(2, 9)}_${Date.now()}`)
  const [captchaVerified, setCaptchaVerified] = useState(false)
  const [countdown, setCountdown] = useState(0)
  const [verifying, setVerifying] = useState(false)

  // 极验滑动验证码状态
  const [geetestResult, setGeetestResult] = useState<GeetestResult | null>(null)
  const [geetestKey, setGeetestKey] = useState(0)

  // 重置滑动验证码（登录失败时使用）
  const resetGeetest = () => {
    setGeetestResult(null)
    setGeetestKey((k) => k + 1)
  }

  // Check if already logged in
  useEffect(() => {
    if (isAuthenticated) {
      navigate('/dashboard')
      return
    }

    const token = localStorage.getItem('auth_token')
    if (token) {
      verifyToken()
        .then((result) => {
          if (result.authenticated) {
            navigate('/dashboard')
          }
        })
        .catch(() => {
          localStorage.removeItem('auth_token')
        })
    }
  }, [isAuthenticated, navigate])

  // Load initial states
  useEffect(() => {
    getRegistrationStatus()
      .then((result) => setRegistrationEnabled(result.enabled))
      .catch(() => {})

    getLoginCaptchaStatus()
      .then((result) => setLoginCaptchaEnabled(result.enabled))
      .catch(() => {})

    getLoginBrandingSettings()
      .then((result) => setLoginBranding(result))
      .catch(() => {})
  }, [])

  // Load captcha when switching to email-code
  useEffect(() => {
    if (loginType === 'email-code') {
      loadCaptcha()
    }
  }, [loginType])

  // Countdown timer
  useEffect(() => {
    if (countdown > 0) {
      const timer = setTimeout(() => setCountdown(countdown - 1), 1000)
      return () => clearTimeout(timer)
    }
  }, [countdown])

  // 自动验证图形验证码
  useEffect(() => {
    if (captchaCode.length === 4 && !captchaVerified && !verifying && loginType === 'email-code') {
      handleVerifyCaptchaAuto()
    }
  }, [captchaCode])

  const handleVerifyCaptchaAuto = async () => {
    if (captchaCode.length !== 4 || verifying) return
    setVerifying(true)
    try {
      const result = await verifyCaptcha(sessionId, captchaCode)
      if (result.success) {
        setCaptchaVerified(true)
        addToast({ type: 'success', message: '验证码验证成功' })
      } else {
        setCaptchaVerified(false)
        loadCaptcha()
        addToast({ type: 'error', message: '验证码错误' })
      }
    } catch {
      addToast({ type: 'error', message: '验证失败' })
    } finally {
      setVerifying(false)
    }
  }

  const loadCaptcha = async () => {
    try {
      const result = await generateCaptcha(sessionId)
      if (result.success && result.captcha_image) {
        setCaptchaImage(result.captcha_image)
        setCaptchaVerified(false)
        setCaptchaCode('')
      }
    } catch {
      addToast({ type: 'error', message: '加载验证码失败' })
    }
  }

  const handleSendCode = async () => {
    if (!captchaVerified || !emailForCode || countdown > 0) return

    try {
      const result = await sendVerificationCode(emailForCode, 'login', sessionId)
      if (result.success) {
        setCountdown(60)
        addToast({ type: 'success', message: '验证码已发送' })
      } else {
        addToast({ type: 'error', message: result.message || '发送失败' })
      }
    } catch {
      addToast({ type: 'error', message: '发送验证码失败' })
    }
  }

  // 切换登录类型时的处理
  const handleLoginTypeChange = (newType: LoginType) => {
    const oldType = loginType
    setLoginType(newType)
    
    // 只有在需要滑块验证的类型之间切换时，才重置验证结果
    // 用户名登录 <-> 邮箱密码登录：共用滑块，不需要重置
    // 切换到/从验证码登录：需要重置
    const needsGeetest = (type: LoginType) => type === 'username' || type === 'email-password'
    
    if (needsGeetest(oldType) !== needsGeetest(newType)) {
      // 从需要滑块切换到不需要，或反过来，重置状态
      setGeetestResult(null)
    } else if (needsGeetest(oldType) && needsGeetest(newType)) {
      // 在两个需要滑块的类型之间切换，保持验证结果
      // 不做任何操作
    }
  }

  // 极验验证成功回调
  const handleGeetestSuccess = (result: GeetestResult) => {
    setGeetestResult(result)
  }

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    setLoading(true)

    try {
      let loginData: any = {}

      if (loginType === 'username') {
        if (!username || !password) {
          addToast({ type: 'error', message: '请输入用户名和密码' })
          setLoading(false)
          return
        }
        // 检查滑动验证码（仅确认开启时前端校验）
        if (loginCaptchaEnabled === true && !geetestResult) {
          addToast({ type: 'error', message: '请完成滑动验证' })
          setLoading(false)
          return
        }
        loginData = { 
          username, 
          password,
          geetest_challenge: geetestResult?.challenge,
          geetest_validate: geetestResult?.validate,
          geetest_seccode: geetestResult?.seccode
        }
      } else if (loginType === 'email-password') {
        if (!email || !emailPassword) {
          addToast({ type: 'error', message: '请输入邮箱和密码' })
          setLoading(false)
          return
        }
        if (!isValidEmail(email)) {
          addToast({ type: 'error', message: '请输入正确的邮箱格式' })
          setLoading(false)
          return
        }
        // 检查滑动验证码（仅确认开启时前端校验）
        if (loginCaptchaEnabled === true && !geetestResult) {
          addToast({ type: 'error', message: '请完成滑动验证' })
          setLoading(false)
          return
        }
        loginData = { 
          email, 
          password: emailPassword,
          geetest_challenge: geetestResult?.challenge,
          geetest_validate: geetestResult?.validate,
          geetest_seccode: geetestResult?.seccode
        }
      } else {
        if (!emailForCode || !verificationCode) {
          addToast({ type: 'error', message: '请输入邮箱和验证码' })
          setLoading(false)
          return
        }
        if (!isValidEmail(emailForCode)) {
          addToast({ type: 'error', message: '请输入正确的邮箱格式' })
          setLoading(false)
          return
        }
        loginData = { email: emailForCode, verification_code: verificationCode }
      }

      const result = await login(loginData)

      if (result.success && result.token && result.refresh_token) {
        // 清除弹窗公告会话标记，确保本次登录后重新弹窗展示一次
        sessionStorage.removeItem(POPUP_ANNOUNCEMENT_SHOWN_KEY)
        setAuth(result.token, result.refresh_token, {
          user_id: result.user_id!,
          username: result.username!,
          is_admin: result.is_admin!,
          account_limit: result.account_limit,
          permissions: result.permissions,
          role_codes: result.role_codes,
        })
        addToast({ type: 'success', message: '登录成功' })
        // 记住 / 清除账号（不保存密码）
        if (loginType === 'email-code') {
          localStorage.removeItem(REMEMBER_KEY)
        } else if (rememberMe) {
          const account = loginType === 'username' ? username : email
          localStorage.setItem(REMEMBER_KEY, JSON.stringify({
            type: loginType,
            account: encodeText(account),
          }))
        } else {
          localStorage.removeItem(REMEMBER_KEY)
        }
        navigate('/dashboard')
      } else {
        addToast({ type: 'error', message: result.message || '登录失败' })
        // 登录失败，重置滑动验证
        resetGeetest()
      }
    } catch {
      addToast({ type: 'error', message: '登录失败，请检查网络连接' })
      // 登录失败，重置滑动验证
      resetGeetest()
    } finally {
      setLoading(false)
    }
  }

  return (
    <div className="min-h-screen flex flex-col bg-slate-50 dark:bg-slate-900 transition-colors duration-200">
      <AuthNavbar systemName={loginBranding['login.system_name']} />

      <div className="flex-1 flex pt-14">
      {/* Left side - Branding */}
      <motion.div 
        initial={{ opacity: 0, x: -20 }}
        animate={{ opacity: 1, x: 0 }}
        transition={{ duration: 0.5 }}
        className="hidden lg:flex lg:w-1/2 bg-slate-900 dark:bg-slate-950 relative overflow-hidden"
      >
        <div className="absolute inset-0 bg-gradient-to-br from-blue-600/20 to-transparent" />
        <div className="relative z-10 flex flex-col justify-center px-16">
          <motion.div 
            initial={{ opacity: 0, y: 20 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ delay: 0.2, duration: 0.5 }}
            className="flex items-center gap-3 mb-8"
          >
            <div className="w-12 h-12 rounded-xl bg-blue-500 flex items-center justify-center">
              <MessageSquare className="w-6 h-6 text-white" />
            </div>
            <span className="text-2xl font-bold text-white">{loginBranding['login.system_name']}</span>
          </motion.div>
          <motion.h1 
            initial={{ opacity: 0, y: 20 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ delay: 0.3, duration: 0.5 }}
            className="text-4xl font-bold text-white mb-4 leading-tight whitespace-pre-line"
          >
            {loginBranding['login.system_title']}
          </motion.h1>
          <motion.p 
            initial={{ opacity: 0, y: 20 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ delay: 0.4, duration: 0.5 }}
            className="text-slate-400 text-lg max-w-md"
          >
            {loginBranding['login.system_description']}
          </motion.p>
        </div>
        {/* Decorative circles */}
        <div className="absolute -bottom-32 -left-32 w-96 h-96 rounded-full bg-blue-600/10" />
        <div className="absolute -top-32 -right-32 w-96 h-96 rounded-full bg-blue-600/5" />
      </motion.div>

      {/* Right side - Login form */}
      <div className="flex-1 flex items-center justify-center p-4 sm:p-6">
        <motion.div
          initial={{ opacity: 0, y: 20 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.4 }}
          className="w-full max-w-md"
        >
          {/* Mobile header */}
          <motion.div 
            initial={{ opacity: 0, y: -10 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ delay: 0.1, duration: 0.4 }}
            className="lg:hidden text-center mb-8"
          >
            <div className="w-12 h-12 rounded-xl bg-blue-500 text-white mx-auto mb-4 flex items-center justify-center">
              <MessageSquare className="w-6 h-6" />
            </div>
            <h1 className="text-xl font-bold text-slate-900 dark:text-white">{loginBranding['login.system_name']}</h1>
          </motion.div>

          {/* Login Card */}
          <div className="bg-white dark:bg-slate-800 rounded-lg shadow-sm border border-slate-200 dark:border-slate-700 p-5 sm:p-8">
            <div className="mb-6">
              <h2 className="text-xl vben-card-title text-slate-900 dark:text-white">登录</h2>
              <p className="text-sm text-slate-500 dark:text-slate-400 mt-1">欢迎回来，请登录您的账号</p>
            </div>

            {/* Login type tabs */}
            <div className="flex border-b border-slate-200 dark:border-slate-700 mb-4 sm:mb-6 overflow-x-auto scrollbar-hide">
              {[
                { type: 'username' as const, label: '账号登录' },
                { type: 'email-password' as const, label: '邮箱密码' },
                { type: 'email-code' as const, label: '验证码' },
              ].map((tab) => (
                <button
                  key={tab.type}
                  onClick={() => handleLoginTypeChange(tab.type)}
                  className={cn(
                    'px-3 sm:px-4 py-2 sm:py-2.5 text-xs sm:text-sm font-medium border-b-2 -mb-px transition-colors whitespace-nowrap flex-shrink-0',
                    loginType === tab.type
                      ? 'text-blue-600 dark:text-blue-400 border-blue-600 dark:border-blue-400'
                      : 'text-slate-500 dark:text-slate-400 border-transparent hover:text-slate-700 dark:hover:text-slate-300'
                  )}
                >
                  {tab.label}
                </button>
              ))}
            </div>

            <form onSubmit={handleSubmit} className="space-y-3 sm:space-y-4">
              {/* Username login */}
              {loginType === 'username' && (
                <>
                                    <Form.Item
                    label="用户名"
                  >
                    <div className="relative">
                      <User className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-gray-400" />
                      <Input
                        type="text"
                        value={username}
                        onChange={(e) => setUsername(e.target.value)}
                        placeholder="请输入用户名"
                        className="pl-9"
                      />
                    </div>
                  </Form.Item>
                                    <Form.Item
                    label="密码"
                  >
                    <div className="relative">
                      <Lock className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-gray-400" />
                      <Input.Password
                        value={password}
                        onChange={(e) => setPassword(e.target.value)}
                        placeholder="请输入密码"
                        className="pl-9" visible={showPassword} onVisibleChange={setShowPassword} />
                    </div>
                  </Form.Item>
                </>
              )}

              {/* Email password login */}
              {loginType === 'email-password' && (
                <>
                                    <Form.Item
                    label="邮箱地址"
                  >
                    <div className="relative">
                      <Mail className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-gray-400" />
                      <Input
                        type="text"
                        inputMode="email"
                        value={email}
                        onChange={(e) => setEmail(e.target.value)}
                        placeholder="name@example.com"
                        className="pl-9"
                      />
                    </div>
                  </Form.Item>
                                    <Form.Item
                    label="密码"
                  >
                    <div className="relative">
                      <Lock className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-gray-400" />
                      <Input.Password
                        value={emailPassword}
                        onChange={(e) => setEmailPassword(e.target.value)}
                        placeholder="请输入密码"
                        className="pl-9" visible={showPassword} onVisibleChange={setShowPassword} />
                    </div>
                  </Form.Item>
                </>
              )}

              {/* 滑动验证码 - 用户名和邮箱密码登录共用一个组件 */}
              {loginCaptchaEnabled === true && (loginType === 'username' || loginType === 'email-password') && (
                                <Form.Item
                  label="滑动验证"
                >
                  <GeetestCaptcha
                    key={geetestKey}
                    onSuccess={handleGeetestSuccess}
                    onError={(err) => addToast({ type: 'error', message: err })}
                    disabled={loading}
                  />
                </Form.Item>
              )}

              {/* Email code login */}
              {loginType === 'email-code' && (
                <>
                                    <Form.Item
                    label="邮箱地址"
                  >
                    <div className="relative">
                      <Mail className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-gray-400" />
                      <Input
                        type="text"
                        inputMode="email"
                        value={emailForCode}
                        onChange={(e) => setEmailForCode(e.target.value)}
                        placeholder="name@example.com"
                        className="pl-9"
                      />
                    </div>
                  </Form.Item>

                  {/* Captcha */}
                                    <Form.Item
                    label="图形验证码"
                  >
                    <div className="flex gap-2">
                      <Input
                        type="text"
                        value={captchaCode}
                        onChange={(e) => setCaptchaCode(e.target.value)}
                        placeholder="输入验证码"
                        maxLength={4}
                        className="flex-1"
                        disabled={captchaVerified}
                      />
                      <img
                        src={captchaImage}
                        alt="验证码"
                        onClick={loadCaptcha}
                        className="h-[38px] rounded border border-gray-300 cursor-pointer hover:opacity-80 transition-opacity"
                      />
                    </div>
                    <p className={cn(
                      'text-xs',
                      captchaVerified ? 'text-green-600' : verifying ? 'text-blue-500' : 'text-gray-400'
                    )}>
                      {captchaVerified ? '✓ 验证成功' : verifying ? '验证中...' : '点击图片更换验证码'}
                    </p>
                  </Form.Item>

                  {/* Email code */}
                                    <Form.Item
                    label="邮箱验证码"
                  >
                    <div className="flex gap-2">
                      <div className="relative flex-1">
                        <KeyRound className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-gray-400" />
                        <Input
                          type="text"
                          value={verificationCode}
                          onChange={(e) => setVerificationCode(e.target.value)}
                          placeholder="6位数字验证码"
                          maxLength={6}
                          className="pl-9"
                        />
                      </div>
                      <Button type="default" className="whitespace-nowrap"
                        onClick={handleSendCode}
                        disabled={!captchaVerified || !emailForCode || countdown > 0}
                      >
                        {countdown > 0 ? `${countdown}s` : '发送'}
                      </Button>
                    </div>
                  </Form.Item>
                </>
              )}

              {/* 记住账号 */}
              {loginType !== 'email-code' && (
                <label className="mb-4 flex items-center gap-2 text-sm text-slate-600 dark:text-slate-300 select-none cursor-pointer">
                  <Checkbox
                    checked={rememberMe}
                    onChange={(e) => setRememberMe(e.target.checked)}
                  />
                  记住账号
                </label>
              )}

              {/* Submit button */}
              <Button type="primary" htmlType="submit" className="w-full"
                disabled={loading}
              >
                {loading ? <ButtonLoading /> : '登 录'}
              </Button>
            </form>

            {/* Forgot password + Register links */}
            <div className="flex items-center justify-between mt-6 text-sm">
              <Link to="/forgot-password" className="text-slate-500 dark:text-slate-400 hover:text-blue-600 dark:hover:text-blue-400">
                忘记密码?
              </Link>
              {registrationEnabled && (
                <Link to="/register" className="text-blue-600 dark:text-blue-400 font-medium hover:text-blue-700 dark:hover:text-blue-300">
                  立即注册
                </Link>
              )}
            </div>
          </div>
        </motion.div>
      </div>
      </div>
    </div>
  )
}
