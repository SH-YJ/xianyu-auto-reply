// ============ 团购券码状态展示映射（口径同 Web 端 GroupBuyCodes.tsx） ============
// 由 app/(tabs)/products/index.tsx 抽出，供券码页与券码图片预览弹窗共用。

import type { GroupBuyCodeStatus } from '@/api/wrappers/group-buy-codes';

export type GroupBuyCodeStatusVariant = 'success' | 'warning' | 'info' | 'danger' | 'gray' | 'violet';

export const STATUS_META: Record<GroupBuyCodeStatus, { label: string; variant: GroupBuyCodeStatusVariant }> = {
  available: { label: '待使用', variant: 'success' },
  sending: { label: '发放中', variant: 'warning' },
  delivered: { label: '已核销', variant: 'info' },
  refund_pending: { label: '退款待审核', variant: 'danger' },
  voided: { label: '已作废', variant: 'gray' },
  exported: { label: '已导出', variant: 'violet' },
};

// 汇总规格行的状态条：各状态按张数占比分段着色（口径同 Web 端 STATUS_SEGMENTS）
export const STATUS_BAR_COLORS: Record<GroupBuyCodeStatus, string> = {
  available: '#10B981', // emerald-500
  sending: '#F59E0B', // amber-500
  delivered: '#9CA3AF', // gray-400
  refund_pending: '#EF4444', // red-500
  voided: '#475569', // slate-600
  exported: '#8B5CF6', // violet-500
};

export const STATUS_ORDER: GroupBuyCodeStatus[] = ['available', 'sending', 'delivered', 'refund_pending', 'voided', 'exported'];
