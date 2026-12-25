/**
 * 编辑账号弹窗组件
 *
 * 功能：
 * 1. 编辑账号备注、Cookie、暂停时间
 * 2. 配置自动登录信息（用户名、密码、显示浏览器），Cookie 失效时系统自动重登
 *
 * 说明：
 * - 表单初始值来自父组件传入的账号详情（account），组件按条件挂载，关闭即销毁表单状态
 * - account 为 null 时（父组件保证仅在传入账号后渲染）不渲染任何内容
 */
import { useState } from 'react'
import { Checkbox } from '@/components/common/form/Checkbox'
import { Button } from '@/components/common/form/Button'
import { Input } from '@/components/common/form/Input'
import { Form } from '@/components/common/form/Form'
import { Modal } from '@/components/common/feedback/Modal'
import type { FormEvent } from 'react'
import { Loader2, Clock, Key } from 'lucide-react'
import { updateAccountRemark, updateAccountCookie, updateAccountPauseDuration, updateAccountLoginInfo } from '@/api/accounts/accounts'
import FieldHint from '@/components/common/form/FieldHint'
import { useUIStore } from '@/store/uiStore'
import type { AccountDetail } from '@/types'

interface Props {
  account: AccountDetail | null
  onClose: () => void
  onSaved: () => void | Promise<void>
}

export function EditAccountModal({ account, onClose, onSaved }: Props) {
  const addToast = useUIStore((s) => s.addToast)
  const [editNote, setEditNote] = useState(account?.note || '')
  const [editCookie, setEditCookie] = useState(account?.cookie || '')
  const [editPauseDuration, setEditPauseDuration] = useState(
    Math.max(0, Math.min(1440, account?.pause_duration || 0)),
  )
  const [editUsername, setEditUsername] = useState(account?.username || '')
  const [editPassword, setEditPassword] = useState(account?.login_password || '')
  const [editPasswordVisible, setEditPasswordVisible] = useState(false)
  const [editShowBrowser, setEditShowBrowser] = useState(account?.show_browser || false)
  const [editSaving, setEditSaving] = useState(false)

  if (!account) return null

  const handleEditSubmit = async (e: FormEvent) => {
    e.preventDefault()

    setEditSaving(true)
    try {
      // 分别调用不同的 API 更新不同字段
      const promises: Promise<unknown>[] = []

      // 更新备注
      if (editNote.trim() !== (account.note || '')) {
        promises.push(updateAccountRemark(account.id, editNote.trim()))
      }

      // 更新 Cookie 值（清空后保存 = 删除 Cookie；未动 = 不发送）
      if (editCookie.trim() !== (account.cookie || '')) {
        promises.push(updateAccountCookie(account.id, editCookie.trim()))
      }

      // 更新暂停时间
      if (editPauseDuration !== (account.pause_duration || 0)) {
        promises.push(updateAccountPauseDuration(account.id, editPauseDuration))
      }

      // 更新登录信息（用户名、密码、显示浏览器）
      const loginInfoChanged =
        editUsername !== (account.username || '') ||
        editPassword !== (account.login_password || '') ||
        editShowBrowser !== (account.show_browser || false)

      if (loginInfoChanged) {
        promises.push(updateAccountLoginInfo(account.id, {
          username: editUsername,
          login_password: editPassword,
          show_browser: editShowBrowser,
        }))
      }

      await Promise.all(promises)
      addToast({ type: 'success', message: '账号信息已更新' })
      onClose()
      void onSaved()
    } catch {
      addToast({ type: 'error', message: '保存失败' })
    } finally {
      setEditSaving(false)
    }
  }

  return (
        <Modal
      open
      title="编辑账号"
      onCancel={onClose}
      className="max-w-md"
      bodyClassName="space-y-4"
      footer={
        <>
          <Button type="default" onClick={onClose} disabled={editSaving}>
            取消
          </Button>
          <Button type="primary" onClick={handleEditSubmit} disabled={editSaving}>
            {editSaving ? (
              <span className="flex items-center gap-2 justify-center">
                <Loader2 className="w-4 h-4 animate-spin" />
                保存中...
              </span>
            ) : (
              '保存'
            )}
          </Button>
        </>
      }
    >
            <Form.Item
        label="账号ID"
      >
        <Input
          type="text"
          value={account.id}
          disabled
          className="bg-slate-100 dark:bg-slate-700"
        />
      </Form.Item>
            <Form.Item
        label="备注"
      >
        <Input
          type="text"
          value={editNote}
          onChange={(e) => setEditNote(e.target.value)}
          placeholder="添加备注信息"
        />
      </Form.Item>
            <Form.Item
        label="Cookie"
      >
        <Input.TextArea
          value={editCookie}
          onChange={(e) => setEditCookie(e.target.value)}
          className="h-20 resize-none font-mono text-xs"
          placeholder="更新Cookie值"
        />
        <FieldHint>
          {editCookie === (account.cookie || '')
            ? '已配置（回显已脱敏）；不动 = 保留，清空后保存 = 删除，输入新值 = 覆盖'
            : `新 Cookie 长度: ${editCookie.length} 字符`}
        </FieldHint>
      </Form.Item>

      {/* 暂停时间 */}
            <Form.Item
        label={<><Clock className="w-4 h-4 text-amber-500" />
          暂停时间（分钟）</>}
      >
        <Input
          type="number"
          value={editPauseDuration}
          onChange={(e) => setEditPauseDuration(Math.max(0, Math.min(1440, parseInt(e.target.value) || 0)))}
          placeholder="0"
        />
        <FieldHint>检测到手动发出消息后，自动回复暂停的时间。设置为0表示不暂停。</FieldHint>
      </Form.Item>

      {/* 登录信息设置 */}
      <div className="border-t border-slate-100 dark:border-slate-700 pt-4 mt-2">
        <h3 className="text-sm font-medium text-slate-700 dark:text-slate-300 mb-3 flex items-center gap-2">
          <Key className="w-4 h-4 text-blue-500" />
          自动登录设置
        </h3>
        <p className="text-xs text-slate-500 dark:text-slate-400 mb-3">
          配置后，当Cookie失效时系统会自动尝试使用账号密码重新登录
        </p>

        <div className="space-y-3">
                    <Form.Item
            label="登录用户名(手机号)"
          >
            <Input
              type="text"
              value={editUsername}
              onChange={(e) => setEditUsername(e.target.value)}
              placeholder="闲鱼账号/手机号"
            />
          </Form.Item>
                    <Form.Item
            label="登录密码"
          >
            <div className="relative">
              <Input.Password
                value={editPassword}
                onChange={(e) => setEditPassword(e.target.value)}
                className="pr-10"
                placeholder="不动则保留；清空后保存 = 删除" visible={editPasswordVisible} onVisibleChange={setEditPasswordVisible} />
            </div>
          </Form.Item>
          <label className="flex items-center gap-2 text-sm text-slate-600 dark:text-slate-300">
            <Checkbox
              checked={editShowBrowser}
              onChange={(e) => setEditShowBrowser(e.target.checked)}
            />
            显示浏览器(只有Windows源码部署用)
          </label>
        </div>
      </div>
    </Modal>
  )
}
