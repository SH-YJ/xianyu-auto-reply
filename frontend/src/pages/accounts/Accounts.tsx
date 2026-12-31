import { useCallback, useEffect, useRef, useState } from 'react'
import { Tag } from '@/components/common/display/Tag'
import { Input } from '@/components/common/form/Input'
import { Button } from '@/components/common/form/Button'
import { Dropdown } from '@/components/common/form/Dropdown'
import { Modal } from '@/components/common/feedback/Modal'
import { useNavigate } from 'react-router-dom'
import { Plus, RefreshCw, QrCode, Key, Edit2, Trash2, Power, PowerOff, Loader2, Clock, CheckCircle, MessageSquare, Bot, Globe, Timer, ScanFace, Filter, Repeat, MoreHorizontal, PackageCheck, Star, Flower2, Ban, Download, Upload, Truck, BellRing, BadgeCheck } from 'lucide-react'
import { getAccountDetailsPaginated, deleteAccount, updateAccountStatus, updateAccountsStatusBatch, closeAccountsNoticeBatch, clearTokenCacheBatch, detectAccountType, detectAccountTypeBatch, updateAccountScheduledRedelivery, updateAccountScheduledRate, updateAccountRemindConfirm, updateAccountAutoPolish, updateAccountAutoRedFlower, updateAccountAiReplyBlockOrderedUsers, getAIReplySettings, updateAIReplySettings, exportAccountsExcel, importAccountsExcel, type AccountFilterParams } from '@/api/accounts/accounts'
import { checkAdminDefaultPassword } from '@/api/auth/auth'
import { getApiErrorMessage } from '@/utils/request'
import { useUIStore } from '@/store/uiStore'
import FieldHint from '@/components/common/form/FieldHint'
import { useAuthStore } from '@/store/authStore'
import { useMenuVisibilityStore } from '@/store/menuVisibilityStore'
import { PageLoading } from '@/components/common/feedback/Loading'
import { DataTable, type DataTableColumn } from '@/components/common/display/DataTable'
import { ConfirmModal } from '@/components/common/feedback/ConfirmModal'
import { Pager } from '@/components/common/display/Pager'
import { Select } from '@/components/common/form/Select'
import { DeliveryBlockRulesModal } from './DeliveryBlockRulesModal'
import { RefundCancelModal } from './RefundCancelModal'
import { AgreeDeliverModal } from './AgreeDeliverModal'
import { MessageExpireTimeModal } from './MessageExpireTimeModal'
import { ReplyDelayModal } from './ReplyDelayModal'
import { ProxySettingsModal } from './ProxySettingsModal'
import { ConfirmReceiptModal } from './ConfirmReceiptModal'
import { AutoRateModal } from './AutoRateModal'
import { FaceVerificationModal } from './FaceVerificationModal'
import { DefaultReplyModal } from './DefaultReplyModal'
import { EditAccountModal } from './EditAccountModal'
import { ManualAddModal } from './ManualAddModal'
import { QrLoginModal } from './QrLoginModal'
import { PasswordLoginModal } from './PasswordLoginModal'
import { AiSettingsModal, getAIConfigMissingItems, getAIConfigIncompleteMessage } from './AiSettingsModal'
import type { AccountDetail } from '@/types'
import { PermissionGate } from '@/components/common/feedback/PermissionGate'

type ModalType = 'qrcode' | 'password' | 'manual' | 'edit' | 'default-reply' | 'proxy-settings' | 'message-expire-time' | 'reply-delay' | 'face-verification' | 'confirm-receipt' | 'auto-rate' | 'delivery-disabled' | 'refund-cancel' | 'agree-deliver' | null

interface AccountWithKeywordCount extends AccountDetail {
  keywordCount?: number
  aiEnabled?: boolean
}

interface AccountPagination {
  page: number
  pageSize: number
  total: number
  totalPages: number
}

// 筛选状态类型
interface AccountFilters {
  status: 'active' | 'inactive' | null
  ai_reply: boolean | null
  scheduled_redelivery: boolean | null
  scheduled_rate: boolean | null
  auto_polish: boolean | null
  has_password: boolean | null
  online: boolean | null
  disable_reason: string | null
  account_id: string | null
  owner_username: string | null
}

export function Accounts() {
  const addToast = useUIStore((s) => s.addToast)
  const isAuthenticated = useAuthStore((s) => s.isAuthenticated)
  const token = useAuthStore((s) => s.token)
  const user = useAuthStore((s) => s.user)
  const _hasHydrated = useAuthStore((s) => s._hasHydrated)
  const isExeMode = useMenuVisibilityStore((s) => s.isExeMode)
  const navigate = useNavigate()
  const [loading, setLoading] = useState(true)
  const [accounts, setAccounts] = useState<AccountWithKeywordCount[]>([])
  const [activeModal, setActiveModal] = useState<ModalType>(null)
  const [pagination, setPagination] = useState<AccountPagination>({
    page: 1,
    pageSize: 100,
    total: 0,
    totalPages: 0,
  })
  const [accountsLoading, setAccountsLoading] = useState(false)
  
  // 筛选状态
  const [filters, setFilters] = useState<AccountFilters>({
    status: null,
    ai_reply: null,
    scheduled_redelivery: null,
    scheduled_rate: null,
    auto_polish: null,
    has_password: null,
    online: null,
    disable_reason: null,
    account_id: null,
    owner_username: null,
  })
  const [showFilters, setShowFilters] = useState(false)
  // 「禁用原因」筛选输入框的本地草稿：输入过程不触发接口，回车/失焦/点击查询按钮时提交
  const [disableReasonInput, setDisableReasonInput] = useState('')
  // 「账号ID」筛选输入框的本地草稿：输入过程不触发接口，回车/失焦/点击查询按钮时提交
  const [accountIdInput, setAccountIdInput] = useState('')
  // 「所属用户」筛选输入框的本地草稿（仅管理员使用）：输入过程不触发接口，回车/失焦/点击查询按钮时提交
  const [ownerUsernameInput, setOwnerUsernameInput] = useState('')
  
  // 单账号属性检测进行中的账号ID（用于菜单项转圈与防重复点击）
  const [detectingAccountId, setDetectingAccountId] = useState<string | null>(null)

  // 默认回复管理状态（配置项已移入 DefaultReplyModal）
  const [defaultReplyAccount, setDefaultReplyAccount] = useState<AccountWithKeywordCount | null>(null)

  // 扫码登录状态（二维码/轮询状态已移入 QrLoginModal）

  // 密码登录状态（登录表单/轮询/会话取消逻辑已移入 PasswordLoginModal）

  // 手动输入状态（表单状态已移入 ManualAddModal）

  // 编辑账号状态（表单状态已移入 EditAccountModal）
  const [editingAccount, setEditingAccount] = useState<AccountDetail | null>(null)

  // AI设置状态（设置加载/保存/测试/模型下拉等已移入 AiSettingsModal）
  const [aiSettingsAccount, setAiSettingsAccount] = useState<AccountWithKeywordCount | null>(null)

  // 代理设置状态
  const [proxySettingsAccount, setProxySettingsAccount] = useState<AccountWithKeywordCount | null>(null)

  // 消息等待时间设置状态
  const [messageExpireTimeAccount, setMessageExpireTimeAccount] = useState<AccountWithKeywordCount | null>(null)

  // 自动回复延迟设置状态
  const [replyDelayAccount, setReplyDelayAccount] = useState<AccountWithKeywordCount | null>(null)

  // 人脸验证状态（截图加载/删除逻辑已移入 FaceVerificationModal）
  const [faceVerificationAccount, setFaceVerificationAccount] = useState<AccountWithKeywordCount | null>(null)

  // 确认收货消息状态
  const [confirmReceiptAccount, setConfirmReceiptAccount] = useState<AccountWithKeywordCount | null>(null)

  // 自动评价配置状态（配置项已移入 AutoRateModal）
  const [autoRateAccount, setAutoRateAccount] = useState<AccountWithKeywordCount | null>(null)

  // 禁止发货设置状态
  const [deliveryDisabledAccount, setDeliveryDisabledAccount] = useState<AccountWithKeywordCount | null>(null)
  const [refundCancelAccount, setRefundCancelAccount] = useState<AccountWithKeywordCount | null>(null)
  const [agreeDeliverAccount, setAgreeDeliverAccount] = useState<AccountWithKeywordCount | null>(null)

  // 确认弹窗状态
  const [deleteAccountConfirm, setDeleteAccountConfirm] = useState<{ open: boolean; id: string | null }>({ open: false, id: null })
  const [deleting, setDeleting] = useState(false)
  const [selectedAccountIds, setSelectedAccountIds] = useState<string[]>([])
  const [batchAction, setBatchAction] = useState<'enable' | 'disable' | 'close-notice' | 'clear-token' | 'renew-login' | 'batch-rate' | 'detect-type' | null>(null)
  const [exporting, setExporting] = useState(false)
  const [showImportModal, setShowImportModal] = useState(false)
  const [importFile, setImportFile] = useState<File | null>(null)
  const [importing, setImporting] = useState(false)

  const selectedCount = selectedAccountIds.length
  const batchOperating = batchAction !== null
  // 是否管理员：管理员可查看全量账号，需展示账号所属用户列
  const isAdmin = Boolean(user?.is_admin)

  // 列表请求序号：过期响应不覆盖最新列表、不提前复位 loading
  const accountsRequestSeqRef = useRef(0)

  const loadAccounts = async (page: number = pagination.page, pageSize: number = pagination.pageSize, currentFilters: AccountFilters = filters) => {
    if (!_hasHydrated || !isAuthenticated || !token) return
    const seq = ++accountsRequestSeqRef.current
    try {
      setAccountsLoading(true)
      
      // 构建筛选参数
      const filterParams: AccountFilterParams = {}
      if (currentFilters.status) filterParams.status = currentFilters.status
      if (currentFilters.ai_reply !== null) filterParams.ai_reply = currentFilters.ai_reply
      if (currentFilters.scheduled_redelivery !== null) filterParams.scheduled_redelivery = currentFilters.scheduled_redelivery
      if (currentFilters.scheduled_rate !== null) filterParams.scheduled_rate = currentFilters.scheduled_rate
      if (currentFilters.auto_polish !== null) filterParams.auto_polish = currentFilters.auto_polish
      if (currentFilters.has_password !== null) filterParams.has_password = currentFilters.has_password
      if (currentFilters.online !== null) filterParams.online = currentFilters.online
      if (currentFilters.disable_reason && currentFilters.disable_reason.trim()) {
        filterParams.disable_reason = currentFilters.disable_reason.trim()
      }
      if (currentFilters.account_id && currentFilters.account_id.trim()) {
        filterParams.account_id = currentFilters.account_id.trim()
      }
      if (currentFilters.owner_username && currentFilters.owner_username.trim()) {
        filterParams.owner_username = currentFilters.owner_username.trim()
      }

      const result = await getAccountDetailsPaginated(page, pageSize, filterParams)
      if (seq !== accountsRequestSeqRef.current) return

      setAccounts(result.data)
      setSelectedAccountIds(prev => prev.filter(accountId => result.data.some(account => account.id === accountId)))
      setPagination({
        page: result.page,
        pageSize: result.page_size,
        total: result.total,
        totalPages: result.total_pages,
      })
    } catch {
      if (seq !== accountsRequestSeqRef.current) return
      addToast({ type: 'error', message: '加载账号列表失败' })
    } finally {
      if (seq === accountsRequestSeqRef.current) {
        setAccountsLoading(false)
        setLoading(false)
      }
    }
  }

  // 分页切换
  const handlePageChange = (newPage: number) => {
    if (newPage >= 1 && newPage <= pagination.totalPages) {
      loadAccounts(newPage, pagination.pageSize, filters)
    }
  }

  // 每页条数切换
  const handlePageSizeChange = (newPageSize: number) => {
    setPagination(prev => ({ ...prev, pageSize: newPageSize }))
    loadAccounts(1, newPageSize, filters)
  }
  
  // 筛选条件变更
  // 说明：仅暂存筛选条件到 filters，不立即发起查询；
  // 真正的查询统一由「查询」按钮（handleSearch）或「重置」按钮触发，
  // 避免下拉变更即时触发查询，符合「点查询才发起请求」的规范。
  const handleFilterChange = (key: keyof AccountFilters, value: string | boolean | null) => {
    const newFilters = { ...filters, [key]: value }
    setFilters(newFilters)
  }
  
  // 重置筛选条件
  const handleResetFilters = () => {
    const emptyFilters: AccountFilters = {
      status: null,
      ai_reply: null,
      scheduled_redelivery: null,
      scheduled_rate: null,
      auto_polish: null,
      has_password: null,
      online: null,
      disable_reason: null,
      account_id: null,
      owner_username: null,
    }
    setFilters(emptyFilters)
    setDisableReasonInput('')
    setAccountIdInput('')
    setOwnerUsernameInput('')
    loadAccounts(1, pagination.pageSize, emptyFilters)
  }

  // 提交「禁用原因」筛选（回车或失焦时调用）
  const handleDisableReasonSubmit = () => {
    const keyword = disableReasonInput.trim()
    const currentValue = filters.disable_reason || ''
    // 关键词未变化则跳过，避免重复请求
    if (keyword === currentValue) return
    handleFilterChange('disable_reason', keyword || null)
  }

  // 提交「账号ID」筛选（回车或失焦时调用）
  const handleAccountIdSubmit = () => {
    const keyword = accountIdInput.trim()
    const currentValue = filters.account_id || ''
    // 关键词未变化则跳过，避免重复请求
    if (keyword === currentValue) return
    handleFilterChange('account_id', keyword || null)
  }

  // 提交「所属用户」筛选（回车或失焦时调用，仅管理员）
  const handleOwnerUsernameSubmit = () => {
    const keyword = ownerUsernameInput.trim()
    const currentValue = filters.owner_username || ''
    // 关键词未变化则跳过，避免重复请求
    if (keyword === currentValue) return
    handleFilterChange('owner_username', keyword || null)
  }

  // 统一「查询」按钮：合并当前所有筛选条件后回到第 1 页重新查询
  // - 下拉类筛选（状态、AI 回复等）变更时只暂存到 filters，这里通过展开 filters 一并带上其当前值
  // - 文本类筛选（账号ID、禁用原因）以当前草稿输入为准，强制覆盖 filters 中的旧值
  const handleSearch = () => {
    const accountIdKeyword = accountIdInput.trim()
    const disableReasonKeyword = disableReasonInput.trim()
    const ownerUsernameKeyword = ownerUsernameInput.trim()
    const mergedFilters: AccountFilters = {
      ...filters,
      account_id: accountIdKeyword || null,
      disable_reason: disableReasonKeyword || null,
      owner_username: ownerUsernameKeyword || null,
    }
    setFilters(mergedFilters)
    loadAccounts(1, pagination.pageSize, mergedFilters)
  }
  
  // 检查是否有筛选条件（空字符串视为无效筛选）
  const hasActiveFilters = Object.values(filters).some(v => v !== null && v !== '')



  useEffect(() => {
    if (!_hasHydrated || !isAuthenticated || !token) return
    loadAccounts()
  }, [_hasHydrated, isAuthenticated, token])

  // 关闭弹窗时清理
  // （扫码/密码/手动/编辑/AI 设置弹窗的表单与轮询状态均已随各自组件迁移）
  const closeModal = useCallback(() => {
    setActiveModal(null)
  }, [])

  // ==================== 管理员默认密码检查 ====================
  /**
   * 检查管理员是否使用默认密码，如果是则弹窗提示并阻止添加账号
   * 返回 true 表示通过检查（可以继续），false 表示被拦截
   */
  const checkAdminPassword = async (): Promise<boolean> => {
    // 仅管理员需要检查
    if (!user?.is_admin) {
      return true
    }
    try {
      const result = await checkAdminDefaultPassword()
      if (result.success && result.data?.is_default) {
        addToast({
          type: 'warning',
          message: '检测到您仍在使用默认密码，为保障系统安全，请先前往个人设置修改密码后再添加账号',
        })
        return false
      }
      return true
    } catch {
      // 接口异常时不阻止操作
      return true
    }
  }

  // ==================== 扫码登录 ====================
  // 二维码生成/轮询逻辑已移入 QrLoginModal；管理员默认密码检查保留在此（同时服务其他登录入口）
  const startQRCodeLogin = async () => {
    // 管理员默认密码检查
    const passed = await checkAdminPassword()
    if (!passed) return

    setActiveModal('qrcode')
  }

  // ==================== 手动输入 ====================
  // 表单提交逻辑已移入 ManualAddModal

  const handleToggleEnabled = async (account: AccountDetail) => {
    try {
      const result = await updateAccountStatus(account.id, !account.enabled)
      if (!result.success) {
        addToast({ type: 'error', message: result.message || '操作失败' })
        return
      }
      addToast({ type: 'success', message: account.enabled ? '账号已禁用' : '账号已启用' })
      await loadAccounts()
    } catch (error) {
      addToast({ type: 'error', message: getApiErrorMessage(error, '操作失败') })
    }
  }

  const getBatchFailedMessage = (
    message: string | undefined,
    failedItems: Array<{ account_id: string; message: string }> | undefined,
    fallback: string,
  ) => {
    const failedMessage = failedItems
      ?.slice(0, 3)
      .map(item => `${item.account_id}：${item.message}`)
      .join('；')
    return failedMessage ? `${message || fallback}；${failedMessage}` : message || fallback
  }

  const handleBatchToggleEnabled = async (enabled: boolean) => {
    if (selectedCount === 0) {
      addToast({ type: 'warning', message: '请先选择账号' })
      return
    }

    const targetAccountIds = accounts
      .filter(account => selectedAccountIds.includes(account.id) && account.enabled !== enabled)
      .map(account => account.id)

    if (targetAccountIds.length === 0) {
      addToast({ type: 'warning', message: enabled ? '所选账号已全部启用' : '所选账号已全部禁用' })
      return
    }

    setBatchAction(enabled ? 'enable' : 'disable')
    try {
      const result = await updateAccountsStatusBatch(targetAccountIds, enabled)
      if (result.success) {
        addToast({ type: 'success', message: result.message || (enabled ? '批量启动成功' : '批量禁用成功') })
      } else {
        addToast({
          type: 'error',
          message: getBatchFailedMessage(result.message, result.data?.failed_items, enabled ? '批量启动失败' : '批量禁用失败'),
        })
      }
      setSelectedAccountIds([])
      await loadAccounts()
    } catch (error) {
      addToast({ type: 'error', message: getApiErrorMessage(error, enabled ? '批量启动失败' : '批量禁用失败') })
    } finally {
      setBatchAction(null)
    }
  }

  const handleBatchCloseNotice = async () => {
    if (selectedCount === 0) {
      addToast({ type: 'warning', message: '请先选择账号' })
      return
    }

    setBatchAction('close-notice')
    try {
      const result = await closeAccountsNoticeBatch(selectedAccountIds)
      if (result.success) {
        addToast({ type: 'success', message: result.message || '批量关闭通知成功' })
      } else {
        addToast({
          type: 'error',
          message: getBatchFailedMessage(result.message, result.data?.failed_items, '批量关闭通知失败'),
        })
      }
      setSelectedAccountIds([])
    } catch (error) {
      addToast({ type: 'error', message: getApiErrorMessage(error, '批量关闭通知失败') })
    } finally {
      setBatchAction(null)
    }
  }

  const handleBatchClearTokenCache = async () => {
    if (selectedCount === 0) {
      addToast({ type: 'warning', message: '请先选择账号' })
      return
    }

    setBatchAction('clear-token')
    try {
      const result = await clearTokenCacheBatch(selectedAccountIds)
      if (result.success) {
        addToast({ type: 'success', message: result.message || '批量清除Token缓存并重启成功' })
      } else {
        addToast({
          type: 'error',
          message: getBatchFailedMessage(result.message, result.data?.failed_items, '批量清除Token缓存失败'),
        })
      }
      setSelectedAccountIds([])
      await loadAccounts()
    } catch (error) {
      addToast({ type: 'error', message: getApiErrorMessage(error, '批量清除Token缓存失败') })
    } finally {
      setBatchAction(null)
    }
  }

  // 单账号手动检测账号属性（是否开通鱼小铺），结果落库并刷新列表
  const handleDetectAccountType = async (account: AccountWithKeywordCount) => {
    if (detectingAccountId) return
    setDetectingAccountId(account.id)
    try {
      const result = await detectAccountType(account.id)
      if (result.success) {
        addToast({ type: 'success', message: `账号属性检测完成：${result.message || '成功'}` })
      } else {
        addToast({ type: 'error', message: result.message || '账号属性检测失败' })
      }
      await loadAccounts()
    } catch (error) {
      addToast({ type: 'error', message: getApiErrorMessage(error, '账号属性检测失败') })
    } finally {
      setDetectingAccountId(null)
    }
  }

  // 批量手动检测账号属性（后端逐个顺序检测，避免并发触发风控）
  const handleBatchDetectType = async () => {
    if (selectedCount === 0) {
      addToast({ type: 'warning', message: '请先选择账号' })
      return
    }
    setBatchAction('detect-type')
    try {
      const result = await detectAccountTypeBatch(selectedAccountIds)
      if (result.success) {
        addToast({ type: 'success', message: result.message || '批量账号属性检测完成' })
      } else {
        addToast({ type: 'warning', message: result.message || '批量账号属性检测部分失败' })
      }
      setSelectedAccountIds([])
      await loadAccounts()
    } catch (error) {
      addToast({ type: 'error', message: getApiErrorMessage(error, '批量账号属性检测失败') })
    } finally {
      setBatchAction(null)
    }
  }

  const handleBatchRenewLogin = async () => {
    if (selectedCount === 0) {
      addToast({ type: 'warning', message: '请先选择账号' })
      return
    }

    setBatchAction('renew-login')
    try {
      const { renewAccountLoginBatch } = await import('@/api/accounts/accounts')
      const result = await renewAccountLoginBatch(selectedAccountIds)
      if (result.success) {
        const data = result.data as { success_count?: number; failed_count?: number; results?: Array<{ account_name?: string; success: boolean; message: string }> } | undefined
        const failedCount = data?.failed_count || 0
        if (failedCount > 0) {
          const failedMessages = (data?.results || []).filter(r => !r.success).map(r => `${r.account_name || '未知'}: ${r.message}`).join('；')
          addToast({ type: 'warning', message: `${result.message}${failedMessages ? '。' + failedMessages : ''}` })
        } else {
          addToast({ type: 'success', message: result.message || '批量账号续期成功' })
        }
      } else {
        addToast({ type: 'error', message: result.message || '批量账号续期失败' })
      }
      setSelectedAccountIds([])
      await loadAccounts()
    } catch (error) {
      addToast({ type: 'error', message: getApiErrorMessage(error, '批量账号续期失败') })
    } finally {
      setBatchAction(null)
    }
  }

  const handleBatchRate = async () => {
    if (selectedCount === 0) {
      addToast({ type: 'warning', message: '请先选择账号' })
      return
    }

    setBatchAction('batch-rate')
    try {
      const { batchRateOrders } = await import('@/api/orders/autoRate')
      const result = await batchRateOrders(selectedAccountIds)
      if (result.success) {
        const data = result.data
        if (data) {
          const details = data.details || []
          const failedAccounts = details.filter(d => !d.success)
          if (failedAccounts.length > 0) {
            const failedMsg = failedAccounts.slice(0, 3).map(d => `${d.account_id}：${d.message}`).join('；')
            addToast({ type: 'warning', message: `${result.message}。${failedMsg}` })
          } else {
            addToast({ type: 'success', message: result.message || '批量补评价完成' })
          }
        } else {
          addToast({ type: 'success', message: result.message || '批量补评价完成' })
        }
      } else {
        addToast({ type: 'error', message: result.message || '批量补评价失败' })
      }
      setSelectedAccountIds([])
    } catch (error) {
      addToast({ type: 'error', message: getApiErrorMessage(error, '批量补评价失败') })
    } finally {
      setBatchAction(null)
    }
  }

  const handleExport = async () => {
    setExporting(true)
    try {
      const blob = await exportAccountsExcel({
        account_ids: selectedCount > 0 ? selectedAccountIds : undefined,
        status: selectedCount > 0 ? null : filters.status,
        account_id: selectedCount > 0 ? null : filters.account_id,
        has_password: selectedCount > 0 ? null : filters.has_password,
      })
      // 触发下载
      const url = window.URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url
      a.download = `账号导出_${new Date().toISOString().slice(0, 10)}.xlsx`
      document.body.appendChild(a)
      a.click()
      document.body.removeChild(a)
      window.URL.revokeObjectURL(url)
      addToast({ type: 'success', message: selectedCount > 0 ? `已导出 ${selectedCount} 个账号` : '已导出全部账号' })
    } catch (error) {
      addToast({ type: 'error', message: getApiErrorMessage(error, '导出失败') })
    } finally {
      setExporting(false)
    }
  }

  const handleImport = async (enableAll: boolean) => {
    if (!importFile) {
      addToast({ type: 'warning', message: '请先选择文件' })
      return
    }
    setImporting(true)
    try {
      const result = await importAccountsExcel(importFile, enableAll)
      if (result.success) {
        addToast({ type: 'success', message: result.message })
        if (result.data?.errors && result.data.errors.length > 0) {
          addToast({ type: 'warning', message: `部分数据导入异常：${result.data.errors.slice(0, 3).join('；')}` })
        }
        setShowImportModal(false)
        setImportFile(null)
        await loadAccounts()
      } else {
        addToast({ type: 'error', message: result.message || '导入失败' })
      }
    } catch (error) {
      addToast({ type: 'error', message: getApiErrorMessage(error, '导入失败') })
    } finally {
      setImporting(false)
    }
  }

  const handleDelete = async (id: string) => {
    setDeleting(true)
    try {
      await deleteAccount(id)
      addToast({ type: 'success', message: '删除成功' })
      setDeleteAccountConfirm({ open: false, id: null })
      loadAccounts()
    } catch {
      addToast({ type: 'error', message: '删除失败' })
    } finally {
      setDeleting(false)
    }
  }

  // ==================== 编辑账号 ====================
  const openEditModal = (account: AccountDetail) => {
    setEditingAccount(account)
    setActiveModal('edit')
  }

  // ==================== 默认回复管理 ====================
  const openDefaultReplyModal = (account: AccountWithKeywordCount) => {
    // 从最新的 accounts 列表中获取账号数据，确保使用最新值
    const latestAccount = accounts.find(a => a.id === account.id) || account
    setDefaultReplyAccount(latestAccount)
    setActiveModal('default-reply')
  }

  // ==================== AI回复开关 ====================
  const handleToggleAI = async (account: AccountWithKeywordCount) => {
    const newEnabled = !account.aiEnabled
    try {
      if (newEnabled) {
        const settings = await getAIReplySettings(account.id)
        const missingItems = getAIConfigMissingItems({
          provider_type: settings.provider_type,
          base_url: settings.base_url,
          api_key: settings.api_key,
          model_name: settings.model_name,
        })
        if (missingItems.length > 0) {
          addToast({ type: 'warning', message: getAIConfigIncompleteMessage(missingItems) })
          return
        }
      }
      const result = await updateAIReplySettings(account.id, { ai_enabled: newEnabled })
      if (!result.success) {
        addToast({ type: 'warning', message: result.message || 'AI配置未填写完整，无法开启AI回复' })
        return
      }
      setAccounts(prev => prev.map(a =>
        a.id === account.id ? { ...a, aiEnabled: newEnabled } : a,
      ))
      addToast({ type: 'success', message: `AI回复已${newEnabled ? '开启' : '关闭'}` })
      await loadAccounts()
    } catch (error) {
      addToast({ type: 'error', message: getApiErrorMessage(error, '操作失败') })
    }
  }

  // ==================== 定时补发货开关 ====================
  const handleToggleScheduledRedelivery = async (account: AccountWithKeywordCount) => {
    const newEnabled = !account.scheduled_redelivery
    try {
      await updateAccountScheduledRedelivery(account.id, newEnabled)
      setAccounts(prev => prev.map(a =>
        a.id === account.id ? { ...a, scheduled_redelivery: newEnabled } : a,
      ))
      addToast({ type: 'success', message: `定时补发货已${newEnabled ? '开启' : '关闭'}` })
    } catch {
      addToast({ type: 'error', message: '操作失败' })
    }
  }

  // ==================== 提醒收货开关 ====================
  const handleToggleRemindConfirm = async (account: AccountWithKeywordCount) => {
    const newEnabled = !account.remind_confirm
    try {
      await updateAccountRemindConfirm(account.id, newEnabled)
      setAccounts(prev => prev.map(a =>
        a.id === account.id ? { ...a, remind_confirm: newEnabled } : a,
      ))
      addToast({ type: 'success', message: `提醒收货已${newEnabled ? '开启' : '关闭'}` })
    } catch {
      addToast({ type: 'error', message: '操作失败' })
    }
  }

  // ==================== 定时补评价开关 ====================
  const handleToggleScheduledRate = async (account: AccountWithKeywordCount) => {
    const newEnabled = !account.scheduled_rate
    try {
      await updateAccountScheduledRate(account.id, newEnabled)
      setAccounts(prev => prev.map(a =>
        a.id === account.id ? { ...a, scheduled_rate: newEnabled } : a,
      ))
      addToast({ type: 'success', message: `定时补评价已${newEnabled ? '开启' : '关闭'}` })
    } catch {
      addToast({ type: 'error', message: '操作失败' })
    }
  }

  // ==================== 商品自动擦亮开关 ====================
  const handleToggleAutoPolish = async (account: AccountWithKeywordCount) => {
    const newEnabled = !account.auto_polish
    try {
      await updateAccountAutoPolish(account.id, newEnabled)
      setAccounts(prev => prev.map(a =>
        a.id === account.id ? { ...a, auto_polish: newEnabled } : a,
      ))
      addToast({ type: 'success', message: `商品自动擦亮已${newEnabled ? '开启' : '关闭'}` })
    } catch (error) {
      console.error('更新商品自动擦亮开关失败:', error)
      addToast({ type: 'error', message: '更新商品自动擦亮开关失败' })
    }
  }

  // ==================== 自动求小红花开关 ====================
  const handleToggleAutoRedFlower = async (account: AccountWithKeywordCount) => {
    const newEnabled = !account.auto_red_flower
    try {
      const result = await updateAccountAutoRedFlower(account.id, newEnabled)
      if (!result.success) {
        addToast({ type: 'error', message: result.message || '更新自动求小红花开关失败' })
        return
      }
      setAccounts(prev => prev.map(a =>
        a.id === account.id ? { ...a, auto_red_flower: newEnabled } : a,
      ))
      addToast({ type: 'success', message: `自动求小红花已${newEnabled ? '开启' : '关闭'}` })
    } catch (error) {
      addToast({ type: 'error', message: getApiErrorMessage(error, '更新自动求小红花开关失败') })
    }
  }

  // ==================== 已下单用户禁止AI回复开关 ====================
  const handleToggleAiReplyBlockOrderedUsers = async (account: AccountWithKeywordCount) => {
    const newEnabled = !account.ai_reply_block_ordered_users
    try {
      const result = await updateAccountAiReplyBlockOrderedUsers(account.id, newEnabled)
      if (!result.success) {
        addToast({ type: 'error', message: result.message || '更新已下单用户禁止AI回复开关失败' })
        return
      }
      setAccounts(prev => prev.map(a =>
        a.id === account.id ? { ...a, ai_reply_block_ordered_users: newEnabled } : a,
      ))
      addToast({ type: 'success', message: `已下单用户禁止AI回复已${newEnabled ? '开启' : '关闭'}` })
    } catch (error) {
      addToast({ type: 'error', message: getApiErrorMessage(error, '更新已下单用户禁止AI回复开关失败') })
    }
  }

  // ==================== AI设置管理 ====================
  // 设置加载/保存/测试/模型下拉逻辑已移入 AiSettingsModal
  const openAISettings = (account: AccountWithKeywordCount) => {
    setAiSettingsAccount(account)
  }

  // ==================== 代理设置管理 ====================
  const openProxySettings = (account: AccountWithKeywordCount) => {
    // 从最新的 accounts 列表中获取账号数据，确保使用最新值
    const latestAccount = accounts.find(a => a.id === account.id) || account
    setProxySettingsAccount(latestAccount)
    setActiveModal('proxy-settings')
  }

  // ==================== 消息等待时间设置 ====================
  const openMessageExpireTimeModal = (account: AccountWithKeywordCount) => {
    // 从最新的 accounts 列表中获取账号数据，确保使用最新值
    const latestAccount = accounts.find(a => a.id === account.id) || account
    setMessageExpireTimeAccount(latestAccount)
    setActiveModal('message-expire-time')
  }

  // ==================== 禁止发货设置 ====================
  const openDeliveryDisabledModal = (account: AccountWithKeywordCount) => {
    setDeliveryDisabledAccount(account)
    setActiveModal('delivery-disabled')
  }

  // ==================== 退款订单注销设置 ====================
  const openRefundCancelModal = (account: AccountWithKeywordCount) => {
    setRefundCancelAccount(account)
    setActiveModal('refund-cancel')
  }

  // ==================== 同意后发货设置 ====================
  const openAgreeDeliverModal = (account: AccountWithKeywordCount) => {
    setAgreeDeliverAccount(account)
    setActiveModal('agree-deliver')
  }


  // ==================== 自动回复延迟设置 ====================
  const openReplyDelayModal = (account: AccountWithKeywordCount) => {
    // 从最新的 accounts 列表中获取账号数据，确保使用最新值
    const latestAccount = accounts.find(a => a.id === account.id) || account
    setReplyDelayAccount(latestAccount)
    setActiveModal('reply-delay')
  }

  // ==================== 人脸验证 ====================
  const openFaceVerificationModal = (account: AccountWithKeywordCount) => {
    // 从最新的 accounts 列表中获取账号数据，确保使用最新值
    const latestAccount = accounts.find(a => a.id === account.id) || account
    setFaceVerificationAccount(latestAccount)
    setActiveModal('face-verification')
  }

  // ==================== 确认收货消息 ====================
  const openConfirmReceiptModal = (account: AccountWithKeywordCount) => {
    // 从最新的 accounts 列表中获取账号数据，确保使用最新值
    const latestAccount = accounts.find(a => a.id === account.id) || account
    setConfirmReceiptAccount(latestAccount)
    setActiveModal('confirm-receipt')
  }

  // ==================== 自动评价配置 ====================
  const openAutoRateModal = (account: AccountWithKeywordCount) => {
    // 从最新的 accounts 列表中获取账号数据，确保使用最新值
    const latestAccount = accounts.find(a => a.id === account.id) || account
    setAutoRateAccount(latestAccount)
    setActiveModal('auto-rate')
  }

  if (loading) {
    return <PageLoading />
  }

  const columns: DataTableColumn<AccountWithKeywordCount>[] = [
    {
      key: 'id',
      title: '账号ID',
      headerClassName: 'whitespace-nowrap min-w-[180px]',
      className: 'font-medium text-blue-600 dark:text-blue-400',
      render: (account) => (account.note ? `${account.id} (${account.note})` : account.id),
    },
    ...(isAdmin
      ? [{
          key: 'owner',
          title: '所属用户',
          headerClassName: 'whitespace-nowrap min-w-[120px]',
          className: 'text-sm text-slate-600 dark:text-slate-400 whitespace-nowrap',
          render: (account: AccountWithKeywordCount) => account.owner_username || '-',
        }]
      : []),
    {
      key: 'keywordCount',
      title: '关键词',
      headerClassName: 'whitespace-nowrap min-w-[80px]',
      render: (account) => (
        <span className="inline-flex items-center gap-1.5 text-sm">
          <MessageSquare className="w-3.5 h-3.5 text-blue-500" />
          <span className="font-medium">{account.keywordCount || 0}</span>
          <span className="text-slate-400">个</span>
        </span>
      ),
    },
    {
      key: 'filter_count',
      title: '过滤词',
      headerClassName: 'whitespace-nowrap min-w-[80px]',
      render: (account) => (
        <span className="inline-flex items-center gap-1.5 text-sm">
          <Filter className="w-3.5 h-3.5 text-orange-500" />
          <span className="font-medium">{account.filter_count || 0}</span>
          <span className="text-slate-400">个</span>
        </span>
      ),
    },
    {
      key: 'today_reply_count',
      title: '今日回复',
      headerClassName: 'whitespace-nowrap min-w-[80px]',
      render: (account) => (
        <span className="inline-flex items-center gap-1.5 text-sm">
          <MessageSquare className="w-3.5 h-3.5 text-emerald-500" />
          <span className="font-medium">{account.today_reply_count || 0}</span>
          <span className="text-slate-400">条</span>
        </span>
      ),
    },
    {
      key: 'enabled',
      title: '状态',
      headerClassName: 'whitespace-nowrap min-w-[120px]',
      render: (account) => (
        <div className="flex flex-col gap-0.5">
          <span className={`inline-flex items-center gap-1.5 ${account.enabled !== false ? 'text-green-600' : 'text-gray-400'}`}>
            <span className={`status-dot ${account.enabled !== false ? 'status-dot-success' : 'status-dot-danger'}`} />
            {account.enabled !== false ? '启用' : '禁用'}
          </span>
          {account.disable_reason && (
            <span
              className="text-[11px] text-red-500 dark:text-red-400 max-w-[140px] truncate"
              title={account.disable_reason}
            >
              {account.disable_reason}
            </span>
          )}
        </div>
      ),
    },
    {
      key: 'online',
      title: '在线状态',
      headerClassName: 'whitespace-nowrap min-w-[90px]',
      render: (account) => (
        <Tag color={account.online
            ? 'bg-green-100 text-green-700 dark:bg-green-900/30 dark:text-green-300'
            : 'bg-slate-100 text-slate-500 dark:bg-slate-700 dark:text-slate-400'}  className="gap-1.5">
          <span className={`status-dot ${account.online ? 'status-dot-success' : 'status-dot-danger'}`} />
          {account.online ? '在线' : '离线'}
        </Tag>
      ),
    },
    {
      key: 'account_type',
      title: '账号类型',
      headerClassName: 'whitespace-nowrap min-w-[80px]',
      render: (account) => (
        <Tag color={account.account_type === 'fish_shop'
              ? 'bg-blue-100 text-blue-700 dark:bg-blue-900/30 dark:text-blue-300'
              : account.account_type === 'personal'
                ? 'bg-slate-100 text-slate-600 dark:bg-slate-700 dark:text-slate-300'
                : 'bg-slate-100 text-slate-400 dark:bg-slate-700 dark:text-slate-500'}
          
          title={
            account.account_type_detected_at
              ? `检测时间：${account.account_type_detected_at.replace('T', ' ').slice(0, 19)}`
              : '尚未检测，可通过「更多 → 检测账号属性」手动检测'
          }
         className="gap-1.5">
          <BadgeCheck className="w-3.5 h-3.5" />
          {account.account_type === 'fish_shop' ? '鱼小铺' : account.account_type === 'personal' ? '普通账号' : '未检测'}
        </Tag>
      ),
    },
    {
      key: 'password',
      title: '配置密码',
      headerClassName: 'whitespace-nowrap min-w-[90px]',
      render: (account) => (
        <Tag color={(account.username && account.login_password)
            ? 'bg-green-100 text-green-700 dark:bg-green-900/30 dark:text-green-300'
            : 'bg-slate-100 text-slate-500 dark:bg-slate-700 dark:text-slate-400'}  className="gap-1.5">
          <Key className="w-3.5 h-3.5" />
          {(account.username && account.login_password) ? '已配置' : '未配置'}
        </Tag>
      ),
    },
    {
      key: 'switches',
      title: '功能开关',
      headerClassName: 'whitespace-nowrap min-w-[620px]',
      render: (account) => (
        <div className="flex items-center gap-1 [&>button]:shrink-0">
          <Button
            type="ghost"
            size="sm"
            onClick={() => handleToggleAI(account)}
            className={`!h-7 !gap-1 !rounded !border-0 !px-2 ${
              account.aiEnabled
                ? 'bg-purple-100 text-purple-700 hover:bg-purple-200 dark:bg-purple-900/30 dark:text-purple-300 dark:hover:bg-purple-900/50'
                : 'bg-slate-100 text-slate-400 hover:bg-slate-200 dark:bg-slate-700 dark:text-slate-500 dark:hover:bg-slate-600'
            }`}
            title={`AI回复：${account.aiEnabled ? '已开启（点击关闭）' : '已关闭（点击开启）'}`}
          >
            <Bot className="w-3.5 h-3.5" />
            <span>AI回复</span>
          </Button>
          <Button
            type="ghost"
            size="sm"
            onClick={() => handleToggleScheduledRedelivery(account)}
            className={`!h-7 !gap-1 !rounded !border-0 !px-2 ${
              account.scheduled_redelivery
                ? 'bg-teal-100 text-teal-700 hover:bg-teal-200 dark:bg-teal-900/30 dark:text-teal-300 dark:hover:bg-teal-900/50'
                : 'bg-slate-100 text-slate-400 hover:bg-slate-200 dark:bg-slate-700 dark:text-slate-500 dark:hover:bg-slate-600'
            }`}
            title={`定时补发货：${account.scheduled_redelivery ? '已开启（点击关闭）' : '已关闭（点击开启）'}`}
          >
            <Repeat className="w-3.5 h-3.5" />
            <span>补发货</span>
          </Button>
          <Button
            type="ghost"
            size="sm"
            onClick={() => handleToggleScheduledRate(account)}
            className={`!h-7 !gap-1 !rounded !border-0 !px-2 ${
              account.scheduled_rate
                ? 'bg-amber-100 text-amber-700 hover:bg-amber-200 dark:bg-amber-900/30 dark:text-amber-300 dark:hover:bg-amber-900/50'
                : 'bg-slate-100 text-slate-400 hover:bg-slate-200 dark:bg-slate-700 dark:text-slate-500 dark:hover:bg-slate-600'
            }`}
            title={`定时补评价：${account.scheduled_rate ? '已开启（点击关闭）' : '已关闭（点击开启）'}`}
          >
            <Star className="w-3.5 h-3.5" />
            <span>补评价</span>
          </Button>
          <Button
            type="ghost"
            size="sm"
            onClick={() => handleToggleRemindConfirm(account)}
            className={`!h-7 !gap-1 !rounded !border-0 !px-2 ${
              account.remind_confirm
                ? 'bg-orange-100 text-orange-700 hover:bg-orange-200 dark:bg-orange-900/30 dark:text-orange-300 dark:hover:bg-orange-900/50'
                : 'bg-slate-100 text-slate-400 hover:bg-slate-200 dark:bg-slate-700 dark:text-slate-500 dark:hover:bg-slate-600'
            }`}
            title={`提醒收货：${account.remind_confirm ? '已开启（每天21点提醒当日已发货订单买家确认收货，点击关闭）' : '已关闭（点击开启）'}`}
          >
            <BellRing className="w-3.5 h-3.5" />
            <span>提醒收货</span>
          </Button>
          <Button
            type="ghost"
            size="sm"
            onClick={() => handleToggleAutoPolish(account)}
            className={`!h-7 !gap-1 !rounded !border-0 !px-2 ${
              account.auto_polish
                ? 'bg-fuchsia-100 text-fuchsia-700 hover:bg-fuchsia-200 dark:bg-fuchsia-900/30 dark:text-fuchsia-300 dark:hover:bg-fuchsia-900/50'
                : 'bg-slate-100 text-slate-400 hover:bg-slate-200 dark:bg-slate-700 dark:text-slate-500 dark:hover:bg-slate-600'
            }`}
            title={`商品自动擦亮：${account.auto_polish ? '已开启（点击关闭）' : '已关闭（点击开启）'}`}
          >
            <RefreshCw className="w-3.5 h-3.5" />
            <span>擦亮</span>
          </Button>
          <Button
            type="ghost"
            size="sm"
            onClick={() => handleToggleAutoRedFlower(account)}
            className={`!h-7 !gap-1 !rounded !border-0 !px-2 ${
              account.auto_red_flower
                ? 'bg-pink-100 text-pink-700 hover:bg-pink-200 dark:bg-pink-900/30 dark:text-pink-300 dark:hover:bg-pink-900/50'
                : 'bg-slate-100 text-slate-400 hover:bg-slate-200 dark:bg-slate-700 dark:text-slate-500 dark:hover:bg-slate-600'
            }`}
            title={`自动求小红花：${account.auto_red_flower ? '已开启（点击关闭）' : '已关闭（点击开启）'}`}
          >
            <Flower2 className="w-3.5 h-3.5" />
            <span>求小红花</span>
          </Button>
          <Button
            type="ghost"
            size="sm"
            onClick={() => handleToggleAiReplyBlockOrderedUsers(account)}
            className={`!h-7 !gap-1 !rounded !border-0 !px-2 ${
              account.ai_reply_block_ordered_users
                ? 'bg-red-100 text-red-700 hover:bg-red-200 dark:bg-red-900/30 dark:text-red-300 dark:hover:bg-red-900/50'
                : 'bg-slate-100 text-slate-400 hover:bg-slate-200 dark:bg-slate-700 dark:text-slate-500 dark:hover:bg-slate-600'
            }`}
            title={`已下单用户禁止AI回复：${account.ai_reply_block_ordered_users ? '已开启（点击关闭）买家存在有效进行中订单（待发货/已发货/退款中）时禁用AI回复；交易成功、待付款、关闭或退款后恢复' : '已关闭（点击开启）'}`}
          >
            <Ban className="w-3.5 h-3.5" />
            <span>已购禁AI</span>
          </Button>
        </div>
      ),
    },
    {
      key: 'pause_duration',
      title: '暂停时间',
      headerClassName: 'whitespace-nowrap min-w-[90px]',
      render: (account) => (
        <span className="text-slate-600 dark:text-slate-300 text-sm">
          <Clock className="w-3.5 h-3.5 inline mr-1" />
          {account.pause_duration || 0} 分钟
        </span>
      ),
    },
    {
      key: 'actions',
      title: '操作',
      fixed: 'right',
      headerClassName: 'whitespace-nowrap min-w-[160px]',
      render: (account) => (
        <div className="flex items-center gap-1">
          <Button
            type="ghost"
            size="sm"
            onClick={() => handleToggleEnabled(account)}
            className="!gap-1 !px-2 !py-1 !border-0 hover:bg-slate-100 dark:hover:bg-slate-700"
            title={account.enabled !== false ? '禁用' : '启用'}
          >
            {account.enabled !== false ? (
              <><PowerOff className="w-3.5 h-3.5 text-amber-500" /><span className="text-amber-600 dark:text-amber-400">禁用</span></>
            ) : (
              <><Power className="w-3.5 h-3.5 text-green-500" /><span className="text-green-600 dark:text-green-400">启用</span></>
            )}
          </Button>
          <Button
            type="ghost"
            size="sm"
            onClick={() => openEditModal(account)}
            className="!gap-1 !px-2 !py-1 !border-0 hover:bg-slate-100 dark:hover:bg-slate-700"
            title="编辑"
          >
            <Edit2 className="w-3.5 h-3.5 text-blue-500" />
            <span className="text-blue-600 dark:text-blue-400">编辑</span>
          </Button>
          <Button
            type="ghost"
            size="sm"
            onClick={() => setDeleteAccountConfirm({ open: true, id: account.id })}
            className="inline-flex items-center gap-1 px-2 py-1 text-xs rounded hover:bg-red-50 dark:hover:bg-red-900/30 transition-colors"
            title="删除"
          >
            <Trash2 className="w-3.5 h-3.5 text-red-500" />
            <span className="text-red-600 dark:text-red-400">删除</span>
          </Button>
          <Dropdown
            placement="bottomRight"
            trigger={
              <span
                className="inline-flex items-center gap-1 whitespace-nowrap px-2 py-1 text-xs rounded hover:bg-slate-100 dark:hover:bg-slate-700 transition-colors"
                title="更多操作"
              >
                <MoreHorizontal className="w-4 h-4 text-slate-500" />
                <span className="text-slate-600 dark:text-slate-400">更多</span>
              </span>
            }
            items={[
              {
                key: 'ai',
                icon: <Bot className="w-3.5 h-3.5 text-purple-500" />,
                label: 'AI设置',
                onClick: () => openAISettings(account),
              },
              {
                key: 'detect',
                icon: <BadgeCheck className="w-3.5 h-3.5 text-blue-500" />,
                label: '检测账号属性',
                loading: detectingAccountId === account.id,
                disabled: detectingAccountId !== null,
                onClick: () => handleDetectAccountType(account),
              },
              {
                key: 'default-reply',
                icon: <MessageSquare className="w-3.5 h-3.5 text-green-500" />,
                label: '默认回复',
                onClick: () => openDefaultReplyModal(account),
              },
              {
                key: 'proxy',
                icon: <Globe className="w-3.5 h-3.5 text-cyan-500" />,
                label: '代理设置',
                onClick: () => openProxySettings(account),
              },
              {
                key: 'message-expire',
                icon: <Timer className="w-3.5 h-3.5 text-orange-500" />,
                label: '消息等待',
                onClick: () => openMessageExpireTimeModal(account),
              },
              {
                key: 'reply-delay',
                icon: <Clock className="w-3.5 h-3.5 text-amber-500" />,
                label: '延迟回复',
                onClick: () => openReplyDelayModal(account),
              },
              {
                key: 'face-verify',
                icon: <ScanFace className="w-3.5 h-3.5 text-pink-500" />,
                label: '人脸验证',
                onClick: () => openFaceVerificationModal(account),
              },
              {
                key: 'confirm-receipt',
                icon: <PackageCheck className="w-3.5 h-3.5 text-emerald-500" />,
                label: '确认收货消息',
                onClick: () => openConfirmReceiptModal(account),
              },
              {
                key: 'auto-rate',
                icon: <Star className="w-3.5 h-3.5 text-yellow-500" />,
                label: '自动评价',
                onClick: () => openAutoRateModal(account),
              },
              {
                key: 'delivery-disabled',
                icon: <Ban className={`w-3.5 h-3.5 ${account.delivery_disabled ? 'text-red-500' : 'text-slate-400'}`} />,
                label: '禁止发货设置',
                onClick: () => openDeliveryDisabledModal(account),
              },
              {
                key: 'refund-cancel',
                icon: <Repeat className="w-3.5 h-3.5 text-orange-500" />,
                label: '退款订单注销',
                onClick: () => openRefundCancelModal(account),
              },
              {
                key: 'agree-deliver',
                icon: <Truck className={`w-3.5 h-3.5 ${account.agree_deliver_enabled ? 'text-blue-500' : 'text-slate-400'}`} />,
                label: '同意后发货',
                onClick: () => openAgreeDeliverModal(account),
              },
            ]}
          />
        </div>
      ),
    },
  ]

  return (
    <div className="flex h-full min-h-0 flex-col gap-4 overflow-hidden">
      {/* 顶部红字提示：滑块验证无法通过或账号持续离线时，引导用户填写个人 Token 远程配置 */}
      <div className="flex-shrink-0 rounded-lg border border-red-200 bg-red-50 px-4 py-3 dark:border-red-500/30 dark:bg-red-500/10">
        <p className="text-sm font-medium text-red-600 dark:text-red-400">
          如遇滑块验证无法通过或者账号管理在线状态一直离线的场景，可到「个人设置 → 远程URL配置 → Token获取方式」填写远程URL和秘钥，测试通过后保存。
        </p>
      </div>

      {/* Header */}
      <div className="page-header flex-between flex-shrink-0">
        <div>
          <h1 className="page-title">账号管理</h1>
          <p className="page-description">管理闲鱼账号Cookie信息</p>
        </div>
        <Button type="default" onClick={() => loadAccounts()}>
          <RefreshCw className="w-4 h-4" />
          刷新
        </Button>
      </div>

      {/* Add Account Card */}
      <div className="vben-card flex-shrink-0">
        <div className="vben-card-header">
          <h2 className="vben-card-title ">
            <Plus className="w-4 h-4" />
            添加新账号
            <span className="ml-2 text-xs font-normal text-slate-500 dark:text-slate-400">
              获取Cookie工具地址：
              <a
                href="https://github.com/zhinianboke/packet-capture-tool"
                target="_blank"
                rel="noopener noreferrer"
                className="text-blue-600 dark:text-blue-400 hover:underline break-all"
              >
                https://github.com/zhinianboke/packet-capture-tool
              </a>
            </span>
          </h2>
        </div>
        <div className="vben-card-body">
          <div className="grid grid-cols-1 md:grid-cols-4 gap-3">
            {/* 扫码登录 */}
            <Button type="ghost"
              onClick={startQRCodeLogin}
              className="justify-start flex items-center gap-3 p-4 rounded-md border border-blue-200 dark:border-blue-800 
                         bg-blue-50 dark:bg-blue-900/30 hover:bg-blue-100 dark:hover:bg-blue-900/50 transition-colors text-left"
            >
              <div className="w-10 h-10 rounded-lg bg-blue-600 flex items-center justify-center flex-shrink-0">
                <QrCode className="w-4 h-4 text-white" />
              </div>
              <div>
                <p className="font-medium text-slate-900 dark:text-slate-100 text-sm">扫码登录</p>
                <p className="text-xs text-slate-500 dark:text-slate-400">推荐方式</p>
              </div>
            </Button>

            {!isExeMode && (
              <Button type="ghost"
                onClick={async () => {
                  const passed = await checkAdminPassword()
                  if (!passed) return
                  navigate('/accounts/shared-scan')
                }}
                className="justify-start flex items-center gap-3 p-4 rounded-md border border-emerald-200 dark:border-emerald-800 
                           bg-emerald-50 dark:bg-emerald-900/30 hover:bg-emerald-100 dark:hover:bg-emerald-900/50 transition-colors text-left"
              >
                <div className="w-10 h-10 rounded-lg bg-emerald-600 flex items-center justify-center flex-shrink-0">
                  <Globe className="w-4 h-4 text-white" />
                </div>
                <div>
                  <p className="font-medium text-slate-900 dark:text-slate-100 text-sm">兼职登录</p>
                  <p className="text-xs text-slate-500 dark:text-slate-400">在当前界面打开兼职登录页面</p>
                </div>
              </Button>
            )}

            {/* 账号密码登录 */}
            <Button type="ghost"
              onClick={async () => {
                const passed = await checkAdminPassword()
                if (!passed) return
                setActiveModal('password')
              }}
              className="justify-start flex items-center gap-3 p-4 rounded-md border border-slate-200 dark:border-slate-700 
                         hover:border-blue-300 dark:hover:border-blue-700 hover:bg-blue-50 dark:hover:bg-blue-900/30 transition-colors text-left"
            >
              <div className="w-10 h-10 rounded-lg bg-slate-100 dark:bg-slate-700 flex items-center justify-center flex-shrink-0">
                <Key className="w-4 h-4 text-slate-600 dark:text-slate-300" />
              </div>
              <div>
                <p className="font-medium text-slate-900 dark:text-slate-100 text-sm">账号密码</p>
                <p className="text-xs text-slate-500 dark:text-slate-400">使用账号和密码</p>
              </div>
            </Button>

            {/* 手动输入 */}
            <Button type="ghost"
              onClick={async () => {
                const passed = await checkAdminPassword()
                if (!passed) return
                setActiveModal('manual')
              }}
              className="justify-start flex items-center gap-3 p-4 rounded-md border border-slate-200 dark:border-slate-700 
                         hover:border-blue-300 dark:hover:border-blue-700 hover:bg-blue-50 dark:hover:bg-blue-900/30 transition-colors text-left"
            >
              <div className="w-10 h-10 rounded-lg bg-slate-100 dark:bg-slate-700 flex items-center justify-center flex-shrink-0">
                <Edit2 className="w-4 h-4 text-slate-600 dark:text-slate-300" />
              </div>
              <div>
                <p className="font-medium text-slate-900 dark:text-slate-100 text-sm">手动输入</p>
                <p className="text-xs text-slate-500 dark:text-slate-400">手动输入Cookie</p>
              </div>
            </Button>
          </div>
        </div>
      </div>

      {/* Accounts List */}
      <div className="vben-card flex min-h-0 flex-1 flex-col">
        <div className="vben-card-header flex-shrink-0">
          <div className="flex items-center gap-2">
            <h2 className="vben-card-title">账号列表</h2>
            <Tag color="blue" >{pagination.total} 个账号</Tag>
          </div>
          <div className="flex items-center gap-2 flex-wrap justify-end">
            {selectedCount > 0 && (
              <span className="text-sm text-slate-500 dark:text-slate-400">已选择 {selectedCount} 个账号</span>
            )}
            <Button type="default" size="sm" className="disabled:opacity-50 disabled:cursor-not-allowed"
              onClick={() => handleBatchToggleEnabled(true)}
              disabled={selectedCount === 0 || batchOperating}
            >
              {batchAction === 'enable' ? <Loader2 className="w-4 h-4 animate-spin" /> : <Power className="w-4 h-4" />}
              批量启动
            </Button>
            <Button type="default" size="sm" className="text-amber-600 disabled:opacity-50 disabled:cursor-not-allowed"
              onClick={() => handleBatchToggleEnabled(false)}
              disabled={selectedCount === 0 || batchOperating}
            >
              {batchAction === 'disable' ? <Loader2 className="w-4 h-4 animate-spin" /> : <PowerOff className="w-4 h-4" />}
              批量禁用
            </Button>
            <Button type="default" size="sm" className="text-sky-600 disabled:opacity-50 disabled:cursor-not-allowed"
              onClick={handleBatchCloseNotice}
              disabled={selectedCount === 0 || batchOperating}
            >
              {batchAction === 'close-notice' ? <Loader2 className="w-4 h-4 animate-spin" /> : <MessageSquare className="w-4 h-4" />}
              关闭通知
            </Button>
            <Button type="default" size="sm" className="text-orange-600 disabled:opacity-50 disabled:cursor-not-allowed"
              onClick={handleBatchClearTokenCache}
              disabled={selectedCount === 0 || batchOperating}
            >
              {batchAction === 'clear-token' ? <Loader2 className="w-4 h-4 animate-spin" /> : <Key className="w-4 h-4" />}
              清除Token缓存
            </Button>
            <Button type="default" size="sm" className="text-green-600 disabled:opacity-50 disabled:cursor-not-allowed"
              onClick={handleBatchRenewLogin}
              disabled={selectedCount === 0 || batchOperating}
            >
              {batchAction === 'renew-login' ? <Loader2 className="w-4 h-4 animate-spin" /> : <RefreshCw className="w-4 h-4" />}
              账号续期
            </Button>
            <Button type="default" size="sm" className="text-rose-600 disabled:opacity-50 disabled:cursor-not-allowed"
              onClick={handleBatchRate}
              disabled={selectedCount === 0 || batchOperating}
            >
              {batchAction === 'batch-rate' ? <Loader2 className="w-4 h-4 animate-spin" /> : <Star className="w-4 h-4" />}
              订单补评价
            </Button>
            <Button type="default" size="sm" className="text-blue-600 disabled:opacity-50 disabled:cursor-not-allowed"
              onClick={handleBatchDetectType}
              disabled={selectedCount === 0 || batchOperating}
            >
              {batchAction === 'detect-type' ? <Loader2 className="w-4 h-4 animate-spin" /> : <BadgeCheck className="w-4 h-4" />}
              检测属性
            </Button>
            <Button type="default" size="sm" className="text-purple-600 disabled:opacity-50 disabled:cursor-not-allowed"
              onClick={handleExport}
              disabled={exporting}
            >
              {exporting ? <Loader2 className="w-4 h-4 animate-spin" /> : <Download className="w-4 h-4" />}
              导出
            </Button>
            <Button type="default" size="sm" className="text-teal-600"
              onClick={() => setShowImportModal(true)}
            >
              <Upload className="w-4 h-4" />
              导入
            </Button>
            <Button
              type="default"
              size="sm"
              onClick={() => setShowFilters(!showFilters)}
              className={`flex items-center gap-1 ${hasActiveFilters ? 'text-blue-600 border-blue-300' : ''}`}
            >
              <Filter className="w-4 h-4" />
              筛选
              {hasActiveFilters && <Tag color="blue" className="ml-1">已启用</Tag>}
            </Button>
            {hasActiveFilters && (
              <Button type="default" size="sm" className="text-red-500" onClick={handleResetFilters}>
                重置
              </Button>
            )}
          </div>
        </div>
        
        {/* 筛选区域 */}
        {showFilters && (
          <div className="flex-shrink-0 px-4 py-3 border-b border-gray-200 dark:border-gray-700 bg-gray-50 dark:bg-gray-800/50">
            <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-6 gap-3">
              {/* 状态筛选 */}
              <div className="flex flex-col gap-1">
                <label className="text-xs text-gray-500 dark:text-gray-400">状态</label>
                <Select
                  value={filters.status || ''}
                  onChange={(value) => handleFilterChange('status', value || null)}
                  options={[
                    { value: 'active', label: '启用' },
                    { value: 'inactive', label: '禁用' },
                  ]}
                  placeholder="全部"
                />
              </div>
              
              {/* AI回复筛选 */}
              <div className="flex flex-col gap-1">
                <label className="text-xs text-gray-500 dark:text-gray-400">AI回复</label>
                <Select
                  value={filters.ai_reply === null ? '' : String(filters.ai_reply)}
                  onChange={(value) => handleFilterChange('ai_reply', value === '' ? null : value === 'true')}
                  options={[
                    { value: 'true', label: '开启' },
                    { value: 'false', label: '关闭' },
                  ]}
                  placeholder="全部"
                />
              </div>
              
              {/* 定时补发货筛选 */}
              <div className="flex flex-col gap-1">
                <label className="text-xs text-gray-500 dark:text-gray-400">定时补发货</label>
                <Select
                  value={filters.scheduled_redelivery === null ? '' : String(filters.scheduled_redelivery)}
                  onChange={(value) => handleFilterChange('scheduled_redelivery', value === '' ? null : value === 'true')}
                  options={[
                    { value: 'true', label: '开启' },
                    { value: 'false', label: '关闭' },
                  ]}
                  placeholder="全部"
                />
              </div>
              
              {/* 定时补评价筛选 */}
              <div className="flex flex-col gap-1">
                <label className="text-xs text-gray-500 dark:text-gray-400">定时补评价</label>
                <Select
                  value={filters.scheduled_rate === null ? '' : String(filters.scheduled_rate)}
                  onChange={(value) => handleFilterChange('scheduled_rate', value === '' ? null : value === 'true')}
                  options={[
                    { value: 'true', label: '开启' },
                    { value: 'false', label: '关闭' },
                  ]}
                  placeholder="全部"
                />
              </div>
              
              {/* 商品擦亮筛选 */}
              <div className="flex flex-col gap-1">
                <label className="text-xs text-gray-500 dark:text-gray-400">商品擦亮</label>
                <Select
                  value={filters.auto_polish === null ? '' : String(filters.auto_polish)}
                  onChange={(value) => handleFilterChange('auto_polish', value === '' ? null : value === 'true')}
                  options={[
                    { value: 'true', label: '开启' },
                    { value: 'false', label: '关闭' },
                  ]}
                  placeholder="全部"
                />
              </div>
              
              {/* 配置密码筛选 */}
              <div className="flex flex-col gap-1">
                <label className="text-xs text-gray-500 dark:text-gray-400">配置密码</label>
                <Select
                  value={filters.has_password === null ? '' : String(filters.has_password)}
                  onChange={(value) => handleFilterChange('has_password', value === '' ? null : value === 'true')}
                  options={[
                    { value: 'true', label: '已配置' },
                    { value: 'false', label: '未配置' },
                  ]}
                  placeholder="全部"
                />
              </div>

              {/* 在线状态筛选（口径同仪表盘“在线账号”） */}
              <div className="flex flex-col gap-1">
                <label className="text-xs text-gray-500 dark:text-gray-400">在线状态</label>
                <Select
                  value={filters.online === null ? '' : String(filters.online)}
                  onChange={(value) => handleFilterChange('online', value === '' ? null : value === 'true')}
                  options={[
                    { value: 'true', label: '在线' },
                    { value: 'false', label: '离线' },
                  ]}
                  placeholder="全部"
                />
              </div>

              {/* 账号ID筛选（模糊搜索，回车/失焦/查询按钮均会提交） */}
              <div className="flex flex-col gap-1 col-span-2">
                <label className="text-xs text-gray-500 dark:text-gray-400">账号ID</label>
                <Input
                  type="text"
                  value={accountIdInput}
                  maxLength={255}
                  onChange={(e) => setAccountIdInput(e.target.value)}
                  onBlur={handleAccountIdSubmit}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault()
                      handleAccountIdSubmit()
                    }
                  }}
                  placeholder="输入账号ID关键字模糊搜索"
                  className="px-2 dark:border-gray-600 dark:bg-gray-800"
                />
              </div>

              {/* 所属用户筛选（模糊搜索，仅管理员可见；回车/失焦/查询按钮均会提交） */}
              <PermissionGate adminOnly>
              <div className="flex flex-col gap-1 col-span-2">
                <label className="text-xs text-gray-500 dark:text-gray-400">所属用户</label>
                <Input
                  type="text"
                  value={ownerUsernameInput}
                  maxLength={255}
                  onChange={(e) => setOwnerUsernameInput(e.target.value)}
                  onBlur={handleOwnerUsernameSubmit}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault()
                      handleOwnerUsernameSubmit()
                    }
                  }}
                  placeholder="输入用户名关键字模糊搜索"
                  className="px-2 dark:border-gray-600 dark:bg-gray-800"
                />
              </div>
              </PermissionGate>

              {/* 禁用原因筛选（模糊搜索，回车/失焦/查询按钮均会提交） */}
              <div className="flex flex-col gap-1 col-span-2">
                <label className="text-xs text-gray-500 dark:text-gray-400">禁用原因</label>
                <Input
                  type="text"
                  value={disableReasonInput}
                  maxLength={255}
                  onChange={(e) => setDisableReasonInput(e.target.value)}
                  onBlur={handleDisableReasonSubmit}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault()
                      handleDisableReasonSubmit()
                    }
                  }}
                  placeholder="输入关键字模糊搜索"
                  className="px-2 dark:border-gray-600 dark:bg-gray-800"
                />
              </div>
            </div>

            {/* 筛选操作按钮：统一查询 / 重置 */}
            <div className="mt-3 flex items-center justify-end gap-2">
              <Button type="default" size="sm" className="disabled:opacity-50 disabled:cursor-not-allowed"
                onClick={handleResetFilters}
                disabled={!hasActiveFilters && !accountIdInput && !disableReasonInput && !ownerUsernameInput}
              >
                重置
              </Button>
              <Button type="primary" size="sm" className="flex items-center gap-1"
                onClick={handleSearch}
              >
                <Filter className="w-4 h-4" />
                查询
              </Button>
            </div>
          </div>
        )}
        <DataTable
          columns={columns}
          dataSource={accounts}
          rowKey="id"
          loading={accountsLoading}
          empty={{ text: '暂无账号，请添加新账号' }}
          rowSelection={{
            selectedKeys: selectedAccountIds,
            onChange: (keys) => setSelectedAccountIds(keys as string[]),
          }}
        />

        {/* 分页控件 */}
        {pagination.total > 0 && (
          <Pager
            page={pagination.page}
            pageSize={pagination.pageSize}
            total={pagination.total}
            loading={accountsLoading}
            onPageChange={handlePageChange}
            onPageSizeChange={handlePageSizeChange}
          />
        )}
      </div>

      {/* 扫码登录弹窗 */}
      {activeModal === 'qrcode' && (
        <QrLoginModal onClose={closeModal} onCreated={loadAccounts} />
      )}

      {/* 密码登录弹窗 */}
      {activeModal === 'password' && (
        <PasswordLoginModal onClose={closeModal} onCreated={loadAccounts} />
      )}

      {/* 手动输入弹窗 */}
      {activeModal === 'manual' && (
        <ManualAddModal onClose={closeModal} onCreated={loadAccounts} />
      )}

      {/* 编辑账号弹窗 */}
      {activeModal === 'edit' && editingAccount && (
        <EditAccountModal
          key={editingAccount.id}
          account={editingAccount}
          onClose={closeModal}
          onSaved={loadAccounts}
        />
      )}

      {/* 默认回复管理弹窗 */}
      {defaultReplyAccount && (
        <DefaultReplyModal
          key={defaultReplyAccount.id}
          accountId={defaultReplyAccount.id}
          accountDisplayId={defaultReplyAccount.id}
          onClose={() => {
            setDefaultReplyAccount(null)
            closeModal()
          }}
          onSaved={loadAccounts}
        />
      )}

      {/* AI设置弹窗 */}
      {aiSettingsAccount && (
        <AiSettingsModal
          key={aiSettingsAccount.id}
          account={aiSettingsAccount}
          onClose={() => {
            setAiSettingsAccount(null)
            closeModal()
          }}
          onSaved={loadAccounts}
        />
      )}

      {/* 代理设置弹窗 */}
      {proxySettingsAccount && (
        <ProxySettingsModal
          key={proxySettingsAccount.id}
          accountId={proxySettingsAccount.id}
          accountDisplayId={proxySettingsAccount.id}
          onClose={() => {
            setProxySettingsAccount(null)
            closeModal()
          }}
          onSaved={loadAccounts}
        />
      )}

      {/* 消息等待时间设置弹窗 */}
      {messageExpireTimeAccount && (
        <MessageExpireTimeModal
          key={messageExpireTimeAccount.id}
          accountId={messageExpireTimeAccount.id}
          accountDisplayId={messageExpireTimeAccount.id}
          initialValue={messageExpireTimeAccount.message_expire_time ?? 3600}
          onClose={() => {
            setMessageExpireTimeAccount(null)
            closeModal()
          }}
          onSaved={loadAccounts}
        />
      )}

      {/* 自动回复延迟设置弹窗 */}
      {replyDelayAccount && (
        <ReplyDelayModal
          key={replyDelayAccount.id}
          accountId={replyDelayAccount.id}
          accountDisplayId={replyDelayAccount.id}
          initialReplyDelay={replyDelayAccount.reply_delay_seconds || 0}
          initialSegmentInterval={(replyDelayAccount.reply_segment_interval_ms ?? 500) / 1000}
          onClose={() => {
            setReplyDelayAccount(null)
            closeModal()
          }}
          onSaved={loadAccounts}
        />
      )}

      {/* 禁止发货规则设置弹窗 */}
      {activeModal === 'delivery-disabled' && deliveryDisabledAccount && (
        <DeliveryBlockRulesModal
          accountId={deliveryDisabledAccount.id}
          accountDisplayId={deliveryDisabledAccount.id}
          onClose={closeModal}
        />
      )}

      {/* 退款订单注销设置弹窗 */}
      {activeModal === 'refund-cancel' && refundCancelAccount && (
        <RefundCancelModal
          accountId={refundCancelAccount.id}
          accountDisplayId={refundCancelAccount.id}
          onClose={closeModal}
        />
      )}

      {/* 同意后发货设置弹窗 */}
      {activeModal === 'agree-deliver' && agreeDeliverAccount && (
        <AgreeDeliverModal
          accountId={agreeDeliverAccount.id}
          accountDisplayId={agreeDeliverAccount.id}
          onClose={closeModal}
        />
      )}

      {/* 人脸验证弹窗 */}
      {faceVerificationAccount && (
        <FaceVerificationModal
          key={faceVerificationAccount.id}
          accountId={faceVerificationAccount.id}
          accountDisplayId={faceVerificationAccount.id}
          onClose={() => {
            setFaceVerificationAccount(null)
            closeModal()
          }}
        />
      )}

      {/* 确认收货消息弹窗 */}
      {confirmReceiptAccount && (
        <ConfirmReceiptModal
          key={confirmReceiptAccount.id}
          accountId={confirmReceiptAccount.id}
          accountDisplayId={confirmReceiptAccount.id}
          onClose={() => {
            setConfirmReceiptAccount(null)
            closeModal()
          }}
          onSaved={loadAccounts}
        />
      )}

      {/* 自动评价配置弹窗 */}
      {autoRateAccount && (
        <AutoRateModal
          key={autoRateAccount.id}
          accountId={autoRateAccount.id}
          accountDisplayId={autoRateAccount.id}
          onClose={() => {
            setAutoRateAccount(null)
            closeModal()
          }}
          onSaved={loadAccounts}
        />
      )}

      {/* 删除账号确认弹窗 */}
      <ConfirmModal
        isOpen={deleteAccountConfirm.open}
        title="删除确认"
        message="确定要删除这个账号吗？删除后无法恢复。"
        confirmText="删除"
        cancelText="取消"
        type="danger"
        loading={deleting}
        onConfirm={() => deleteAccountConfirm.id && handleDelete(deleteAccountConfirm.id)}
        onCancel={() => setDeleteAccountConfirm({ open: false, id: null })}
      />

      {/* 导入弹窗 */}
      {showImportModal && (
        <Modal
          open
          title="导入账号数据"
          onCancel={() => !importing && setShowImportModal(false)}
          className="max-w-md"
          footer={
            <>
              <Button
                type="default"
                className="flex-1"
                onClick={() => handleImport(false)}
                disabled={!importFile || importing}
              >
                {importing ? <Loader2 className="w-4 h-4 animate-spin" /> : null}
                保存
              </Button>
              <Button
                type="primary"
                className="flex-1"
                onClick={() => handleImport(true)}
                disabled={!importFile || importing}
              >
                {importing ? <Loader2 className="w-4 h-4 animate-spin" /> : null}
                保存并全部启用
              </Button>
            </>
          }
        >
          {/* 拖拽/选择文件区域 */}
          <div
            className={`border-2 border-dashed rounded-lg p-8 text-center cursor-pointer transition-colors ${
              importFile
                ? 'border-green-300 bg-green-50 dark:border-green-700 dark:bg-green-900/20'
                : 'border-slate-300 dark:border-slate-600 hover:border-blue-400 dark:hover:border-blue-500'
            }`}
            onDragOver={(e) => { e.preventDefault(); e.stopPropagation() }}
            onDrop={(e) => {
              e.preventDefault()
              e.stopPropagation()
              const file = e.dataTransfer.files[0]
              if (file && file.name.endsWith('.xlsx')) {
                setImportFile(file)
              } else {
                addToast({ type: 'warning', message: '请选择 .xlsx 格式的文件' })
              }
            }}
            onClick={() => {
              const input = document.createElement('input')
              input.type = 'file'
              input.accept = '.xlsx'
              input.onchange = (e) => {
                const file = (e.target as HTMLInputElement).files?.[0]
                if (file) setImportFile(file)
              }
              input.click()
            }}
          >
            {importFile ? (
              <div className="space-y-2">
                <CheckCircle className="w-10 h-10 text-green-500 mx-auto" />
                <p className="text-sm font-medium text-slate-700 dark:text-slate-300">{importFile.name}</p>
                <p className="text-xs text-slate-500">{(importFile.size / 1024).toFixed(1)} KB</p>
              </div>
            ) : (
              <div className="space-y-2">
                <Upload className="w-10 h-10 text-slate-400 mx-auto" />
                <p className="text-sm text-slate-600 dark:text-slate-400">拖拽文件到此处，或点击选择文件</p>
                <FieldHint>支持 .xlsx 格式</FieldHint>
              </div>
            )}
          </div>

          <p className="mt-3 text-center text-xs text-slate-400 dark:text-slate-500">
            「保存」按Excel中状态导入 · 「保存并全部启用」强制启用所有账号
          </p>
        </Modal>
      )}
    </div>
  )
}
