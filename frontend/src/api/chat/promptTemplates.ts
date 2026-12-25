/**
 * 商品AI提示词模板 API
 *
 * 模板归属创建者，所有登录用户可见，仅创建者可编辑/删除。
 * content 支持 {变量名} 占位；变量列表不落库，用 extractVariables 现场提取。
 */
import { del, get, post, put } from '@/utils/request'

const PREFIX = '/api/v1/prompt-templates'

export interface PromptTemplate {
  id: number
  owner_id: number
  owner_username?: string | null
  title: string
  content: string
  created_at?: string | null
  updated_at?: string | null
}

/** 获取全部用户的模板列表（按更新时间倒序） */
export const getPromptTemplates = async (): Promise<PromptTemplate[]> => {
  const res = await get<{ success: boolean; data: PromptTemplate[] }>(`${PREFIX}`)
  return res.data ?? []
}

/** 新增模板（归属当前登录用户） */
export const createPromptTemplate = async (
  data: { title: string; content: string }
): Promise<{ success: boolean; message?: string; data?: PromptTemplate }> => {
  return post<{ success: boolean; message?: string; data?: PromptTemplate }>(`${PREFIX}`, data)
}

/** 更新模板（仅创建者可操作） */
export const updatePromptTemplate = async (
  id: number,
  data: { title: string; content: string }
): Promise<{ success: boolean; message?: string; data?: PromptTemplate }> => {
  return put<{ success: boolean; message?: string; data?: PromptTemplate }>(`${PREFIX}/${id}`, data)
}

/** 删除模板（仅创建者可操作） */
export const deletePromptTemplate = async (
  id: number
): Promise<{ success: boolean; message?: string }> => {
  return del<{ success: boolean; message?: string }>(`${PREFIX}/${id}`)
}

/** 提取模板内容中的 {变量}，去重保序 */
export const extractVariables = (content: string): string[] => {
  const result: string[] = []
  for (const match of content.matchAll(/\{([^{}\n]{1,50})\}/g)) {
    const name = match[1].trim()
    if (name && !result.includes(name)) result.push(name)
  }
  return result
}

/** 用变量值替换模板占位，生成成品文本；未填值的变量保留原占位符 */
export const applyTemplate = (content: string, values: Record<string, string>): string => {
  return content.replace(/\{([^{}\n]{1,50})\}/g, (raw, name: string) => {
    const value = values[name.trim()]
    return value !== undefined && value !== '' ? value : raw
  })
}
