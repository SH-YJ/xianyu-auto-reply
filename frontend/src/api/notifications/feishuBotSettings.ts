/**
 * 飞书机器人设置接口。
 *
 * 功能：
 * 1. 读取/保存机器人配置（独立入口，避免提交页面其他未保存内容）
 * 2. 测试凭证可用性（获取飞书租户令牌）
 */
import { get, post, put } from '@/utils/request'
import type { ApiResponse } from '@/types'

const FEISHU_BOT_CONFIG_URL = '/api/v1/feishu-bot/config'
const FEISHU_BOT_TEST_URL = '/api/v1/feishu-bot/test'

export type FeishuBotMode = 'callback' | 'long_connection'

export interface FeishuBotConfig {
  enabled: boolean
  mode: FeishuBotMode
  app_id: string
  app_secret: string
  verification_token: string
  encrypt_key: string
  callback_path: string
  ws_running: boolean
}

export interface FeishuBotConfigPayload {
  enabled: boolean
  mode: FeishuBotMode
  app_id: string
  app_secret: string
  verification_token: string
  encrypt_key: string
}

export const getFeishuBotConfig = (): Promise<ApiResponse<FeishuBotConfig>> =>
  get<ApiResponse<FeishuBotConfig>>(FEISHU_BOT_CONFIG_URL)

export const updateFeishuBotConfig = (
  payload: FeishuBotConfigPayload,
): Promise<ApiResponse> => put<ApiResponse>(FEISHU_BOT_CONFIG_URL, payload)

export const testFeishuBotCredentials = (
  payload: { app_id?: string; app_secret?: string },
): Promise<ApiResponse> => post<ApiResponse>(FEISHU_BOT_TEST_URL, payload)
