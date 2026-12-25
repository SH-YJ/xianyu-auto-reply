/**
 * 个人地址表单弹窗
 *
 * 功能：
 * 1. 新增个人地址
 * 2. 编辑个人地址
 */
import { useState } from 'react'
import { Button } from '@/components/common/form/Button'
import { Input } from '@/components/common/form/Input'
import { Form } from '@/components/common/form/Form'
import { Modal } from '@/components/common/feedback/Modal'
import { Loader2 } from 'lucide-react'
import { createPersonalAddress, updatePersonalAddress, type PersonalAddress } from '@/api/publish/personalAddresses'
import { Loading } from '@/components/common/feedback/Loading'
import FieldHint from '@/components/common/form/FieldHint'
import { useUIStore } from '@/store/uiStore'
import { getApiErrorMessage } from '@/utils/apiError'

interface PersonalAddressFormModalProps {
  initial?: PersonalAddress | null
  onClose: () => void
  onSaved: (address: PersonalAddress, mode: 'create' | 'update') => void
}

export function PersonalAddressFormModal({ initial, onClose, onSaved }: PersonalAddressFormModalProps) {
  const addToast = useUIStore((s) => s.addToast)
  const [form] = Form.useForm()
  const isEditMode = Boolean(initial)
  const [saving, setSaving] = useState(false)
  const [address, setAddress] = useState<string>(initial?.address ?? '')

  const handleSubmit = async () => {
    // Ant 风格：提交时统一校验，错误直接显示在地址输入框下方
    if (!form.validate()) {
      return
    }
    const trimmed = address.trim()

    setSaving(true)
    try {
      const result = isEditMode && initial
        ? await updatePersonalAddress(initial.id, trimmed)
        : await createPersonalAddress(trimmed)

      if (!result.success || !result.data?.address) {
        addToast({ type: 'error', message: result.message || (isEditMode ? '保存个人地址失败' : '创建个人地址失败') })
        return
      }

      addToast({
        type: 'success',
        message: result.message || (isEditMode ? '个人地址保存成功' : '个人地址创建成功'),
      })
      onSaved(result.data.address, isEditMode ? 'update' : 'create')
    } catch (error) {
      addToast({ type: 'error', message: getApiErrorMessage(error, isEditMode ? '保存个人地址失败' : '创建个人地址失败') })
    } finally {
      setSaving(false)
    }
  }

  return (
        <>
      {saving && <Loading fullScreen text={isEditMode ? '正在保存个人地址...' : '正在创建个人地址...'} />}
    <Modal
      open
      title={<>
{isEditMode ? '编辑个人地址' : '新增个人地址'}
</>}
      onCancel={onClose}
      className="max-w-2xl"
      footer={
        <>
          <Button type="default" onClick={onClose} disabled={saving}>取消</Button>
          <Button type="primary" onClick={handleSubmit} disabled={saving}>
            {saving && <Loader2 className="w-4 h-4 animate-spin" />}
            {isEditMode ? '保存修改' : '确认新增'}
          </Button>
        </>
      }
    >
      <Form form={form} className="space-y-4">
                <Form.Item
          label={<>地址</>}
          name="address"
          required
          rules={[
            { required: true, message: '请填写地址' },
            {
              validator: (value) => (String(value ?? '').trim() ? undefined : '请填写地址'),
            },
          ]}
        >
          <Input
            placeholder="如：北京市朝阳区"
            value={address}
            onChange={(e) => setAddress(e.target.value)}
          />
          <FieldHint>
            发布你名下账号的商品时，会优先随机使用个人地址库中的地址作为“宝贝所在地”。
          </FieldHint>
        </Form.Item>
      </Form>
    </Modal>
    </>
  )
}

export default PersonalAddressFormModal
