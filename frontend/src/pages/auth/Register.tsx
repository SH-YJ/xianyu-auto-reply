import { useState, useEffect } from 'react'
import { Button } from '@/components/common/form/Button'
import { Input } from '@/components/common/form/Input'
import { Form } from '@/components/common/form/Form'
import { useNavigate, Link } from 'react-router-dom'
import { MessageSquare, User, Lock, Mail, KeyRound } from 'lucide-react'
import { AuthNavbar } from '@/components/common/business/AuthNavbar'
import { register, getRegistrationStatus, generateCaptcha, verifyCaptcha, sendVerificationCode } from '@/api/auth/auth'
import { useUIStore } from '@/store/uiStore'
import { cn } from '@/utils/cn'
import { isValidEmail } from '@/utils/email'
import { ButtonLoading } from '@/components/common/feedback/Loading'

export function Register() {
  const navigate = useNavigate()
  const addToast = useUIStore((s) => s.addToast)
  const [form] = Form.useForm()

  const [loading, setLoading] = useState(false)
  const [showPassword, setShowPassword] = useState(false)
  const [registrationEnabled, setRegistrationEnabled] = useState(true)

  // Form states
  const [username, setUsername] = useState('')
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [confirmPassword, setConfirmPassword] = useState('')
  const [captchaCode, setCaptchaCode] = useState('')
  const [verificationCode, setVerificationCode] = useState('')

  // Captcha states
  const [captchaImage, setCaptchaImage] = useState('')
  const [sessionId] = useState(() => `session_${Math.random().toString(36).substr(2, 9)}_${Date.now()}`)
  const [captchaVerified, setCaptchaVerified] = useState(false)
  const [countdown, setCountdown] = useState(0)
  const [verifying, setVerifying] = useState(false)

  useEffect(() => {
    getRegistrationStatus()
      .then((result) => {
        setRegistrationEnabled(result.enabled)
        if (!result.enabled) {
          addToast({ type: 'warning', message: '注册功能已关闭' })
          // 跳转到登录页面
          setTimeout(() => navigate('/login'), 1500)
        }
      })
      .catch(() => {})

      .catch(() => {})
  }, [navigate, addToast])

  useEffect(() => {
    loadCaptcha()
  }, [])

  useEffect(() => {
    if (countdown > 0) {
      const timer = setTimeout(() => setCountdown(countdown - 1), 1000)
      return () => clearTimeout(timer)
    }
  }, [countdown])

  // 自动验证图形验证码
  useEffect(() => {
    if (captchaCode.length === 4 && !captchaVerified && !verifying) {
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
    // 验证表单数据
    if (!username.trim()) {
      form.setFieldError('username', '请先输入用户名')
      return
    }
    if (!email.trim()) {
      form.setFieldError('email', '请先输入邮箱地址')
      return
    }
    // 验证邮箱格式
    if (!isValidEmail(email)) {
      form.setFieldError('email', '请输入正确的邮箱格式')
      return
    }
    if (!password) {
      form.setFieldError('password', '请先输入密码')
      return
    }
    if (password.length < 8) {
      form.setFieldError('password', '密码长度至少8位')
      return
    }
    if (!confirmPassword) {
      form.setFieldError('confirmPassword', '请先确认密码')
      return
    }
    if (password !== confirmPassword) {
      form.setFieldError('confirmPassword', '两次输入的密码不一致')
      return
    }
    if (!captchaVerified) {
      addToast({ type: 'warning', message: '请先完成图形验证码验证' })
      return
    }
    if (countdown > 0) return

    try {
      const result = await sendVerificationCode(email, 'register', sessionId)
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

  const handleSubmit = async () => {
    // Ant 风格：提交时统一校验，错误直接显示在对应控件下方
    if (!form.validate()) {
      return
    }

    setLoading(true)

    try {
      const result = await register({
        username,
        email,
        password,
        verification_code: verificationCode,
        session_id: sessionId,
      })

      if (result.success) {
        addToast({ type: 'success', message: '注册成功，请登录' })
        navigate('/login')
      } else {
        addToast({ type: 'error', message: result.message || '注册失败' })
      }
    } catch (error: unknown) {
      // 获取后端返回的错误信息
      const err = error as { response?: { data?: { detail?: string; message?: string } } }
      const errorMsg = err?.response?.data?.detail || err?.response?.data?.message || '注册失败，请检查网络连接'
      addToast({ type: 'error', message: errorMsg })
    } finally {
      setLoading(false)
    }
  }

  if (!registrationEnabled) {
    return (
      <div className="min-h-screen bg-slate-50 dark:bg-slate-900 flex items-center justify-center p-4">
        <div className="bg-white dark:bg-slate-800 rounded-lg shadow-sm border border-slate-200 dark:border-slate-700 p-8 text-center max-w-sm">
          <div className="w-14 h-14 rounded-full bg-amber-100 dark:bg-amber-900/30 mx-auto mb-4 flex items-center justify-center">
            <span className="text-2xl">🚫</span>
          </div>
          <h1 className="text-lg vben-card-title text-slate-900 dark:text-slate-100 mb-2">注册功能已关闭</h1>
          <p className="text-sm text-slate-500 dark:text-slate-400 mb-6">管理员已关闭注册功能，如需账号请联系管理员</p>
          <Link to="/login" className="btn-ios-primary">
            返回登录
          </Link>
        </div>
      </div>
    )
  }

  return (
    <div className="min-h-screen bg-slate-50 dark:bg-slate-900 transition-colors">
      <AuthNavbar />
      <div className="pt-20 pb-10 px-4 sm:px-6 flex items-start justify-center min-h-screen">
      <div className="w-full max-w-md">
        {/* Mobile header */}
        <div className="text-center mb-6">
          <div className="w-12 h-12 rounded-xl bg-blue-600 text-white mx-auto mb-4 flex items-center justify-center">
            <MessageSquare className="w-6 h-6" />
          </div>
          <h1 className="text-xl font-bold text-slate-900 dark:text-slate-100">用户注册</h1>
          <p className="text-sm text-slate-500 dark:text-slate-400">创建您的账号以开始使用</p>
        </div>

        {/* Register Card */}
        <div className="bg-white dark:bg-slate-800 rounded-lg shadow-sm border border-slate-200 dark:border-slate-700 p-6">
          <Form
            form={form}
            className="space-y-4"
            onKeyDown={(event) => {
              // 保持原有「回车提交」行为（Form 内部会阻止原生提交）
              if (event.key === 'Enter' && (event.target as HTMLElement).tagName === 'INPUT') {
                event.preventDefault()
                handleSubmit()
              }
            }}
          >
            {/* Username */}
                        <Form.Item
              label="用户名"
              name="username"
              required
              rules={[{ required: true, message: '请输入用户名' }]}
            >
              <Input
                type="text"
                prefix={<User className="w-4 h-4" />}
                value={username}
                onChange={(e) => setUsername(e.target.value)}
                placeholder="请输入用户名"
              />
            </Form.Item>

            {/* Email */}
                        <Form.Item
              label="邮箱地址"
              name="email"
              required
              rules={[
                { required: true, message: '请输入邮箱地址' },
                { pattern: /^[^\s@]+@[^\s@]+\.[^\s@]+$/, message: '请输入正确的邮箱格式' },
              ]}
            >
              <Input
                type="text"
                inputMode="email"
                prefix={<Mail className="w-4 h-4" />}
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="name@example.com"
              />
            </Form.Item>

            {/* Password */}
                        <Form.Item
              label="密码"
              name="password"
              required
              rules={[
                { required: true, message: '请输入密码' },
                { min: 8, message: '密码长度至少8位' },
              ]}
            >
              <Input.Password
                prefix={<Lock className="w-4 h-4" />}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder="至少8位，不能为纯数字或常见弱口令"
                visible={showPassword} onVisibleChange={setShowPassword} />
            </Form.Item>

            {/* Confirm Password */}
                        <Form.Item
              label="确认密码"
              name="confirmPassword"
              required
              rules={[
                { required: true, message: '请再次输入密码' },
                {
                  validator: (value, values) =>
                    String(value) === String(values.password ?? '')
                      ? undefined
                      : '两次输入的密码不一致',
                },
              ]}
            >
              <Input.Password
                prefix={<Lock className="w-4 h-4" />}
                value={confirmPassword}
                onChange={(e) => setConfirmPassword(e.target.value)}
                placeholder="请再次输入密码"
                visible={showPassword}
                onVisibleChange={setShowPassword}
              />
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
                  className="h-[38px] rounded border border-slate-300 dark:border-slate-600 cursor-pointer hover:opacity-80 transition-opacity"
                />
              </div>
              <p className={cn(
                'text-xs',
                captchaVerified ? 'text-green-600 dark:text-green-400' : verifying ? 'text-blue-500' : 'text-slate-400'
              )}>
                {captchaVerified ? '✓ 验证成功' : verifying ? '验证中...' : '点击图片更换验证码'}
              </p>
            </Form.Item>

            {/* Email code */}
                        <Form.Item
              label="邮箱验证码"
              name="verificationCode"
              required
              rules={[{ required: true, message: '请输入邮箱验证码' }]}
              controlClassName="flex gap-2"
              extra={
                <Button type="default" className="whitespace-nowrap"
                  onClick={handleSendCode}
                  disabled={!captchaVerified || !email || countdown > 0}
                >
                  {countdown > 0 ? `${countdown}s` : '发送'}
                </Button>
              }
            >
              <Input
                type="text"
                prefix={<KeyRound className="w-4 h-4" />}
                wrapperClassName="flex-1"
                value={verificationCode}
                onChange={(e) => setVerificationCode(e.target.value)}
                placeholder="6位数字验证码"
                maxLength={6}
              />
            </Form.Item>

            {/* Submit button */}
            <Button type="primary" htmlType="submit" className="w-full"
              onClick={handleSubmit}
              disabled={loading}
            >
              {loading ? <ButtonLoading /> : '注 册'}
            </Button>
          </Form>

          {/* Login link */}
          <p className="text-center mt-6 text-slate-500 dark:text-slate-400 text-sm">
            已有账号？{' '}
            <Link to="/login" className="text-blue-600 dark:text-blue-400 font-medium hover:text-indigo-700">
              立即登录
            </Link>
          </p>
        </div>

      </div>
      </div>
    </div>
  )
}
