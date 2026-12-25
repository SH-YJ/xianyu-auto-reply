/**
 * 定时补评价执行记录页面
 *
 * 功能：
 * 1. 显示所有定时任务执行批次列表
 * 2. 支持时间范围筛选
 * 3. 点击行跳转到批次详情页
 */
import { MinusCircle } from 'lucide-react'
import { getRateBatches, clearRateLogs, type RateBatch } from '@/api/logs/rateLogs'
import {
  BatchLogList,
  renderFailedCount,
  renderIconCount,
  renderPlainCount,
  renderRateCell,
  renderSuccessCount,
  type BatchLogColumn,
} from '@/components/common/business/BatchLogList'

const columns: BatchLogColumn<RateBatch>[] = [
  {
    title: '处理订单数',
    render: (batch) => renderPlainCount(batch.total_orders),
  },
  {
    title: '成功',
    render: (batch) => renderSuccessCount(batch.success_count),
  },
  {
    title: '失败',
    render: (batch) => renderFailedCount(batch.failed_count),
  },
  {
    title: '跳过',
    render: (batch) =>
      renderIconCount(batch.skipped_count, MinusCircle, 'text-slate-500 dark:text-slate-400'),
  },
  {
    title: '成功率',
    // 跳过（已评价/未交易成功）不参与成功率计算
    render: (batch) =>
      renderRateCell(
        batch.success_count,
        batch.failed_count,
        batch.success_count + batch.failed_count,
      ),
  },
]

export function RateBatches() {
  return (
    <BatchLogList
      title="定时补评价日志"
      description="查看定时任务执行记录"
      fetchBatches={getRateBatches}
      clearLogs={clearRateLogs}
      columns={columns}
      detailPath={(batchId) => `/admin/rate-batches/${batchId}`}
      clearConfirmMessage="此操作将清空10天前的补评价日志数据，最近10天的日志将被保留。确定要继续吗？"
      showPageSizeSelector={false}
    />
  )
}
