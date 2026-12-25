/**
 * 风控日志页面
 * 
 * 功能：
 * 1. 显示风控日志列表
 * 2. 支持按账号筛选
 * 3. 支持按时间范围筛选
 * 4. 支持按处理状态筛选
 * 5. 支持按调用类型、调用用户筛选
 * 6. 支持分页
 * 7. 支持清空日志
 */
import { useState, useEffect } from 'react'
import { Tag } from '@/components/common/display/Tag'
import { Button } from '@/components/common/form/Button'
import { Switch } from '@/components/common/form/Switch'
import { Input } from '@/components/common/form/Input'
import { Form } from '@/components/common/form/Form'
import { ShieldAlert, RefreshCw, Trash2, ChevronDown, ChevronUp, Loader2, Calendar, Info, TrendingUp, Settings } from 'lucide-react'
import { getRiskLogs, clearRiskLogs, clearProcessingRiskLogs, testRemoteSliderSolve, getRemoteCaptchaConfig, saveRemoteCaptchaConfig, getRiskTodaySuccessRate, getLocalSliderConfig, updateLocalSliderConfig, type RiskLog, type RiskTodaySuccessRate } from '@/api/system/admin'
import { getAccountDetails } from '@/api/accounts/accounts'
import { useUIStore } from '@/store/uiStore'
import { useAuthStore } from '@/store/authStore'
import { DataTable, type DataTableColumn } from '@/components/common/display/DataTable'
import { PageLoading } from '@/components/common/feedback/Loading'
import { Select } from '@/components/common/form/Select'
import { ConfirmModal } from '@/components/common/feedback/ConfirmModal'
import { DatePicker } from '@/components/common/form/DatePicker'
import { getApiErrorMessage } from '@/utils/request'
import { getBeijingDateInputValue } from '@/utils/date'
import type { Account } from '@/types'
import { PermissionGate } from '@/components/common/feedback/PermissionGate'

// Token获取方式专用域名：这些是取Token的远程接口地址，不是过滑块远程服务，禁止填到本页保存
const TOKEN_API_ONLY_DOMAINS = ['api.xianyushop.shop', 'api.xianyusite.shop', 'api.zhinianblog.cn']

/** 返回远程服务URL中命中的Token接口域名，未命中返回空字符串 */
const findTokenApiDomain = (url: string): string => {
  const lowered = url.trim().toLowerCase()
  return TOKEN_API_ONLY_DOMAINS.find((domain) => lowered.includes(domain)) || ''
}

export function RiskLogs() {
  const addToast = useUIStore((s) => s.addToast)
  const isAuthenticated = useAuthStore((s) => s.isAuthenticated)
  const token = useAuthStore((s) => s.token)
  const _hasHydrated = useAuthStore((s) => s._hasHydrated)
  const user = useAuthStore((s) => s.user)
  const [loading, setLoading] = useState(true)
  const [logs, setLogs] = useState<RiskLog[]>([])
  const [accounts, setAccounts] = useState<Account[]>([])
  const [selectedAccount, setSelectedAccount] = useState('')

  // 时间筛选 - 默认当天
  const today = getBeijingDateInputValue()
  const [startDate, setStartDate] = useState(today)
  const [endDate, setEndDate] = useState(today)

  // 状态筛选
  const [selectedStatus, setSelectedStatus] = useState('')

  // 调用类型筛选（''-全部 / local-本机 / remote-远程）
  const [selectedCallType, setSelectedCallType] = useState('')

  // 调用用户筛选（模糊匹配，仅远程调用记录该字段）
  const [callUserKeyword, setCallUserKeyword] = useState('')

  // 分页状态
  const [currentPage, setCurrentPage] = useState(1)
  const [pageSize, setPageSize] = useState(20)
  const [total, setTotal] = useState(0)

  // 当日成功率
  const [todayRate, setTodayRate] = useState<RiskTodaySuccessRate | null>(null)

  // 清空确认弹窗状态
  const [clearConfirm, setClearConfirm] = useState(false)
  const [clearing, setClearing] = useState(false)

  // 清空处理中日志确认弹窗状态
  const [clearProcessingConfirm, setClearProcessingConfirm] = useState(false)
  const [clearingProcessing, setClearingProcessing] = useState(false)

  // 远程过滑块全局配置（仅管理员可见，存储于 system_settings）
  const [remoteUrl, setRemoteUrl] = useState('')
  const [remoteSecret, setRemoteSecret] = useState('')
  const [passCookies, setPassCookies] = useState(false)
  const [blockRemoteCalls, setBlockRemoteCalls] = useState(true)
  // real_mouse 过滑块本地/远程排队权重（字符串便于输入框编辑，保存时规整为非负数），默认 1
  const [localWeight, setLocalWeight] = useState('1')
  const [remoteWeight, setRemoteWeight] = useState('1')
  const [remoteProcessingMax, setRemoteProcessingMax] = useState('20')
  const [remoteCooldownSeconds, setRemoteCooldownSeconds] = useState('600')
  const [savingConfig, setSavingConfig] = useState(false)
  const [testing, setTesting] = useState(false)
  const [localSliderDisabled, setLocalSliderDisabled] = useState(false)
  const [localSliderConfigLoading, setLocalSliderConfigLoading] = useState(true)
  const [savingLocalSliderConfig, setSavingLocalSliderConfig] = useState(false)
  // 配置卡片折叠状态（默认收起，减少页面纵向占用；标题行保留常用的"本机滑块不处理"开关）
  const [configExpanded, setConfigExpanded] = useState(false)

  const getCallTypeLabel = (callType?: string | null) => (callType === 'remote' ? '远程' : '本机')

  const getProcessingStatusLabel = (log: RiskLog) => {
    if (log.processing_status === 'success') return '成功'
    if (log.processing_status === 'failed') return '失败'
    if (log.processing_status === 'processing') return `处理中（${getCallTypeLabel(log.call_type)}）`
    if (log.processing_status === 'cancelled') return '已取消'
    return log.processing_status || '-'
  }

  const loadLogs = async (nextPage: number = currentPage, nextPageSize: number = pageSize) => {
    if (!_hasHydrated || !isAuthenticated || !token) return
    try {
      setLoading(true)
      const result = await getRiskLogs({ 
        page: nextPage,
        pageSize: nextPageSize,
        cookie_id: selectedAccount || undefined,
        start_date: startDate || undefined,
        end_date: endDate || undefined,
        processing_status: selectedStatus || undefined,
        call_type: selectedCallType || undefined,
        call_user: callUserKeyword.trim() || undefined,
      })
      if (result.success) {
        setLogs(result.data || [])
        setCurrentPage(nextPage)
        setPageSize(nextPageSize)
        setTotal(result.total || 0)
      } else {
        setLogs([])
        setCurrentPage(nextPage)
        setPageSize(nextPageSize)
        setTotal(0)
        addToast({ type: 'error', message: result.message || '加载风控日志失败' })
      }
    } catch (error) {
      addToast({ type: 'error', message: getApiErrorMessage(error, '加载风控日志失败') })
    } finally {
      setLoading(false)
    }
  }

  // 加载当日成功率（独立于筛选条件，统计北京时间当天）
  const loadTodayRate = async () => {
    if (!_hasHydrated || !isAuthenticated || !token) return
    try {
      const res = await getRiskTodaySuccessRate()
      if (res.success && res.data) {
        setTodayRate(res.data)
      }
    } catch {
      // 成功率加载失败不阻断页面
    }
  }

  // 远程过滑块全局配置（仅管理员，存于 system_settings）
  const loadRemoteConfig = async () => {
    if (!_hasHydrated || !isAuthenticated || !token) return
    if (!user?.is_admin) return  // 仅管理员可查看/回显远程过滑块配置
    try {
      const res = await getRemoteCaptchaConfig()
      if (res.success && res.data) {
        setRemoteUrl(res.data.url || '')
        setRemoteSecret(res.data.secret_key || '')
        setPassCookies(!!res.data.pass_cookies)
        setBlockRemoteCalls(res.data.block_remote_calls ?? true)
        setLocalWeight(String(res.data.local_weight ?? 1))
        setRemoteWeight(String(res.data.remote_weight ?? 1))
        setRemoteProcessingMax(String(res.data.remote_processing_max ?? 20))
        setRemoteCooldownSeconds(String(res.data.remote_cooldown_seconds ?? 600))
      } else {
        addToast({ type: 'error', message: res.message || '加载远程过滑块配置失败' })
      }
    } catch (error) {
      addToast({ type: 'error', message: getApiErrorMessage(error, '加载远程过滑块配置失败') })
    }
  }

  // 本机滑块处理开关独立加载、独立保存，点击后立即写入系统设置。
  const loadLocalSliderConfig = async () => {
    if (!_hasHydrated || !isAuthenticated || !token || !user?.is_admin) {
      // 非管理员或未就绪时复位加载态，避免开关一直停留在转圈禁用状态
      setLocalSliderConfigLoading(false)
      return
    }
    try {
      setLocalSliderConfigLoading(true)
      const res = await getLocalSliderConfig()
      if (res.success && res.data) {
        setLocalSliderDisabled(Boolean(res.data.enabled))
      } else {
        addToast({ type: 'error', message: res.message || '加载本机滑块处理开关失败' })
      }
    } catch (error) {
      addToast({ type: 'error', message: getApiErrorMessage(error, '加载本机滑块处理开关失败') })
    } finally {
      setLocalSliderConfigLoading(false)
    }
  }

  const handleLocalSliderConfigChange = async () => {
    const nextEnabled = !localSliderDisabled
    try {
      setSavingLocalSliderConfig(true)
      const res = await updateLocalSliderConfig(nextEnabled)
      if (res.success) {
        setLocalSliderDisabled(res.data?.enabled ?? nextEnabled)
        addToast({
          type: 'success',
          message: res.message || (nextEnabled ? '本机滑块不处理已开启' : '本机滑块不处理已关闭'),
        })
      } else {
        addToast({ type: 'error', message: res.message || '更新本机滑块处理开关失败' })
      }
    } catch (error) {
      addToast({ type: 'error', message: getApiErrorMessage(error, '更新本机滑块处理开关失败') })
    } finally {
      setSavingLocalSliderConfig(false)
    }
  }

  /**
   * 校验远程服务URL是否误填了Token获取接口域名，命中则提示并返回 true（保存/测试共用）
   */
  const rejectTokenApiUrl = (url: string): boolean => {
    const tokenApiDomain = findTokenApiDomain(url)
    if (!tokenApiDomain) return false
    addToast({
      type: 'error',
      message: `该URL（${tokenApiDomain}）请到「个人设置 → 远程URL配置 → Token获取方式」中填写`,
    })
    return true
  }

  const handleSaveRemoteConfig = async () => {
    // 先拦截误填的Token接口域名，避免把取Token地址存成过滑块服务地址
    if (rejectTokenApiUrl(remoteUrl)) return

    const parseNonnegativeInteger = (value: string, label: string) => {
      const normalized = value.trim()
      if (!/^\d+$/.test(normalized)) {
        addToast({ type: 'error', message: `${label}必须是大于或等于 0 的整数` })
        return null
      }
      const parsed = Number(normalized)
      if (!Number.isSafeInteger(parsed)) {
        addToast({ type: 'error', message: `${label}数值过大，请输入有效整数` })
        return null
      }
      return parsed
    }
    const processingMax = parseNonnegativeInteger(remoteProcessingMax, '远程处理中最大条数')
    if (processingMax === null) return
    const cooldownSeconds = parseNonnegativeInteger(remoteCooldownSeconds, '远程调用冷却时间')
    if (cooldownSeconds === null) return

    try {
      setSavingConfig(true)
      // 权重规整：空串/非法回退 1，负数回退 1（与后端 _sanitize_weight 口径一致）
      const normWeight = (v: string) => {
        const normalized = v.trim()
        if (!normalized) return 1
        const n = Number(normalized)
        return Number.isFinite(n) && n >= 0 ? n : 1
      }
      const res = await saveRemoteCaptchaConfig(
        remoteUrl.trim(),
        remoteSecret.trim(),
        passCookies,
        blockRemoteCalls,
        normWeight(localWeight),
        normWeight(remoteWeight),
        processingMax,
        cooldownSeconds,
      )
      if (res.success) {
        addToast({ type: 'success', message: '远程过滑块配置已保存' })
      } else {
        addToast({ type: 'error', message: res.message || '保存失败' })
      }
    } catch (error) {
      addToast({ type: 'error', message: getApiErrorMessage(error, '保存失败') })
    } finally {
      setSavingConfig(false)
    }
  }

  const handleTestRemoteConfig = async () => {
    const url = remoteUrl.trim()
    if (!url) {
      addToast({ type: 'error', message: '请先填写远程服务URL' })
      return
    }
    // 误填Token获取接口域名时不发起测试请求
    if (rejectTokenApiUrl(url)) return
    try {
      setTesting(true)
      const res = await testRemoteSliderSolve(url, remoteSecret.trim())
      addToast({ type: res.success ? 'success' : 'error', message: res.message || (res.success ? '连接成功' : '连接失败') })
    } catch (error) {
      addToast({ type: 'error', message: getApiErrorMessage(error, '测试失败') })
    } finally {
      setTesting(false)
    }
  }

  const loadAccounts = async () => {
    if (!_hasHydrated || !isAuthenticated || !token) return
    try {
      const data = await getAccountDetails()
      setAccounts(data)
    } catch (error) {
      addToast({ type: 'error', message: getApiErrorMessage(error, '加载账号列表失败') })
    }
  }

  useEffect(() => {
    if (!_hasHydrated || !isAuthenticated || !token) return
    loadAccounts()
    loadLogs(1, pageSize)
    loadTodayRate()
    loadRemoteConfig()
  }, [_hasHydrated, isAuthenticated, token])

  // 本机滑块开关依赖管理员身份，user 水合可能晚于 token，需单独监听
  useEffect(() => {
    loadLocalSliderConfig()
  }, [_hasHydrated, isAuthenticated, token, user?.is_admin])

  // 查询按钮点击
  const handleSearch = () => {
    loadLogs(1, pageSize)
    loadTodayRate()
  }

  const handlePageChange = (nextPage: number) => {
    if (nextPage < 1 || nextPage > totalPages) {
      return
    }
    loadLogs(nextPage, pageSize)
  }

  const handlePageSizeChange = (nextPageSize: number) => {
    loadLogs(1, nextPageSize)
  }

  const handleClear = async () => {
    setClearing(true)
    try {
      await clearRiskLogs()
      addToast({ type: 'success', message: '日志已清空' })
      setClearConfirm(false)
      loadLogs(1, pageSize)
      loadTodayRate()
    } catch (error) {
      addToast({ type: 'error', message: getApiErrorMessage(error, '清空失败') })
    } finally {
      setClearing(false)
    }
  }

  // 清空所有处理中的风控日志（含卡死未收尾的记录，释放远程处理中容量限制）
  const handleClearProcessing = async () => {
    setClearingProcessing(true)
    try {
      const res = await clearProcessingRiskLogs()
      if (res.success) {
        addToast({ type: 'success', message: res.message || '处理中日志已清空' })
        setClearProcessingConfirm(false)
        loadLogs(1, pageSize)
        loadTodayRate()
      } else {
        addToast({ type: 'error', message: res.message || '清空处理中日志失败' })
      }
    } catch (error) {
      addToast({ type: 'error', message: getApiErrorMessage(error, '清空处理中日志失败') })
    } finally {
      setClearingProcessing(false)
    }
  }

  // 分页计算
  const totalPages = Math.ceil(total / pageSize)

  if (loading && logs.length === 0) {
    return <PageLoading />
  }

  const columns: DataTableColumn<RiskLog>[] = [
    {
      key: 'cookie_id',
      title: '账号ID',
      className: 'font-medium text-blue-600 dark:text-blue-400',
      render: (log) => {
        const account = accounts.find(acc => acc.id === log.cookie_id)
        return account?.note ? `${log.cookie_id} (${account.note})` : log.cookie_id
      },
    },
    {
      key: 'message',
      title: '事件描述',
      className: 'max-w-[200px] text-slate-500 dark:text-slate-400',
      render: (log) => (
        <span
          className="block truncate cursor-help"
          title={log.message}
        >
          {log.message || '-'}
        </span>
      ),
    },
    {
      key: 'processing_result',
      title: '处理结果',
      className: 'max-w-[200px] text-slate-500 dark:text-slate-400',
      render: (log) => (
        <span
          className="block truncate cursor-help"
          title={log.processing_result}
        >
          {log.processing_result || '-'}
        </span>
      ),
    },
    {
      key: 'error_message',
      title: '失败原因',
      className: 'max-w-[200px] text-slate-500 dark:text-slate-400',
      render: (log) => (
        <span
          className="block truncate cursor-help"
          title={log.error_message || ''}
        >
          {log.error_message || '-'}
        </span>
      ),
    },
    {
      key: 'processing_status',
      title: '处理状态',
      render: (log) => (
        <Tag color={log.processing_status === 'success' ? 'bg-green-100 text-green-700 dark:bg-green-900/30 dark:text-green-400' :
          log.processing_status === 'failed' ? 'bg-red-100 text-red-700 dark:bg-red-900/30 dark:text-red-400' :
          log.processing_status === 'processing' ? 'bg-yellow-100 text-yellow-700 dark:bg-yellow-900/30 dark:text-yellow-400' :
          'bg-gray-100 text-gray-700 dark:bg-gray-700 dark:text-gray-300'} >
          {getProcessingStatusLabel(log)}
        </Tag>
      ),
    },
    {
      key: 'captcha_engine',
      title: '验证引擎',
      render: (log) => (
        log.captcha_engine === 'drissionpage' ? (
          <Tag color="purple" >
            兜底引擎
          </Tag>
        ) : log.captcha_engine === 'playwright' ? (
          <Tag color="blue" >
            主引擎
          </Tag>
        ) : log.captcha_engine === 'real_mouse' ? (
          <Tag color="emerald" >
            真人鼠标
          </Tag>
        ) : log.captcha_engine === 'remote' ? (
          <Tag color="cyan" >
            远程接口
          </Tag>
        ) : (
          <span className="text-slate-400 dark:text-slate-500">-</span>
        )
      ),
    },
    {
      key: 'call_type',
      title: '调用类型',
      render: (log) => (
        log.call_type === 'remote' ? (
          <Tag color="orange" >
            远程
          </Tag>
        ) : (
          <Tag color="slate" >
            本机
          </Tag>
        )
      ),
    },
    {
      key: 'call_user',
      title: '调用用户',
      className: 'text-slate-500 dark:text-slate-400 text-sm whitespace-nowrap',
      render: (log) => log.call_user || '-',
    },
    {
      key: 'created_at',
      title: '创建时间',
      className: 'text-slate-500 dark:text-slate-400 text-sm whitespace-nowrap',
      render: (log) => new Date(log.created_at).toLocaleString(),
    },
    {
      key: 'updated_at',
      title: '更新时间',
      className: 'text-slate-500 dark:text-slate-400 text-sm whitespace-nowrap',
      render: (log) => (log.updated_at ? new Date(log.updated_at).toLocaleString() : '-'),
    },
  ]

  return (
    // 页面整体锁定在可视区域内，列表卡片自适应收缩，避免整页上下滚动
    <div className="flex h-[calc(100vh-144px)] min-h-0 flex-col gap-4">
      {/* 顶部红字提示：滑块验证无法通过或账号持续离线时，引导用户填写个人 Token 远程配置 */}
      <div className="flex-shrink-0 rounded-lg border border-red-200 bg-red-50 px-4 py-3 dark:border-red-500/30 dark:bg-red-500/10">
        <p className="text-sm font-medium text-red-600 dark:text-red-400">
          如遇滑块验证无法通过或者账号管理在线状态一直离线的场景，可到「个人设置 → 远程URL配置 → Token获取方式」填写远程URL和秘钥，测试通过后保存。
        </p>
      </div>

      {/* 远程过滑块全局配置（仅管理员可见可操作） */}
      <PermissionGate adminOnly>
      <div className="vben-card flex-shrink-0">
        <div className="vben-card-body !py-3">
          {/* 标题行：左侧折叠入口，右侧保留最常用的"本机滑块不处理"开关（收起时也可直接操作） */}
          <div className="flex flex-wrap items-center gap-4">
            <Button type="ghost"
              onClick={() => setConfigExpanded((v) => !v)}
              aria-expanded={configExpanded}
              className="flex items-center gap-2 text-sm font-medium text-slate-700 dark:text-slate-200 hover:text-blue-600 dark:hover:text-blue-400 transition-colors"
            >
              <Settings className="w-4 h-4 text-blue-500 dark:text-blue-400" />
              远程过滑块配置
              {configExpanded ? (
                <ChevronUp className="w-4 h-4 text-slate-400 dark:text-slate-500" />
              ) : (
                <ChevronDown className="w-4 h-4 text-slate-400 dark:text-slate-500" />
              )}
              <span className="text-xs font-normal text-slate-400 dark:text-slate-500">
                {configExpanded ? '收起' : '展开'}
              </span>
            </Button>
            <div className="ml-auto flex items-center gap-3">
              <span className="text-sm font-medium text-slate-700 dark:text-slate-200">本机滑块不处理</span>
              <Switch
                size="sm"
                checked={localSliderDisabled}
                onChange={() => handleLocalSliderConfigChange()}
                disabled={localSliderConfigLoading || savingLocalSliderConfig}
                loading={localSliderConfigLoading || savingLocalSliderConfig}
                ariaLabel="本机滑块不处理"
              />
            </div>
          </div>

          {/* 展开后的详细配置（默认收起，减少页面纵向占用） */}
          {configExpanded && (
          <div className="mt-3 pt-3 border-t border-slate-100 dark:border-slate-700/60">
          {/* 配置说明提示条 */}
          <div className="flex items-start gap-2 mb-4 px-3 py-2.5 rounded-lg bg-blue-50 dark:bg-blue-500/10 border border-blue-100 dark:border-blue-500/20">
            <Info className="w-4 h-4 mt-0.5 shrink-0 text-blue-500 dark:text-blue-400" />
            <div className="text-xs leading-relaxed text-blue-700 dark:text-blue-300 space-y-0.5">
              <p>填写 <span className="font-medium">https://xy-api.zhinianboke.com/api/v1/captcha/slider-solve</span> 使用远程服务过滑块验证，提高成功率。</p>
              <p>秘钥请在 <span className="font-medium">xy.zhinianboke.com</span> 注册账号后，于个人设置中获取，测试返回[punish 链接不能为空]，代表成功。</p>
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
                placeholder="例如：https://your-host/api/v1/captcha/slider-solve"
              />
            </Form.Item>
                        <Form.Item
              label="秘钥"
              className="flex-1 min-w-[260px]"
            >
              <Input
                type="text"
                value={remoteSecret}
                onChange={(e) => setRemoteSecret(e.target.value)}
                placeholder="个人设置中的秘钥"
              />
            </Form.Item>
            <Button type="primary" className="disabled:opacity-50 disabled:cursor-not-allowed"
              onClick={handleSaveRemoteConfig}
              disabled={savingConfig}
            >
              {savingConfig ? <Loader2 className="w-4 h-4 animate-spin" /> : null}
              保存
            </Button>
            <Button type="default" className="disabled:opacity-50 disabled:cursor-not-allowed"
              onClick={handleTestRemoteConfig}
              disabled={testing}
            >
              {testing ? <Loader2 className="w-4 h-4 animate-spin" /> : null}
              测试
            </Button>
                    </Form>

          {/* 两个说明型开关并排放置：宽屏一行两列、窄屏自动换行，压缩纵向占用 */}
          <div className="mt-4 flex flex-wrap gap-x-8 gap-y-4">
          {/* 是否传递账号Cookie（默认关闭）：开启后调用远程接口时会把当前账号 Cookie 传给远程服务，
              远程端在验证链接过期时可凭 Cookie 自动重取新链接，提高成功率 */}
          <div className="flex items-start gap-3 flex-1 min-w-[300px]">
            <Switch
              size="sm"
              checked={passCookies}
              onChange={setPassCookies}
              className="mt-0.5"
            />
            <div className="text-sm">
              <p className="font-medium text-slate-700 dark:text-slate-200">调用远程接口时传递账号 Cookie</p>
              <p className="mt-0.5 text-xs text-amber-600 dark:text-amber-400">
                默认关闭。传递 Cookie 可进一步提高过滑块成功率（链接过期时远程端可凭此自动重取新链接），远程系统不会保存该值；请仅在信任该远程服务时开启。
              </p>
            </div>
          </div>

          <div className="flex items-start gap-3 flex-1 min-w-[300px]">
            <Switch
              size="sm"
              tone="red"
              checked={blockRemoteCalls}
              onChange={setBlockRemoteCalls}
              className="mt-0.5"
            />
            <div className="text-sm">
              <p className="font-medium text-slate-700 dark:text-slate-200">禁止远程调用本机过滑块接口</p>
              <p className="mt-0.5 text-xs text-red-600 dark:text-red-400">
                开启后，外部系统调用 backend-web 的 /captcha/slider-solve 接口会被直接拒绝；本机内部触发的过滑块不受影响。
              </p>
            </div>
          </div>
          </div>

          {/* 数值参数合并为一行四项（窄屏自动换行），说明文字压缩到下方两行小字 */}
          <div className="mt-4 pt-4 border-t border-slate-100 dark:border-slate-700/60">
                        <Form layout="vertical" className="items-end flex-wrap flex gap-4">
                            <Form.Item
                label="远程处理中最大条数"
                className="w-44 max-w-full"
              >
                <Input
                  type="number"
                  min={0}
                  step={1}
                  value={remoteProcessingMax}
                  onChange={(e) => setRemoteProcessingMax(e.target.value)}
                />
              </Form.Item>
                            <Form.Item
                label="远程调用冷却时间（秒）"
                className="w-44 max-w-full"
              >
                <Input
                  type="number"
                  min={0}
                  step={1}
                  value={remoteCooldownSeconds}
                  onChange={(e) => setRemoteCooldownSeconds(e.target.value)}
                />
              </Form.Item>
              {/* real_mouse 本机/远程排队权重：物理光标同一时刻只解一个滑块，两边同时排队时按权重比例放行 */}
                            <Form.Item
                label="本地排队权重"
                className="w-32"
              >
                <Input
                  type="number"
                  min={0}
                  step={1}
                  value={localWeight}
                  onChange={(e) => setLocalWeight(e.target.value)}
                />
              </Form.Item>
                            <Form.Item
                label="远程排队权重"
                className="w-32"
              >
                <Input
                  type="number"
                  min={0}
                  step={1}
                  value={remoteWeight}
                  onChange={(e) => setRemoteWeight(e.target.value)}
                />
              </Form.Item>
                        </Form>
            <div className="mt-2 space-y-0.5 text-xs text-slate-500 dark:text-slate-400 leading-relaxed">
              <p>处理中上限：默认最多允许 20 条处理中滑块日志，仅统计远程调用产生的记录（不含本机）；达到上限后拒绝远程请求，并默认冷却 600 秒，填写 0 可关闭对应限制。</p>
              <p>排队权重：仅真实鼠标（real_mouse）引擎生效，本地任务与外部远程调用同时排队时按此比例放行（如 3:1 ≈ 每 4 个放 3 本地 1 远程），一方空闲时另一方独占，默认 1:1；修改后随“保存”按钮一起生效。</p>
            </div>
          </div>
          </div>
          )}
        </div>
      </div>
      </PermissionGate>

      {/* Header */}
      <div className="flex-shrink-0 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
        <div>
          <h1 className="page-title">风控日志</h1>
          <p className="page-description">查看账号风控相关日志</p>
        </div>
        <div className="flex gap-3">
          <PermissionGate adminOnly>
            <>
              <Button type="default" onClick={() => setClearProcessingConfirm(true)}>
                <Trash2 className="w-4 h-4" />
                清空处理中日志
              </Button>
              <Button type="danger" onClick={() => setClearConfirm(true)}>
                <Trash2 className="w-4 h-4" />
                清空日志
              </Button>
            </>
          </PermissionGate>
          <Button type="default" onClick={() => { loadLogs(); loadTodayRate() }} disabled={loading}>
            {loading ? (
              <Loader2 className="w-4 h-4 animate-spin" />
            ) : (
              <RefreshCw className="w-4 h-4" />
            )}
            刷新
          </Button>
        </div>
      </div>

      {/* Filter */}
      <div className="vben-card flex-shrink-0">
        <div className="vben-card-body">
                    <Form layout="vertical" className="items-end flex-wrap flex gap-4">
                        <Form.Item
              label="开始日期"
            >
              <DatePicker value={startDate} onChange={setStartDate} />
            </Form.Item>
                        <Form.Item
              label="结束日期"
            >
              <DatePicker value={endDate} onChange={setEndDate} />
            </Form.Item>
                        <Form.Item
              label="处理状态" className="w-[140px] shrink-0">
              <Select
                value={selectedStatus}
                onChange={setSelectedStatus}
                options={[
                  { value: 'success', label: '成功' },
                  { value: 'failed', label: '失败' },
                  { value: 'processing', label: '处理中' },
                  { value: 'cancelled', label: '已取消' },
                ]}
                placeholder="全部状态"
              />
            </Form.Item>
                        <Form.Item
              label="调用类型" className="w-[140px] shrink-0">
              <Select
                value={selectedCallType}
                onChange={setSelectedCallType}
                options={[
                  { value: 'local', label: '本机' },
                  { value: 'remote', label: '远程' },
                ]}
                placeholder="全部类型"
              />
            </Form.Item>
                        <Form.Item
              label="调用用户"
            >
              <Input
                type="text"
                value={callUserKeyword}
                onChange={(e) => setCallUserKeyword(e.target.value)}
                onKeyDown={(e) => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) handleSearch() }}
                placeholder="模糊匹配，仅远程调用"
              />
            </Form.Item>
                        <Form.Item
              label="筛选账号"
              className="w-[200px]"
            >
              <Select
                value={selectedAccount}
                onChange={setSelectedAccount}
                options={[
                  ...accounts.map((account) => ({
                    value: account.id,
                    label: account.note ? `${account.id} (${account.note})` : account.id,
                    key: account.pk?.toString() || account.id,
                  })),
                ]}
                placeholder="全部账号"
                allowClear
              />
            </Form.Item>
            <Button type="primary" onClick={handleSearch}>
              <Calendar className="w-4 h-4" />
              查询
            </Button>
                    </Form>
        </div>
      </div>

      {/* 当日成功率（总体 / 本机 / 远程，紧凑展示） */}
      <div className="vben-card">
        <div className="vben-card-body !py-3">
          <div className="flex flex-wrap items-center gap-x-6 gap-y-2">
            <div className="flex items-center gap-2 text-sm text-slate-500 dark:text-slate-400">
              <TrendingUp className="w-4 h-4 text-emerald-500 dark:text-emerald-400" />
              <span>当日成功率{todayRate?.date ? `（${todayRate.date}）` : ''}</span>
            </div>
            {/* 总体 */}
            <div className="flex items-baseline gap-1.5">
              <span className="text-sm text-slate-500 dark:text-slate-400">总体</span>
              <span className="text-lg font-bold text-emerald-600 dark:text-emerald-400">
                {todayRate ? `${todayRate.rate}%` : '-'}
              </span>
              <span className="text-xs text-slate-400 dark:text-slate-500">
                ({todayRate?.success ?? '-'}/{todayRate?.total ?? '-'})
              </span>
            </div>
            {/* 本机 */}
            <div className="flex items-baseline gap-1.5">
              <span className="text-sm text-slate-500 dark:text-slate-400">本机</span>
              <span className="text-lg font-bold text-blue-600 dark:text-blue-400">
                {todayRate ? `${todayRate.local_rate}%` : '-'}
              </span>
              <span className="text-xs text-slate-400 dark:text-slate-500">
                ({todayRate?.local_success ?? '-'}/{todayRate?.local_total ?? '-'})
              </span>
            </div>
            {/* 远程 */}
            <div className="flex items-baseline gap-1.5">
              <span className="text-sm text-slate-500 dark:text-slate-400">远程</span>
              <span className="text-lg font-bold text-orange-600 dark:text-orange-400">
                {todayRate ? `${todayRate.remote_rate}%` : '-'}
              </span>
              <span className="text-xs text-slate-400 dark:text-slate-500">
                ({todayRate?.remote_success ?? '-'}/{todayRate?.remote_total ?? '-'})
              </span>
            </div>
            {/* 处理中（仅统计当日，未计入成功率分母） */}
            <div className="flex items-baseline gap-1.5">
              <span className="text-sm text-slate-500 dark:text-slate-400">处理中总计</span>
              <span className="text-lg font-bold text-amber-600 dark:text-amber-400">
                {todayRate?.processing ?? '-'}
              </span>
            </div>
            <div className="flex items-baseline gap-1.5">
              <span className="text-sm text-slate-500 dark:text-slate-400">本机处理中</span>
              <span className="text-lg font-bold text-blue-600 dark:text-blue-400">
                {todayRate?.local_processing ?? '-'}
              </span>
            </div>
            <div className="flex items-baseline gap-1.5">
              <span className="text-sm text-slate-500 dark:text-slate-400">远程处理中</span>
              <span className="text-lg font-bold text-orange-600 dark:text-orange-400">
                {todayRate?.remote_processing ?? '-'}
              </span>
            </div>
          </div>
        </div>
      </div>

      {/* Logs List */}
      <div className="vben-card flex min-h-0 flex-1 flex-col">
        <div className="vben-card-header flex-shrink-0">
          <h2 className="vben-card-title">
            <ShieldAlert className="w-4 h-4 text-amber-500" />
            风控日志
          </h2>
          <Tag color="blue" >{total} 条记录</Tag>
        </div>
        <DataTable
          columns={columns}
          dataSource={logs}
          rowKey="id"
          loading={loading}
          empty={{ icon: ShieldAlert, text: '暂无风控日志' }}
          pagination={{
            page: currentPage,
            pageSize,
            total,
            onPageChange: handlePageChange,
            onPageSizeChange: handlePageSizeChange,
          }}
        />
      </div>

      {/* 清空确认弹窗 */}
      <PermissionGate adminOnly>
        <ConfirmModal
          isOpen={clearConfirm}
          title="清空确认"
          message="确定要清空所有风控日志吗？此操作不可恢复！"
          confirmText="清空"
          cancelText="取消"
          type="danger"
          loading={clearing}
          onConfirm={handleClear}
          onCancel={() => setClearConfirm(false)}
        />
      </PermissionGate>

      {/* 清空处理中日志确认弹窗 */}
      <PermissionGate adminOnly>
        <ConfirmModal
          isOpen={clearProcessingConfirm}
          title="清空处理中日志确认"
          message="确定要清空所有处理中状态的风控日志吗？将删除数据库中全部处理中记录（含卡死未收尾的），此操作不可恢复！"
          confirmText="清空"
          cancelText="取消"
          type="danger"
          loading={clearingProcessing}
          onConfirm={handleClearProcessing}
          onCancel={() => setClearProcessingConfirm(false)}
        />
      </PermissionGate>
    </div>
  )
}
