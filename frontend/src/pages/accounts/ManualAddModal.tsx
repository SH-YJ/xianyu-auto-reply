/**
 * 手动输入Cookie添加账号弹窗组件
 *
 * 功能：
 * 1. 手动输入账号ID与完整Cookie，调用 addAccount 接口添加账号
 *
 * 说明：
 * - 无账号触发状态，由父组件按条件挂载（open 默认 true）；关闭后组件卸载，表单状态自动清空
 * - 创建成功后通过 onCreated 通知父组件刷新账号列表
 */
import { useState } from 'react'
import { Button } from '@/components/common/form/Button'
import { Input } from '@/components/common/form/Input'
import { Form } from '@/components/common/form/Form'
import { Modal } from '@/components/common/feedback/Modal'
import type { FormEvent } from 'react'
import { Loader2 } from 'lucide-react'
import { addAccount } from '@/api/accounts/accounts'
import FieldHint from '@/components/common/form/FieldHint'
import { useUIStore } from '@/store/uiStore'

interface Props {
  /** 是否打开；父组件按条件挂载时可不传（默认 true） */
  open?: boolean
  onClose: () => void
  onCreated: () => void | Promise<void>
}

export function ManualAddModal({ open = true, onClose, onCreated }: Props) {
  const addToast = useUIStore((s) => s.addToast)
  const [form] = Form.useForm()
  const [manualAccountId, setManualAccountId] = useState('')
  const [manualCookie, setManualCookie] = useState('')
  const [manualLoading, setManualLoading] = useState(false)

  const handleManualAdd = async (e: FormEvent) => {
    e.preventDefault()
    // Ant 风格：提交时统一校验，错误直接显示在对应控件下方
    if (!form.validate()) return

    setManualLoading(true)
    try {
      const result = await addAccount({
        id: manualAccountId.trim(),
        cookie: manualCookie.trim(),
      })
      // 后端返回 {msg: 'success'} 或 {success: true}
      if (result.success || result.msg === 'success') {
        addToast({ type: 'success', message: '账号添加成功' })
        onClose()
        void onCreated()
      } else {
        addToast({ type: 'error', message: result.message || result.detail || '添加失败' })
      }
    } catch (error: unknown) {
      // 获取后端返回的错误信息
      const axiosError = error as { response?: { data?: { detail?: string; message?: string } } }
      const errorMessage = axiosError.response?.data?.detail || axiosError.response?.data?.message || '添加账号失败'
      addToast({ type: 'error', message: errorMessage })
    } finally {
      setManualLoading(false)
    }
  }

  if (!open) return null

  return (
        <Modal
      open
      title="手动输入Cookie"
      onCancel={onClose}
      className="max-w-md"
      bodyClassName="space-y-4"
      footer={
        <>
          <Button type="default" onClick={onClose} disabled={manualLoading}>
            取消
          </Button>
          <Button type="primary" onClick={handleManualAdd} disabled={manualLoading}>
            {manualLoading ? (
              <span className="flex items-center gap-2 justify-center">
                <Loader2 className="w-4 h-4 animate-spin" />
                添加中...
              </span>
            ) : (
              '添加账号'
            )}
          </Button>
        </>
      }
    >
      <Form form={form}>
            <Form.Item
        label="账号ID(随便输入)"
        name="accountId"
        required
        rules={[{ required: true, message: '请输入账号ID' }]}
      >
        <Input
          type="text"
          value={manualAccountId}
          onChange={(e) => setManualAccountId(e.target.value)}
          placeholder="请输入账号ID（如手机号或用户名）"
          autoFocus
        />
      </Form.Item>
            <Form.Item
        label="Cookie"
        name="cookie"
        required
        rules={[{ required: true, message: '请输入Cookie' }]}
      >
        <Input.TextArea
          value={manualCookie}
          onChange={(e) => setManualCookie(e.target.value)}
          className="h-28 resize-none font-mono text-xs"
          placeholder="请粘贴完整的Cookie值"
        />
        <FieldHint>可从浏览器开发者工具中获取Cookie</FieldHint>
      </Form.Item>
      </Form>
    </Modal>
  )
}
