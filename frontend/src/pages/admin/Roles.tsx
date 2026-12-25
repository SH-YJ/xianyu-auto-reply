import { useEffect, useState } from 'react'
import { Tag } from '@/components/common/display/Tag'
import { Button } from '@/components/common/form/Button'
import { Input } from '@/components/common/form/Input'
import { Form } from '@/components/common/form/Form'
import { Modal } from '@/components/common/feedback/Modal'
import { Shield, RefreshCw, Plus, Loader2, Pencil, Trash2, KeyRound } from 'lucide-react'
import { useNavigate } from 'react-router-dom'
import {
  createRole,
  deleteRole,
  getRoles,
  updateRole,
  type RbacRole,
  type UpdateRolePayload,
} from '@/api/system/admin'
import { useUIStore } from '@/store/uiStore'
import { DataTable, type DataTableColumn } from '@/components/common/display/DataTable'
import { PageLoading } from '@/components/common/feedback/Loading'
import { ConfirmModal } from '@/components/common/feedback/ConfirmModal'
import { RolePermissionModal } from './RolePermissionModal'
import { Select } from '@/components/common/form/Select'
import FieldHint from '@/components/common/form/FieldHint'
import { getApiErrorMessage } from '@/utils/request'
import { cn } from '@/utils/cn'

interface RoleEditState {
  name: string
  description: string
  status: 'ENABLED' | 'DISABLED'
}

const createEditState = (role: RbacRole | null): RoleEditState => ({
  name: role?.name ?? '',
  description: role?.description ?? '',
  status: role?.status ?? 'ENABLED',
})

export function Roles() {
  const addToast = useUIStore((s) => s.addToast)
  const [roleForm] = Form.useForm()
  const navigate = useNavigate()
  const [roles, setRoles] = useState<RbacRole[]>([])
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)

  // 编辑弹窗：editingRole 为 null 表示新建
  const [editingRole, setEditingRole] = useState<RbacRole | null>(null)
  const [editOpen, setEditOpen] = useState(false)
  const [editForm, setEditForm] = useState<RoleEditState>(() => createEditState(null))
  const [deleteConfirm, setDeleteConfirm] = useState<RbacRole | null>(null)
  // 正在配置权限的角色（打开授权 Modal）
  const [permissionRole, setPermissionRole] = useState<RbacRole | null>(null)

  const loadAll = async () => {
    setLoading(true)
    try {
      const rolesResult = await getRoles()
      if (rolesResult.success && rolesResult.data?.roles) {
        setRoles(rolesResult.data.roles)
      } else {
        addToast({ type: 'error', message: rolesResult.message || '加载角色列表失败' })
      }
    } catch (error) {
      addToast({ type: 'error', message: getApiErrorMessage(error, '加载角色数据失败') })
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    loadAll()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const openCreate = () => {
    setEditingRole(null)
    setEditForm(createEditState(null))
    setEditOpen(true)
  }

  const openEdit = (role: RbacRole) => {
    setEditingRole(role)
    setEditForm(createEditState(role))
    setEditOpen(true)
  }

  const closeEdit = () => {
    if (saving) return
    setEditOpen(false)
    setEditingRole(null)
  }

  const handleSave = async () => {
    const name = editForm.name.trim()

    // Ant 风格：提交时统一校验，错误直接显示在对应控件下方
    if (!roleForm.validate()) {
      return
    }

    setSaving(true)
    try {
      let result
      if (editingRole) {
        const payload: UpdateRolePayload = {
          name,
          description: editForm.description.trim(),
          status: editForm.status,
        }
        result = await updateRole(editingRole.id, payload)
      } else {
        result = await createRole({
          code: name,
          name,
          description: editForm.description.trim(),
          status: editForm.status,
        })
      }

      if (!result.success) {
        addToast({ type: 'error', message: result.message || '保存角色失败' })
        return
      }

      addToast({ type: 'success', message: result.message || '角色保存成功' })
      setEditOpen(false)
      setEditingRole(null)
      await loadAll()
    } catch (error) {
      addToast({ type: 'error', message: getApiErrorMessage(error, '保存角色失败') })
    } finally {
      setSaving(false)
    }
  }

  const handleDelete = async () => {
    if (!deleteConfirm) return
    setSaving(true)
    try {
      const result = await deleteRole(deleteConfirm.id)
      if (!result.success) {
        addToast({ type: 'error', message: result.message || '删除角色失败' })
        return
      }
      addToast({ type: 'success', message: result.message || '角色已删除' })
      setDeleteConfirm(null)
      await loadAll()
    } catch (error) {
      addToast({ type: 'error', message: getApiErrorMessage(error, '删除角色失败') })
    } finally {
      setSaving(false)
    }
  }

  if (loading && roles.length === 0) {
    return <PageLoading />
  }

  const columns: DataTableColumn<RbacRole>[] = [
    {
      key: 'id',
      title: 'ID',
      className: 'font-medium',
      render: (role) => role.id,
    },
    {
      key: 'code',
      title: '编码',
      className: 'font-mono text-xs text-slate-500 dark:text-slate-400',
      render: (role) => role.code,
    },
    {
      key: 'name',
      title: '名称',
      className: 'font-medium text-blue-600 dark:text-blue-400',
      render: (role) => (
        <>
          {role.name}
          {role.is_system && <Tag color="amber" className="ml-1.5">内置</Tag>}
        </>
      ),
    },
    {
      key: 'description',
      title: '描述',
      className: 'text-slate-500 dark:text-slate-400 max-w-xs truncate',
      render: (role) => (
        <span title={role.description}>{role.description || '-'}</span>
      ),
    },
    {
      key: 'permissions',
      title: '权限点',
      render: (role) => (
        <Tag color="slate" className="whitespace-nowrap">
          {role.code === 'ADMIN' ? '全部（硬编码）' : `${role.permissions.length} 项`}
        </Tag>
      ),
    },
    {
      key: 'user_count',
      title: '用户数',
      className: 'tabular-nums',
      render: (role) => role.user_count,
    },
    {
      key: 'status',
      title: '状态',
      render: (role) => (
        <Tag color={role.status === 'ENABLED' ? 'badge-success' : 'badge-gray'}>
          {role.status === 'ENABLED' ? '启用' : '停用'}
        </Tag>
      ),
    },
    {
      key: 'actions',
      title: '操作',
      render: (role) => (
        <div className="flex items-center gap-1.5">
          <Button type="ghost"
            onClick={() => setPermissionRole(role)}
            className="!p-1.5 rounded-md text-slate-500 hover:text-emerald-600 hover:bg-emerald-50 dark:hover:bg-slate-700"
            title="配置权限"
          >
            <KeyRound className="w-4 h-4" />
          </Button>
          <Button type="ghost"
            onClick={() => openEdit(role)}
            className="!p-1.5 rounded-md text-slate-500 hover:text-blue-600 hover:bg-blue-50 dark:hover:bg-slate-700"
            title="编辑角色"
          >
            <Pencil className="w-4 h-4" />
          </Button>
          <Button type="ghost"
            onClick={() => setDeleteConfirm(role)}
            disabled={role.is_system || role.user_count > 0}
            className={cn(
              '!p-1.5 rounded-md',
              role.is_system || role.user_count > 0
                ? 'text-slate-300 dark:text-slate-600 cursor-not-allowed'
                : 'text-slate-500 hover:text-red-600 hover:bg-red-50 dark:hover:bg-slate-700'
            )}
            title={
              role.is_system
                ? '内置角色不可删除'
                : role.user_count > 0
                  ? '仍有用户使用该角色，请先解绑'
                  : '删除角色'
            }
          >
            <Trash2 className="w-4 h-4" />
          </Button>
        </div>
      ),
    },
  ]

  return (
    <div className="flex h-[calc(100vh-144px)] min-h-0 flex-col gap-4">
      <div className="flex-shrink-0 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
        <div>
          <h1 className="page-title">角色管理</h1>
          <p className="page-description">配置 RBAC 角色与模块级权限点，控制各用户可访问的功能模块</p>
        </div>
        <div className="flex gap-3">
          <Button type="primary" onClick={openCreate}>
            <Plus className="w-4 h-4" />
            新建角色
          </Button>
          <Button type="default" onClick={loadAll} disabled={loading}>
            {loading ? <Loader2 className="w-4 h-4 animate-spin" /> : <RefreshCw className="w-4 h-4" />}
            刷新
          </Button>
        </div>
      </div>

      <div className="vben-card flex min-h-0 flex-1 flex-col">
        <div className="vben-card-header flex-shrink-0 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
          <h2 className="vben-card-title">
            <Shield className="w-4 h-4" />
            角色列表
          </h2>
          <Tag color="blue" className="whitespace-nowrap">{roles.length} 个角色</Tag>
        </div>
        <DataTable
          columns={columns}
          dataSource={roles}
          rowKey="id"
          loading={loading}
          empty={{ icon: Shield, text: '暂无角色数据' }}
        />
      </div>

      {editOpen && (
                <Modal
          open
          title={<>{editingRole ? `编辑角色：${editingRole.name}` : '新建角色'}</>}
          onCancel={closeEdit}
          className="max-w-3xl"
          bodyClassName="space-y-4"
          footer={
            <>
              <Button type="default" onClick={closeEdit} disabled={saving}>取消</Button>
              <Button type="primary" onClick={handleSave} disabled={saving}>
                {saving && <Loader2 className="w-4 h-4 animate-spin" />}
                {editingRole ? '保存修改' : '创建角色'}
              </Button>
            </>
          }
        >
          <Form form={roleForm}>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                        <Form.Item
              label={<>角色名称</>}
              name="name"
              required
              rules={[{ required: true, message: '请输入角色名称' }]}
            >
              <Input
                value={editForm.name}
                onChange={(event) => setEditForm((current) => ({ ...current, name: event.target.value }))}
                placeholder="如：客服专员"
                maxLength={64}
              />
              {!editingRole && (
                <FieldHint>角色编码将根据名称自动生成（唯一）</FieldHint>
              )}
            </Form.Item>
                        <Form.Item
              label="状态"
              name="status"
            >
              <Select
                value={editForm.status}
                onChange={(value) =>
                  setEditForm((current) => ({ ...current, status: value as 'ENABLED' | 'DISABLED' }))
                }
                options={[
                  { value: 'ENABLED', label: '启用' },
                  { value: 'DISABLED', label: '停用' },
                ]}
              />
            </Form.Item>
          </div>
                    <Form.Item
            label="角色描述"
            name="description"
          >
            <Input
              value={editForm.description}
              onChange={(event) => setEditForm((current) => ({ ...current, description: event.target.value }))}
              placeholder="描述该角色的用途（可选）"
              maxLength={255}
            />
          </Form.Item>
          </Form>

          <div className="rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50/70 dark:bg-slate-800/40 p-3">
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0">
                <p className="flex items-center gap-1.5 text-sm font-medium text-slate-700 dark:text-slate-200">
                  <KeyRound className="w-4 h-4 text-slate-400" />
                  功能权限
                </p>
                <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
                  {editingRole?.code === 'ADMIN'
                    ? '超级管理员在代码中硬编码全部权限，无需配置。'
                    : editingRole
                      ? `该角色当前已授权 ${editingRole.permissions.length} 项权限，请前往权限管理页调整。`
                      : '角色创建后，请前往权限管理页为其配置可访问的功能模块。'}
                </p>
              </div>
              <Button type="default" className="flex-shrink-0 text-xs py-1.5"
                onClick={() => {
                  setEditOpen(false)
                  setEditingRole(null)
                  navigate('/admin/permissions')
                }}
              >
                前往配置
              </Button>
            </div>
          </div>
        </Modal>
      )}

      {permissionRole && (
        <RolePermissionModal
          role={permissionRole}
          onClose={() => setPermissionRole(null)}
          onSaved={loadAll}
        />
      )}

      {deleteConfirm && (
        <ConfirmModal
          isOpen={!!deleteConfirm}
          title="删除角色"
          message={`确定删除角色「${deleteConfirm.name}」？该操作会同时移除其权限配置，且不可恢复。`}
          confirmText="删除"
          type="danger"
          onConfirm={handleDelete}
          onCancel={() => setDeleteConfirm(null)}
          loading={saving}
        />
      )}
    </div>
  )
}

export default Roles
