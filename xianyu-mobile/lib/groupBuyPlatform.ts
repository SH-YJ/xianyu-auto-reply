/**
 * 团购券码平台常量（对齐 Web 端 src/constants/enums.ts）
 *
 * 数据库存简写 value（mt/dp/dy），界面展示中文 label。
 */
export const GROUP_BUY_PLATFORM_OPTIONS: { value: string; label: string }[] = [
  { value: 'mt', label: '美团' },
  { value: 'dp', label: '大众点评' },
  { value: 'dy', label: '抖音' },
];

const LABELS: Record<string, string> = {
  mt: '美团',
  dp: '大众点评',
  dy: '抖音',
};

export function groupBuyPlatformLabel(value?: string | null): string {
  if (!value) return '';
  return LABELS[value] || value;
}
