/**
 * AI 铺货配置表单
 *
 * 功能：
 * 1. 新增/编辑一套 AI 铺货配置（文案接口必填，图片接口按开关显示）
 * 2. 密钥统一用公共 <Input.Password />，编辑时留空表示不修改
 * 3. 支持从服务商拉取模型列表辅助填写模型名称
 */
import { useState } from 'react'
import { Checkbox } from '@/components/common/form/Checkbox'
import { Button } from '@/components/common/form/Button'
import { Input } from '@/components/common/form/Input'
import { Form } from '@/components/common/form/Form'
import { Loader2, RefreshCw, X } from 'lucide-react'
import {
  createAiListingConfig,
  getAiListingModels,
  updateAiListingConfig,
  type AiListingConfig,
  type AiListingConfigParams,
} from '@/api/publish/aiListing'
import { Select } from '@/components/common/form/Select'
import FieldHint from '@/components/common/form/FieldHint'
import { useUIStore } from '@/store/uiStore'
import { getApiErrorMessage } from '@/utils/apiError'
import { clampNumberInput } from '@/utils/number'

/** 新增时的表单默认值 */
const defaultForm: AiListingConfigParams = {
  name: '',
  provider_type: 'openai_compatible',
  text_base_url: '',
  text_api_key: '',
  text_model: '',
  text_temperature: 0.7,
  text_max_tokens: 2048,
  prompt_template: '',
  image_enabled: false,
  image_base_url: '',
  image_api_key: '',
  image_model: '',
  image_size: '1024x1024',
  image_count: 1,
}

/** 把已保存的配置转成表单值（密钥不回填，留空表示不修改） */
function configToForm(config: AiListingConfig): AiListingConfigParams {
  return {
    name: config.name,
    provider_type: config.provider_type,
    text_base_url: config.text_base_url,
    text_api_key: '',
    text_model: config.text_model,
    text_temperature: config.text_temperature,
    text_max_tokens: config.text_max_tokens,
    prompt_template: config.prompt_template,
    image_enabled: config.image_enabled,
    image_base_url: config.image_base_url,
    image_api_key: '',
    image_model: config.image_model,
    image_size: config.image_size,
    image_count: config.image_count,
  }
}

interface AiListingConfigFormProps {
  /** 编辑的配置；为 null 表示新增 */
  config: AiListingConfig | null
  /** 保存成功回调 */
  onSaved: () => void
  /** 返回列表回调 */
  onCancel: () => void
}

export function AiListingConfigForm({ config, onSaved, onCancel }: AiListingConfigFormProps) {
  const addToast = useUIStore((s) => s.addToast)
  const isEdit = Boolean(config)
  const [configForm] = Form.useForm()

  const [form, setForm] = useState<AiListingConfigParams>(config ? configToForm(config) : defaultForm)
  const [saving, setSaving] = useState(false)
  const [models, setModels] = useState<Array<{ id: string; name: string }>>([])
  const [loadingModels, setLoadingModels] = useState(false)

  const handleLoadModels = async () => {
    // 拉取模型只依赖文案接口地址，单独标红该项，不校验其它字段
    if (!form.text_base_url.trim()) {
      configForm.setFieldError('text_base_url', '请先填写文案接口地址')
      return
    }
    setLoadingModels(true)
    try {
      const res = await getAiListingModels({
        provider_type: form.provider_type,
        base_url: form.text_base_url.trim(),
        api_key: form.text_api_key.trim() || undefined,
        config_id: config?.id,
      })
      if (!res.success || !res.data) {
        addToast({ type: 'error', message: res.message || '拉取模型列表失败' })
        return
      }
      setModels(res.data.models)
      addToast({ type: 'success', message: `已获取 ${res.data.models.length} 个模型` })
    } catch (error) {
      addToast({ type: 'error', message: getApiErrorMessage(error, '拉取模型列表失败') })
    } finally {
      setLoadingModels(false)
    }
  }

  const handleSave = async () => {
    // Ant 风格：提交时统一校验，错误直接显示在对应控件下方
    if (!configForm.validate()) {
      return
    }

    setSaving(true)
    try {
      const res = config ? await updateAiListingConfig(config.id, form) : await createAiListingConfig(form)
      if (!res.success) {
        addToast({ type: 'error', message: res.message || '保存配置失败' })
        return
      }
      addToast({ type: 'success', message: res.message || '配置已保存' })
      onSaved()
    } catch (error) {
      addToast({ type: 'error', message: getApiErrorMessage(error, '保存配置失败') })
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between">
        <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
          {isEdit ? '编辑配置' : '新增配置'}
        </h3>
        <Button type="default" size="sm" onClick={onCancel} disabled={saving}>
          <X className="w-3.5 h-3.5" />返回列表
        </Button>
      </div>

      <Form form={configForm} className="space-y-4">
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <Form.Item
            label="配置名称"
            name="name"
            required
            rules={[{ required: true, message: '请填写配置名称' }]}
          >
          <Input
            placeholder="如：数码配件文案"
            value={form.name}
            onChange={e => setForm({ ...form, name: e.target.value })}
          />
        </Form.Item>
                <Form.Item
            label="文案接口地址"
            name="text_base_url"
            required
            rules={[{ required: true, message: '请填写文案接口地址' }]}
          >
          <Input
            placeholder="https://dashscope.aliyuncs.com/compatible-mode/v1"
            value={form.text_base_url}
            onChange={e => setForm({ ...form, text_base_url: e.target.value })}
          />
        </Form.Item>
                <Form.Item
            label={<>文案接口密钥{isEdit && <FieldHint inline>（留空表示不修改）</FieldHint>}</>}
            name="text_api_key"
            required={!isEdit}
            rules={[{ required: !isEdit, message: '请填写文案接口密钥' }]}
          >
          <Input.Password
            value={form.text_api_key}
            onChange={(event) => setForm({ ...form, text_api_key: event.target.value })}
            placeholder={isEdit ? '留空则沿用已保存的密钥' : '请输入密钥'}
          />
        </Form.Item>
                <Form.Item
            label="文案模型"
            name="text_model"
            required
            rules={[{ required: true, message: '请填写文案模型' }]}
          >
          <div className="flex gap-2">
            <Input
              className="flex-1"
              placeholder="如：qwen-plus"
              value={form.text_model}
              onChange={e => setForm({ ...form, text_model: e.target.value })}
            />
            <Button type="default" size="sm" onClick={handleLoadModels} disabled={loadingModels}>
              {loadingModels ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <RefreshCw className="w-3.5 h-3.5" />}
              模型
            </Button>
          </div>
          {models.length > 0 && (
            <Select
              value={form.text_model}
              onChange={value => setForm({ ...form, text_model: value })}
              options={[
...models.map(model => ({ value: model.id, label: model.name, key: model.id })),
              ]}
              placeholder="请选择模型"
            />
          )}
        </Form.Item>
      </div>

      <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                <Form.Item
          label="温度"
        >
          <Input
            type="number" step="0.1" min="0" max="2"
            value={form.text_temperature}
            onChange={e => setForm({ ...form, text_temperature: clampNumberInput(e.target.value, 0, 2, 0.7) })}
          />
        </Form.Item>
                <Form.Item
          label="最大 token"
        >
          <Input
            type="number" min="256" max="32768"
            value={form.text_max_tokens}
            onChange={e => setForm({ ...form, text_max_tokens: clampNumberInput(e.target.value, 256, 32768, 2048) })}
          />
        </Form.Item>
      </div>

            <Form.Item
        label={<>提示词模板<FieldHint inline>（可空，支持 {'{count}'} {'{keyword}'} {'{hints}'} 占位符）</FieldHint></>}
      >
        <Input.TextArea
          className="min-h-[80px]"
          placeholder="留空则使用内置模板"
          value={form.prompt_template || ''}
          onChange={e => setForm({ ...form, prompt_template: e.target.value })}
        />
      </Form.Item>

      <div className="rounded-lg border border-slate-200 dark:border-slate-700 p-3 space-y-3">
        <label className="checkbox-label">
          <Checkbox
            checked={form.image_enabled}
            onChange={e => setForm({ ...form, image_enabled: e.target.checked })}
          />
          <span>启用 AI 图片生成（关闭时使用启动任务时选择的兜底图片）</span>
        </label>

        {form.image_enabled && (
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                        <Form.Item
                label="图片接口地址"
                name="image_base_url"
                required
                rules={[{ required: true, message: '启用AI图片生成时请填写图片接口地址' }]}
              >
              <Input placeholder="https://api.example.com/v1"
                value={form.image_base_url || ''}
                onChange={e => setForm({ ...form, image_base_url: e.target.value })}
              />
            </Form.Item>
                        <Form.Item
                label={<>图片接口密钥{isEdit && <FieldHint inline>（留空表示不修改）</FieldHint>}</>}
              >
              <Input.Password
                value={form.image_api_key}
                onChange={(event) => setForm({ ...form, image_api_key: event.target.value })}
                placeholder={isEdit ? '留空则沿用已保存的密钥' : '请输入密钥'}
              />
            </Form.Item>
                        <Form.Item
                label="图片模型"
                name="image_model"
                required
                rules={[{ required: true, message: '启用AI图片生成时请填写图片模型' }]}
              >
              <Input placeholder="如：wanx-v1"
                value={form.image_model || ''}
                onChange={e => setForm({ ...form, image_model: e.target.value })}
              />
            </Form.Item>
            <div className="grid grid-cols-2 gap-3">
                            <Form.Item
                label="图片尺寸"
              >
                <Input placeholder="1024x1024"
                  value={form.image_size}
                  onChange={e => setForm({ ...form, image_size: e.target.value })}
                />
              </Form.Item>
                            <Form.Item
                label="每条张数"
              >
                <Input
                  type="number" min="1" max="9"
                  value={form.image_count}
                  onChange={e => setForm({ ...form, image_count: clampNumberInput(e.target.value, 1, 9, 1) })}
                />
              </Form.Item>
            </div>
          </div>
        )}
      </div>
      </Form>

      <div className="flex justify-end gap-2">
        <Button type="default" onClick={onCancel} disabled={saving}>取消</Button>
        <Button type="primary" onClick={handleSave} disabled={saving}>
          {saving ? <><Loader2 className="w-4 h-4 animate-spin" />保存中...</> : '保存配置'}
        </Button>
      </div>
    </div>
  )
}

export default AiListingConfigForm


