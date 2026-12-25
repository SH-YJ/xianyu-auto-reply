import { useEffect, useMemo, useState } from 'react'
import { Tag } from '@/components/common/display/Tag'
import { Checkbox } from '@/components/common/form/Checkbox'
import { Button } from '@/components/common/form/Button'
import { Input } from '@/components/common/form/Input'
import { Form } from '@/components/common/form/Form'
import { Modal } from '@/components/common/feedback/Modal'
import {
  RefreshCw,
  Plus,
  Loader2,
  Pencil,
  Trash2,
  X,
  Search,
  Folder,
  Menu as MenuIcon,
  MousePointerClick,
  ChevronRight,
  ChevronsDownUp,
  ChevronsUpDown,
  GripVertical,
  Save,
} from 'lucide-react'
import {
  createPermission,
  deletePermission,
  listPermissions,
  reorderPermissions,
  updatePermission,
  type PermissionNode,
  type PermissionNodeType,
  type PermissionPayload,
  type PermissionReorderItem,
} from '@/api/system/admin'
import { useUIStore } from '@/store/uiStore'
import { PageLoading } from '@/components/common/feedback/Loading'
import { DataTable, type DataTableColumn } from '@/components/common/display/DataTable'
import { PERMISSION_TYPE_META } from '@/constants/enums'
import { ConfirmModal } from '@/components/common/feedback/ConfirmModal'
import { Select } from '@/components/common/form/Select'
import FieldHint from '@/components/common/form/FieldHint'
import { getApiErrorMessage } from '@/utils/request'
import { cn } from '@/utils/cn'

/**
 * 权限管理页
 *
 * 只负责「管理权限点本身」（目录 / 菜单 / 按钮的增删改），不做角色授权。
 * 角色授权在「角色管理」页的行内按钮里完成。
 */

const TYPE_OPTIONS: Array<{ value: string; label: string }> = [
  { value: 'directory', label: '目录' },
  { value: 'menu', label: '菜单' },
  { value: 'button', label: '按钮' },
]

const typeIconMap: Record<string, typeof Folder> = {
  directory: Folder,
  menu: MenuIcon,
  button: MousePointerClick,
}

/** 树形展开后的一行（附带层级与子节点数） */
interface FlatPermissionRow extends PermissionNode {
  depth: number
  childCount: number
}

/** 按 parent_code 组装父子关系；父级不存在的节点提升为根 */
function buildPermissionTree(rows: PermissionNode[]): {
  roots: PermissionNode[]
  childMap: Map<string, PermissionNode[]>
} {
  const codeSet = new Set(rows.map((row) => row.code))
  const childMap = new Map<string, PermissionNode[]>()
  const roots: PermissionNode[] = []
  const sorted = [...rows].sort((a, b) => a.sort - b.sort || a.code.localeCompare(b.code))

  for (const row of sorted) {
    if (row.parent_code && codeSet.has(row.parent_code)) {
      const list = childMap.get(row.parent_code) ?? []
      list.push(row)
      childMap.set(row.parent_code, list)
    } else {
      roots.push(row)
    }
  }
  return { roots, childMap }
}

interface PermissionFormState {
  code: string
  name: string
  type: PermissionNodeType
  parent_code: string
  path: string
  icon: string
  sort: string
  visible: boolean
  admin_only: boolean
  is_viewable: boolean
  enabled: boolean
  /** 页面缓存（KeepAlive）：仅菜单类型生效，默认不开启 */
  keep_alive: boolean
}

const createFormState = (node: PermissionNode | null): PermissionFormState => ({
  code: node?.code ?? '',
  name: node?.name ?? '',
  type: node?.type ?? 'menu',
  parent_code: node?.parent_code ?? '',
  path: node?.path ?? '',
  icon: node?.icon ?? '',
  sort: String(node?.sort ?? 0),
  visible: node?.visible ?? true,
  admin_only: node?.admin_only ?? false,
  is_viewable: node?.is_viewable ?? false,
  enabled: node?.enabled ?? true,
  keep_alive: node?.keep_alive ?? false,
})

export function Permissions() {
  const addToast = useUIStore((s) => s.addToast)
  const [permForm] = Form.useForm()
  const [rows, setRows] = useState<PermissionNode[]>([])
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)

  const [keyword, setKeyword] = useState('')
  const [appliedKeyword, setAppliedKeyword] = useState('')
  const [typeFilter, setTypeFilter] = useState('')

  const [editing, setEditing] = useState<PermissionNode | null>(null)
  const [formOpen, setFormOpen] = useState(false)
  const [form, setForm] = useState<PermissionFormState>(() => createFormState(null))
  const [deleteTarget, setDeleteTarget] = useState<PermissionNode | null>(null)
  const [collapsedCodes, setCollapsedCodes] = useState<Set<string>>(new Set())

  // ===== 拖拽编辑（只调层级与排序，按钮不参与）=====
  const [dragMode, setDragMode] = useState(false)
  /** 正在拖拽的节点 code */
  const [draggingCode, setDraggingCode] = useState<string | null>(null)
  /** 拖拽目标：before/after 为同级重排，inside 为成为子节点 */
  const [dropTarget, setDropTarget] = useState<{
    code: string
    position: 'before' | 'after' | 'inside'
  } | null>(null)
  /** 本地待保存的层级/排序改动（code -> {parent_code, sort}），保存时一次性提交 */
  const [pendingOrder, setPendingOrder] = useState<
    Map<string, { parent_code: string | null; sort: number }>
  >(new Map())

  const loadRows = async () => {
    setLoading(true)
    try {
      // 一次性取全量，前端组装树并按条件过滤（保留祖先链），避免服务端过滤后层级断裂
      const result = await listPermissions()
      if (result.success && result.data) {
        setRows(result.data.permissions)
      } else {
        addToast({ type: 'error', message: result.message || '加载权限点失败' })
      }
    } catch (error) {
      addToast({ type: 'error', message: getApiErrorMessage(error, '加载权限点失败') })
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    loadRows()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  /** 命中筛选的编码集合（含其全部祖先），用于保持树形结构完整 */
  const visibleCodeSet = useMemo<Set<string> | null>(() => {
    const kw = appliedKeyword.trim().toLowerCase()
    if (!kw && !typeFilter) return null

    const byCode = new Map(rows.map((row) => [row.code, row]))
    const hit = new Set<string>()
    for (const row of rows) {
      const matchKeyword =
        !kw || row.name.toLowerCase().includes(kw) || row.code.toLowerCase().includes(kw)
      const matchType = !typeFilter || row.type === typeFilter
      if (matchKeyword && matchType) hit.add(row.code)
    }
    // 补齐祖先，避免子节点因父级不命中而丢失
    for (const code of Array.from(hit)) {
      let current = byCode.get(code)
      while (current?.parent_code) {
        hit.add(current.parent_code)
        current = byCode.get(current.parent_code)
      }
    }
    return hit
  }, [rows, appliedKeyword, typeFilter])

  /**
   * 生效数据：把本地待保存的 parent_code / sort 叠加到原始行上，
   * 让拖拽结果即时可见（保存成功后由 loadRows 刷新回真实数据）。
   */
  const effectiveRows = useMemo<PermissionNode[]>(() => {
    if (pendingOrder.size === 0) return rows
    return rows.map((row) => {
      const pending = pendingOrder.get(row.code)
      return pending ? { ...row, ...pending } : row
    })
  }, [rows, pendingOrder])

  /** 基于生效数据重建树（拖拽预览用） */
  const effectiveTree = useMemo(() => buildPermissionTree(effectiveRows), [effectiveRows])

  /** 扁平化渲染序列：按展开状态深度优先展开 */
  const flatRows = useMemo<FlatPermissionRow[]>(() => {
    const result: FlatPermissionRow[] = []
    const walk = (nodes: PermissionNode[], depth: number) => {
      for (const node of nodes) {
        if (visibleCodeSet && !visibleCodeSet.has(node.code)) continue
        const children = (effectiveTree.childMap.get(node.code) ?? []).filter(
          (child) => !visibleCodeSet || visibleCodeSet.has(child.code)
        )
        result.push({ ...node, depth, childCount: children.length })
        // 筛选状态下强制展开，保证命中项可见
        if (children.length > 0 && (visibleCodeSet || !collapsedCodes.has(node.code))) {
          walk(children, depth + 1)
        }
      }
    }
    walk(effectiveTree.roots, 0)
    return result
  }, [effectiveTree, collapsedCodes, visibleCodeSet])

  // ===== 拖拽重排：本地即时预览 + 保存时批量提交 =====

  /** 取节点当前生效的 parent_code / sort（优先用本地未保存的改动） */
  const effectiveOf = (row: PermissionNode) => {
    const pending = pendingOrder.get(row.code)
    return pending ?? { parent_code: row.parent_code, sort: row.sort }
  }

  /** 某节点的直接子节点（按当前生效的 sort 排序） */
  const childrenOf = (parentCode: string | null): PermissionNode[] =>
    rows
      .filter((row) => effectiveOf(row).parent_code === parentCode)
      .sort((a, b) => effectiveOf(a).sort - effectiveOf(b).sort)

  /**
   * 把拖拽结果落到本地状态：
   * - before/after：与目标同级，插到目标前/后
   * - inside：成为目标的子节点，排到最后
   * 同时重排受影响父级下所有兄弟节点的 sort（步长 10，便于后续插入）
   */
  const applyDrop = (dragCode: string, targetCode: string, position: 'before' | 'after' | 'inside') => {
    const dragRow = rows.find((r) => r.code === dragCode)
    const targetRow = rows.find((r) => r.code === targetCode)
    if (!dragRow || !targetRow) return
    // 按钮不参与拖拽
    if (dragRow.type === 'button') return
    // 不能拖到自己或自己的后代下面
    if (dragCode === targetCode) return

    const next = new Map(pendingOrder)

    // 目标父级
    const newParent =
      position === 'inside' ? targetCode : effectiveOf(targetRow).parent_code

    // 环检测：新父级不能是 dragCode 的后代
    let cursor: string | null = newParent
    const seen = new Set<string>()
    while (cursor && !seen.has(cursor)) {
      if (cursor === dragCode) return
      seen.add(cursor)
      const row = rows.find((r) => r.code === cursor)
      cursor = row ? effectiveOf(row).parent_code : null
    }

    // 收集同级兄弟（排除被拖拽节点自身），按目标位置插入
    const siblings = childrenOf(newParent).filter((r) => r.code !== dragCode)
    let insertIndex = siblings.length
    if (position !== 'inside') {
      const targetIndex = siblings.findIndex((r) => r.code === targetCode)
      if (targetIndex >= 0) insertIndex = position === 'before' ? targetIndex : targetIndex + 1
    }

    const ordered = [...siblings]
    ordered.splice(insertIndex, 0, dragRow)

    // 重排新父级下的 sort（步长 10，便于后续插入）
    ordered.forEach((row, index) => {
      next.set(row.code, { parent_code: newParent, sort: (index + 1) * 10 })
    })

    // 若换了父级，旧父级下的兄弟也要重排
    const oldParent = effectiveOf(dragRow).parent_code
    if (oldParent !== newParent) {
      const oldSiblings = childrenOf(oldParent).filter((r) => r.code !== dragCode)
      oldSiblings.forEach((row, index) => {
        next.set(row.code, {
          parent_code: oldParent,
          sort: (index + 1) * 10,
        })
      })
    }

    // 新父级节点本身也标一下（inside 时展开它，便于看到结果）
    if (position === 'inside') {
      setCollapsedCodes((prev) => {
        const copy = new Set(prev)
        copy.delete(targetCode)
        return copy
      })
    }

    setPendingOrder(next)
  }

  const handleSaveOrder = async () => {
    if (pendingOrder.size === 0) return
    setSaving(true)
    try {
      const items: PermissionReorderItem[] = Array.from(pendingOrder.entries()).map(
        ([code, value]) => ({ code, parent_code: value.parent_code, sort: value.sort })
      )
      const result = await reorderPermissions(items)
      if (!result.success) {
        addToast({ type: 'error', message: result.message || '保存排序失败' })
        return
      }
      addToast({ type: 'success', message: result.message || '排序已保存' })
      setPendingOrder(new Map())
      setDragMode(false)
      await loadRows()
    } catch (error) {
      addToast({ type: 'error', message: getApiErrorMessage(error, '保存排序失败') })
    } finally {
      setSaving(false)
    }
  }

  const cancelOrder = () => {
    setPendingOrder(new Map())
    setDragMode(false)
    setDropTarget(null)
    setDraggingCode(null)
  }

  const toggleCollapse = (code: string) => {
    setCollapsedCodes((prev) => {
      const next = new Set(prev)
      if (next.has(code)) next.delete(code)
      else next.add(code)
      return next
    })
  }

  const expandAll = () => setCollapsedCodes(new Set())
  const collapseAll = () =>
    setCollapsedCodes(new Set(rows.filter((row) => row.type !== 'button').map((row) => row.code)))

  // 父级候选：按当前节点类型限定合法上级
  // - 目录/菜单：上级只能是目录或菜单（菜单可挂在目录下，也可挂在菜单下做二级菜单）
  // - 按钮：上级必须是菜单（按钮是菜单内的操作）
  const parentOptions = useMemo(() => {
    const options = [{ value: '', label: '无（顶级）' }]
    for (const row of rows) {
      if (row.type === 'button') continue
      if (form.type === 'button' && row.type !== 'menu') continue
      if (editing && row.code === editing.code) continue
      options.push({ value: row.code, label: `${row.name}（${row.code}）` })
    }
    return options
  }, [rows, editing, form.type])

  const openCreate = () => {
    setEditing(null)
    setForm(createFormState(null))
    setFormOpen(true)
  }

  const openEdit = (node: PermissionNode) => {
    setEditing(node)
    setForm(createFormState(node))
    setFormOpen(true)
  }

  const closeForm = () => {
    if (saving) return
    setFormOpen(false)
    setEditing(null)
  }

  const updateField = <K extends keyof PermissionFormState>(
    field: K,
    value: PermissionFormState[K]
  ) => {
    setForm((current) => ({ ...current, [field]: value }))
  }

  const handleSave = async () => {
    const code = form.code.trim()
    const name = form.name.trim()

    // Ant 风格：提交时统一校验，错误直接显示在对应控件下方
    if (!permForm.validate()) {
      return
    }

    setSaving(true)
    try {
      const basePayload: PermissionPayload = {
        code,
        name,
        type: form.type,
        parent_code: form.parent_code || null,
        path: form.path.trim() || null,
        icon: form.icon.trim() || null,
        sort: Number(form.sort) || 0,
        visible: form.visible,
        admin_only: form.admin_only,
        is_viewable: form.is_viewable,
        enabled: form.enabled,
        // 页面缓存只对菜单类型生效
        keep_alive: form.type === 'menu' ? form.keep_alive : false,
      }

      const result = editing
        ? await updatePermission(editing.id, {
            name: basePayload.name,
            type: basePayload.type,
            parent_code: basePayload.parent_code,
            path: basePayload.path,
            icon: basePayload.icon,
            sort: basePayload.sort,
            visible: basePayload.visible,
            admin_only: basePayload.admin_only,
            is_viewable: basePayload.is_viewable,
            enabled: basePayload.enabled,
            keep_alive: basePayload.keep_alive,
          })
        : await createPermission(basePayload)

      if (!result.success) {
        addToast({ type: 'error', message: result.message || '保存失败' })
        return
      }

      addToast({ type: 'success', message: result.message || '保存成功' })
      setFormOpen(false)
      setEditing(null)
      await loadRows()
    } catch (error) {
      addToast({ type: 'error', message: getApiErrorMessage(error, '保存失败') })
    } finally {
      setSaving(false)
    }
  }

  const handleDelete = async () => {
    if (!deleteTarget) return
    setSaving(true)
    try {
      const result = await deletePermission(deleteTarget.id)
      if (!result.success) {
        addToast({ type: 'error', message: result.message || '删除失败' })
        return
      }
      addToast({ type: 'success', message: result.message || '已删除' })
      setDeleteTarget(null)
      await loadRows()
    } catch (error) {
      addToast({ type: 'error', message: getApiErrorMessage(error, '删除失败') })
    } finally {
      setSaving(false)
    }
  }

  if (loading && rows.length === 0) {
    return <PageLoading />
  }

  const columns: DataTableColumn<FlatPermissionRow>[] = [
    {
      key: 'name',
      title: '名称',
      onCell: (row) => ({ style: { paddingLeft: 16 + row.depth * 20 } }),
      render: (row) => {
        const TypeIcon = typeIconMap[row.type] || MenuIcon
        const hasChildren = row.childCount > 0
        const isCollapsed = collapsedCodes.has(row.code) && !visibleCodeSet
        const draggable = dragMode && row.type !== 'button'
        return (
          <div className="flex items-center gap-2">
            {dragMode &&
              (draggable ? (
                <GripVertical className="w-3.5 h-3.5 flex-shrink-0 cursor-grab text-slate-400" />
              ) : (
                <span className="w-3.5 flex-shrink-0" title="按钮级不支持拖拽" />
              ))}
            {hasChildren ? (
              <Button type="ghost"
                onClick={() => toggleCollapse(row.code)}
                className="!p-0.5 rounded text-slate-400 hover:text-slate-600 dark:hover:text-slate-200"
                title={isCollapsed ? '展开' : '收起'}
          >
                <ChevronRight
                  className={cn(
                    'w-3.5 h-3.5 transition-transform duration-150',
                    !isCollapsed && 'rotate-90'
                  )}
                />
              </Button>
            ) : (
              <span className="w-[18px] flex-shrink-0" />
            )}
            <TypeIcon className="w-4 h-4 flex-shrink-0 text-slate-400" />
            <span className="font-medium text-slate-700 dark:text-slate-200">{row.name}</span>
            {hasChildren && (
              <span className="text-[10px] text-slate-400">({row.childCount})</span>
            )}
            {row.admin_only && (
              <Tag color="amber" >仅超管</Tag>
            )}
            {!row.visible && row.type !== 'button' && (
              <Tag color="slate" >隐藏</Tag>
            )}
            {row.keep_alive && row.type === 'menu' && (
              <Tag color="green" >缓存</Tag>
            )}
          </div>
        )
      },
    },
    {
      key: 'code',
      title: '编码',
      className: 'font-mono text-xs text-slate-500 dark:text-slate-400',
      render: (row) => row.code,
    },
    {
      key: 'type',
      title: '类型',
      render: (row) => (
        <Tag color={PERMISSION_TYPE_META[row.type]?.className || 'badge-gray'}>
          {PERMISSION_TYPE_META[row.type]?.label || row.type}
        </Tag>
      ),
    },
    {
      key: 'path',
      title: '路径',
      className: 'font-mono text-xs text-slate-500 dark:text-slate-400',
      render: (row) => row.path || '-',
    },
    {
      key: 'sort',
      title: '排序',
      className: 'tabular-nums text-slate-500 dark:text-slate-400',
      render: (row) => row.sort,
    },
    {
      key: 'enabled',
      title: '状态',
      render: (row) => (
        <Tag color={row.enabled ? 'badge-success' : 'badge-gray'}>
          {row.enabled ? '启用' : '停用'}
        </Tag>
      ),
    },
    {
      key: 'actions',
      title: '操作',
      render: (row) => (
        <div className="flex items-center gap-1.5">
          <Button type="ghost"
            onClick={() => openEdit(row)}
            className="!p-1.5 rounded-md text-slate-500 hover:text-blue-600 hover:bg-blue-50 dark:hover:bg-slate-700"
            title="编辑"
          >
            <Pencil className="w-4 h-4" />
          </Button>
          <Button type="ghost"
            onClick={() => setDeleteTarget(row)}
            className="!p-1.5 rounded-md text-slate-500 hover:text-red-600 hover:bg-red-50 dark:hover:bg-red-900/20"
            title="删除"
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
          <h1 className="page-title">权限管理</h1>
          <p className="page-description">
            维护系统目录、菜单与按钮权限；角色授权请到「角色管理」页配置
          </p>
        </div>
        <div className="flex gap-3">
          <Button type="primary" onClick={openCreate}>
            <Plus className="w-4 h-4" />
            新建权限点
          </Button>
          <Button type="default" onClick={loadRows} disabled={loading}>
            {loading ? <Loader2 className="w-4 h-4 animate-spin" /> : <RefreshCw className="w-4 h-4" />}
            刷新
          </Button>
        </div>
      </div>

      <div className="vben-card flex-shrink-0 p-4">
                <Form layout="vertical" className="items-end flex-wrap flex gap-3">
                    <Form.Item
            label="类型"
            className="w-[140px] shrink-0"
          >
            <Select value={typeFilter} onChange={setTypeFilter} options={TYPE_OPTIONS} placeholder="全部类型" />
          </Form.Item>
                    <Form.Item
            label="关键字"
            className="min-w-[220px] flex-1"
          >
            <div className="relative">
              <Search className="absolute left-2.5 top-1/2 -translate-y-1/2 w-4 h-4 text-slate-400 pointer-events-none" />
              <Input
                type="text"
                value={keyword}
                onChange={(e) => setKeyword(e.target.value)}
                onKeyDown={(e) => e.key === 'Enter' && setAppliedKeyword(keyword.trim())}
                placeholder="名称 / 编码"
                className="w-full pl-8 pr-8"
              />
              {keyword && (
                <Button type="ghost"
                  
                  onClick={() => setKeyword('')}
                  className="!p-1 absolute right-2 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600 dark:hover:text-slate-200"
                >
                  <X className="w-4 h-4" />
                </Button>
              )}
            </div>
          </Form.Item>
          <div className="flex gap-2">
            <Button type="primary" onClick={() => setAppliedKeyword(keyword.trim())}>
              <Search className="w-4 h-4" />
              查询
            </Button>
            <Button type="default"
              onClick={() => {
                setKeyword('')
                setAppliedKeyword('')
                setTypeFilter('')
              }}
            >
              重置
            </Button>
          </div>
                </Form>
      </div>

      <div className="vben-card flex min-h-0 flex-1 flex-col">
        <div className="vben-card-header flex-shrink-0 flex items-center justify-between gap-3">
          <h2 className="vben-card-title">权限点列表</h2>
          <div className="flex items-center gap-2">
            {dragMode ? (
              <>
                <span className="text-xs text-slate-500 dark:text-slate-400 whitespace-nowrap">
                  拖动 <GripVertical className="inline w-3 h-3" /> 调整层级/顺序
                  {pendingOrder.size > 0 && `（${pendingOrder.size} 项待保存）`}
                </span>
                <Button type="primary"
                  onClick={handleSaveOrder}
                  disabled={saving || pendingOrder.size === 0}
                >
                  {saving ? <Loader2 className="w-4 h-4 animate-spin" /> : <Save className="w-4 h-4" />}
                  保存排序
                </Button>
                <Button type="default" onClick={cancelOrder} disabled={saving}>
                  取消
                </Button>
              </>
            ) : (
              <>
                <Button type="default"
                  onClick={() => setDragMode(true)}
                  title="开启后可拖拽调整菜单层级与顺序（按钮不可拖拽）"
                >
                  <GripVertical className="w-4 h-4" />
                  拖拽排序
                </Button>
                <Button type="ghost"
                  onClick={expandAll}
                  className="!p-1.5 rounded-md text-slate-500 hover:text-blue-600 hover:bg-blue-50 dark:hover:bg-slate-700"
                  title="展开全部"
          >
                  <ChevronsUpDown className="w-4 h-4" />
                </Button>
                <Button type="ghost"
                  onClick={collapseAll}
                  className="!p-1.5 rounded-md text-slate-500 hover:text-blue-600 hover:bg-blue-50 dark:hover:bg-slate-700"
                  title="收起全部"
          >
                  <ChevronsDownUp className="w-4 h-4" />
                </Button>
              </>
            )}
            <Tag color="blue" className="whitespace-nowrap">{flatRows.length} 条</Tag>
          </div>
        </div>
        <DataTable
          columns={columns}
          dataSource={flatRows}
          rowKey="id"
          empty={{ icon: MenuIcon, text: '暂无权限点' }}
          rowClassName={(row) => {
            const isDragging = draggingCode === row.code
            const drop = dropTarget?.code === row.code ? dropTarget.position : null
            return cn(
              isDragging && 'opacity-40',
              drop === 'before' && 'shadow-[inset_0_2px_0_0_#3b82f6]',
              drop === 'after' && 'shadow-[inset_0_-2px_0_0_#3b82f6]',
              drop === 'inside' && 'bg-blue-50 dark:bg-blue-900/20'
            )
          }}
          onRow={(row) => {
            // 按钮不参与拖拽
            const draggable = dragMode && row.type !== 'button'
            const canDropInside = row.type !== 'button'
            return {
              draggable,
              onDragStart: (e) => {
                if (!draggable) return
                setDraggingCode(row.code)
                e.dataTransfer.effectAllowed = 'move'
                e.dataTransfer.setData('text/plain', row.code)
              },
              onDragEnd: () => {
                setDraggingCode(null)
                setDropTarget(null)
              },
              onDragOver: (e) => {
                if (!dragMode || !draggingCode || draggingCode === row.code) return
                e.preventDefault()
                e.dataTransfer.dropEffect = 'move'
                // 上下 1/4 区域为同级插入，中间 1/2 为成为子节点
                const rect = e.currentTarget.getBoundingClientRect()
                const ratio = (e.clientY - rect.top) / rect.height
                let position: 'before' | 'after' | 'inside'
                if (ratio < 0.25) position = 'before'
                else if (ratio > 0.75) position = 'after'
                else position = canDropInside ? 'inside' : 'after'
                setDropTarget({ code: row.code, position })
              },
              onDragLeave: (e) => {
                // 只在真正离开该行时清除，避免子元素间移动导致闪烁
                if (e.currentTarget.contains(e.relatedTarget as Node)) return
                setDropTarget((prev) => (prev?.code === row.code ? null : prev))
              },
              onDrop: (e) => {
                e.preventDefault()
                const source = draggingCode || e.dataTransfer.getData('text/plain')
                if (source && dropTarget) {
                  applyDrop(source, dropTarget.code, dropTarget.position)
                }
                setDraggingCode(null)
                setDropTarget(null)
              },
            }
          }}
        />
      </div>

      {formOpen && (
                <Modal
          open
          title={<>{editing ? `编辑权限点：${editing.name}` : '新建权限点'}</>}
          onCancel={closeForm}
          className="max-w-2xl"
          bodyClassName="space-y-4"
          footer={
            <>
              <Button type="default" onClick={closeForm} disabled={saving}>
                取消
              </Button>
              <Button type="primary" onClick={handleSave} disabled={saving}>
                {saving && <Loader2 className="w-4 h-4 animate-spin" />}
                {editing ? '保存修改' : '创建'}
              </Button>
            </>
          }
        >
          <Form form={permForm}>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                        <Form.Item
              label={<>编码</>}
              name="code"
              required
              rules={[{ required: true, message: '请输入权限点编码' }]}
            >
              <Input
                value={form.code}
                onChange={(e) => updateField('code', e.target.value)}
                placeholder="如 items、items.delete"
                maxLength={64}
                disabled={!!editing}
              />
              {editing && <FieldHint>编码创建后不可修改</FieldHint>}
            </Form.Item>
                        <Form.Item
              label={<>名称</>}
              name="name"
              required
              rules={[{ required: true, message: '请输入名称' }]}
            >
              <Input
                value={form.name}
                onChange={(e) => updateField('name', e.target.value)}
                placeholder="如 商品管理"
                maxLength={64}
              />
            </Form.Item>
                        <Form.Item
              label={<>类型</>}
              name="type"
              required
              rules={[{ required: true, message: '请选择类型' }]}
            >
              <Select
                value={form.type}
                onChange={(v) => updateField('type', v as PermissionNodeType)}
                options={[
                  { value: 'directory', label: '目录（分组）' },
                  { value: 'menu', label: '菜单（页面）' },
                  { value: 'button', label: '按钮（操作）' },
                ]}
              />
            </Form.Item>
                        <Form.Item
              label="父级"
              name="parent_code"
            >
              <Select
                value={form.parent_code}
                onChange={(v) => updateField('parent_code', v)}
                options={parentOptions}
                placeholder="不选则为顶级"
              />
            </Form.Item>
                        <Form.Item
              label="路由路径"
              name="path"
              required={form.type === 'menu'}
              rules={[
                {
                  required: form.type === 'menu',
                  message: '菜单类型必须填写前端路由路径',
                },
              ]}
            >
              <Input
                value={form.path}
                onChange={(e) => updateField('path', e.target.value)}
                placeholder="如 /items"
                maxLength={255}
              />
            </Form.Item>
                        <Form.Item
              label="图标名"
              name="icon"
            >
              <Input
                value={form.icon}
                onChange={(e) => updateField('icon', e.target.value)}
                placeholder="如 Package（lucide 图标名）"
                maxLength={64}
              />
            </Form.Item>
                        <Form.Item
              label="排序"
              name="sort"
            >
              <Input
                type="number"
                value={form.sort}
                onChange={(e) => updateField('sort', e.target.value)}
              />
            </Form.Item>
          </div>
          </Form>

          <div className="flex flex-wrap gap-4 rounded-lg border border-slate-200 dark:border-slate-700 p-3">
            <label className="flex items-center gap-2 cursor-pointer text-sm text-slate-600 dark:text-slate-300">
              <Checkbox
                checked={form.visible}
                onChange={(e) => updateField('visible', e.target.checked)}
              />
              在侧边栏显示
            </label>
            <label className="flex items-center gap-2 cursor-pointer text-sm text-slate-600 dark:text-slate-300">
              <Checkbox
                checked={form.admin_only}
                onChange={(e) => updateField('admin_only', e.target.checked)}
              />
              仅超管可见
            </label>
            <label className="flex items-center gap-2 cursor-pointer text-sm text-slate-600 dark:text-slate-300">
              <Checkbox
                checked={form.is_viewable}
                onChange={(e) => updateField('is_viewable', e.target.checked)}
              />
              只读查看类
            </label>
            <label className="flex items-center gap-2 cursor-pointer text-sm text-slate-600 dark:text-slate-300">
              <Checkbox
                checked={form.enabled}
                onChange={(e) => updateField('enabled', e.target.checked)}
              />
              启用
            </label>
            {form.type === 'menu' && (
              <label
                className="flex items-center gap-2 cursor-pointer text-sm text-slate-600 dark:text-slate-300"
                title="开启后切换菜单不卸载该页面，页面状态与已加载数据保留"
              >
                <Checkbox
                  checked={form.keep_alive}
                  onChange={(e) => updateField('keep_alive', e.target.checked)}
                />
                页面缓存（切换不卸载）
              </label>
            )}
          </div>
        </Modal>
      )}

      {deleteTarget && (
        <ConfirmModal
          isOpen={!!deleteTarget}
          type="danger"
          title="删除权限点"
          message={`确定删除「${deleteTarget.name}」？删除后该权限点将从所有角色中移除，且不可恢复。`}
          confirmText="删除"
          onConfirm={handleDelete}
          onCancel={() => setDeleteTarget(null)}
          loading={saving}
        />
      )}
    </div>
  )
}

export default Permissions