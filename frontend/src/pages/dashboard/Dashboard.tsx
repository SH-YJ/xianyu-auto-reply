import { useEffect, useState } from 'react'
import { Loading } from '@/components/common/feedback/Loading'
import { Button } from '@/components/common/form/Button'
import { motion } from 'framer-motion'
import { Activity, Calendar, MessageSquare, RefreshCw, Shield, ShoppingCart, Users, Package, Clock, DollarSign } from 'lucide-react'
import { getAccountDetails, getAccountStats } from '@/api/accounts/accounts'
import { type AdminStats, type TodayStats, getAdminStats, getTodayStats } from '@/api/system/admin'
import { useUIStore } from '@/store/uiStore'
import { useAuthStore } from '@/store/authStore'
import { OrderAmountChart } from '@/components/common/display/OrderAmountChart'
import { UnreceivedStats } from '@/components/common/display/UnreceivedStats'
import { Select } from '@/components/common/form/Select'
import { PermissionGate } from '@/components/common/feedback/PermissionGate'

interface DashboardStats {
  totalAccounts: number
  totalKeywords: number
  activeAccounts: number
  totalOrders: number
  todayReplyCount: number
  yesterdayReplyCount: number
  accountLimit: number | null
  usedAccountCount: number
  remainingAccountCount: number | null
}

export function Dashboard() {
  const addToast = useUIStore((s) => s.addToast)
  const isAuthenticated = useAuthStore((s) => s.isAuthenticated)
  const token = useAuthStore((s) => s.token)
  const _hasHydrated = useAuthStore((s) => s._hasHydrated)
  const user = useAuthStore((s) => s.user)
  const [statsLoading, setStatsLoading] = useState(true)
  const [adminStatsLoading, setAdminStatsLoading] = useState(true)
  const [stats, setStats] = useState<DashboardStats>({
    totalAccounts: 0,
    totalKeywords: 0,
    activeAccounts: 0,
    totalOrders: 0,
    todayReplyCount: 0,
    yesterdayReplyCount: 0,
    accountLimit: null,
    usedAccountCount: 0,
    remainingAccountCount: null,
  })
  const [adminStats, setAdminStats] = useState<AdminStats | null>(null)
  const [todayStats, setTodayStats] = useState<TodayStats | null>(null)
  const [todayStatsLoading, setTodayStatsLoading] = useState(true)
  // 账户筛选：空字符串表示「全部账户」，同时作用于今日利润与近30天订单金额趋势
  const [selectedAccountId, setSelectedAccountId] = useState('')
  const [accountOptions, setAccountOptions] = useState<Array<{ id: string; note?: string }>>([])

  /** 加载基础统计数据 */
  const loadStats = async () => {
    try {
      setStatsLoading(true)
      
      // 调用后端统计接口，一次性获取所有统计数据
      const statsData = await getAccountStats()
      
      setStats({
        totalAccounts: statsData.total_accounts,
        totalKeywords: statsData.total_keywords,
        activeAccounts: statsData.active_accounts,
        totalOrders: statsData.total_orders,
        todayReplyCount: statsData.today_reply_count,
        yesterdayReplyCount: statsData.yesterday_reply_count,
        accountLimit: statsData.account_limit ?? user?.account_limit ?? null,
        usedAccountCount: statsData.used_account_count,
        remainingAccountCount: statsData.remaining_account_count ?? null,
      })
    } catch (error) {
      addToast({ type: 'error', message: '加载统计数据失败' })
    } finally {
      setStatsLoading(false)
    }
  }

  /** 加载管理员统计数据（全局，不随账户筛选变化） */
  const loadAdminStats = async () => {
    if (!user?.is_admin) {
      setAdminStatsLoading(false)
      return
    }
    try {
      setAdminStatsLoading(true)
      const adminResult = await getAdminStats()
      if (adminResult.success && adminResult.data) {
        setAdminStats(adminResult.data)
      }
    } catch {
      // ignore
    } finally {
      setAdminStatsLoading(false)
    }
  }

  /** 加载今日统计（跟随账户筛选，包含今日利润） */
  const loadTodayStats = async () => {
    if (!user?.is_admin) {
      setTodayStatsLoading(false)
      return
    }
    try {
      setTodayStatsLoading(true)
      const todayResult = await getTodayStats(selectedAccountId || undefined)
      if (todayResult.success && todayResult.data) {
        setTodayStats(todayResult.data)
      }
    } catch {
      // ignore
    } finally {
      setTodayStatsLoading(false)
    }
  }

  /** 加载账户下拉选项（管理员看到全部账号，普通用户只看到自己的账号） */
  const loadAccountOptions = async () => {
    try {
      const accounts = await getAccountDetails()
      setAccountOptions(accounts.map((account) => ({ id: account.id, note: account.note })))
    } catch {
      // ignore
    }
  }

  /** 加载所有数据（异步独立加载） */
  const loadDashboard = () => {
    if (!_hasHydrated || !isAuthenticated || !token) return
    
    // 异步独立加载各个模块，不互相等待
    loadStats()
    loadAdminStats()
    loadTodayStats()
    loadAccountOptions()
  }

  useEffect(() => {
    if (!_hasHydrated || !isAuthenticated || !token) return
    // 首次加载：今日统计由下方依赖 selectedAccountId 的 effect 负责，避免重复请求
    loadStats()
    loadAdminStats()
    loadAccountOptions()
  }, [_hasHydrated, isAuthenticated, token])

  // 账户筛选变化时刷新今日统计（趋势图组件内部自行监听 accountId）
  useEffect(() => {
    if (!_hasHydrated || !isAuthenticated || !token) return
    loadTodayStats()
  }, [selectedAccountId])

  const statCards = [
    {
      icon: Users,
      label: '总账号数',
      value: stats.totalAccounts,
      color: 'primary',
    },
    {
      icon: MessageSquare,
      label: '总关键词数',
      value: stats.totalKeywords,
      color: 'success',
    },
    {
      icon: Activity,
      label: '启用账号数',
      value: stats.activeAccounts,
      color: 'warning',
    },
    {
      icon: ShoppingCart,
      label: '总订单数',
      value: stats.totalOrders,
      color: 'info',
    },
    {
      icon: Calendar,
      label: '今日回复',
      value: stats.todayReplyCount,
      color: 'success',
    },
    {
      icon: Clock,
      label: '昨日回复',
      value: stats.yesterdayReplyCount,
      color: 'info',
    },
    {
      icon: Shield,
      label: '可添加账号数',
      value: stats.accountLimit,
      color: 'primary',
    },
    {
      icon: Package,
      label: '已用账号数',
      value: stats.usedAccountCount,
      color: 'warning',
    },
    {
      icon: Clock,
      label: '剩余额度',
      value: stats.remainingAccountCount,
      color: 'success',
    },
  ]

  const colorClasses = {
    primary: 'stat-icon-primary',
    success: 'stat-icon-success',
    warning: 'stat-icon-warning',
    info: 'stat-icon-info',
  }

  /** 骨架屏组件 */
  const SkeletonCard = () => (
    <div className="stat-card min-w-[132px] sm:min-w-[148px] flex-1 animate-pulse">
      <div className="w-12 h-12 bg-slate-200 dark:bg-slate-700 rounded-full" />
      <div className="flex-1">
        <div className="h-8 bg-slate-200 dark:bg-slate-700 rounded w-16 mb-2" />
        <div className="h-4 bg-slate-200 dark:bg-slate-700 rounded w-24" />
      </div>
    </div>
  )

  return (
    <div className="space-y-3 sm:space-y-4">
      {/* Page header */}
      <div className="page-header flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 sm:gap-4">
        <div>
          <h1 className="page-title">仪表盘</h1>
          <p className="page-description">系统概览和统计信息</p>
        </div>
        <div className="flex items-center gap-2">
          {/* 账户筛选：同时作用于今日利润与近30天订单金额趋势 */}
          <div className="w-[224px]" title="按账户筛选今日利润与近30天订单金额趋势">
            <Select
              value={selectedAccountId}
              allowClear
              placeholder="全部账户"
              onChange={setSelectedAccountId}
              options={[
                ...accountOptions.map((account) => ({
                  value: account.id,
                  label: account.note ? `${account.note}（${account.id}）` : account.id,
                  key: account.id,
                })),
              ]}
            />
          </div>
          <Button type="default" onClick={loadDashboard}>
            <RefreshCw className="w-4 h-4" />
            <span className="hidden sm:inline">刷新数据</span>
            <span className="sm:hidden">刷新</span>
          </Button>
        </div>
      </div>

      {/* Stats cards */}
      <div className="flex flex-nowrap gap-2 sm:gap-3 overflow-x-auto pb-1 scrollbar-visible">
        {statsLoading ? (
          // 骨架屏
          Array.from({ length: statCards.length }).map((_, index) => (
            <SkeletonCard key={index} />
          ))
        ) : (
          statCards.map((card, index) => {
            const Icon = card.icon
            return (
              <motion.div
                key={card.label}
                initial={{ opacity: 0, y: 20 }}
                animate={{ opacity: 1, y: 0 }}
                transition={{ delay: index * 0.1, duration: 0.3 }}
                className="stat-card min-w-[132px] sm:min-w-[148px] flex-1"
              >
                <div className={colorClasses[card.color as keyof typeof colorClasses]}>
                  <Icon className="w-6 h-6" />
                </div>
                <div className="min-w-0">
                  <p className="stat-value truncate whitespace-nowrap">{card.value ?? '-'}</p>
                  <p className="stat-label truncate whitespace-nowrap">{card.label}</p>
                </div>
              </motion.div>
            )
          })
        )}
      </div>

      {/* Admin Stats - 管理员专属 */}
      <PermissionGate adminOnly>
        <motion.div
          initial={{ opacity: 0, y: 20 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ delay: 0.3, duration: 0.3 }}
          className="vben-card"
        >
          <div className="vben-card-header">
            <h2 className="vben-card-title flex items-center gap-2">
              <Shield className="w-4 h-4" />
              全局统计（管理员）
            </h2>
          </div>
          <div className="vben-card-body">
            {adminStatsLoading ? (
              <div className="flex items-center justify-center py-8">
                <Loading size="md" />
              </div>
            ) : adminStats ? (
              <div className="grid grid-cols-2 sm:grid-cols-3 xl:grid-cols-5 gap-4">
                <div className="text-center p-3 bg-slate-50 dark:bg-slate-800 rounded-lg">
                  <p className="text-2xl font-bold text-blue-600">{adminStats.total_users}</p>
                  <p className="text-sm text-slate-500">总用户数</p>
                </div>
                <div className="text-center p-3 bg-slate-50 dark:bg-slate-800 rounded-lg">
                  <p className="text-2xl font-bold text-green-600">{adminStats.total_cookies}</p>
                  <p className="text-sm text-slate-500">总账号数</p>
                </div>
                <div className="text-center p-3 bg-slate-50 dark:bg-slate-800 rounded-lg">
                  <p className="text-2xl font-bold text-amber-600">{adminStats.active_cookies}</p>
                  <p className="text-sm text-slate-500">活跃账号</p>
                </div>
                <div className="text-center p-3 bg-slate-50 dark:bg-slate-800 rounded-lg">
                  <p className="text-2xl font-bold text-emerald-600">{adminStats.online_cookies ?? 0}</p>
                  <p className="text-sm text-slate-500">在线账号</p>
                </div>
                <div className="text-center p-3 bg-slate-50 dark:bg-slate-800 rounded-lg">
                  <p className="text-2xl font-bold text-teal-600">{adminStats.password_configured}</p>
                  <p className="text-sm text-slate-500">已配置密码</p>
                </div>
                <div className="text-center p-3 bg-slate-50 dark:bg-slate-800 rounded-lg">
                  <p className="text-2xl font-bold text-purple-600">{adminStats.total_cards}</p>
                  <p className="text-sm text-slate-500">总卡券数</p>
                </div>
                <div className="text-center p-3 bg-slate-50 dark:bg-slate-800 rounded-lg">
                  <p className="text-2xl font-bold text-cyan-600">{adminStats.total_keywords}</p>
                  <p className="text-sm text-slate-500">总关键词</p>
                </div>
                <div className="text-center p-3 bg-slate-50 dark:bg-slate-800 rounded-lg">
                  <p className="text-2xl font-bold text-rose-600">{adminStats.total_orders}</p>
                  <p className="text-sm text-slate-500">总订单数</p>
                </div>
                <div className="text-center p-3 bg-slate-50 dark:bg-slate-800 rounded-lg">
                  <p className="text-2xl font-bold text-indigo-600">{adminStats.today_reply_count}</p>
                  <p className="text-sm text-slate-500">今日回复</p>
                </div>
                <div className="text-center p-3 bg-slate-50 dark:bg-slate-800 rounded-lg">
                  <p className="text-2xl font-bold text-sky-600">{adminStats.yesterday_reply_count}</p>
                  <p className="text-sm text-slate-500">昨日回复</p>
                </div>
              </div>
            ) : null}
          </div>
        </motion.div>
      </PermissionGate>

      {/* 未回款统计：三项金额 + 按商品未回款金额条形图 */}
      <motion.div
        initial={{ opacity: 0, y: 20 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ delay: 0.32, duration: 0.3 }}
      >
        <UnreceivedStats accountId={selectedAccountId || undefined} />
      </motion.div>

      {/* 订单金额趋势折线图（所有用户可见） */}
      <motion.div
        initial={{ opacity: 0, y: 20 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ delay: 0.35, duration: 0.3 }}
      >
        <OrderAmountChart accountId={selectedAccountId || undefined} />
      </motion.div>

      {/* Today Stats - 今日统计（管理员专属） */}
      <PermissionGate adminOnly>
        <motion.div
          initial={{ opacity: 0, y: 20 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ delay: 0.4, duration: 0.3 }}
          className="vben-card"
        >
          <div className="vben-card-header">
            <h2 className="vben-card-title flex items-center gap-2">
              <Calendar className="w-4 h-4" />
              今日统计（管理员）
            </h2>
          </div>
          <div className="vben-card-body">
            {todayStatsLoading ? (
              <div className="flex items-center justify-center py-8">
                <Loading size="md" />
              </div>
            ) : todayStats ? (
              <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-7 gap-4">
                <div className="text-center p-3 bg-blue-50 dark:bg-blue-900/20 rounded-lg border border-blue-100 dark:border-blue-800">
                  <div className="flex items-center justify-center mb-2">
                    <Users className="w-5 h-5 text-blue-500" />
                  </div>
                  <p className="text-2xl font-bold text-blue-600">{todayStats.today_users}</p>
                  <p className="text-sm text-slate-500">今日新增用户</p>
                </div>
                <div className="text-center p-3 bg-green-50 dark:bg-green-900/20 rounded-lg border border-green-100 dark:border-green-800">
                  <div className="flex items-center justify-center mb-2">
                    <Activity className="w-5 h-5 text-green-500" />
                  </div>
                  <p className="text-2xl font-bold text-green-600">{todayStats.today_accounts}</p>
                  <p className="text-sm text-slate-500">今日新增账号</p>
                </div>
                <div className="text-center p-3 bg-purple-50 dark:bg-purple-900/20 rounded-lg border border-purple-100 dark:border-purple-800">
                  <div className="flex items-center justify-center mb-2">
                    <ShoppingCart className="w-5 h-5 text-purple-500" />
                  </div>
                  <p className="text-2xl font-bold text-purple-600">{todayStats.today_orders}</p>
                  <p className="text-sm text-slate-500">今日订单</p>
                </div>
                <div className="text-center p-3 bg-cyan-50 dark:bg-cyan-900/20 rounded-lg border border-cyan-100 dark:border-cyan-800">
                  <div className="flex items-center justify-center mb-2">
                    <DollarSign className="w-5 h-5 text-cyan-500" />
                  </div>
                  <p className="text-2xl font-bold text-cyan-600">¥{(todayStats.today_profit ?? 0).toFixed(2)}</p>
                  <p className="text-sm text-slate-500">今日利润</p>
                </div>
                <div className="text-center p-3 bg-rose-50 dark:bg-rose-900/20 rounded-lg border border-rose-100 dark:border-rose-800">
                  <div className="flex items-center justify-center mb-2">
                    <span className="text-rose-500 text-xl font-bold">￥</span>
                  </div>
                  <p className="text-2xl font-bold text-rose-600">¥{todayStats.today_amount?.toFixed(2) || '0.00'}</p>
                  <p className="text-sm text-slate-500">今日订单金额</p>
                </div>
                <div className="text-center p-3 bg-emerald-50 dark:bg-emerald-900/20 rounded-lg border border-emerald-100 dark:border-emerald-800">
                  <div className="flex items-center justify-center mb-2">
                    <Package className="w-5 h-5 text-emerald-500" />
                  </div>
                  <p className="text-2xl font-bold text-emerald-600">{todayStats.today_shipped}</p>
                  <p className="text-sm text-slate-500">今日已发货</p>
                </div>
                <div className="text-center p-3 bg-amber-50 dark:bg-amber-900/20 rounded-lg border border-amber-100 dark:border-amber-800">
                  <div className="flex items-center justify-center mb-2">
                    <Clock className="w-5 h-5 text-amber-500" />
                  </div>
                  <p className="text-2xl font-bold text-amber-600">{todayStats.today_pending}</p>
                  <p className="text-sm text-slate-500">今日待处理</p>
                </div>
              </div>
            ) : null}
          </div>
        </motion.div>
      </PermissionGate>
    </div>
  )
}
