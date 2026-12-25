/**
 * 商品监控 - 采集商品页面
 *
 * 功能：
 * 1. 分页查看监控任务采集到的商品
 * 2. 支持按监控任务、商品标题筛选
 */
import { useEffect, useState } from 'react'
import { Tag } from '@/components/common/display/Tag'
import { Button } from '@/components/common/form/Button'
import { Input } from '@/components/common/form/Input'
import { Form } from '@/components/common/form/Form'
import { Eye, Loader2, PackageSearch, RefreshCw, RotateCcw, Search } from 'lucide-react'
import {
  getListingMonitorItems,
  getListingMonitorTaskOptions,
  resetListingMonitorItemsDm,
  MONITOR_TYPE_LABELS,
  type ListingMonitorItem,
  type ListingMonitorTaskOption,
} from '@/api/monitor/listingMonitor'
import { PageLoading } from '@/components/common/feedback/Loading'
import { ConfirmModal } from '@/components/common/feedback/ConfirmModal'
import { DataTable, type DataTableColumn } from '@/components/common/display/DataTable'
import { Select } from '@/components/common/form/Select'
import { DateTimePicker } from '@/components/common/form/DateTimePicker'
import { MonitorItemDetailModal } from './MonitorItemDetailModal'
import { useUIStore } from '@/store/uiStore'
import { getApiErrorMessage } from '@/utils/apiError'

// 计算北京时间（UTC+8）的"今天"日期，避免依赖浏览器本地时区
const getBeijingToday = (): string => {
  const now = new Date()
  // 本地时间转 UTC 再加 8 小时得到北京时间
  const beijing = new Date(now.getTime() + now.getTimezoneOffset() * 60000 + 8 * 3600 * 1000)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${beijing.getFullYear()}-${pad(beijing.getMonth() + 1)}-${pad(beijing.getDate())}`
}
// 采集时间默认区间：当天 00:00 ~ 23:59（datetime-local 格式 YYYY-MM-DDTHH:mm）
const DEFAULT_CREATED_START = `${getBeijingToday()}T00:00`
const DEFAULT_CREATED_END = `${getBeijingToday()}T23:59`

export function MonitorItems() {
  const addToast = useUIStore((s) => s.addToast)

  const [loading, setLoading] = useState(true)
  const [tableLoading, setTableLoading] = useState(false)
  const [items, setItems] = useState<ListingMonitorItem[]>([])
  const [taskOptions, setTaskOptions] = useState<ListingMonitorTaskOption[]>([])
  const [taskId, setTaskId] = useState<number | ''>('')
  const [keyword, setKeyword] = useState('')
  const [area, setArea] = useState('')
  const [sellerNick, setSellerNick] = useState('')
  const [itemId, setItemId] = useState('')
  const [dmState, setDmState] = useState('')
  const [orderState, setOrderState] = useState('')
  const [sellerFill, setSellerFill] = useState('')
  const [hasDetail, setHasDetail] = useState('')
  const [createdStart, setCreatedStart] = useState(DEFAULT_CREATED_START)
  const [createdEnd, setCreatedEnd] = useState(DEFAULT_CREATED_END)
  const [page, setPage] = useState(1)
  const [pageSize, setPageSize] = useState(20)
  const [total, setTotal] = useState(0)
  const [detailItemPk, setDetailItemPk] = useState<number | null>(null)
  // 批量勾选的采集商品主键ID集合
  const [selectedIds, setSelectedIds] = useState<Set<number>>(new Set())
  // 重置私信失败状态：操作中标记 + 确认弹窗开关
  const [resetting, setResetting] = useState(false)
  const [resetConfirmOpen, setResetConfirmOpen] = useState(false)

  const loadTaskOptions = async () => {
    try {
      const result = await getListingMonitorTaskOptions()
      if (result.success && result.data) {
        setTaskOptions(result.data.list || [])
      }
    } catch (error) {
      addToast({ type: 'error', message: getApiErrorMessage(error, '加载监控任务列表失败') })
    }
  }

  const loadItems = async (nextPage = page, nextPageSize = pageSize) => {
    try {
      setTableLoading(true)
      const result = await getListingMonitorItems(nextPage, nextPageSize, {
        monitorTaskId: taskId === '' ? undefined : taskId,
        keyword: keyword.trim() || undefined,
        area: area.trim() || undefined,
        sellerNick: sellerNick.trim() || undefined,
        itemId: itemId.trim() || undefined,
        dmState: dmState || undefined,
        orderState: orderState || undefined,
        sellerFill: sellerFill || undefined,
        hasDetail: hasDetail === '' ? undefined : hasDetail === 'true',
        createdStart: createdStart || undefined,
        createdEnd: createdEnd || undefined,
      })
      if (!result.success || !result.data) {
        setItems([])
        setTotal(0)
        addToast({ type: 'error', message: result.message || '加载采集商品失败' })
        return
      }
      setItems(result.data.list || [])
      setTotal(result.data.total || 0)
      // 重新加载数据后清空勾选，避免跨页/筛选后保留过期选择
      setSelectedIds(new Set())
    } catch (error) {
      addToast({ type: 'error', message: getApiErrorMessage(error, '加载采集商品失败') })
    } finally {
      setLoading(false)
      setTableLoading(false)
    }
  }

  useEffect(() => {
    void loadTaskOptions()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // 仅翻页 / 改每页大小时自动加载；筛选下拉改动不再即时触发，统一由「查询」按钮触发
  useEffect(() => {
    void loadItems(page, pageSize)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [page, pageSize])

  const handleSearch = () => {
    if (page === 1) {
      void loadItems(1, pageSize)
    } else {
      setPage(1)
    }
  }

  // 批量将选中的"私信失败"商品重置为"未私信"，等待定时任务重试
  const handleResetDm = async () => {
    const itemIds = Array.from(selectedIds)
    if (itemIds.length === 0) {
      addToast({ type: 'warning', message: '请先勾选要重置的采集商品' })
      return
    }
    setResetting(true)
    try {
      const result = await resetListingMonitorItemsDm(itemIds)
      if (!result.success) {
        addToast({ type: 'error', message: result.message || '重置私信失败状态失败' })
        return
      }
      const successCount = result.data?.success_count ?? 0
      setResetConfirmOpen(false)
      if (successCount === 0) {
        // 选中的数据里没有"私信失败"的商品，无可重置项，给出明确提示
        addToast({ type: 'warning', message: '选中的数据中没有可重置的「私信失败」商品' })
        return
      }
      addToast({ type: 'success', message: result.message || `成功重置 ${successCount} 条商品，等待定时任务重试` })
      await loadItems(page, pageSize)
    } catch (error) {
      addToast({ type: 'error', message: getApiErrorMessage(error, '重置私信失败状态失败') })
    } finally {
      setResetting(false)
    }
  }

  if (loading) {
    return <PageLoading />
  }

  const columns: DataTableColumn<ListingMonitorItem>[] = [
    {
      key: 'id',
      title: 'ID',
      className: 'whitespace-nowrap text-slate-500 dark:text-slate-400',
      render: (item) => item.id,
    },
    {
      key: 'monitor_task',
      title: '所属任务',
      className: 'max-w-[160px]',
      render: (item) => (
        <>
          <span className="truncate block text-slate-700 dark:text-slate-200" title={item.monitor_task_keyword || `任务#${item.monitor_task_id}`}>
            {item.monitor_task_keyword || '-'}
          </span>
          <span className="text-xs text-slate-400">#{item.monitor_task_id}</span>
        </>
      ),
    },
    {
      key: 'item_id',
      title: '商品ID',
      className: 'whitespace-nowrap text-slate-600 dark:text-slate-300',
      render: (item) => item.item_id,
    },
    {
      key: 'pic_url',
      title: '图片',
      render: (item) =>
        item.pic_url ? (
          <img src={item.pic_url} alt="" className="w-12 h-12 object-cover rounded" loading="lazy" />
        ) : (
          <div className="w-12 h-12 rounded bg-slate-100 dark:bg-slate-700" />
        ),
    },
    {
      key: 'seller_avatar',
      title: '卖家头像',
      render: (item) =>
        item.seller_avatar ? (
          <img src={item.seller_avatar} alt="" className="w-9 h-9 object-cover rounded-full" loading="lazy" />
        ) : (
          '-'
        ),
    },
    {
      key: 'title',
      title: '商品标题',
      className: 'max-w-[280px] font-medium text-slate-800 dark:text-slate-100',
      render: (item) => (
        <span className="truncate block" title={item.title || ''}>{item.title || '-'}</span>
      ),
    },
    {
      key: 'price',
      title: '价格',
      className: 'whitespace-nowrap text-red-600 dark:text-red-400',
      render: (item) => (item.price != null ? `¥${item.price}` : '-'),
    },
    {
      key: 'tags',
      title: '标签',
      className: 'max-w-[160px]',
      render: (item) => (
        <span className="truncate block" title={item.tags || ''}>{item.tags || '-'}</span>
      ),
    },
    {
      key: 'area',
      title: '地区',
      className: 'whitespace-nowrap',
      render: (item) => item.area || '-',
    },
    {
      key: 'seller_nick',
      title: '卖家昵称',
      className: 'max-w-[120px]',
      render: (item) => (
        <span className="truncate block" title={item.seller_nick || ''}>{item.seller_nick || '-'}</span>
      ),
    },
    {
      key: 'seller_id',
      title: '卖家ID',
      className: 'max-w-[140px]',
      render: (item) => (
        <span className="truncate block" title={item.seller_id || ''}>{item.seller_id || '-'}</span>
      ),
    },
    {
      key: 'seller_user_id',
      title: '卖家真实ID',
      className: 'whitespace-nowrap text-slate-600 dark:text-slate-300',
      render: (item) => item.seller_user_id || '-',
    },
    {
      key: 'seller_fill_status',
      title: '补全状态',
      className: 'whitespace-nowrap',
      render: (item) =>
        item.seller_fill_status === 'failed' ? (
          <Tag color="red" >补全失败</Tag>
        ) : item.seller_user_id ? (
          <Tag color="green" >已补全</Tag>
        ) : (
          <Tag color="slate" >待补全</Tag>
        ),
    },
    {
      key: 'seller_fill_fail_reason',
      title: '补全失败原因',
      className: 'max-w-[200px]',
      render: (item) => (
        <span className="truncate block" title={item.seller_fill_fail_reason || ''}>{item.seller_fill_fail_reason || '-'}</span>
      ),
    },
    {
      key: 'want_count',
      title: '想要',
      render: (item) => item.want_count || '-',
    },
    {
      key: 'publish_time',
      title: '发布时间',
      className: 'whitespace-nowrap text-slate-500 dark:text-slate-400',
      render: (item) => (item.publish_time ? new Date(item.publish_time).toLocaleString('zh-CN') : '-'),
    },
    {
      key: 'dm_status',
      title: '已私信',
      className: 'whitespace-nowrap',
      render: (item) =>
        item.dm_status === 'failed' ? (
          (item.dm_attempts || 0) >= 3 ? (
            <Tag color="red" >私信失败(已放弃)</Tag>
          ) : (
            <Tag color="amber" >私信失败(重试中)</Tag>
          )
        ) : item.is_dm_sent ? (
          item.dm_status === 'success' ? (
            <Tag color="green" >私信成功</Tag>
          ) : (
            <Tag color="blue" >已发待确认</Tag>
          )
        ) : item.dm_status === 'waiting' ? (
          <Tag color="amber"  title={item.dm_fail_reason || '下单账号当前不可用，等待下次重试'}>等待重试</Tag>
        ) : (
          <Tag color="slate" >未私信</Tag>
        ),
    },
    {
      key: 'dm_account_id',
      title: '私信账号',
      className: 'whitespace-nowrap text-slate-600 dark:text-slate-300',
      render: (item) => item.dm_account_id || '-',
    },
    {
      key: 'dm_chat_id',
      title: '私信会话ID',
      className: 'max-w-[160px]',
      render: (item) => (
        <span className="truncate block" title={item.dm_chat_id || ''}>{item.dm_chat_id || '-'}</span>
      ),
    },
    {
      key: 'dm_fail_reason',
      title: '私信原因',
      className: 'max-w-[200px]',
      render: (item) => (
        <span className="truncate block" title={item.dm_fail_reason || ''}>{item.dm_fail_reason || '-'}</span>
      ),
    },
    {
      key: 'dm_attempts',
      title: '私信次数',
      align: 'center',
      render: (item) => item.dm_attempts || 0,
    },
    {
      key: 'order_status',
      title: '已下单',
      className: 'whitespace-nowrap',
      render: (item) =>
        item.order_status === 'duplicate' ? (
          <Tag color="purple"  title="同商品已在其他监控任务下单，跳过重复下单">重复跳过</Tag>
        ) : item.order_status === 'no_account' && !item.is_ordered ? (
          <Tag color="orange"  title={item.order_fail_reason || '无可用下单账号'}>无可用账号</Tag>
        ) : item.order_status === 'failed' && !item.is_ordered ? (
          (item.order_attempts || 0) >= 3 ? (
            <Tag color="red" >下单失败(已放弃)</Tag>
          ) : (
            <Tag color="amber" >下单失败(重试中)</Tag>
          )
        ) : item.is_ordered ? (
          <Tag color="green" >已下单</Tag>
        ) : (
          <Tag color="slate" >未下单</Tag>
        ),
    },
    {
      key: 'order_id',
      title: '订单ID',
      className: 'whitespace-nowrap text-slate-600 dark:text-slate-300',
      render: (item) => item.order_id || '-',
    },
    {
      key: 'order_account_id',
      title: '下单账号',
      className: 'whitespace-nowrap text-slate-600 dark:text-slate-300',
      render: (item) => item.order_account_id || '-',
    },
    {
      key: 'order_fail_reason',
      title: '下单失败原因',
      className: 'max-w-[200px]',
      render: (item) => (
        <span className="truncate block" title={item.order_fail_reason || ''}>{item.order_fail_reason || '-'}</span>
      ),
    },
    {
      key: 'order_attempts',
      title: '下单次数',
      align: 'center',
      render: (item) => item.order_attempts || 0,
    },
    {
      key: 'ordered_at',
      title: '下单时间',
      className: 'whitespace-nowrap text-slate-500 dark:text-slate-400',
      render: (item) => (item.ordered_at ? new Date(item.ordered_at).toLocaleString('zh-CN') : '-'),
    },
    {
      key: 'has_detail',
      title: '详情',
      className: 'whitespace-nowrap',
      render: (item) =>
        item.has_detail ? (
          <Tag color="green" >已获取</Tag>
        ) : (
          <Tag color="slate" >未获取</Tag>
        ),
    },
    {
      key: 'last_seen_at',
      title: '最近采集',
      className: 'whitespace-nowrap text-slate-500 dark:text-slate-400',
      render: (item) => (item.last_seen_at ? new Date(item.last_seen_at).toLocaleString('zh-CN') : '-'),
    },
    {
      key: 'created_at',
      title: '采集时间',
      className: 'whitespace-nowrap text-slate-500 dark:text-slate-400',
      render: (item) => (item.created_at ? new Date(item.created_at).toLocaleString('zh-CN') : '-'),
    },
    {
      key: 'updated_at',
      title: '更新时间',
      className: 'whitespace-nowrap text-slate-500 dark:text-slate-400',
      render: (item) => (item.updated_at ? new Date(item.updated_at).toLocaleString('zh-CN') : '-'),
    },
    {
      key: 'actions',
      title: '操作',
      render: (item) => (
        <div className="flex items-center gap-2 whitespace-nowrap">
          <Button type="ghost"
            onClick={() => setDetailItemPk(item.id)}
            className="inline-flex items-center gap-1 text-blue-600 dark:text-blue-400 hover:underline"
          >
            <Eye className="w-4 h-4" />详情
          </Button>
          {item.target_url ? (
            <a
              href={`https://www.goofish.com/item?id=${item.item_id}`}
              target="_blank"
              rel="noopener noreferrer"
              className="text-blue-600 dark:text-blue-400 hover:underline"
            >
              查看
            </a>
          ) : (
            '-'
          )}
        </div>
      ),
    },
  ]

  return (
    // 页面整体锁定在可视区域内，列表卡片自适应收缩，避免整页上下滚动
    <div className="flex h-[calc(100vh-144px)] min-h-0 flex-col gap-4 overflow-hidden">
      <div className="flex-shrink-0 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
        <div>
          <h1 className="page-title">采集商品</h1>
          <p className="page-description">查看各监控任务采集到的闲鱼商品信息（同一任务下按商品ID去重，重复出现则更新）。</p>
        </div>
        <div className="flex gap-3 flex-wrap">
          {selectedIds.size > 0 && (
            <Button type="default"
              onClick={() => setResetConfirmOpen(true)}
              disabled={tableLoading || resetting}
            >
              {resetting ? <Loader2 className="w-4 h-4 animate-spin" /> : <RotateCcw className="w-4 h-4" />}
              重置私信失败 ({selectedIds.size})
            </Button>
          )}
          <Button type="default" onClick={() => loadItems(page, pageSize)} disabled={tableLoading || resetting}>
            {tableLoading ? <Loader2 className="w-4 h-4 animate-spin" /> : <RefreshCw className="w-4 h-4" />}
            刷新
          </Button>
        </div>
      </div>

      <div className="vben-card flex-shrink-0">
        <div className="vben-card-body">
                    <Form layout="vertical" className="items-end flex-wrap flex gap-3">
                        <Form.Item
              label="监控任务" className="w-[220px] shrink-0">
              <Select
                value={taskId === '' ? '' : String(taskId)}
                onChange={(value) => setTaskId(value === '' ? '' : Number(value))}
                options={[
                  ...taskOptions.map((opt) => ({
                    value: String(opt.id),
                    label: `#${opt.id} ${opt.keyword}（${MONITOR_TYPE_LABELS[opt.monitor_type] || opt.monitor_type}）`,
                    key: String(opt.id),
                  })),
                ]}
                placeholder="全部任务"
              />
            </Form.Item>
                        <Form.Item
              label="商品标题"
              className="flex-1 min-w-[200px]"
            >
              <Input
                placeholder="输入商品标题关键字"
                value={keyword}
                onChange={(e) => setKeyword(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') handleSearch()
                }}
              />
            </Form.Item>
                        <Form.Item
              label="地区"
              className="min-w-[140px]"
            >
              <Input
                placeholder="如：江苏"
                value={area}
                onChange={(e) => setArea(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') handleSearch()
                }}
              />
            </Form.Item>
                        <Form.Item
              label="卖家昵称"
              className="min-w-[160px]"
            >
              <Input
                placeholder="输入卖家昵称"
                value={sellerNick}
                onChange={(e) => setSellerNick(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') handleSearch()
                }}
              />
            </Form.Item>
                        <Form.Item
              label="商品ID"
              className="min-w-[160px]"
            >
              <Input
                placeholder="输入商品ID精确查询"
                value={itemId}
                onChange={(e) => setItemId(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') handleSearch()
                }}
              />
            </Form.Item>
                        <Form.Item
              label="私信状态"
              className="w-[130px]"
            >
              <Select
                value={dmState}
                onChange={(value) => setDmState(value)}
                options={[
                  { value: 'not_sent', label: '未私信' },
                  { value: 'waiting', label: '等待重试' },
                  { value: 'pending', label: '已发待确认' },
                  { value: 'success', label: '私信成功' },
                  { value: 'failed', label: '私信失败' },
                ]}
                placeholder="全部"
              />
            </Form.Item>
                        <Form.Item
              label="下单状态"
              className="w-[130px]"
            >
              <Select
                value={orderState}
                onChange={(value) => setOrderState(value)}
                options={[
                  { value: 'not_ordered', label: '未下单' },
                  { value: 'ordered', label: '已下单' },
                  { value: 'failed', label: '下单失败' },
                  { value: 'no_account', label: '无可用账号' },
                  { value: 'duplicate', label: '重复跳过' },
                ]}
                placeholder="全部"
              />
            </Form.Item>
                        <Form.Item
              label="卖家补全状态"
              className="w-[140px]"
            >
              <Select
                value={sellerFill}
                onChange={(value) => setSellerFill(value)}
                options={[
                  { value: 'filled', label: '已补全' },
                  { value: 'pending', label: '待补全' },
                  { value: 'failed', label: '补全失败' },
                ]}
                placeholder="全部"
              />
            </Form.Item>
                        <Form.Item
              label="是否已获取详情"
              className="w-[130px]"
            >
              <Select
                value={hasDetail}
                onChange={(value) => setHasDetail(value)}
                options={[
                  { value: 'true', label: '已获取' },
                  { value: 'false', label: '未获取' },
                ]}
                placeholder="全部"
              />
            </Form.Item>
                        <Form.Item
              label="采集时间（起）"
              className="min-w-[190px]"
            >
              <DateTimePicker
                value={createdStart}
                onChange={setCreatedStart}
                placeholder="开始时间"
              />
            </Form.Item>
                        <Form.Item
              label="采集时间（止）"
              className="min-w-[190px]"
            >
              <DateTimePicker
                value={createdEnd}
                onChange={setCreatedEnd}
                placeholder="结束时间"
              />
            </Form.Item>
            <Button type="primary" className="ml-auto" onClick={handleSearch}>
              <Search className="w-4 h-4" />查询
            </Button>
                    </Form>
        </div>
      </div>

      <div className="vben-card flex min-h-0 flex-1 flex-col">
        <div className="vben-card-header flex items-center justify-between">
          <h2 className="vben-card-title">
            <PackageSearch className="w-4 h-4" />
            采集商品列表
          </h2>
          <Tag color="blue" >共 {total} 条</Tag>
        </div>

        <DataTable
          columns={columns}
          dataSource={items}
          rowKey="id"
          loading={tableLoading}
          empty={{ icon: PackageSearch, text: '暂无采集商品' }}
          scrollX={2800}
          rowClassName={(item) => (selectedIds.has(item.id) ? 'bg-blue-50/60 dark:bg-blue-900/10' : '')}
          rowSelection={{
            selectedKeys: Array.from(selectedIds),
            onChange: (keys) => setSelectedIds(new Set(keys as number[])),
          }}
          pagination={{
            page,
            pageSize,
            total,
            onPageChange: setPage,
            onPageSizeChange: (nextPageSize) => {
              setPageSize(nextPageSize)
              setPage(1)
            },
          }}
        />
      </div>

      {detailItemPk !== null && (
        <MonitorItemDetailModal itemPk={detailItemPk} onClose={() => setDetailItemPk(null)} />
      )}

      <ConfirmModal
        isOpen={resetConfirmOpen}
        title="重置私信失败状态"
        message={`已选中 ${selectedIds.size} 条数据，仅其中"私信失败"的商品会被重置为"未私信"，并等待定时任务重新发送私信。是否继续？`}
        confirmText="确定重置"
        type="warning"
        loading={resetting}
        onConfirm={handleResetDm}
        onCancel={() => setResetConfirmOpen(false)}
      />
    </div>
  )
}

export default MonitorItems
