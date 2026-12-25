/**
 * 应答机器人页面。
 *
 * 页面结构与通知渠道页一致：上方「选择机器人」类型方块区，下方「已配置机器人」列表，
 * 点击配置弹出对应机器人的配置弹窗。
 * 后续新增钉钉、企业微信等应答机器人时：
 * 1. 新建对应配置弹窗（参照 FeishuBotConfigModal）
 * 2. 在类型区追加方块、在列表区追加行，接线弹窗开关
 * 仅管理员可见。
 */
import { useCallback, useEffect, useState } from 'react'
import { Tag } from '@/components/common/display/Tag'
import { Button } from '@/components/common/form/Button'
import { FEISHU_BOT_MODE_LABELS } from '@/constants/enums'
import { Navigate } from 'react-router-dom'
import { Bot, LayoutGrid, ListChecks, Pencil } from 'lucide-react'

import { useAuthStore } from '@/store/authStore'
import { getFeishuBotConfig } from '@/api/notifications/feishuBotSettings'
import type { FeishuBotConfig } from '@/api/notifications/feishuBotSettings'
import { FeishuBotConfigModal } from './FeishuBotConfigModal'



export function Bots() {
  const user = useAuthStore((s) => s.user)
  const [feishuConfig, setFeishuConfig] = useState<FeishuBotConfig | null>(null)
  const [feishuLoading, setFeishuLoading] = useState(true)
  const [feishuLoadFailed, setFeishuLoadFailed] = useState(false)
  const [feishuModalOpen, setFeishuModalOpen] = useState(false)

  const loadFeishuConfig = useCallback(async () => {
    setFeishuLoading(true)
    setFeishuLoadFailed(false)
    try {
      const result = await getFeishuBotConfig()
      if (result.success && result.data) {
        setFeishuConfig(result.data)
      } else {
        setFeishuLoadFailed(true)
      }
    } catch {
      setFeishuLoadFailed(true)
    } finally {
      setFeishuLoading(false)
    }
  }, [])

  // 进入页面即读取配置，避免列表初始状态一直显示“未启用/配置读取中”的假象
  useEffect(() => {
    if (!user?.is_admin) return
    void loadFeishuConfig()
  }, [user?.is_admin, loadFeishuConfig])

  const handleFeishuConfigChange = useCallback((config: FeishuBotConfig) => {
    setFeishuConfig(config)
    setFeishuLoadFailed(false)
    setFeishuLoading(false)
  }, [])

  if (!user?.is_admin) return <Navigate to="/dashboard" replace />

  const feishuConfigured = Boolean(feishuConfig?.app_id)
  const feishuEnabled = Boolean(feishuConfig?.enabled)
  const feishuModeLabel = feishuConfig ? FEISHU_BOT_MODE_LABELS[feishuConfig.mode] || feishuConfig.mode : ''
  const feishuSubtitle = !feishuConfig
    ? feishuLoadFailed
      ? '配置读取失败，点击配置可重试'
      : ''
    : !feishuConfigured
      ? '未配置 · 点击配置填写 App ID 与 App Secret'
      : `${feishuEnabled ? '已启用' : '已配置未启用'} · ${feishuModeLabel}` +
        (feishuEnabled && feishuConfig.mode === 'long_connection'
          ? ` · 长连接${feishuConfig.ws_running ? '已建立' : '未建立'}`
          : '')
  const feishuBadge = !feishuConfig
    ? null
    : !feishuConfigured
      ? { label: '未配置', className: 'rounded-full bg-slate-100 px-2 py-0.5 text-xs text-slate-500 dark:bg-slate-800 dark:text-slate-400' }
      : feishuEnabled
        ? { label: '启用', className: 'rounded-full bg-emerald-100 px-2 py-0.5 text-xs text-emerald-700 dark:bg-emerald-900/40 dark:text-emerald-300' }
        : { label: '未启用', className: 'rounded-full bg-slate-100 px-2 py-0.5 text-xs text-slate-500 dark:bg-slate-800 dark:text-slate-400' }
  const feishuPending = feishuLoading && !feishuConfig

  return (
    <div className="space-y-4">
      <div className="page-header flex-between flex-wrap gap-4">
        <div>
          <h1 className="page-title">应答机器人</h1>
          <p className="page-description">接入各平台应答机器人，在群聊或单聊中 @机器人 查询系统内容</p>
        </div>
      </div>

      <div className="vben-card">
        <div className="vben-card-header flex items-center gap-2">
          <h2 className="vben-card-title">
            <LayoutGrid className="w-4 h-4 text-blue-500" />
            选择机器人
          </h2>
        </div>
        <div className="vben-card-body">
          <p className="text-sm text-slate-500 dark:text-slate-400">点击下方方块配置对应平台的应答机器人，同一平台一个机器人</p>
          <div className="mt-4 grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4">
            <button
              type="button"
              onClick={() => setFeishuModalOpen(true)}
              className="relative flex flex-col items-center gap-2 rounded-xl border border-slate-200 px-4 py-6 transition hover:border-[rgb(var(--color-primary))] hover:bg-slate-50 dark:border-slate-700 dark:hover:bg-slate-800/50"
            >
              {feishuEnabled && (
                <Tag color="emerald" className="absolute right-3 top-3">
                  已启用
                </Tag>
              )}
              <span className="flex h-11 w-11 items-center justify-center rounded-xl bg-slate-100 text-slate-500 dark:bg-slate-800 dark:text-slate-300">
                <Bot className="h-5 w-5" />
              </span>
              <span className="font-medium text-slate-900 dark:text-slate-100">飞书机器人</span>
              <span className="text-xs text-slate-500 dark:text-slate-400">群聊/单聊 @查询系统内容</span>
              <span className="mt-1 rounded-md border border-[rgb(var(--color-primary))] px-3 py-1 text-xs text-[rgb(var(--color-primary))]">
                + 配置
              </span>
            </button>
          </div>
        </div>
      </div>

      <div className="vben-card">
        <div className="vben-card-header flex items-center gap-2">
          <h2 className="vben-card-title">
            <ListChecks className="w-4 h-4 text-blue-500" />
            已配置机器人
          </h2>
        </div>
        <div className="vben-card-body">
          <div className="flex flex-wrap items-center justify-between gap-4 py-3">
            <div className="flex items-center gap-3">
              <span className="flex h-10 w-10 items-center justify-center rounded-xl bg-slate-100 text-slate-500 dark:bg-slate-800 dark:text-slate-300">
                <Bot className="h-5 w-5" />
              </span>
              <div className="min-w-0">
                <p className="font-medium text-slate-900 dark:text-slate-100">飞书机器人</p>
                {feishuPending ? (
                  <span className="mt-1 block h-3 w-56 animate-pulse rounded bg-gray-200 dark:bg-gray-700" />
                ) : (
                  <p className="text-xs text-slate-500 dark:text-slate-400">{feishuSubtitle}</p>
                )}
              </div>
            </div>
            <div className="flex items-center gap-3">
              {feishuPending ? (
                <span className="inline-block h-5 w-14 animate-pulse rounded-full bg-gray-200 dark:bg-gray-700" />
              ) : (
                <span className={feishuBadge?.className ?? 'rounded-full bg-slate-100 px-2 py-0.5 text-xs text-slate-500 dark:bg-slate-800 dark:text-slate-400'}>
                  {feishuBadge?.label ?? '读取失败'}
                </span>
              )}
              <Button type="default"
                onClick={() => setFeishuModalOpen(true)}
              >
                <Pencil className="h-4 w-4" />
                配置
              </Button>
            </div>
          </div>
        </div>
      </div>

      {feishuModalOpen && (
        <FeishuBotConfigModal
          open
          initialConfig={feishuConfig}
          onClose={() => setFeishuModalOpen(false)}
          onConfigChange={handleFeishuConfigChange}
        />
      )}
    </div>
  )
}
