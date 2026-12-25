/**
 * 补评价批次详情页面
 *
 * 功能：
 * 1. 显示批次汇总信息
 * 2. 显示该批次所有订单评价日志列表
 * 3. 支持按状态筛选
 */
import { CheckCircle, Clock, MinusCircle, Star, XCircle } from 'lucide-react'
import { getRateBatchDetail, type RateBatchDetail, type RateLog } from '@/api/logs/rateLogs'
import {
  BatchLogDetail,
  renderAccountIdCell,
  renderDateTimeText,
  renderDescriptionCell,
  renderMonoCell,
  renderSuccessFailedBadge,
  renderTruncatedError,
  type BatchLogSummaryCard,
  type BatchLogTableColumn,
} from '@/components/common/business/BatchLogDetail'

const summaryCards: BatchLogSummaryCard<RateBatchDetail>[] = [
  {
    icon: Star,
    iconBgClass: 'bg-amber-100 dark:bg-amber-900/30',
    iconColorClass: 'text-amber-600 dark:text-amber-400',
    label: '处理订单数',
    value: (batch) => batch.total_orders,
  },
  {
    icon: CheckCircle,
    iconBgClass: 'bg-green-100 dark:bg-green-900/30',
    iconColorClass: 'text-green-600 dark:text-green-400',
    label: '成功',
    value: (batch) => batch.success_count,
    valueClass: 'text-2xl font-bold text-green-600 dark:text-green-400',
  },
  {
    icon: XCircle,
    iconBgClass: 'bg-red-100 dark:bg-red-900/30',
    iconColorClass: 'text-red-600 dark:text-red-400',
    label: '失败',
    value: (batch) => batch.failed_count,
    valueClass: 'text-2xl font-bold text-red-600 dark:text-red-400',
  },
  {
    icon: MinusCircle,
    iconBgClass: 'bg-slate-100 dark:bg-slate-800',
    iconColorClass: 'text-slate-500 dark:text-slate-400',
    label: '跳过',
    value: (batch) => batch.skipped_count,
    valueClass: 'text-2xl font-bold text-slate-500 dark:text-slate-400',
  },
  {
    icon: Clock,
    iconBgClass: 'bg-blue-100 dark:bg-blue-900/30',
    iconColorClass: 'text-blue-600 dark:text-blue-400',
    label: '成功率',
    value: (batch) => {
      // 跳过（已评价/未交易成功）不参与成功率计算
      const attempted = batch.success_count + batch.failed_count
      return attempted > 0
        ? `${((batch.success_count / attempted) * 100).toFixed(1)}%`
        : '-'
    },
    valueClass: 'text-2xl font-bold text-blue-600 dark:text-blue-400',
  },
]

const renderRateMessage = (log: RateLog) => {
  // 跳过原因是说明性文字，不用失败红色展示
  if (log.status === 'skipped') {
    return renderDescriptionCell(log.error_message)
  }
  return renderTruncatedError(log.error_message, 50)
}

const columns: BatchLogTableColumn<RateLog>[] = [
  { title: '账号ID', render: (log) => renderAccountIdCell(log.account_id) },
  { title: '订单号', render: (log) => renderMonoCell(log.order_no) },
  { title: '状态', render: (log) => renderSuccessFailedBadge(log.status) },
  { title: '错误信息', render: renderRateMessage },
  { title: '执行时间', render: (log) => renderDateTimeText(log.created_at) },
]

export function RateBatchDetailPage() {
  return (
    <BatchLogDetail<RateBatchDetail, RateLog>
      fetchDetail={getRateBatchDetail}
      backPath="/admin/rate-batches"
      summaryCards={summaryCards}
      summaryGridClass="grid-cols-2 md:grid-cols-3 lg:grid-cols-5"
      logTitle="评价日志"
      statusOptions={[
                { value: 'success', label: '成功' },
        { value: 'failed', label: '失败' },
        { value: 'skipped', label: '跳过' },
      ]}
      columns={columns}
    />
  )
}
