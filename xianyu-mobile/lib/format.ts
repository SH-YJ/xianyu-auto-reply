/**
 * 价格展示工具。
 * 后端部分来源（搜索/详情富文本）的 price 自带 "¥" 前缀，
 * 前端再拼符号就会出现两个 ¥，统一在这里剥掉。
 */
export function cleanPrice(value?: string | number | null): string {
  if (value == null) return '';
  return String(value).trim().replace(/^[¥￥]\s*/, '');
}
