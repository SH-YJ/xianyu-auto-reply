/**
 * AI 回复设置弹窗组件
 *
 * 功能：
 * 1. 打开时从接口加载账号的 AI 回复设置（服务商类型、API 地址/Key、模型、生效时间段、人工回复暂停、视觉识别等）
 * 2. 支持切换服务商（自动联动默认 API 地址）、拉取模型列表（下拉选择/手动输入）、测试 AI 连接
 * 3. 保存 AI 回复设置；启用 AI 回复前校验配置完整性
 */
import { useEffect, useState } from 'react'
import { Tag } from '@/components/common/display/Tag'
import { Loading } from '@/components/common/feedback/Loading'
import { Switch } from '@/components/common/form/Switch'
import { Button } from '@/components/common/form/Button'
import { Input } from '@/components/common/form/Input'
import { Form } from '@/components/common/form/Form'
import { Modal } from '@/components/common/feedback/Modal'
import { Loader2, Bot, RefreshCw, ChevronDown } from 'lucide-react'
import { getAIReplySettings, updateAIReplySettings, testAIConnection, fetchAIModels, AI_PROVIDER_OPTIONS, AI_PROVIDER_DEFAULT_BASE_URLS, type AIProviderType, type AIModelOption } from '@/api/accounts/accounts'
import { getApiErrorMessage } from '@/utils/request'
import { Select } from '@/components/common/form/Select'
import FieldHint from '@/components/common/form/FieldHint'
import { TimeRangePicker } from '@/components/common/form/TimeRangePicker'
import { useUIStore } from '@/store/uiStore'
import type { AccountDetail } from '@/types'

export interface AIConfigSnapshot {
  provider_type?: AIProviderType
  base_url?: string
  api_key?: string
  model_name?: string
}

export const getAIConfigMissingItems = (config: AIConfigSnapshot): string[] => {
  const providerType = config.provider_type || 'openai_compatible'
  const baseUrl = (config.base_url || '').trim()
  const apiKey = (config.api_key || '').trim()
  const modelName = (config.model_name || '').trim()
  const missingItems: string[] = []
  if (!baseUrl) missingItems.push('API地址')
  if (!apiKey) missingItems.push('API Key')
  if (providerType !== 'dashscope_app' && !modelName) missingItems.push('模型名称')
  if (providerType === 'dashscope_app' && baseUrl && (baseUrl.includes('{app_id}') || !baseUrl.includes('/apps/'))) {
    missingItems.push('DashScope应用地址')
  }
  return missingItems
}

export const getAIConfigIncompleteMessage = (missingItems: string[]): string => (
  `AI配置未填写完整，请先补全：${missingItems.join('、')}`
)

// 自定义提示词：后端 custom_prompts 仍存一个 JSON 字符串（key=意图名），
// 前端按意图拆成多个输入框展示/编辑；保存时转回 JSON，未列出的未知 key 原样保留
// 自定义提示词：后端 custom_prompts 仍存一个 JSON 字符串（key=意图名），
// 前端按意图拆成多个输入框展示/编辑；保存时转回 JSON，未列出的未知 key 原样保留。
// price/classify 意图当前不消费（议价固定拒绝、无分类意图），不再提供输入框；
// 存量配置里的这两个 key 会作为未知 key 原样保留，不丢数据
const CUSTOM_PROMPT_FIELDS: { key: string; label: string; hint?: string }[] = [
  { key: 'default', label: '默认提示词 (default)', hint: '常规咨询（商品介绍、物流、售后等）的系统提示词' },
  { key: 'tech', label: '技术提示词 (tech)', hint: '买家问功能/用法/参数/故障等使用类问题时使用' },
]

/** 解析 custom_prompts 原始 JSON：拆出已知字段与未知 key，并标记是否合法 */
const parseCustomPrompts = (raw: string): {
  fields: Record<string, string>
  unknown: Record<string, unknown>
  invalid: boolean
} => {
  if (!raw || !raw.trim()) return { fields: {}, unknown: {}, invalid: false }
  let obj: unknown
  try {
    obj = JSON.parse(raw)
  } catch {
    return { fields: {}, unknown: {}, invalid: true }
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    return { fields: {}, unknown: {}, invalid: true }
  }
  const knownKeys = new Set(CUSTOM_PROMPT_FIELDS.map((f) => f.key))
  const fields: Record<string, string> = {}
  const unknown: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(obj as Record<string, unknown>)) {
    if (knownKeys.has(key)) {
      if (typeof value === 'string') fields[key] = value
    } else {
      unknown[key] = value
    }
  }
  return { fields, unknown, invalid: false }
}

interface Props {
  account: AccountDetail
  onClose: () => void
  onSaved: () => void | Promise<void>
}

export function AiSettingsModal({ account, onClose, onSaved }: Props) {
  const addToast = useUIStore((s) => s.addToast)
  const [aiEnabled, setAiEnabled] = useState(false)
  const [aiProviderType, setAiProviderType] = useState<AIProviderType>('openai_compatible')
  const [aiApiUrl, setAiApiUrl] = useState('')
  const [aiApiKey, setAiApiKey] = useState('')
  const [aiModelName, setAiModelName] = useState('')
  // 自定义提示词：按意图拆分的输入框 + 未知 key 保留 + 原始 JSON 合法性
  const [aiCustomPromptFields, setAiCustomPromptFields] = useState<Record<string, string>>({})
  const [aiCustomPromptUnknown, setAiCustomPromptUnknown] = useState<Record<string, unknown>>({})
  const [aiCustomPromptsInvalid, setAiCustomPromptsInvalid] = useState(false)
  const [aiTimeRangeStart, setAiTimeRangeStart] = useState('')
  const [aiTimeRangeEnd, setAiTimeRangeEnd] = useState('')
  const [aiManualReplyPauseEnabled, setAiManualReplyPauseEnabled] = useState(false)
  const [aiManualReplyPauseMinutes, setAiManualReplyPauseMinutes] = useState(10)
  // 视觉识别：买家发来的图片传给视觉模型看图回复
  const [aiVisionEnabled, setAiVisionEnabled] = useState(false)
  const [aiSettingsSaving, setAiSettingsSaving] = useState(false)
  const [aiSettingsLoading, setAiSettingsLoading] = useState(true)
  const [aiTesting, setAiTesting] = useState(false)
  const [aiModelOptions, setAiModelOptions] = useState<AIModelOption[]>([])
  const [aiModelsLoading, setAiModelsLoading] = useState(false)
  const [showAiModelDropdown, setShowAiModelDropdown] = useState(false)
  // 是否按当前输入过滤模型列表：用户主动键入时为 true，点击展开按钮时为 false（显示全部）
  const [aiModelFilterByInput, setAiModelFilterByInput] = useState(false)
  // API Key 显示/隐藏切换
  const [showAiApiKey, setShowAiApiKey] = useState(false)

  useEffect(() => {
    loadSettings()
  }, [account.id])

  const loadSettings = async () => {
    setAiSettingsLoading(true)
    setAiModelOptions([])
    try {
      const settings = await getAIReplySettings(account.id)
      const providerType = (settings.provider_type as AIProviderType) || 'openai_compatible'
      setAiProviderType(providerType)
      setAiEnabled(settings.ai_enabled ?? settings.enabled ?? false)
      setAiApiUrl(settings.base_url ?? AI_PROVIDER_DEFAULT_BASE_URLS[providerType])
      setAiApiKey(settings.api_key ?? '')
      setAiModelName(settings.model_name ?? 'qwen-plus')
      const parsedCustomPrompts = parseCustomPrompts(settings.custom_prompts ?? '')
      setAiCustomPromptFields(parsedCustomPrompts.fields)
      setAiCustomPromptUnknown(parsedCustomPrompts.unknown)
      setAiCustomPromptsInvalid(parsedCustomPrompts.invalid)
      const formatTime = (t: string | undefined | null) => {
        if (!t) return ''
        const parts = t.split(':')
        return parts.length >= 2 ? `${parts[0].padStart(2, '0')}:${parts[1].padStart(2, '0')}` : t
      }
      setAiTimeRangeStart(formatTime(settings.ai_time_range_start))
      setAiTimeRangeEnd(formatTime(settings.ai_time_range_end))
      setAiManualReplyPauseEnabled(settings.manual_reply_ai_pause_enabled ?? false)
      setAiManualReplyPauseMinutes(settings.manual_reply_ai_pause_minutes ?? 10)
      setAiVisionEnabled(settings.vision_enabled ?? false)
    } catch (error) {
      const detail = getApiErrorMessage(error, '加载AI设置失败')
      addToast({ type: 'error', message: detail })
    } finally {
      setAiSettingsLoading(false)
    }
  }

  // 切换AI服务商类型时，自动联动默认API地址（如果当前地址为空或仍是其他服务商默认地址）
  const handleAIProviderChange = (next: AIProviderType) => {
    setAiProviderType(next)
    setAiModelOptions([])
    const isPreviousDefault = !aiApiUrl
      || Object.values(AI_PROVIDER_DEFAULT_BASE_URLS).includes(aiApiUrl)
    if (isPreviousDefault) {
      setAiApiUrl(AI_PROVIDER_DEFAULT_BASE_URLS[next])
    }
  }

  const getCurrentAIConfigMissingItems = () => getAIConfigMissingItems({
    provider_type: aiProviderType,
    base_url: aiApiUrl,
    api_key: aiApiKey,
    model_name: aiModelName,
  })

  const handleToggleAIEnabledInModal = () => {
    if (aiEnabled) {
      setAiEnabled(false)
      return
    }
    const missingItems = getCurrentAIConfigMissingItems()
    if (missingItems.length > 0) {
      addToast({ type: 'warning', message: getAIConfigIncompleteMessage(missingItems) })
      return
    }
    setAiEnabled(true)
  }

  // 手动获取模型列表
  const handleFetchAIModels = async () => {
    if (!aiApiKey) {
      addToast({ type: 'warning', message: '请先填写API Key' })
      return
    }
    if (aiProviderType === 'dashscope_app') {
      addToast({ type: 'warning', message: 'DashScope应用API不支持自动获取模型列表，请手动填写模型名称' })
      return
    }
    try {
      setAiModelsLoading(true)
      const result = await fetchAIModels({
        provider_type: aiProviderType,
        base_url: aiApiUrl || AI_PROVIDER_DEFAULT_BASE_URLS[aiProviderType],
        api_key: aiApiKey,
        cookie_id: account.id,
      })
      const models = result.data?.models ?? []
      // 不论成功失败，都按返回结果设置（失败时为空数组，前端自动回退为普通文本框输入）
      setAiModelOptions(models)
      setShowAiModelDropdown(false)
      if (result.success && models.length > 0) {
        addToast({ type: 'success', message: result.message || `获取到 ${models.length} 个模型` })
        if (!models.some(m => m.id === aiModelName)) {
          setAiModelName(models[0].id)
        }
      } else {
        // 失败或空列表：提示用户改用手动输入
        addToast({
          type: 'warning',
          message: result.message || '未获取到模型列表，请直接在文本框输入模型名称',
        })
      }
    } catch (error) {
      // 异常时同样清空选项，让 UI 回到文本框输入模式
      setAiModelOptions([])
      setShowAiModelDropdown(false)
      const detail = getApiErrorMessage(error, '获取模型列表失败，请直接在文本框输入模型名称')
      addToast({ type: 'error', message: detail })
    } finally {
      setAiModelsLoading(false)
    }
  }

  // 把拆分的输入框内容转回 custom_prompts JSON 字符串：
  // 非空字段写入，清空的字段移除，未知 key 原样保留，全空则存空串
  const buildCustomPromptsPayload = (): string => {
    const obj: Record<string, unknown> = { ...aiCustomPromptUnknown }
    for (const field of CUSTOM_PROMPT_FIELDS) {
      const value = (aiCustomPromptFields[field.key] ?? '').trim()
      if (value) {
        obj[field.key] = value
      } else {
        delete obj[field.key]
      }
    }
    if (Object.keys(obj).length === 0) return ''
    return JSON.stringify(obj, null, 2)
  }

  const handleSaveAISettings = async () => {
    if (aiEnabled) {
      const missingItems = getCurrentAIConfigMissingItems()
      if (missingItems.length > 0) {
        addToast({ type: 'warning', message: getAIConfigIncompleteMessage(missingItems) })
        return
      }
    }
    try {
      setAiSettingsSaving(true)
      const result = await updateAIReplySettings(account.id, {
        ai_enabled: aiEnabled,
        provider_type: aiProviderType,
        base_url: aiApiUrl,
        api_key: aiApiKey,
        model_name: aiModelName,
        custom_prompts: buildCustomPromptsPayload(),
        ai_time_range_start: aiTimeRangeStart,
        ai_time_range_end: aiTimeRangeEnd,
        manual_reply_ai_pause_enabled: aiManualReplyPauseEnabled,
        manual_reply_ai_pause_minutes: aiManualReplyPauseMinutes,
        vision_enabled: aiVisionEnabled,
      })
      if (!result.success) {
        addToast({ type: 'warning', message: result.message || 'AI配置未填写完整，无法开启AI回复' })
        return
      }
      addToast({ type: 'success', message: 'AI设置已保存' })
      await onSaved()
      onClose()
    } catch (error) {
      const detail = getApiErrorMessage(error, '保存失败')
      addToast({ type: 'error', message: detail })
    } finally {
      setAiSettingsSaving(false)
    }
  }

  // 测试AI连接
  const handleTestAI = async () => {
    const missingItems = getCurrentAIConfigMissingItems()
    if (missingItems.length > 0) {
      addToast({ type: 'warning', message: getAIConfigIncompleteMessage(missingItems) })
      return
    }
    // 先保存设置再测试
    try {
      setAiTesting(true)
      const saveResult = await updateAIReplySettings(account.id, {
        ai_enabled: aiEnabled,
        provider_type: aiProviderType,
        base_url: aiApiUrl,
        api_key: aiApiKey,
        model_name: aiModelName,
        custom_prompts: buildCustomPromptsPayload(),
        ai_time_range_start: aiTimeRangeStart,
        ai_time_range_end: aiTimeRangeEnd,
        manual_reply_ai_pause_enabled: aiManualReplyPauseEnabled,
        manual_reply_ai_pause_minutes: aiManualReplyPauseMinutes,
        vision_enabled: aiVisionEnabled,
      })
      if (!saveResult.success) {
        addToast({ type: 'warning', message: saveResult.message || 'AI配置未填写完整，无法测试AI连接' })
        return
      }
      const result = await testAIConnection(account.id)
      if (result.success) {
        addToast({ type: 'success', message: result.message || 'AI连接测试成功' })
      } else {
        addToast({ type: 'error', message: result.message || 'AI连接测试失败' })
      }
    } catch (error) {
      const detail = getApiErrorMessage(error, 'AI连接测试失败')
      addToast({ type: 'error', message: detail })
    } finally {
      setAiTesting(false)
    }
  }

  return (
        <Modal
      open
      title={<>AI回复设置</>}
      onCancel={onClose}
      className="max-w-lg"
      bodyClassName="space-y-4"
      footer={
        <>
          <Button type="default" onClick={onClose} disabled={aiSettingsSaving}>
            取消
          </Button>
          <Button type="primary"
            onClick={handleSaveAISettings}
            disabled={aiSettingsSaving || aiSettingsLoading}
          >
            {aiSettingsSaving ? (
              <span className="flex items-center gap-2">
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
      {aiSettingsLoading ? (
        <div className="flex items-center justify-center py-8">
          <Loading size="md" />
        </div>
      ) : (
        <>
                    <Form.Item
            label="账号"
          >
            <Input
              type="text"
              value={account.id}
              disabled
              className="bg-slate-100 dark:bg-slate-700"
            />
          </Form.Item>

          {/* AI开关 */}
          <div className="flex items-center justify-between py-3 border-b border-slate-100 dark:border-slate-700">
            <div>
              <p className="font-medium text-slate-900 dark:text-slate-100">启用AI回复（总开关）</p>
              <p className="text-xs text-slate-500 dark:text-slate-400">账号级总闸：还需在商品列表的「AI设置」中开启对应商品才会AI回复</p>
            </div>
            <Switch checked={aiEnabled} onChange={() => handleToggleAIEnabledInModal()} />
          </div>

          {/* 启用时间段选择 */}
          {aiEnabled && (
            <TimeRangePicker
              title="启用时间范围"
              start={aiTimeRangeStart}
              end={aiTimeRangeEnd}
              onChange={(s, e) => {
                setAiTimeRangeStart(s)
                setAiTimeRangeEnd(e)
              }}
              footerNote="启用AI自动回复，其余时间将使用普通规则回复。"
            />
          )}

          {aiEnabled && (
            <div className="bg-slate-50 dark:bg-slate-800/40 rounded-xl p-3.5 border border-slate-100 dark:border-slate-800 space-y-3">
              <div className="flex items-center justify-between gap-4">
                <div>
                  <p className="text-sm font-medium text-slate-900 dark:text-slate-100">人工回复后暂停 AI</p>
                  <p className="text-xs text-slate-500 dark:text-slate-400 mt-1">仅暂停相同商品 ID 和买家 ID 的 AI 回复，关键词和默认回复仍正常执行。</p>
                </div>
                <Switch
                  checked={aiManualReplyPauseEnabled}
                  onChange={setAiManualReplyPauseEnabled}
                  ariaLabel="切换人工回复后暂停 AI"
                />
              </div>
              {aiManualReplyPauseEnabled && (
                <div className="flex items-center gap-3">
                  <label className="input-label mb-0 shrink-0">暂停时长</label>
                  <Input
                    type="number"
                    value={aiManualReplyPauseMinutes}
                    onChange={(e) => setAiManualReplyPauseMinutes(Number(e.target.value))}
                    className="w-28"
                    min="1"
                    max="1440"
                  />
                  <span className="text-sm text-slate-500 dark:text-slate-400">分钟（1–1440）</span>
                </div>
              )}
            </div>
          )}

          {/* 视觉识别开关 */}
          {aiEnabled && (
            <div className="bg-slate-50 dark:bg-slate-800/40 rounded-xl p-3.5 border border-slate-100 dark:border-slate-800 space-y-2">
              <div className="flex items-center justify-between gap-4">
                <div>
                  <p className="text-sm font-medium text-slate-900 dark:text-slate-100">视觉识别图片</p>
                  <p className="text-xs text-slate-500 dark:text-slate-400 mt-1">
                    开启后，买家发来的图片会传给模型看图回复；请选择支持视觉的模型，若不支持请配置兜底提示词。
                  </p>
                </div>
                <Switch
                  checked={aiVisionEnabled}
                  onChange={setAiVisionEnabled}
                  ariaLabel="切换视觉识别图片"
                />
              </div>
            </div>
          )}

          {/* API配置 */}
          <div className="border-t border-slate-200 dark:border-slate-700 pt-4">
            <h3 className="text-sm font-medium text-slate-700 dark:text-slate-300 mb-3 flex items-center gap-2">
              <Bot className="w-4 h-4" />
              API配置
            </h3>
            <div className="space-y-3">
                            <Form.Item
                label="服务商类型"
              >
                <Select
                  value={aiProviderType}
                  onChange={(value) => handleAIProviderChange(value as AIProviderType)}
                  options={AI_PROVIDER_OPTIONS.map(opt => ({
                    value: opt.value,
                    label: opt.label,
                    key: opt.value,
                  }))}
                />
                <FieldHint>
                  {AI_PROVIDER_OPTIONS.find(opt => opt.value === aiProviderType)?.description}
                </FieldHint>
              </Form.Item>
                            <Form.Item
                label="API地址"
              >
                <Input
                  type="text"
                  value={aiApiUrl}
                  onChange={(e) => setAiApiUrl(e.target.value)}
                  placeholder={AI_PROVIDER_DEFAULT_BASE_URLS[aiProviderType]}
                />
                <FieldHint>
                  {aiProviderType === 'openai_compatible' && '无需补全 /chat/completions'}
                  {aiProviderType === 'anthropic' && '无需补全 /v1/messages'}
                  {aiProviderType === 'gemini' && '无需补全 /v1beta/models'}
                  {aiProviderType === 'dashscope_app' && '请填入完整的 .../apps/{app_id}/completion 地址'}
                </FieldHint>
              </Form.Item>
                            <Form.Item
                label="API Key"
              >
                <div className="relative">
                  <Input.Password
                    value={aiApiKey}
                    onChange={(e) => setAiApiKey(e.target.value)}
                    
                    placeholder="sk-..." visible={showAiApiKey} onVisibleChange={setShowAiApiKey} />
                </div>
                <FieldHint>
                  保存后由后端加密保管；不动 = 保留，清空后保存 = 删除（AI 开启时需先关闭），测试连接与拉取模型列表由后端用已存密钥完成
                </FieldHint>
              </Form.Item>
              <div className="input-group">
                {/* 注意：label 不能包裹 button，否则点击 label 任意位置都会触发内部 button 的 click 事件。改用 div 容器隔离 */}
                <div className="input-label flex items-center justify-between">
                  <span>模型名称</span>
                  <Button
                    type="link"
                    size="sm"
                    loading={aiModelsLoading}
                    disabled={aiModelsLoading || aiProviderType === 'dashscope_app'}
                    icon={<RefreshCw className="w-3 h-3" />}
                    className="!gap-1 !p-0 !text-xs"
                    onClick={handleFetchAIModels}
                  >
                    获取模型列表
                  </Button>
                </div>
                <div className="relative">
                  <Input
                    type="text"
                    value={aiModelName}
                    onChange={(e) => {
                      setAiModelName(e.target.value)
                      setAiModelFilterByInput(true)
                      if (aiModelOptions.length > 0) setShowAiModelDropdown(true)
                    }}
                    onFocus={() => {
                      if (aiModelOptions.length > 0) setShowAiModelDropdown(true)
                    }}
                    onBlur={() => { window.setTimeout(() => setShowAiModelDropdown(false), 150) }}
                    className="pr-9"
                    placeholder="qwen-plus"
                  />
                  {aiModelOptions.length > 0 && (
                    <Button
                      type="ghost"
                      size="sm"
                      aria-label="展开模型列表"
                      icon={<ChevronDown className={`w-4 h-4 transition-transform ${showAiModelDropdown ? 'rotate-180' : ''}`} />}
                      className="!absolute right-2 top-1/2 -translate-y-1/2 !gap-0 !p-1"
                      onMouseDown={(e) => {
                        e.preventDefault()
                        setAiModelFilterByInput(false)
                        setShowAiModelDropdown(v => !v)
                      }}
                    />
                  )}
                  {showAiModelDropdown && aiModelOptions.length > 0 && (() => {
                    const q = aiModelName.trim().toLowerCase()
                    const filtered = aiModelFilterByInput && q
                      ? aiModelOptions.filter(m =>
                          m.id.toLowerCase().includes(q) ||
                          (m.name || '').toLowerCase().includes(q)
                        )
                      : aiModelOptions
                    return (
                      <div className="absolute z-20 mt-1 w-full bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg shadow-lg max-h-60 overflow-auto">
                        {filtered.length === 0 ? (
                          <div className="px-3 py-2 text-xs text-slate-400">无匹配模型，将按当前输入保存</div>
                        ) : (
                          filtered.map(model => (
                            <div
                              key={model.id}
                              onMouseDown={(e) => {
                                e.preventDefault()
                                setAiModelName(model.id)
                                setAiModelFilterByInput(false)
                                setShowAiModelDropdown(false)
                              }}
                              className={`px-3 py-2 cursor-pointer text-sm hover:bg-slate-100 dark:hover:bg-slate-700 ${aiModelName === model.id ? 'bg-blue-50 dark:bg-blue-900/30' : ''}`}
                            >
                              <div className="font-mono text-slate-700 dark:text-slate-200">
                                {model.id}
                                {model.vision && (
                                  <Tag color="blue" className="ml-1.5 align-middle">
                                    视觉
                                  </Tag>
                                )}
                              </div>
                              {model.name && model.name !== model.id && (
                                <div className="text-xs text-slate-400 mt-0.5">{model.name}</div>
                              )}
                            </div>
                          ))
                        )}
                      </div>
                    )
                  })()}
                </div>
                <FieldHint>
                  {aiProviderType === 'dashscope_app'
                    ? '阿里云百炼应用编排无需填写模型名'
                    : aiModelOptions.length > 0
                      ? `已加载 ${aiModelOptions.length} 个模型，可直接选择或继续手动输入`
                      : '可手动输入或点击右侧按钮获取该服务商支持的模型列表'}
                </FieldHint>
              </div>
              <Button type="primary" className="w-full"
                onClick={handleTestAI}
                disabled={aiTesting}
              >
                {aiTesting ? (
                  <span className="flex items-center justify-center gap-2">
                    <Loader2 className="w-4 h-4 animate-spin" />
                    测试中...
                  </span>
                ) : (
                  '测试AI连接'
                )}
              </Button>
            </div>
          </div>

          {/* 自定义提示词（按意图拆分输入框，保存时转回 JSON 存储） */}
          <div className="space-y-3">
            <label className="input-label">自定义提示词（按意图分别填写）</label>
            {CUSTOM_PROMPT_FIELDS.map((field) => (
                            <Form.Item
                label={<>{field.label}</>}
              >
                <Input.TextArea
                  value={aiCustomPromptFields[field.key] ?? ''}
                  onChange={(e) =>
                    setAiCustomPromptFields((prev) => ({ ...prev, [field.key]: e.target.value }))
                  }
                  className="h-24 resize-none text-xs"
                  placeholder={field.key === 'default' ? '留空使用系统默认提示词' : '留空使用系统默认'}
                />
                {field.hint && (
                  <FieldHint>{field.hint}</FieldHint>
                )}
              </Form.Item>
            ))}
            {aiCustomPromptsInvalid && (
              <p className="text-xs text-amber-600 dark:text-amber-400">
                原有配置不是合法 JSON，保存时将被以上字段内容覆盖
              </p>
            )}
          </div>
        </>
      )}
    </Modal>
  )
}
