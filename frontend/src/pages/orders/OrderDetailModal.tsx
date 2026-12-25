/**
 * 订单详情弹窗组件
 *
 * 功能：
 * 1. 打开时根据订单号从后端加载订单详情（含 loading 态，加载失败 toast 提示并自动关闭）
 * 2. 展示收货人信息、基本信息、发货内容、发货凭证、发货失败原因、消息发送状态、商品信息与时间信息
 * 3. 点击发货凭证缩略图可放大预览（凭证预览层叠加在详情弹窗之上）
 */
import { useState, useEffect } from 'react'
import { Tag } from '@/components/common/display/Tag'
import { Loading } from '@/components/common/feedback/Loading'
import { Button } from '@/components/common/form/Button'
import { Modal } from '@/components/common/feedback/Modal'
import { getOrderDetail, type OrderDetail } from '@/api/orders/orders'
import { useUIStore } from '@/store/uiStore'
import { ImagePreviewModal } from '@/components/common/feedback/ImagePreviewModal'
import { ORDER_STATUS_BADGE_META } from '@/constants/enums'
import type { Account } from '@/types'

/** 订单状态映射（列表页表格与详情弹窗共用；统一维护在 constants/enums） */
export const statusMap = ORDER_STATUS_BADGE_META

interface Props {
  orderNo: string
  accounts: Account[]
  onClose: () => void
}

export function OrderDetailModal({ orderNo, accounts, onClose }: Props) {
  const addToast = useUIStore((s) => s.addToast)
  const [orderDetail, setOrderDetail] = useState<OrderDetail | null>(null)
  const [loadingDetail, setLoadingDetail] = useState(false)
  // 发货凭证图片预览（点击凭证缩略图看大图，多张凭证可左右切换）
  const [proofPreviewIdx, setProofPreviewIdx] = useState<number | null>(null)

  useEffect(() => {
    loadDetail()
  }, [orderNo])

  const loadDetail = async () => {
    setLoadingDetail(true)
    setProofPreviewIdx(null)

    try {
      const result = await getOrderDetail(orderNo)
      if (result.success) {
        setOrderDetail(result.data)
      } else {
        addToast({ type: 'error', message: '获取订单详情失败' })
        onClose()
      }
    } catch {
      addToast({ type: 'error', message: '获取订单详情失败' })
      onClose()
    } finally {
      setLoadingDetail(false)
    }
  }

  // 凭证图 URL 列表（多图预览用）
  const proofImages = orderDetail?.delivery_proof_images?.map((p) => p.image_url) ?? []

  return (
    <>
            <Modal
        open
        title={<>订单详情</>}
        onCancel={onClose}
        className="max-w-2xl"
        footer={
          <>
            <Button type="default" onClick={onClose}>
              关闭
            </Button>
          </>
        }
      >
        {loadingDetail ? (
          <div className="flex items-center justify-center py-8">
            <Loading size="md" />
            <span className="ml-2 text-gray-500">加载中...</span>
          </div>
        ) : orderDetail ? (
          <div className="space-y-4">
            {/* 收货人信息 */}
            <div>
              <h3 className="text-sm font-medium text-gray-700 dark:text-gray-300 mb-2">收货人信息</h3>
              <div className="grid grid-cols-1 gap-2 text-sm">
                <div className="flex justify-between py-1 border-b border-gray-100 dark:border-gray-700">
                  <span className="text-gray-500">收货人姓名</span>
                  <span>{orderDetail.receiver_name || '未知'}</span>
                </div>
                <div className="flex justify-between py-1 border-b border-gray-100 dark:border-gray-700">
                  <span className="text-gray-500">手机号</span>
                  <span>{orderDetail.receiver_phone || '未知'}</span>
                </div>
                <div className="flex justify-between py-1 border-b border-gray-100 dark:border-gray-700">
                  <span className="text-gray-500">收货地址</span>
                  <span className="text-right max-w-xs">{orderDetail.receiver_address || '未知'}</span>
                </div>
              </div>
            </div>

            {/* 基本信息 */}
            <div>
              <h3 className="text-sm font-medium text-gray-700 dark:text-gray-300 mb-2">基本信息</h3>
              <div className="grid grid-cols-2 gap-2 text-sm">
                <div className="flex justify-between py-1 border-b border-gray-100 dark:border-gray-700">
                  <span className="text-gray-500">订单ID</span>
                  <span className="font-mono">{orderDetail.order_id}</span>
                </div>
                <div className="flex justify-between py-1 border-b border-gray-100 dark:border-gray-700">
                  <span className="text-gray-500">商品ID</span>
                  <span>{orderDetail.item_id || '未知'}</span>
                </div>
                <div className="flex justify-between py-1 border-b border-gray-100 dark:border-gray-700">
                  <span className="text-gray-500">买家ID</span>
                  <span>{orderDetail.buyer_id || '未知'}</span>
                </div>
                <div className="flex justify-between py-1 border-b border-gray-100 dark:border-gray-700">
                  <span className="text-gray-500">买家昵称</span>
                  <span>{orderDetail.buyer_fish_nick || '-'}</span>
                </div>
                <div className="flex justify-between py-1 border-b border-gray-100 dark:border-gray-700">
                  <span className="text-gray-500">会话ID</span>
                  <span>{orderDetail.chat_id || '未知'}</span>
                </div>
                <div className="flex justify-between py-1 border-b border-gray-100 dark:border-gray-700">
                  <span className="text-gray-500">账号ID</span>
                  <span className="text-blue-600">
                    {(() => {
                      const account = accounts.find(acc => acc.id === orderDetail.cookie_id)
                      return account?.note ? `${orderDetail.cookie_id} (${account.note})` : (orderDetail.cookie_id || '未知')
                    })()}
                  </span>
                </div>
                <div className="flex justify-between py-1 border-b border-gray-100 dark:border-gray-700">
                  <span className="text-gray-500">订单状态</span>
                  <Tag color={statusMap[orderDetail.status]?.className || 'badge-gray'}>
                    {statusMap[orderDetail.status]?.label || '未知'}
                  </Tag>
                </div>
                <div className="flex justify-between py-1 border-b border-gray-100 dark:border-gray-700">
                  <span className="text-gray-500">是否小刀</span>
                  {orderDetail.is_bargain ? (
                    <Tag color="amber" >是</Tag>
                  ) : (
                    <Tag color="slate" >否</Tag>
                  )}
                </div>
                <div className="flex justify-between py-1 border-b border-gray-100 dark:border-gray-700">
                  <span className="text-gray-500">已求小红花</span>
                  {orderDetail.is_red_flower ? (
                    <Tag color="green" >是</Tag>
                  ) : (
                    <Tag color="slate" >否</Tag>
                  )}
                </div>
                <div className="flex justify-between py-1 border-b border-gray-100 dark:border-gray-700">
                  <span className="text-gray-500">发货方式</span>
                  {orderDetail.delivery_method ? (
                    <Tag color={
                      orderDetail.delivery_method === 'manual' ? 'badge-info' :
                      orderDetail.delivery_method === 'auto' ? 'badge-success' :
                      orderDetail.delivery_method === 'scheduled' ? 'badge-warning' :
                      'badge-gray'
                    }>
                      {orderDetail.delivery_method === 'manual' ? '手动发货' :
                       orderDetail.delivery_method === 'auto' ? '自动发货' :
                       orderDetail.delivery_method === 'scheduled' ? '定时发货' :
                       orderDetail.delivery_method}
                    </Tag>
                  ) : (
                    <span className="text-gray-400">未发货</span>
                  )}
                </div>
                <div className="flex justify-between py-1 border-b border-gray-100 dark:border-gray-700">
                  <span className="text-gray-500">订单类型</span>
                  {orderDetail.is_agent_order ? (
                    <Tag color="blue" >代销订单</Tag>
                  ) : (
                    <Tag color="slate" >自营订单</Tag>
                  )}
                </div>
              </div>
            </div>

            {/* 发货内容 */}
            {orderDetail.delivery_content && (
              <div>
                <h3 className="text-sm font-medium text-gray-700 dark:text-gray-300 mb-2">发货内容</h3>
                <div className="bg-gray-50 dark:bg-gray-800 rounded-lg p-3 text-sm">
                  <pre className="whitespace-pre-wrap break-words text-gray-700 dark:text-gray-300">
                    {orderDetail.delivery_content}
                  </pre>
                </div>
              </div>
            )}

            {/* 发货凭证：券码发货时发出的票夹图（含券码与二维码） */}
            {orderDetail.delivery_proof_images && orderDetail.delivery_proof_images.length > 0 && (
              <div>
                <h3 className="text-sm font-medium text-gray-700 dark:text-gray-300 mb-2">发货凭证</h3>
                <div className="bg-gray-50 dark:bg-gray-800 rounded-lg p-3 text-sm">
                  <div className="flex flex-wrap gap-3">
                    {orderDetail.delivery_proof_images.map((proof, proofIdx) => (
                      <div key={proof.code_id} className="flex flex-col items-center">
                        <img
                          src={proof.image_url}
                          alt={`券码凭证 ${proof.code}`}
                          loading="lazy"
                          onClick={() => setProofPreviewIdx(proofIdx)}
                          className="w-32 h-32 object-cover rounded-lg border border-gray-200 dark:border-gray-600 cursor-pointer hover:opacity-80 transition-opacity"
                        />
                        <span
                          className="mt-1 max-w-32 truncate text-xs text-gray-500 dark:text-gray-400"
                          title={proof.code}
                        >
                          {proof.code}
                        </span>
                      </div>
                    ))}
                  </div>
                </div>
              </div>
            )}

            {/* 发货失败原因 */}
            {orderDetail.delivery_fail_reason && (
              <div>
                <h3 className="text-sm font-medium text-red-600 dark:text-red-400 mb-2">发货失败原因</h3>
                <div className="bg-red-50 dark:bg-red-900/20 border border-red-200 dark:border-red-800 rounded-lg p-3 text-sm">
                  <pre className="whitespace-pre-wrap break-words text-red-700 dark:text-red-300">
                    {orderDetail.delivery_fail_reason}
                  </pre>
                </div>
              </div>
            )}

            {/* 关联消息日志：发送状态 */}
            {orderDetail.delivery_send_status && (
              <div>
                <h3 className="text-sm font-medium text-gray-700 dark:text-gray-300 mb-2">消息发送状态</h3>
                <div className="bg-gray-50 dark:bg-gray-800 rounded-lg p-3 text-sm space-y-2">
                  <div className="flex items-center gap-2">
                    <span className="text-gray-500">发送状态</span>
                    <Tag color={
                      orderDetail.delivery_send_status === 'success' ? 'badge-success' :
                      orderDetail.delivery_send_status === 'failed' ? 'badge-danger' :
                      orderDetail.delivery_send_status === 'timeout' ? 'badge-warning' :
                      'badge-gray'
                    }>
                      {orderDetail.delivery_send_status === 'success' ? '发送成功' :
                       orderDetail.delivery_send_status === 'failed' ? '发送失败' :
                       orderDetail.delivery_send_status === 'timeout' ? '超时' :
                       '待确认'}
                    </Tag>
                  </div>
                  {orderDetail.delivery_send_fail_reason ? (
                    <pre className="whitespace-pre-wrap break-words text-red-700 dark:text-red-300">
                      {orderDetail.delivery_send_fail_reason}
                    </pre>
                  ) : null}
                </div>
              </div>
            )}

            {/* 商品信息 */}
            <div>
              <h3 className="text-sm font-medium text-gray-700 dark:text-gray-300 mb-2">商品信息</h3>
              <div className="grid grid-cols-2 gap-2 text-sm">
                <div className="flex justify-between py-1 border-b border-gray-100 dark:border-gray-700">
                  <span className="text-gray-500">规格名称</span>
                  <span>{orderDetail.spec_name || '无'}</span>
                </div>
                <div className="flex justify-between py-1 border-b border-gray-100 dark:border-gray-700">
                  <span className="text-gray-500">规格值</span>
                  <span>{orderDetail.spec_value || '无'}</span>
                </div>
                <div className="flex justify-between py-1 border-b border-gray-100 dark:border-gray-700">
                  <span className="text-gray-500">数量</span>
                  <span>{orderDetail.quantity || 1}</span>
                </div>
                <div className="flex justify-between py-1 border-b border-gray-100 dark:border-gray-700">
                  <span className="text-gray-500">金额</span>
                  <span className="text-amber-600 font-medium">¥{orderDetail.amount || '0.00'}</span>
                </div>
              </div>
            </div>

            {/* 时间信息 */}
            <div>
              <h3 className="text-sm font-medium text-gray-700 dark:text-gray-300 mb-2">时间信息</h3>
              <div className="grid grid-cols-2 gap-2 text-sm">
                <div className="flex justify-between py-1 border-b border-gray-100 dark:border-gray-700">
                  <span className="text-gray-500">订单时间</span>
                  <span>{orderDetail.placed_at ? new Date(orderDetail.placed_at).toLocaleString('zh-CN') : '未知'}</span>
                </div>
                <div className="flex justify-between py-1 border-b border-gray-100 dark:border-gray-700">
                  <span className="text-gray-500">创建时间</span>
                  <span>{orderDetail.created_at ? new Date(orderDetail.created_at).toLocaleString('zh-CN') : '未知'}</span>
                </div>
                <div className="flex justify-between py-1 border-b border-gray-100 dark:border-gray-700">
                  <span className="text-gray-500">更新时间</span>
                  <span>{orderDetail.updated_at ? new Date(orderDetail.updated_at).toLocaleString('zh-CN') : '未知'}</span>
                </div>
              </div>
            </div>
          </div>
        ) : (
          <div className="text-center py-8 text-gray-500">暂无数据</div>
        )}
      </Modal>

      {/* 发货凭证图片预览：黑底浮层（与聊天界面图片预览一致），叠加在订单详情弹窗之上，多张凭证可左右切换 */}
      {proofPreviewIdx !== null && proofImages.length > 0 && (
        <ImagePreviewModal
          images={proofImages}
          initialIndex={proofPreviewIdx}
          onClose={() => setProofPreviewIdx(null)}
        />
      )}
    </>
  )
}
