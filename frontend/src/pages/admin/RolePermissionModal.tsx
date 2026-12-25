import { useEffect, useState } from 'react'
import { Tag } from '@/components/common/display/Tag'
import { Button } from '@/components/common/form/Button'
import { Modal } from '@/components/common/feedback/Modal'
import { Loader2, Check, ChevronRight, ChevronDown, Save, Folder, Menu as MenuIcon, MousePointerClick } from 'lucide-react'
import {
  getPermissionTree,
  updateRole,
  type PermissionNode,
  type RbacRole,
} from '@/api/system/admin'
import { useUIStore } from '@/store/uiStore'
import { getApiErrorMessage } from '@/utils/request'
import { cn } from '@/utils/cn'

/**
 * 角色授权 Modal
 *
 * 以树形结构展示全部权限点（目录 -> 菜单 -> 按钮），勾选后保存到角色。
 * 保存规则：父节点全选时只存父级 code（覆盖未来新增子项），否则存具体叶子 code。
 */

interface Props {
  role: RbacRole
  onClose: () => void
  onSaved: () => void
}

/** 收集某节点下的全部叶子 code（按钮 + 无子节点的菜单） */
function collectLeaves(node: PermissionNode): string[] {
  if (node.children.length === 0) {
    return node.type === 'button' || node.type === 'menu' ? [node.code] : []
  }
  return node.children.flatMap((child) => collectLeaves(child))
}

export function RolePermissionModal({ role, onClose, onSaved }: Props) {
  const addToast = useUIStore((s) => s.addToast)
  const [tree, setTree] = useState<PermissionNode[]>([])
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [granted, setGranted] = useState<Set<string>>(new Set())
  const [expanded, setExpanded] = useState<Set<string>>(new Set())

  const isLocked = role.code === 'ADMIN'

  useEffect(() => {
    let cancelled = false
    const load = async () => {
      setLoading(true)
      try {
        const result = await getPermissionTree()
        if (!cancelled && result.success && result.data) {
          setTree(result.data.tree)
          // 默认展开所有目录
          setExpanded(new Set(result.data.tree.map((n) => n.code)))
        }
      } catch (error) {
        if (!cancelled) {
          addToast({ type: 'error', message: getApiErrorMessage(error, '加载权限树失败') })
        }
      } finally {
        if (!cancelled) setLoading(false)
      }
    }
    load()
    return () => {
      cancelled = true
    }
  }, [addToast])

  // 角色已有权限 -> 展开成叶子集合
  useEffect(() => {
    if (tree.length === 0) return
    const next = new Set<string>()
    const walk = (nodes: PermissionNode[], parentGranted: boolean) => {
      for (const node of nodes) {
        const selfGranted = parentGranted || role.permissions.includes(node.code)
        if (node.children.length === 0) {
          if (selfGranted) next.add(node.code)
        } else {
          walk(node.children, selfGranted)
        }
      }
    }
    walk(tree, false)
    setGranted(next)
  }, [tree, role])

  const toggleExpanded = (code: string) => {
    setExpanded((current) => {
      const next = new Set(current)
      if (next.has(code)) next.delete(code)
      else next.add(code)
      return next
    })
  }

  const toggleNode = (node: PermissionNode) => {
    if (isLocked) return
    const leaves = collectLeaves(node)
    if (leaves.length === 0) return
    const allOn = leaves.every((code) => granted.has(code))
    setGranted((current) => {
      const next = new Set(current)
      for (const code of leaves) {
        if (allOn) next.delete(code)
        else next.add(code)
      }
      return next
    })
  }

  /** 收敛为提交用的 code 列表：子节点全选时只存父级 code
   *
   * 目录（dir:xxx）不参与收敛：目录 code 在权限判定里不覆盖任何模块，
   * 只存目录会导致用户「有目录没有菜单」，因此目录永远展开到下级菜单。
   */
  const collectCodes = (): string[] => {
    const codes: string[] = []
    const walk = (node: PermissionNode) => {
      const leaves = collectLeaves(node)
      if (leaves.length === 0) return
      const grantedLeaves = leaves.filter((code) => granted.has(code))
      if (grantedLeaves.length === 0) return
      if (node.type !== 'directory' && grantedLeaves.length === leaves.length) {
        codes.push(node.code)
      } else if (node.children.length === 0) {
        codes.push(node.code)
      } else {
        node.children.forEach(walk)
      }
    }
    tree.forEach(walk)
    return codes
  }

  const handleSave = async () => {
    if (isLocked) return
    setSaving(true)
    try {
      const result = await updateRole(role.id, { permission_codes: collectCodes() })
      if (!result.success) {
        addToast({ type: 'error', message: result.message || '保存权限失败' })
        return
      }
      addToast({ type: 'success', message: result.message || '权限保存成功' })
      onSaved()
      onClose()
    } catch (error) {
      addToast({ type: 'error', message: getApiErrorMessage(error, '保存权限失败') })
    } finally {
      setSaving(false)
    }
  }

  const totalSelected = granted.size

  const renderNode = (node: PermissionNode, depth: number): React.ReactNode => {
    const leaves = collectLeaves(node)
    const allOn = leaves.length > 0 && leaves.every((code) => granted.has(code))
    const someOn = leaves.some((code) => granted.has(code))
    const hasChildren = node.children.length > 0
    const isExpanded = expanded.has(node.code)
    const NodeIcon =
      node.type === 'directory' ? Folder : node.type === 'button' ? MousePointerClick : MenuIcon

    return (
      <div key={node.code}>
        <div
          className="flex items-center gap-1.5 rounded px-1 py-1 hover:bg-slate-50 dark:hover:bg-slate-700/40"
          style={{ paddingLeft: depth * 18 + 4 }}
        >
          <Button type="ghost"
            onClick={() => hasChildren && toggleExpanded(node.code)}
            className={cn(
              'flex-shrink-0 rounded !p-0.5 text-slate-400 hover:text-slate-600 dark:hover:text-slate-200',
              !hasChildren && 'invisible'
            )}
          >
            {isExpanded ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
          </Button>
          <TreeCheckbox
            checked={allOn}
            indeterminate={!allOn && someOn}
            disabled={isLocked || leaves.length === 0}
            onChange={() => toggleNode(node)}
          />
          <NodeIcon className="h-3.5 w-3.5 flex-shrink-0 text-slate-400" />
          <span
            className={cn(
              'text-sm',
              node.type === 'directory'
                ? 'font-semibold text-slate-700 dark:text-slate-200'
                : 'text-slate-600 dark:text-slate-300'
            )}
          >
            {node.name}
          </span>
          {node.type === 'menu' && (
            <span className="font-mono text-[10px] text-slate-400">{node.code}</span>
          )}
          {node.admin_only && (
            <Tag color="amber" >仅超管</Tag>
          )}
        </div>
        {hasChildren && isExpanded && (
          <div>{node.children.map((child) => renderNode(child, depth + 1))}</div>
        )}
      </div>
    )
  }

  return (
        <Modal
      open
      title={<>配置权限： {role.name}</>}
      onCancel={onClose}
      className="max-w-3xl"
      footer={
        <>
          <span className="mr-auto text-xs text-slate-400">已选 {totalSelected} 项</span>
          <Button type="default" onClick={onClose} disabled={saving}>
            取消
          </Button>
          <Button type="primary" onClick={handleSave} disabled={saving || isLocked || loading}>
            {saving ? <Loader2 className="w-4 h-4 animate-spin" /> : <Save className="w-4 h-4" />}
            保存权限
          </Button>
        </>
      }
    >
      {isLocked && (
        <div className="mb-3 rounded-lg border border-amber-300 dark:border-amber-600 bg-amber-50 dark:bg-amber-900/20 p-3 text-sm text-amber-700 dark:text-amber-300">
          超级管理员在代码中硬编码全部权限，此处仅供查看。
        </div>
      )}

      {loading ? (
        <div className="flex items-center justify-center py-12">
          <Loader2 className="w-6 h-6 animate-spin text-slate-400" />
        </div>
      ) : tree.length === 0 ? (
        <p className="py-8 text-center text-sm text-slate-400">暂无权限点</p>
      ) : (
        <div className="max-h-[60vh] overflow-y-auto rounded-lg border border-slate-200 p-2 dark:border-slate-700">
          {tree.map((node) => renderNode(node, 0))}
        </div>
      )}
    </Modal>
  )
}

function TreeCheckbox({
  checked,
  indeterminate = false,
  disabled = false,
  onChange,
}: {
  checked: boolean
  indeterminate?: boolean
  disabled?: boolean
  onChange: () => void
}) {
  return (
    <button
      type="button"
      role="checkbox"
      aria-checked={indeterminate ? 'mixed' : checked}
      disabled={disabled}
      onClick={onChange}
      className={cn(
        'flex h-4 w-4 flex-shrink-0 items-center justify-center rounded border transition-colors',
        checked || indeterminate
          ? 'border-blue-500 bg-blue-500 text-white hover:bg-blue-600'
          : 'border-slate-300 bg-white hover:border-blue-400 dark:border-slate-600 dark:bg-slate-800',
        disabled && 'cursor-not-allowed opacity-50'
      )}
    >
      {indeterminate ? (
        <span className="h-0.5 w-2 rounded bg-white" />
      ) : checked ? (
        <Check className="h-3 w-3" />
      ) : null}
    </button>
  )
}

export default RolePermissionModal
