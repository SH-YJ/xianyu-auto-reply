/**
 * 分销卡券页面
 *
 * 功能：
 * 1. 选择卡券商 + 搜索，查询上游卡券商品列表（后端分页）
 * 2. 展开商品查看各规格库存并提货
 * 3. 查看商品详情（含使用说明）
 * 4. 提货后返回订单号与卡密，支持复制
 *
 * 说明：API 密钥由后台从系统设置（分销设置-对接卡密秘钥）统一读取，本页面无需输入密钥。
 */
import { useState, useEffect, useCallback } from 'react'
import { Tag } from '@/components/common/display/Tag'
import { Button } from '@/components/common/form/Button'
import { Input } from '@/components/common/form/Input'
import { Form } from '@/components/common/form/Form'
import { Search, RefreshCw, Gift, Eye, Copy, X } from 'lucide-react'
import {
  getCardSources,
  getCardGoods,
  getCardGoodsDetail,
  getCardGoodsStock,
  purchaseCard,
  getCardPurchaseUrl,
  type CardSource,
  type CardGoods,
  type CardSub,
  type CardGoodsDetail,
  type CardStockSub,
  type CardPurchaseResult,
} from '@/api/cards/cardDock'
import { useUIStore } from '@/store/uiStore'
import { ButtonLoading } from '@/components/common/feedback/Loading'
import { SafeHtml } from '@/components/common/display/SafeHtml'
import { DataTable, type DataTableColumn } from '@/components/common/display/DataTable'
import { Select } from '@/components/common/form/Select'

// 取成本价（优先对接价）
const costPriceText = (item: { docking_price?: string | number; price?: string | number }): string => {
  const value = item.docking_price ?? item.price
  return value === undefined || value === null || value === '' ? '-' : `¥${value}`
}

// 提取异步操作错误提示，拿不到异常信息时回退默认文案
const getErrorMessage = (error: unknown, fallback: string): string => (
  error instanceof Error && error.message ? error.message : fallback
)

export function CardPickup() {
  const [purchaseForm] = Form.useForm()
  const addToast = useUIStore((s) => s.addToast)

  // 卡券商
  const [sources, setSources] = useState<CardSource[]>([])
  const [sourcesLoading, setSourcesLoading] = useState(false)
  const [sourceCode, setSourceCode] = useState('')

  // 商品查询
  const [search, setSearch] = useState('')
  const [goodsList, setGoodsList] = useState<CardGoods[]>([])
  const [goodsLoading, setGoodsLoading] = useState(false)
  const [total, setTotal] = useState(0)
  const [page, setPage] = useState(1)
  const [perPage, setPerPage] = useState(20)
  const [queried, setQueried] = useState(false)

  // 展开行库存：goodsId -> (subId -> stock)
  const [expandedIds, setExpandedIds] = useState<number[]>([])
  const [stockMap, setStockMap] = useState<Record<number, Record<number, number | string>>>({})
  const [stockLoadingIds, setStockLoadingIds] = useState<number[]>([])

  // 详情弹窗
  const [detailVisible, setDetailVisible] = useState(false)
  const [detailLoading, setDetailLoading] = useState(false)
  const [detailData, setDetailData] = useState<CardGoodsDetail | null>(null)
  const [detailStock, setDetailStock] = useState<CardStockSub[]>([])

  // 提货弹窗
  const [purchaseVisible, setPurchaseVisible] = useState(false)
  const [purchaseLoading, setPurchaseLoading] = useState(false)
  const [purchaseTarget, setPurchaseTarget] = useState<{ goodsId: number; subId: number; subName: string } | null>(null)
  const [purchaseQty, setPurchaseQty] = useState(1)
  const [purchaseResult, setPurchaseResult] = useState<CardPurchaseResult | null>(null)
  const [purchaseError, setPurchaseError] = useState('')

  const totalPages = Math.max(1, Math.ceil(total / perPage))

  // 加载卡券商
  const loadSources = useCallback(async () => {
    setSourcesLoading(true)
    try {
      const res = await getCardSources()
      if (res.success) {
        setSources(res.data || [])
      } else {
        addToast({ type: 'error', message: res.message || '获取卡券商失败' })
        setSources([])
      }
    } catch (e) {
      addToast({ type: 'error', message: getErrorMessage(e, '获取卡券商失败，请稍后重试') })
      setSources([])
    } finally {
      setSourcesLoading(false)
    }
  }, [addToast])

  useEffect(() => {
    loadSources()
  }, [loadSources])

  // 查询商品
  const loadGoods = useCallback(async (targetPage: number, targetPerPage: number) => {
    if (!sourceCode) {
      addToast({ type: 'warning', message: '请先选择卡券商' })
      return
    }
    setGoodsLoading(true)
    try {
      const res = await getCardGoods(sourceCode, targetPage, targetPerPage, search.trim())
      if (res.success) {
        const data = res.data || { data: [], total: 0, current_page: targetPage }
        setGoodsList(data.data || [])
        setTotal(Number(data.total) || 0)
        setPage(Number(data.current_page) || targetPage)
        setQueried(true)
        setExpandedIds([])
        setStockMap({})
      } else {
        addToast({ type: 'error', message: res.message || '查询商品失败' })
      }
    } catch (e) {
      addToast({ type: 'error', message: getErrorMessage(e, '查询商品失败，请稍后重试') })
    } finally {
      setGoodsLoading(false)
    }
  }, [sourceCode, search, addToast])

  const handleQuery = () => {
    setPage(1)
    loadGoods(1, perPage)
  }

  const handlePageChange = (newPage: number) => {
    if (newPage < 1 || newPage > totalPages || goodsLoading) return
    loadGoods(newPage, perPage)
  }

  const handlePerPageChange = (newPerPage: number) => {
    setPerPage(newPerPage)
    setPage(1)
    if (queried) {
      loadGoods(1, newPerPage)
    }
  }

  // 展开/收起商品行，展开时按需加载规格库存
  const toggleExpand = async (record: CardGoods, expanded: boolean) => {
    if (!expanded) {
      setExpandedIds((prev) => prev.filter((id) => id !== record.id))
      return
    }
    setExpandedIds((prev) => (prev.includes(record.id) ? prev : [...prev, record.id]))
    if (stockMap[record.id] || stockLoadingIds.includes(record.id)) {
      return
    }
    setStockLoadingIds((prev) => [...prev, record.id])
    try {
      const res = await getCardGoodsStock(sourceCode, record.id)
      if (res.success) {
        const subStock: Record<number, number | string> = {}
        ;(res.data?.subs || []).forEach((sub) => {
          subStock[sub.sub_id] = sub.stock ?? '-'
        })
        setStockMap((prev) => ({ ...prev, [record.id]: subStock }))
      } else {
        addToast({ type: 'error', message: res.message || '获取规格库存失败' })
      }
    } catch (e) {
      addToast({ type: 'error', message: getErrorMessage(e, '获取规格库存失败，请稍后重试') })
    } finally {
      setStockLoadingIds((prev) => prev.filter((id) => id !== record.id))
    }
  }

  // 查看详情
  const handleViewDetail = async (record: CardGoods) => {
    setDetailVisible(true)
    setDetailLoading(true)
    setDetailData(null)
    setDetailStock([])
    try {
      // 详情与库存互不影响：单请求失败时保留另一项成功结果并提示失败项
      const [detailResult, stockResult] = await Promise.allSettled([
        getCardGoodsDetail(sourceCode, record.id),
        getCardGoodsStock(sourceCode, record.id),
      ])
      if (detailResult.status === 'fulfilled') {
        const detailRes = detailResult.value
        if (detailRes.success) {
          setDetailData(detailRes.data || null)
        } else {
          addToast({ type: 'error', message: detailRes.message || '获取商品详情失败' })
        }
      } else {
        addToast({
          type: 'error',
          message: getErrorMessage(detailResult.reason, '获取商品详情失败，请稍后重试'),
        })
      }
      if (stockResult.status === 'fulfilled') {
        const stockRes = stockResult.value
        if (stockRes.success) {
          setDetailStock(stockRes.data?.subs || [])
        } else {
          addToast({ type: 'error', message: stockRes.message || '获取规格库存失败' })
        }
      } else {
        addToast({
          type: 'error',
          message: getErrorMessage(stockResult.reason, '获取规格库存失败，请稍后重试'),
        })
      }
    } catch (e) {
      addToast({ type: 'error', message: getErrorMessage(e, '获取商品详情失败，请稍后重试') })
    } finally {
      setDetailLoading(false)
    }
  }

  // 打开提货弹窗
  const openPurchase = (goodsId: number, sub: CardSub) => {
    setPurchaseTarget({ goodsId, subId: sub.id, subName: sub.name })
    setPurchaseQty(1)
    setPurchaseResult(null)
    setPurchaseError('')
    setPurchaseVisible(true)
  }

  // 复制提货api地址（含 api_key，可直接 GET 调用）
  const handleCopyPurchaseApi = async (goodsId: number, subId: number) => {
    try {
      const res = await getCardPurchaseUrl(sourceCode, goodsId, subId, 1)
      if (!res.success || !res.data?.url) {
        addToast({ type: 'error', message: res.message || '获取提货地址失败' })
        return
      }
      navigator.clipboard.writeText(res.data.url).then(() => {
        addToast({ type: 'success', message: '提货API地址已复制到剪贴板' })
      }).catch(() => {
        addToast({ type: 'error', message: '复制失败，请手动复制' })
      })
    } catch (e) {
      addToast({ type: 'error', message: getErrorMessage(e, '获取提货地址失败，请稍后重试') })
    }
  }

  // 执行提货
  const handleDoPurchase = async () => {
    if (!purchaseTarget) return
    if (!purchaseForm.validate()) return
    setPurchaseLoading(true)
    setPurchaseError('')
    try {
      const res = await purchaseCard(sourceCode, purchaseTarget.goodsId, purchaseTarget.subId, purchaseQty)
      if (res.success) {
        addToast({ type: 'success', message: res.message || '提货成功' })
        setPurchaseResult(res.data || {})
      } else {
        setPurchaseError(res.message || '提货失败')
      }
    } catch (e) {
      const message = getErrorMessage(e, '提货失败，请稍后重试')
      setPurchaseError(message)
      addToast({ type: 'error', message })
    } finally {
      setPurchaseLoading(false)
    }
  }

  // 复制卡密
  const handleCopyCards = () => {
    const cards = purchaseResult?.cards || ''
    if (!cards) return
    navigator.clipboard.writeText(cards).then(() => {
      addToast({ type: 'success', message: '卡密已复制到剪贴板' })
    }).catch(() => {
      addToast({ type: 'error', message: '复制失败，请手动复制' })
    })
  }

  const columns: DataTableColumn<CardGoods>[] = [
    {
      key: 'id',
      title: '商品ID',
      headerClassName: 'whitespace-nowrap',
      className: 'whitespace-nowrap text-sm text-slate-500 dark:text-slate-400',
      render: (record) => record.id,
    },
    {
      key: 'picture',
      title: '图片',
      headerClassName: 'whitespace-nowrap',
      className: 'whitespace-nowrap',
      render: (record) => (
        record.picture ? (
          <img src={record.picture} alt="" className="w-10 h-10 rounded object-cover" />
        ) : <span className="text-slate-400">-</span>
      ),
    },
    {
      key: 'name',
      title: '商品名称',
      headerClassName: 'whitespace-nowrap',
      className: 'whitespace-nowrap font-medium text-slate-900 dark:text-white max-w-[200px] truncate',
      onCell: (record) => ({ title: record.name }),
      render: (record) => record.name,
    },
    {
      key: 'description',
      title: '商品描述',
      className: 'text-sm text-slate-500 dark:text-slate-400 max-w-[260px] truncate',
      onCell: (record) => ({ title: record.description || '' }),
      render: (record) => record.description || '-',
    },
    {
      key: 'price',
      title: '成本价',
      headerClassName: 'whitespace-nowrap',
      className: 'whitespace-nowrap text-sm text-rose-600 dark:text-rose-400 font-medium',
      render: (record) => costPriceText(record),
    },
    {
      key: 'sales_volume',
      title: '销量',
      headerClassName: 'whitespace-nowrap',
      className: 'whitespace-nowrap text-sm text-slate-600 dark:text-slate-300',
      render: (record) => record.sales_volume ?? 0,
    },
    {
      key: 'type_name',
      title: '规格类型',
      headerClassName: 'whitespace-nowrap',
      className: 'whitespace-nowrap text-sm',
      render: (record) => (
        record.type_name ? (
          <Tag color="blue" >
            {record.type_name}
          </Tag>
        ) : <span className="text-slate-400">-</span>
      ),
    },
    {
      key: 'actions',
      title: '操作',
      headerClassName: 'whitespace-nowrap',
      fixed: 'right',
      className: 'whitespace-nowrap',
      render: (record) => (
        <Button type="ghost"
          onClick={(e) => { e.stopPropagation(); handleViewDetail(record) }}
          className="inline-flex items-center gap-1 text-blue-600 dark:text-blue-400 text-sm hover:underline"
        >
          <Eye className="w-4 h-4" />
          详情
        </Button>
      ),
    },
  ]

  const renderExpandedRow = (record: CardGoods) => {
    const subStock = stockMap[record.id] || {}
    const loadingStock = stockLoadingIds.includes(record.id)
    return (
      <div className="px-4 py-3">
        {/* 规格表头：用 grid 固定列宽，保证表头与内容对齐 */}
        <div className="grid grid-cols-[80px_minmax(160px,1fr)_120px_120px_220px] gap-2 px-3 py-2 text-xs font-medium text-slate-500 dark:text-slate-400 border-b border-slate-200 dark:border-slate-700">
          <span>规格ID</span>
          <span>规格名称</span>
          <span>成本价</span>
          <span>库存</span>
          <span>操作</span>
        </div>
        {(record.subs || []).map((sub) => (
          <div
            key={sub.id}
            className="grid grid-cols-[80px_minmax(160px,1fr)_120px_120px_220px] gap-2 px-3 py-2 items-center text-sm border-b border-slate-100 dark:border-slate-700/50 last:border-0"
          >
            <span className="text-slate-500">{sub.id}</span>
            <span className="text-slate-700 dark:text-slate-200 truncate" title={sub.name}>{sub.name}</span>
            <span className="text-rose-600 dark:text-rose-400">{costPriceText(sub)}</span>
            <span className="text-slate-600 dark:text-slate-300">
              {loadingStock ? '...' : (subStock[sub.id] ?? '-')}
            </span>
            <span className="flex items-center gap-2">
              <Button type="primary" size="sm"
                onClick={() => openPurchase(record.id, sub)}
              >
                提货
              </Button>
              <Button type="default" size="sm"
                onClick={() => handleCopyPurchaseApi(record.id, sub.id)}
                title="复制可直接调用的提货API地址"
              >
                <Copy className="w-3.5 h-3.5" />
                复制提货api
              </Button>
            </span>
          </div>
        ))}
      </div>
    )
  }

  return (
    // 页面整体锁定在可视区域内，列表卡片自适应收缩，避免整页上下滚动
    <div className="flex h-[calc(100vh-144px)] min-h-0 flex-col gap-4">
      {/* 顶部红色加粗提醒 */}
      <div className="text-red-600 font-bold text-center flex-shrink-0">
        以下商品均为对接商品，无售后，请谨慎对接或购买，个人设置中创建秘钥后即可查看
      </div>

      {/* 页头 */}
      <div className="page-header flex-between flex-wrap gap-4 flex-shrink-0">
        <div>
          <h1 className="page-title">分销卡券</h1>
          <p className="page-description">通过对接的上游卡券系统查询商品并提货</p>
        </div>
        <Button type="default" onClick={loadSources} disabled={sourcesLoading}>
          <RefreshCw className={`w-4 h-4 ${sourcesLoading ? 'animate-spin' : ''}`} />
          刷新卡券商
        </Button>
      </div>

      <div
        className="vben-card flex min-h-0 flex-1 flex-col"
      >
        {/* 工具栏 */}
        <div className="vben-card-header flex-shrink-0 flex-wrap gap-3">
          <div className="flex items-center gap-2">
            <h2 className="vben-card-title">卡券商品</h2>
            {queried && <Tag color="blue" >{total} 件商品</Tag>}
          </div>
          <div className="flex items-center gap-2 flex-wrap justify-end">
            <Select
              value={sourceCode}
              onChange={(value) => { setSourceCode(value); setGoodsList([]); setTotal(0); setQueried(false) }}
              options={[
                ...sources.map((item) => ({
                  value: item.source_code,
                  label: item.source_name,
                  key: item.source_code,
                })),
              ]}
              className="w-full sm:w-52"
              placeholder={sourcesLoading ? '加载中...' : '请选择卡券商'}
            />
            <div className="relative w-full sm:w-60">
              <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-gray-400" />
              <Input
                type="text"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                onKeyDown={(e) => { if (e.key === 'Enter') handleQuery() }}
                className="pl-9"
                placeholder="商品搜索关键词..."
              />
            </div>
            <Button type="primary" onClick={handleQuery} disabled={goodsLoading}>
              {goodsLoading ? <ButtonLoading /> : <Search className="w-4 h-4" />}
              查询
            </Button>
          </div>
        </div>

        {/* 商品表格 */}
        <DataTable
          columns={columns}
          dataSource={goodsList}
          rowKey="id"
          loading={goodsLoading}
          empty={{ icon: Gift, text: queried ? '暂无商品数据' : '请选择卡券商后点击查询' }}
          scrollX={900}
          expandable={{
            expandedRowKeys: expandedIds,
            onExpand: (expanded, record) => { void toggleExpand(record, expanded) },
            expandedRowRender: renderExpandedRow,
            rowExpandable: (record) => Array.isArray(record.subs) && record.subs.length > 0,
          }}
          onRow={(record) => {
            const hasSubs = Array.isArray(record.subs) && record.subs.length > 0
            if (!hasSubs) return {}
            return {
              // 整行可点击展开；点到按钮（展开箭头/详情/提货）时交给按钮自身处理，避免二次切换
              onClick: (event) => {
                if ((event.target as HTMLElement).closest('button')) return
                void toggleExpand(record, !expandedIds.includes(record.id))
              },
            }
          }}
          rowClassName={(record) =>
            Array.isArray(record.subs) && record.subs.length > 0 ? 'cursor-pointer' : ''
          }
          pagination={{
            page,
            pageSize: perPage,
            total,
            onPageChange: handlePageChange,
            onPageSizeChange: handlePerPageChange,
          }}
        />
      </div>

      {/* 详情弹窗 */}
      {detailVisible && (
        <div className="fixed inset-0 z-50 flex items-center justify-center">
          <div className="absolute inset-0 bg-black/50" />
          <div className="relative w-full max-w-2xl mx-4 bg-white dark:bg-slate-800 rounded-xl shadow-2xl max-h-[80vh] flex flex-col">
            <div className="flex items-center justify-between px-6 py-4 border-b border-slate-200 dark:border-slate-700 flex-shrink-0">
              <h3 className="text-lg font-semibold text-slate-900 dark:text-white">商品详情</h3>
              <Button type="ghost" onClick={() => setDetailVisible(false)} className="!p-1.5 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-700">
                <X className="w-5 h-5 text-slate-500" />
              </Button>
            </div>
            <div className="px-6 py-5 overflow-y-auto">
              {detailLoading ? (
                <div className="flex justify-center py-12">
                  <RefreshCw className="w-6 h-6 animate-spin text-blue-500" />
                </div>
              ) : detailData ? (
                <div className="space-y-4">
                  <div className="flex gap-4 items-start">
                    {detailData.picture && (
                      <img src={detailData.picture} alt="" className="w-20 h-20 rounded-lg object-cover flex-shrink-0" />
                    )}
                    <div className="flex-1 min-w-0">
                      <div className="text-base font-semibold text-slate-900 dark:text-white mb-2">{detailData.name || '-'}</div>
                      <div className="flex items-center gap-2 flex-wrap">
                        <span className="text-rose-600 dark:text-rose-400 font-semibold">成本价 {costPriceText(detailData)}</span>
                        {detailData.type_name && (
                          <Tag color="blue" >{detailData.type_name}</Tag>
                        )}
                        <Tag color={detailData.require_login ? 'bg-orange-100 text-orange-700 dark:bg-orange-900/30 dark:text-orange-400' : 'bg-slate-100 text-slate-600 dark:bg-slate-700 dark:text-slate-300'} >
                          {detailData.require_login ? '需要登录' : '无需登录'}
                        </Tag>
                      </div>
                      {detailData.description && (
                        <div className="text-sm text-slate-500 dark:text-slate-400 mt-2">{detailData.description}</div>
                      )}
                    </div>
                  </div>

                  <div>
                    <div className="text-sm font-medium text-slate-700 dark:text-slate-200 mb-2">商品详情</div>
                    {detailData.detail
                      ? <SafeHtml html={detailData.detail} className="text-sm text-slate-600 dark:text-slate-300 leading-relaxed break-words" />
                      : <span className="text-sm text-slate-400">暂无</span>}
                  </div>

                  <div>
                    <div className="text-sm font-medium text-slate-700 dark:text-slate-200 mb-2">使用说明</div>
                    {detailData.usage_instructions
                      ? <SafeHtml html={detailData.usage_instructions} className="text-sm text-slate-600 dark:text-slate-300 leading-relaxed break-words" />
                      : <span className="text-sm text-slate-400">暂无</span>}
                  </div>

                  <div>
                    <div className="text-sm font-medium text-slate-700 dark:text-slate-200 mb-2">规格库存</div>
                    <table className="table-ios w-full">
                      <thead>
                        <tr>
                          <th>规格ID</th>
                          <th>规格名称</th>
                          <th>成本价</th>
                          <th>库存</th>
                        </tr>
                      </thead>
                      <tbody>
                        {detailStock.length === 0 ? (
                          <tr><td colSpan={4} className="text-center text-slate-400 py-4">暂无库存信息</td></tr>
                        ) : detailStock.map((sub) => (
                          <tr key={sub.sub_id}>
                            <td className="text-sm text-slate-500">{sub.sub_id}</td>
                            <td className="text-sm text-slate-700 dark:text-slate-200">{sub.sub_name}</td>
                            <td className="text-sm text-rose-600 dark:text-rose-400">{costPriceText(sub)}</td>
                            <td className="text-sm text-slate-600 dark:text-slate-300">{sub.stock ?? '-'}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              ) : (
                <div className="text-center text-slate-400 py-12">暂无商品详情</div>
              )}
            </div>
            <div className="px-6 py-4 border-t border-slate-200 dark:border-slate-700 flex justify-end flex-shrink-0">
              <Button type="default" onClick={() => setDetailVisible(false)}>关闭</Button>
            </div>
          </div>
        </div>
      )}

      {/* 提货弹窗 */}
      {purchaseVisible && (
        <div className="fixed inset-0 z-50 flex items-center justify-center">
          <div className="absolute inset-0 bg-black/50" />
          <div className="relative w-full max-w-lg mx-4 bg-white dark:bg-slate-800 rounded-xl shadow-2xl">
            <div className="flex items-center justify-between px-6 py-4 border-b border-slate-200 dark:border-slate-700">
              <h3 className="text-lg font-semibold text-slate-900 dark:text-white">提货</h3>
              <Button type="ghost" onClick={() => setPurchaseVisible(false)} className="!p-1.5 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-700">
                <X className="w-5 h-5 text-slate-500" />
              </Button>
            </div>
            <Form form={purchaseForm} className="px-6 py-5 space-y-4">
              <div className="text-sm">
                <span className="text-slate-500 dark:text-slate-400">规格：</span>
                <span className="font-medium text-slate-900 dark:text-white">{purchaseTarget?.subName || '-'}</span>
              </div>
              <Form.Item
                label="购买数量"
                name="purchaseQty"
                rules={[{
                  validator: (value) => {
                    const number = Number(value)
                    return Number.isInteger(number) && number >= 1 ? undefined : '请输入购买数量'
                  },
                }]}
              >
                <Input
                  type="number"
                  min={1}
                  value={purchaseQty}
                  onChange={(e) => setPurchaseQty(Math.max(1, Math.floor(Number(e.target.value) || 1)))}
                  disabled={!!purchaseResult}
                  className="w-40"
                />
              </Form.Item>

              {purchaseError && !purchaseResult && (
                <div className="px-4 py-3 rounded-lg bg-red-50 dark:bg-red-900/20 border border-red-200 dark:border-red-800 text-sm text-red-600 dark:text-red-400">
                  {purchaseError}
                </div>
              )}

              {purchaseResult && (
                <div className="space-y-3">
                  <div className="flex items-center gap-3 flex-wrap text-sm">
                    <span>订单号：<b className="text-slate-900 dark:text-white">{purchaseResult.order_sn || '-'}</b></span>
                    <Tag color="green" >
                      {purchaseResult.status_text || '已完成'}
                    </Tag>
                  </div>
                  <div>
                    <div className="flex items-center justify-between mb-1">
                      <span className="text-sm text-slate-500 dark:text-slate-400">卡密：</span>
                      <Button type="ghost" onClick={handleCopyCards} className="inline-flex items-center gap-1 text-blue-600 dark:text-blue-400 text-sm hover:underline">
                        <Copy className="w-4 h-4" />
                        复制
                      </Button>
                    </div>
                    <Input.TextArea
                      value={purchaseResult.cards || ''}
                      readOnly
                      className="min-h-[120px] resize-y font-mono text-sm break-all"
                    />
                  </div>
                </div>
              )}
            <div className="px-6 py-4 border-t border-slate-200 dark:border-slate-700 flex justify-end gap-3">
              {purchaseResult ? (
                <Button type="primary" onClick={() => setPurchaseVisible(false)}>完成</Button>
              ) : (
                <>
                  <Button type="default" onClick={() => setPurchaseVisible(false)}>取消</Button>
                  <Button type="primary" onClick={handleDoPurchase} disabled={purchaseLoading}>
                    {purchaseLoading ? <ButtonLoading /> : null}
                    确认提货
                  </Button>
                </>
              )}
            </div>
            </Form>
          </div>
        </div>
      )}
    </div>
  )
}

export default CardPickup
