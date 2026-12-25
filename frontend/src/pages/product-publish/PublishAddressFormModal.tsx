/**
 * 随机地址表单弹窗
 *
 * 功能：
 * 1. 管理员新增随机地址
 * 2. 管理员编辑随机地址
 * 3. 配置账号范围、搜索关键词、期望文本和权重
 */
import { useState } from 'react'
import { Button } from '@/components/common/form/Button'
import { Input } from '@/components/common/form/Input'
import { Form } from '@/components/common/form/Form'
import { Modal } from '@/components/common/feedback/Modal'
import { Loader2 } from 'lucide-react'
import { createPublishAddress, updatePublishAddress, type PublishAddress } from '@/api/publish/publishAddresses'
import { Loading } from '@/components/common/feedback/Loading'
import FieldHint from '@/components/common/form/FieldHint'
import { useUIStore } from '@/store/uiStore'
import { getApiErrorMessage } from '@/utils/apiError'

interface PublishAddressFormModalProps {
  initial?: PublishAddress | null
  onClose: () => void
  onSaved: (address: PublishAddress, mode: 'create' | 'update') => void
}

interface PublishAddressFormState {
  address: string
}

const buildInitialState = (initial?: PublishAddress | null): PublishAddressFormState => ({
  address: initial?.address ?? initial?.search_keyword ?? '',
})

export function PublishAddressFormModal({ initial, onClose, onSaved }: PublishAddressFormModalProps) {
  const addToast = useUIStore((s) => s.addToast)
  const [addressForm] = Form.useForm()
  const isEditMode = Boolean(initial)
  const [saving, setSaving] = useState(false)
  const [form, setForm] = useState<PublishAddressFormState>(() => buildInitialState(initial))

  const handleSubmit = async () => {
    // Ant 风格：提交时统一校验，错误直接显示在地址输入框下方
    if (!addressForm.validate()) {
      return
    }

    setSaving(true)
    try {
      const payload = {
        address: form.address.trim(),
      }
      const result = isEditMode && initial
        ? await updatePublishAddress(initial.id, payload)
        : await createPublishAddress(payload)

      if (!result.success || !result.data?.address) {
        addToast({ type: 'error', message: result.message || (isEditMode ? '保存随机地址失败' : '创建随机地址失败') })
        return
      }

      addToast({
        type: 'success',
        message: result.message || (isEditMode ? '随机地址保存成功' : '随机地址创建成功'),
      })
      onSaved(result.data.address, isEditMode ? 'update' : 'create')
    } catch (error) {
      addToast({ type: 'error', message: getApiErrorMessage(error, isEditMode ? '保存随机地址失败' : '创建随机地址失败') })
    } finally {
      setSaving(false)
    }
  }

  return (
        <>
      {saving && <Loading fullScreen text={isEditMode ? '正在保存随机地址...' : '正在创建随机地址...'} />}
    <Modal
      open
      title={<>
{isEditMode ? '编辑随机地址' : '新增随机地址'}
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
      <Form form={addressForm} className="space-y-4">
        <div className="grid grid-cols-1 gap-4">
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
              value={form.address}
              onChange={(e) => setForm((prev) => ({ ...prev, address: e.target.value }))}
            />
            <FieldHint>
              发布时会把这里的内容输入到闲鱼“宝贝所在地”搜索框。
            </FieldHint>
          </Form.Item>
        </div>
      </Form>
    </Modal>
    </>
  )
}

export default PublishAddressFormModal
