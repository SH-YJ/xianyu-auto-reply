import { useEffect, useMemo, useState } from 'react'
import { Button } from '@/components/common/form/Button'
import { Input } from '@/components/common/form/Input'
import { Form } from '@/components/common/form/Form'
import { Modal } from '@/components/common/feedback/Modal'
import { Loader2 } from 'lucide-react'
import { addUser, getRoles, updateUser, type AdminRoleSummary, type AdminUserApiItem, type CreateAdminUserPayload, type UpdateAdminUserPayload } from '@/api/system/admin'
import { useUIStore } from '@/store/uiStore'
import { Select } from '@/components/common/form/Select'
import { DateTimePicker } from '@/components/common/form/DateTimePicker'
import { getApiErrorMessage } from '@/utils/request'
import type { User, UserStatus } from '@/types'

interface Props {
  initial: User | null
  onClose: () => void
  onSaved: (user: User, mode: 'create' | 'update') => void
}

interface UserFormState {
  username: string
  email: string
  phone: string
  password: string
  confirmPassword: string
  status: UserStatus
  account_limit: string
  expire_at: string
  roleIds: number[]
}

// 后端到期日为北京时间 naive 字符串（如 '2026-06-25T14:30:00'），
// datetime-local 输入框需要 'YYYY-MM-DDTHH:MM:SS' 格式，直接截取前 19 位即可。
const toDatetimeLocalValue = (value?: string | null): string => {
  if (!value) return ''
  return value.slice(0, 19)
}

const createInitialState = (initial: User | null): UserFormState => ({
  username: initial?.username ?? '',
  email: initial?.email ?? '',
  phone: initial?.phone ?? '',
  password: '',
  confirmPassword: '',
  status: initial?.status ?? 'ACTIVE',
  account_limit: initial?.account_limit != null ? String(initial.account_limit) : '',
  expire_at: toDatetimeLocalValue(initial?.expire_at),
  // 编辑模式回填已绑定角色；新建模式默认空（由后端按主角色绑定默认角色）
  roleIds: (initial?.roles || []).map((r) => r.id),
})

const toUser = (item: AdminUserApiItem): User => ({
  user_id: item.id,
  username: item.username,
  email: item.email,
  phone: item.phone,
  status: item.status,
  role_codes: item.role_codes,
  is_admin: item.is_admin,
  account_limit: item.account_limit,
  expire_at: item.expire_at,
  roles: item.roles,
})

export function UserFormModal({ initial, onClose, onSaved }: Props) {
  const addToast = useUIStore((s) => s.addToast)
  const [userForm] = Form.useForm()
  const [form, setForm] = useState<UserFormState>(() => createInitialState(initial))
  const [saving, setSaving] = useState(false)
  const [rolesList, setRolesList] = useState<AdminRoleSummary[]>([])
  // 编辑模式：角色勾选是否被改动过（未改动则不提交 role_ids，避免误清空绑定）
  const initialRoleIds = useMemo(() => (initial?.roles || []).map((r) => r.id), [initial])
  const roleIdsDirty = useMemo(
    () => form.roleIds.length !== initialRoleIds.length || form.roleIds.some((id) => !initialRoleIds.includes(id)),
    [form.roleIds, initialRoleIds]
  )

  useEffect(() => {
    let cancelled = false
    getRoles()
      .then((result) => {
        if (!cancelled && result.success && result.data?.roles) {
          setRolesList(result.data.roles)
        }
      })
      .catch(() => {
        // 角色列表加载失败不阻塞用户编辑，仅显示主角色选择
      })
    return () => {
      cancelled = true
    }
  }, [])

  // 附加角色候选项：剔除 ADMIN（超管身份只由「角色」下拉决定，避免与主角色矛盾）
  const selectableRoles = rolesList
  const isEditMode = !!initial
  const statusOptions = useMemo<Array<{ value: UserStatus; label: string }>>(() => {
    const options: Array<{ value: UserStatus; label: string }> = [
      { value: 'ACTIVE', label: '正常' },
      { value: 'INACTIVE', label: '停用' },
      { value: 'SUSPENDED', label: '封禁' },
    ]
    if (initial?.status === 'DELETED') {
      options.push({ value: 'DELETED', label: '已删除' })
    }
    return options
  }, [initial?.status])

  const updateField = <K extends keyof UserFormState>(field: K, value: UserFormState[K]) => {
    setForm((current) => ({ ...current, [field]: value }))
  }

  const handleSave = async () => {
    const username = form.username.trim()
    const email = form.email.trim()
    const phone = form.phone.trim()
    const password = form.password.trim()
    const accountLimitText = form.account_limit.trim()
    const accountLimit = accountLimitText === '' ? null : Number(accountLimitText)

    // Ant 风格：提交时统一校验，错误直接显示在对应控件下方
    if (!userForm.validate()) {
      return
    }

    setSaving(true)
    try {
      // 到期日：留空表示永不过期（显式传 null 清空），非空则传 'YYYY-MM-DDTHH:MM:SS'
      const expireAtValue = form.expire_at.trim() ? form.expire_at.trim() : null

      const basePayload = {
        username,
        email,
        phone,
        status: form.status,
        account_limit: accountLimit,
        expire_at: expireAtValue,
      }

      let result
      if (isEditMode && initial) {
        const payload: UpdateAdminUserPayload = {
          ...basePayload,
          password: password || undefined,
          // 仅在角色勾选被改动时提交；空数组表示清空全部角色
          role_ids: roleIdsDirty ? form.roleIds : undefined,
        }
        result = await updateUser(initial.user_id, payload)
      } else {
        const payload: CreateAdminUserPayload = {
          ...basePayload,
          password,
          // 新建：勾选了角色才提交，否则后端兜底绑定 MEMBER
          role_ids: form.roleIds.length > 0 ? form.roleIds : undefined,
        }
        result = await addUser(payload)
      }

      if (!result.success || !result.data?.user) {
        addToast({ type: 'error', message: result.message || (isEditMode ? '更新用户失败' : '创建用户失败') })
        return
      }

      addToast({ type: 'success', message: result.message || (isEditMode ? '用户更新成功' : '用户创建成功') })
      onSaved(toUser(result.data.user), isEditMode ? 'update' : 'create')
    } catch (error) {
      addToast({ type: 'error', message: getApiErrorMessage(error, isEditMode ? '更新用户失败' : '创建用户失败') })
    } finally {
      setSaving(false)
    }
  }

  return (
        <Modal
      open
      title={<>{isEditMode ? '编辑用户' : '新增用户'}</>}
      onCancel={onClose}
      className="max-w-2xl"
      footer={
        <>
          <Button type="default" onClick={onClose} disabled={saving}>取消</Button>
          <Button type="primary" onClick={handleSave} disabled={saving}>
            {saving && <Loader2 className="w-4 h-4 animate-spin" />}
            {isEditMode ? '保存修改' : '创建用户'}
          </Button>
        </>
      }
    >
      <Form form={userForm} className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <Form.Item
          label="用户名"
          name="username"
          required
          rules={[{ required: true, message: '请输入用户名' }]}
        >
          <Input
            value={form.username}
            onChange={(event) => updateField('username', event.target.value)}
            placeholder="请输入用户名"
            maxLength={64}
          />
        </Form.Item>
                <Form.Item
          label="邮箱"
          name="email"
          required
          rules={[
            { required: true, message: '请输入邮箱' },
            { pattern: /^\S+@\S+\.\S+$/, message: '请输入正确的邮箱地址' },
          ]}
        >
          <Input
            type="email"
            value={form.email}
            onChange={(event) => updateField('email', event.target.value)}
            placeholder="请输入邮箱"
          />
        </Form.Item>
                <Form.Item
          label="手机号"
          name="phone"
        >
          <Input
            value={form.phone}
            onChange={(event) => updateField('phone', event.target.value)}
            placeholder="请输入手机号"
            maxLength={32}
          />
        </Form.Item>
                <Form.Item
          label="状态"
          name="status"
          required
          rules={[{ required: true, message: '请选择状态' }]}
        >
          <Select
            value={form.status}
            onChange={(value) => updateField('status', value as UserStatus)}
            options={statusOptions}
          />
        </Form.Item>
                <Form.Item
          label="角色"
          name="roleIds"
          required={selectableRoles.length > 0}
          rules={selectableRoles.length > 0 ? [{ required: true, message: '请选择角色' }] : []}
        >
          <Select mode="multiple"
            value={form.roleIds.map((id) => String(id))}
            onChange={(values) => updateField('roleIds', values.map((v) => Number(v)))}
            options={selectableRoles.map((role) => ({ value: String(role.id), label: role.name }))}
            placeholder={selectableRoles.length === 0 ? '角色列表加载中…' : '请选择角色'}
            disabled={selectableRoles.length === 0}
            className="mt-1"
          />
        </Form.Item>
                <Form.Item
          label="可添加账号数量"
          name="account_limit"
          rules={[
            {
              validator: (value) => {
                const text = String(value ?? '').trim()
                if (!text) return undefined
                const number = Number(text)
                return Number.isInteger(number) && number > 0 ? undefined : '可添加账号数量必须为正整数'
              },
            },
          ]}
        >
          <Input
            type="number"
            min={1}
            step={1}
            value={form.account_limit}
            onChange={(event) => updateField('account_limit', event.target.value)}
            placeholder="留空表示不限制"
          />
        </Form.Item>
                <Form.Item
          label="到期日"
          name="expire_at"
        >
          <DateTimePicker
            value={form.expire_at}
            onChange={(value) => updateField('expire_at', value)}
            withSeconds
            placeholder="请选择到期时间"
          />
        </Form.Item>
                <Form.Item
          label={isEditMode ? '新密码' : '登录密码'}
          name="password"
          required={!isEditMode}
          rules={[
            { required: !isEditMode, message: '请输入登录密码' },
            {
              validator: (value) => {
                const text = String(value ?? '')
                if (!text) return undefined
                return text.trim().length < 6 ? '密码长度不能少于6位' : undefined
              },
            },
          ]}
        >
          <Input.Password
            value={form.password}
            onChange={(event) => updateField('password', event.target.value)}
            placeholder={isEditMode ? '不填写则不修改' : '请输入登录密码'}
            maxLength={128}
          />
        </Form.Item>
                <Form.Item
          label="确认密码"
          name="confirmPassword"
          required={Boolean(form.password) || !isEditMode}
          rules={[
            { required: Boolean(form.password) || !isEditMode, message: '请再次输入登录密码' },
            {
              validator: (value, values) => {
                if (!value) return undefined
                return String(value) === String(values.password ?? '') ? undefined : '两次输入的密码不一致'
              },
            },
          ]}
        >
          <Input.Password
            value={form.confirmPassword}
            onChange={(event) => updateField('confirmPassword', event.target.value)}
            placeholder={isEditMode ? '如填写了新密码，请再次输入' : '请再次输入登录密码'}
            maxLength={128}
          />
        </Form.Item>
      </Form>
    </Modal>
  )
}

export default UserFormModal
