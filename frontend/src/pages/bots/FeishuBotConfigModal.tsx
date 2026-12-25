/**
 * 飞书机器人配置弹窗。
 *
 * 功能：
 * 1. 读取/保存机器人配置（独立接口，避免提交页面其他未保存内容）
 * 2. 测试凭证可用性（获取飞书租户令牌）
 * 3. 展示长连接状态 / 回调地址与飞书后台配置步骤提示
 *
 * 仅管理员可见（由父组件控制渲染）。
 */
import { useCallback, useEffect, useState } from 'react'
import { Switch } from '@/components/common/form/Switch'
import { Button } from '@/components/common/form/Button'
import { Input } from '@/components/common/form/Input'
import { Form } from '@/components/common/form/Form'
import { Modal } from '@/components/common/feedback/Modal'
import { Loader2 } from 'lucide-react'

import {
  getFeishuBotConfig,
  testFeishuBotCredentials,
  updateFeishuBotConfig,
} from '@/api/notifications/feishuBotSettings'
import type { FeishuBotConfig, FeishuBotConfigPayload } from '@/api/notifications/feishuBotSettings'
import { Select } from '@/components/common/form/Select'
import { useUIStore } from '@/store/uiStore'
import { getApiErrorMessage } from '@/utils/apiError'

const DEFAULT_CALLBACK_PATH = '/api/v1/feishu-bot/callback'

interface FeishuBotConfigModalProps {
  open: boolean
  onClose: () => void
  /** 父级已读取的配置；打开弹窗时先按它渲染，再后台静默刷新，避免闪一下“配置读取中” */
  initialConfig?: FeishuBotConfig | null
  /** 配置读取/保存成功后回传给父级（用于页面状态徽标展示） */
  onConfigChange?: (config: FeishuBotConfig) => void
}

export function FeishuBotConfigModal({
  open,
  onClose,
  initialConfig,
  onConfigChange,
}: FeishuBotConfigModalProps) {
  const addToast = useUIStore((s) => s.addToast)
  const [loading, setLoading] = useState(!initialConfig)
  const [saving, setSaving] = useState(false)
  const [testing, setTesting] = useState(false)
  const [callbackPath, setCallbackPath] = useState(initialConfig?.callback_path || DEFAULT_CALLBACK_PATH)
  const [enabled, setEnabled] = useState(Boolean(initialConfig?.enabled))
  const [mode, setMode] = useState<'callback' | 'long_connection'>(
    initialConfig?.mode === 'long_connection' ? 'long_connection' : 'callback',
  )
  const [wsRunning, setWsRunning] = useState(Boolean(initialConfig?.ws_running))
  const [appId, setAppId] = useState(initialConfig?.app_id || '')
  const [appSecret, setAppSecret] = useState(initialConfig?.app_secret || '')
  const [verificationToken, setVerificationToken] = useState(initialConfig?.verification_token || '')
  const [encryptKey, setEncryptKey] = useState(initialConfig?.encrypt_key || '')

  const applyConfig = useCallback((config: FeishuBotConfig) => {
    setCallbackPath(config.callback_path || DEFAULT_CALLBACK_PATH)
    setEnabled(config.enabled)
    setMode(config.mode === 'long_connection' ? 'long_connection' : 'callback')
    setWsRunning(Boolean(config.ws_running))
    setAppId(config.app_id || '')
    setAppSecret(config.app_secret || '')
    setVerificationToken(config.verification_token || '')
    setEncryptKey(config.encrypt_key || '')
  }, [])

  // 打开弹窗时若已有父级数据，只做静默刷新，不进入整页“配置读取中”状态
  const [hadInitialConfig] = useState(Boolean(initialConfig))

  const loadConfig = useCallback(
    async (options?: { silent?: boolean }) => {
      const silent = options?.silent ?? false
      if (!silent) setLoading(true)
      try {
        const result = await getFeishuBotConfig()
        if (result.success && result.data) {
          applyConfig(result.data)
          onConfigChange?.(result.data)
        } else if (!silent) {
          addToast({ type: 'error', message: result.message || '飞书机器人配置读取失败' })
        }
      } catch (error) {
        if (!silent) {
          addToast({ type: 'error', message: getApiErrorMessage(error, '飞书机器人配置读取失败') })
        }
      } finally {
        if (!silent) setLoading(false)
      }
    },
    [addToast, applyConfig, onConfigChange],
  )

  useEffect(() => {
    if (open) {
      void loadConfig({ silent: hadInitialConfig })
    }
  }, [open, hadInitialConfig, loadConfig])

  const buildPayload = (): FeishuBotConfigPayload => ({
    enabled,
    mode,
    app_id: appId.trim(),
    app_secret: appSecret.trim(),
    verification_token: verificationToken.trim(),
    encrypt_key: encryptKey.trim(),
  })

  const validateForm = (): boolean => {
    if (appId.trim() && !appId.trim().startsWith('cli_')) {
      addToast({ type: 'error', message: 'App ID 应以 cli_ 开头，请到飞书开发者后台复制' })
      return false
    }
    if (enabled && (!appId.trim() || !appSecret.trim())) {
      addToast({ type: 'error', message: '启用机器人前请填写 App ID 与 App Secret' })
      return false
    }
    if (enabled && mode === 'callback' && !verificationToken.trim()) {
      addToast({ type: 'error', message: '请求地址回调模式启用前请填写 Verification Token' })
      return false
    }
    return true
  }

  const handleSave = async () => {
    if (loading || saving || testing || !validateForm()) {
      return
    }

    try {
      setSaving(true)
      const payload = buildPayload()
      const result = await updateFeishuBotConfig(payload)
      if (!result.success) {
        addToast({ type: 'error', message: result.message || '飞书机器人配置保存失败' })
        return
      }
      addToast({ type: 'success', message: '飞书机器人配置已保存' })
      // 保存成功同步回父级，关闭弹窗后页面状态立即反映最新配置
      onConfigChange?.({
        ...payload,
        callback_path: callbackPath,
        ws_running: payload.enabled && payload.mode === 'long_connection' ? wsRunning : false,
      })
      onClose()
    } catch (error) {
      addToast({ type: 'error', message: getApiErrorMessage(error, '飞书机器人配置保存失败') })
    } finally {
      setSaving(false)
    }
  }

  const handleTest = async () => {
    if (loading || saving || testing || !validateForm()) {
      return
    }

    try {
      setTesting(true)
      // 表单留空时后端自动回落到已保存配置，便于只测线上凭证
      const result = await testFeishuBotCredentials({
        app_id: appId.trim(),
        app_secret: appSecret.trim(),
      })
      if (!result.success) {
        addToast({ type: 'error', message: result.message || '凭证测试失败' })
        return
      }
      addToast({ type: 'success', message: result.message || '凭证有效' })
    } catch (error) {
      addToast({ type: 'error', message: getApiErrorMessage(error, '凭证测试失败') })
    } finally {
      setTesting(false)
    }
  }

  if (!open) return null

  const busy = loading || saving || testing

  return (
        <Modal
      open
      title={<>飞书机器人配置</>}
      onCancel={onClose}
      className="max-w-2xl"
      bodyClassName="space-y-4"
      footer={
        <>
          <Button type="default" onClick={onClose} disabled={busy}>
            关闭
          </Button>
          <Button type="default" onClick={() => void handleTest()} disabled={busy}>
            {testing && <Loader2 className="h-4 w-4 animate-spin" />}测试凭证
          </Button>
          <Button type="primary" onClick={() => void handleSave()} disabled={busy}>
            {saving && <Loader2 className="h-4 w-4 animate-spin" />}保存
          </Button>
        </>
      }
    >
      {loading ? (
        <p className="py-6 text-center text-sm text-slate-500 dark:text-slate-400">配置读取中…</p>
      ) : (
        <>
          <div className="flex min-h-14 items-center justify-between gap-4 border-b border-slate-100 py-2 dark:border-slate-700">
            <div>
              <p className="font-medium text-slate-900 dark:text-slate-100">启用机器人</p>
              <p className="text-sm text-slate-500 dark:text-slate-400">
                群聊或单聊 @机器人 查询系统内容，菜单支持按钮点击
              </p>
            </div>
            <Switch checked={enabled} onChange={setEnabled} />
          </div>

          <div className="flex min-h-14 items-center justify-between gap-4 border-b border-slate-100 py-2 dark:border-slate-700">
            <div>
              <p className="font-medium text-slate-900 dark:text-slate-100">接入模式</p>
              <p className="text-sm text-slate-500 dark:text-slate-400">
                长连接为飞书官方推荐，无需公网地址；请求地址回调需要 HTTPS 域名
              </p>
            </div>
            <Select
              value={mode}
              disabled={busy}
              onChange={(value) => setMode(value === 'long_connection' ? 'long_connection' : 'callback')}
              className="w-full shrink-0 sm:w-52"
              options={[
                { value: 'long_connection', label: '长连接（推荐）' },
                { value: 'callback', label: '请求地址回调' },
              ]}
            />
          </div>

          <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
                        <Form.Item
              label={<>App ID</>}
              required
            >
              <Input
                type="text"
                value={appId}
                onChange={(event) => setAppId(event.target.value)}
                placeholder="cli_xxxxxxxx"
                autoComplete="off"
              />
            </Form.Item>
                        <Form.Item
              label={<>App Secret</>}
              required
            >
              <Input.Password
                value={appSecret}
                onChange={(event) => setAppSecret(event.target.value)}
                placeholder="开发者后台-凭证与基础信息"
                autoComplete="new-password"
              />
            </Form.Item>
                        <Form.Item
              label="Verification Token"
              required={mode === 'callback'}
            >
              <Input.Password
                value={verificationToken}
                onChange={(event) => setVerificationToken(event.target.value)}
                placeholder={mode === 'callback' ? '事件与回调页-加密策略' : '长连接模式下可不填'}
                autoComplete="new-password"
              />
            </Form.Item>
                        <Form.Item
              label="Encrypt Key（可选）"
            >
              <Input.Password
                value={encryptKey}
                onChange={(event) => setEncryptKey(event.target.value)}
                placeholder="配置后回调将加密传输并校验签名"
                autoComplete="new-password"
              />
            </Form.Item>
          </div>

          {mode === 'callback' ? (
            <div className="rounded-md border border-sky-200 bg-sky-50 px-3 py-2 text-sm text-sky-700 dark:border-sky-900/70 dark:bg-sky-950/30 dark:text-sky-300">
              <p>
                回调地址（飞书后台「事件配置」与「回调配置」的请求地址都填它）：
                <span className="font-medium">{'{你的域名}'}{callbackPath}</span>
              </p>
              <p className="mt-1">
                飞书后台配置：订阅方式选「请求地址推送」并订阅「接收消息 im.message.receive_v1」，
                「回调配置」页填同一地址并订阅卡片回传交互 → 改完发布新版本
              </p>
            </div>
          ) : (
            <div className="rounded-md border border-sky-200 bg-sky-50 px-3 py-2 text-sm text-sky-700 dark:border-sky-900/70 dark:bg-sky-950/30 dark:text-sky-300">
              <p>
                长连接状态：
                <span className="font-medium">{wsRunning ? '已连接' : '未连接'}</span>
                {!wsRunning && '（保存启用后约 30 秒内自动建立，失败会在 backend 日志重试）'}
              </p>
              <p className="mt-1">
                飞书后台配置：「事件配置」与「回调配置」的订阅方式都选「长连接」→ 订阅「接收消息
                im.message.receive_v1」→ 改完发布新版本。无需公网地址，无需内网穿透
              </p>
            </div>
          )}
        </>
      )}
    </Modal>
  )
}
