import { useEffect, useState } from 'react'
import { Tag } from '@/components/common/display/Tag'
import { Input } from '@/components/common/form/Input'
import { Button } from '@/components/common/form/Button'
import { Users as UsersIcon, RefreshCw, Plus, Loader2, Pencil, Power, PowerOff, Wallet, Search, X } from 'lucide-react'
import { getUsers, deleteUser, updateUser } from '@/api/system/admin'
import { useUIStore } from '@/store/uiStore'
import { useAuthStore } from '@/store/authStore'
import { PageLoading } from '@/components/common/feedback/Loading'
import { DataTable, type DataTableColumn } from '@/components/common/display/DataTable'
import { USER_STATUS_META } from '@/constants/enums'
import { ConfirmModal } from '@/components/common/feedback/ConfirmModal'
import { UserFormModal } from './UserFormModal'
import { UserRechargeModal } from './UserRechargeModal'
import { getApiErrorMessage } from '@/utils/request'
import type { User } from '@/types'

// 格式化到期日展示（后端为北京时间 naive 字符串，无需做时区转换）
const formatExpireAt = (value?: string | null): string => {
  if (!value) return '永不过期'
  // 形如 '2026-06-25T14:30:00' -> '2026-06-25 14:30:00'
  return value.replace('T', ' ').slice(0, 19)
}

// 判断是否已到期（到期日存在且早于当前时间）
const isExpired = (value?: string | null): boolean => {
  if (!value) return false
  const time = new Date(value).getTime()
  return Number.isFinite(time) && time < Date.now()
}

export function Users() {
  const addToast = useUIStore((s) => s.addToast)
  const isAuthenticated = useAuthStore((s) => s.isAuthenticated)
  const token = useAuthStore((s) => s.token)
  const _hasHydrated = useAuthStore((s) => s._hasHydrated)
  const currentUser = useAuthStore((s) => s.user)
  const updateAuthUser = useAuthStore((s) => s.updateUser)
  const [loading, setLoading] = useState(true)
  const [users, setUsers] = useState<User[]>([])

  const [currentPage, setCurrentPage] = useState(1)
  const [pageSize, setPageSize] = useState(20)
  const [total, setTotal] = useState(0)

  // 用户名搜索：输入框值与已应用的查询值分离，避免输入过程中频繁请求
  const [searchUsername, setSearchUsername] = useState('')
  const [appliedUsername, setAppliedUsername] = useState('')

  const [statusConfirm, setStatusConfirm] = useState<{ open: boolean; user: User | null; action: 'enable' | 'disable' }>({ open: false, user: null, action: 'disable' })
  const [statusSubmitting, setStatusSubmitting] = useState(false)
  const [showFormModal, setShowFormModal] = useState(false)
  const [editingUser, setEditingUser] = useState<User | null>(null)
  const [rechargingUser, setRechargingUser] = useState<User | null>(null)

  const loadUsers = async () => {
    if (!_hasHydrated || !isAuthenticated || !token) return
    try {
      setLoading(true)
      const result = await getUsers({ page: currentPage, pageSize, username: appliedUsername })
      if (!result.success) {
        setUsers([])
        setTotal(0)
        addToast({ type: 'error', message: result.message || '加载用户列表失败' })
        return
      }
      setUsers(result.data || [])
      setTotal(result.total || 0)
    } catch (error) {
      addToast({ type: 'error', message: getApiErrorMessage(error, '加载用户列表失败') })
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    if (!_hasHydrated || !isAuthenticated || !token) return
    loadUsers()
  }, [_hasHydrated, isAuthenticated, token, currentPage, pageSize, appliedUsername])

  // 执行用户名搜索：应用输入值并回到第一页
  const handleSearch = () => {
    const keyword = searchUsername.trim()
    setAppliedUsername(keyword)
    setCurrentPage(1)
  }

  // 重置用户名搜索条件
  const handleResetSearch = () => {
    setSearchUsername('')
    setAppliedUsername('')
    setCurrentPage(1)
  }

  const handleOpenCreate = () => {
    setEditingUser(null)
    setShowFormModal(true)
  }

  const handleOpenEdit = (user: User) => {
    setEditingUser(user)
    setShowFormModal(true)
  }

  const handleSaved = async (user: User, mode: 'create' | 'update') => {
    setShowFormModal(false)
    setEditingUser(null)
    if (currentUser?.user_id === user.user_id) {
      updateAuthUser(user)
    }
    if (mode === 'create' && currentPage !== 1) {
      setCurrentPage(1)
      return
    }
    await loadUsers()
  }

  const closeStatusConfirm = () => {
    setStatusConfirm({ open: false, user: null, action: 'disable' })
  }

  const handleStatusChange = async (user: User, action: 'enable' | 'disable') => {
    setStatusSubmitting(true)
    try {
      const result = action === 'enable'
        ? await updateUser(user.user_id, { status: 'ACTIVE' })
        : await deleteUser(user.user_id)
      if (!result.success) {
        addToast({ type: 'error', message: result.message || (action === 'enable' ? '启用失败' : '停用失败') })
        return
      }
      addToast({ type: 'success', message: result.message || (action === 'enable' ? '用户已启用' : '用户已停用') })
      closeStatusConfirm()
      await loadUsers()
    } catch (error) {
      addToast({ type: 'error', message: getApiErrorMessage(error, action === 'enable' ? '启用失败' : '停用失败') })
    } finally {
      setStatusSubmitting(false)
    }
  }

  const isEnableAction = statusConfirm.action === 'enable'

  // 仅首屏（未应用搜索条件）整屏展示加载态；应用搜索后保留搜索框，避免输入框中途消失
  if (loading && users.length === 0 && !appliedUsername) {
    return <PageLoading />
  }

  const columns: DataTableColumn<User>[] = [
    {
      key: 'user_id',
      title: 'ID',
      className: 'font-medium',
      render: (user) => user.user_id,
    },
    {
      key: 'username',
      title: '用户名',
      className: 'font-medium text-blue-600 dark:text-blue-400',
      render: (user) => user.username,
    },
    {
      key: 'email',
      title: '邮箱',
      className: 'text-slate-500 dark:text-slate-400',
      render: (user) => user.email || '-',
    },
    {
      key: 'phone',
      title: '手机号',
      className: 'text-slate-500 dark:text-slate-400',
      render: (user) => user.phone || '-',
    },
    {
      key: 'roles',
      title: '角色',
      render: (user) => (
        (user.roles || []).length === 0 ? (
          <Tag color="slate" >未分配</Tag>
        ) : (
          <div className="flex flex-wrap gap-1">
            {(user.roles || []).map((role) => (
              <Tag color={role.code === 'ADMIN' ? 'badge-warning' : 'badge-gray'}
                key={role.id}
              >
                {role.name}
              </Tag>
            ))}
          </div>
        )
      ),
    },
    {
      key: 'account_limit',
      title: '可添加账号数',
      className: 'text-slate-500 dark:text-slate-400',
      render: (user) => user.account_limit ?? '-',
    },
    {
      key: 'balance',
      title: '余额',
      className: 'font-medium text-slate-700 dark:text-slate-300 tabular-nums',
      render: (user) => `¥${user.balance ?? '0.00'}`,
    },
    {
      key: 'expire_at',
      title: '到期日',
      className: 'whitespace-nowrap text-sm',
      render: (user) => (
        <span className={isExpired(user.expire_at) ? 'text-red-500 font-medium' : 'text-slate-500 dark:text-slate-400'}>
          {formatExpireAt(user.expire_at)}
          {isExpired(user.expire_at) && <span className="ml-1">(已到期)</span>}
        </span>
      ),
    },
    {
      key: 'status',
      title: '状态',
      render: (user) => (
        <span className={`inline-flex items-center rounded-full px-2.5 py-1 text-xs font-medium ${USER_STATUS_META[user.status || 'ACTIVE']?.className || USER_STATUS_META.ACTIVE.className}`}>
          {USER_STATUS_META[user.status || 'ACTIVE']?.label || '正常'}
        </span>
      ),
    },
    {
      key: 'actions',
      title: '操作',
      render: (user) => (
        <div className="flex flex-wrap gap-2">
          <Button type="ghost"
            onClick={() => handleOpenEdit(user)}
            className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg hover:bg-blue-50 dark:hover:bg-blue-900/20 text-blue-600 dark:text-blue-400 transition-colors"
            title="编辑"
          >
            <Pencil className="w-4 h-4" />
            编辑
          </Button>
          <Button type="ghost"
            onClick={() => setRechargingUser(user)}
            className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg hover:bg-amber-50 dark:hover:bg-amber-900/20 text-amber-600 dark:text-amber-400 transition-colors"
            title="余额调整"
          >
            <Wallet className="w-4 h-4" />
            余额调整
          </Button>
          {user.status === 'INACTIVE' ? (
            <Button type="ghost"
              onClick={() => setStatusConfirm({ open: true, user, action: 'enable' })}
              className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg hover:bg-emerald-50 dark:hover:bg-emerald-900/20 text-emerald-600 dark:text-emerald-400 transition-colors"
              title="启用"
            >
              <Power className="w-4 h-4" />
              启用
            </Button>
          ) : (
            <Button type="ghost"
              onClick={() => setStatusConfirm({ open: true, user, action: 'disable' })}
              disabled={user.status === 'DELETED'}
              className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg hover:bg-red-50 dark:hover:bg-red-900/20 text-red-500 transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
              title="停用"
            >
              <PowerOff className="w-4 h-4" />
              停用
            </Button>
          )}
        </div>
      ),
    },
  ]

  return (
    // 页面整体锁定在可视区域内，列表卡片自适应收缩，避免整页上下滚动
    <div className="flex h-[calc(100vh-144px)] min-h-0 flex-col gap-4">
      <div className="flex-shrink-0 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
        <div>
          <h1 className="page-title">用户管理</h1>
          <p className="page-description">管理系统用户账号</p>
        </div>
        <div className="flex gap-3">
          <Button type="primary" onClick={handleOpenCreate}>
            <Plus className="w-4 h-4" />
            添加用户
          </Button>
          <Button type="default" onClick={loadUsers} disabled={loading}>
            {loading ? (
              <Loader2 className="w-4 h-4 animate-spin" />
            ) : (
              <RefreshCw className="w-4 h-4" />
            )}
            刷新
          </Button>
        </div>
      </div>

      <div className="vben-card flex min-h-0 flex-1 flex-col">
        <div className="vben-card-header flex-shrink-0 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
          <h2 className="vben-card-title">
            <UsersIcon className="w-4 h-4" />
            用户列表
          </h2>
          <div className="flex items-center gap-2">
            <div className="relative">
              <Search className="absolute left-2.5 top-1/2 -translate-y-1/2 w-4 h-4 text-slate-400 pointer-events-none" />
              <Input
                type="text"
                value={searchUsername}
                onChange={(e) => setSearchUsername(e.target.value)}
                onKeyDown={(e) => e.key === 'Enter' && handleSearch()}
                placeholder="搜索用户名"
                className="w-44 sm:w-52 pl-8 pr-8"
              />
              {searchUsername && (
                <Button type="ghost"
                  
                  onClick={handleResetSearch}
                  className="!p-1 absolute right-2 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600 dark:hover:text-slate-200"
                  title="清空"
                >
                  <X className="w-4 h-4" />
                </Button>
              )}
            </div>
            <Button type="default" onClick={handleSearch}>
              <Search className="w-4 h-4" />
              搜索
            </Button>
            <Tag color="blue" className="whitespace-nowrap">{total} 个用户</Tag>
          </div>
        </div>
        <DataTable
          columns={columns}
          dataSource={users}
          rowKey="user_id"
          loading={loading}
          empty={{
            icon: UsersIcon,
            text: appliedUsername ? `未找到用户名包含「${appliedUsername}」的用户` : '暂无用户数据',
          }}
          pagination={{
            page: currentPage,
            pageSize,
            total,
            onPageChange: setCurrentPage,
            onPageSizeChange: (nextPageSize) => {
              setPageSize(nextPageSize)
              setCurrentPage(1)
            },
          }}
        />
      </div>

      <div className="vben-card flex-shrink-0">
        <div className="vben-card-body">
          <p className="text-sm text-slate-500 dark:text-slate-400">
            提示：管理员可在此页面新增、编辑、停用和启用用户账号，停用后用户将无法登录，但历史数据会保留。
          </p>
        </div>
      </div>

      {showFormModal && (
        <UserFormModal
          initial={editingUser}
          onClose={() => {
            setShowFormModal(false)
            setEditingUser(null)
          }}
          onSaved={handleSaved}
        />
      )}

      <ConfirmModal
        isOpen={statusConfirm.open}
        title={isEnableAction ? '启用确认' : '停用确认'}
        message={isEnableAction
          ? `确定要启用用户「${statusConfirm.user?.username || ''}」吗？启用后该用户可恢复登录。`
          : `确定要停用用户「${statusConfirm.user?.username || ''}」吗？停用后该用户将无法登录，但历史数据会保留。`}
        confirmText={isEnableAction ? '启用' : '停用'}
        cancelText="取消"
        type={isEnableAction ? 'info' : 'danger'}
        loading={statusSubmitting}
        onConfirm={() => statusConfirm.user && handleStatusChange(statusConfirm.user, statusConfirm.action)}
        onCancel={closeStatusConfirm}
      />

      {rechargingUser && (
        <UserRechargeModal
          user={rechargingUser}
          onClose={() => setRechargingUser(null)}
          onSuccess={() => {
            setRechargingUser(null)
            loadUsers()
          }}
        />
      )}
    </div>
  )
}
