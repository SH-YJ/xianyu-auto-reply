/**
 * 人脸验证截图弹窗组件
 *
 * 功能：
 * 1. 展示账号的人脸验证二维码截图（扫码登录/协议登录触发人脸验证时自动保存）
 * 2. 支持删除验证截图（带删除确认弹窗）
 */
import { useEffect, useState } from 'react'
import { Loading } from '@/components/common/feedback/Loading'
import { Button } from '@/components/common/form/Button'
import { Modal } from '@/components/common/feedback/Modal'
import { ScanFace, Trash2 } from 'lucide-react'
import { getFaceVerificationScreenshot, deleteFaceVerificationScreenshot, type FaceVerificationScreenshot } from '@/api/accounts/accounts'
import { ConfirmModal } from '@/components/common/feedback/ConfirmModal'
import { useAuthStore } from '@/store/authStore'
import { useUIStore } from '@/store/uiStore'

interface Props {
  accountId: string
  accountDisplayId: string
  onClose: () => void
}

export function FaceVerificationModal({ accountId, accountDisplayId, onClose }: Props) {
  const addToast = useUIStore((s) => s.addToast)
  const token = useAuthStore((s) => s.token)
  const [faceVerificationScreenshot, setFaceVerificationScreenshot] = useState<FaceVerificationScreenshot | null>(null)
  const [faceVerificationLoading, setFaceVerificationLoading] = useState(true)
  const [deleteFaceConfirm, setDeleteFaceConfirm] = useState(false)
  const [deleting, setDeleting] = useState(false)

  useEffect(() => {
    const loadScreenshot = async () => {
      setFaceVerificationLoading(true)
      try {
        const result = await getFaceVerificationScreenshot(accountId)
        if (result.success && result.screenshot) {
          setFaceVerificationScreenshot(result.screenshot)
        } else {
          addToast({ type: 'warning', message: result.message || '未找到验证截图' })
        }
      } catch {
        addToast({ type: 'error', message: '获取验证截图失败' })
      } finally {
        setFaceVerificationLoading(false)
      }
    }
    loadScreenshot()
  }, [accountId])

  const handleDeleteFaceVerification = async () => {
    setDeleting(true)
    try {
      const result = await deleteFaceVerificationScreenshot(accountId)
      if (result.success) {
        addToast({ type: 'success', message: '验证截图已删除' })
        setDeleteFaceConfirm(false)
        setFaceVerificationScreenshot(null)
      } else {
        addToast({ type: 'error', message: result.message || '删除失败' })
      }
    } catch {
      addToast({ type: 'error', message: '删除失败' })
    } finally {
      setDeleting(false)
    }
  }

  return (
    <>
      <Modal
      open
      title={<>人脸验证</>}
      onCancel={onClose}
      className="max-w-lg"
      footer={
        <>
          <Button type="default" onClick={onClose}>
            关闭
          </Button>
        </>
      }
    >
      <div className="bg-blue-50 dark:bg-blue-900/20 rounded-lg p-3 text-sm text-blue-700 dark:text-blue-300 mb-4">
        <p>账号: <span className="font-medium">{accountDisplayId}</span></p>
      </div>

      {faceVerificationLoading ? (
        <div className="flex items-center justify-center py-12">
          <Loading size="md" text="加载中..." />
        </div>
      ) : faceVerificationScreenshot ? (
        <div className="space-y-4">
          <div className="flex justify-center">
            <img
              src={`${faceVerificationScreenshot.path}?token=${encodeURIComponent(token || '')}&t=${Date.now()}`}
              alt="人脸验证二维码"
              className="max-w-full rounded-lg border-2 border-slate-200 dark:border-slate-700"
              style={{ maxHeight: '400px' }}
            />
          </div>
          <div className="text-center">
            <p className="text-sm text-slate-600 dark:text-slate-300">
              请使用手机闲鱼APP扫描上方二维码完成验证
            </p>
            <p className="text-xs text-slate-400 mt-1">
              创建时间: {faceVerificationScreenshot.created_time_str}
            </p>
          </div>
          <div className="flex justify-center">
            <Button type="default" className="text-red-600 hover:bg-red-50 dark:hover:bg-red-900/30"
              onClick={() => setDeleteFaceConfirm(true)}
            >
              <Trash2 className="w-4 h-4" />
              删除截图
            </Button>
          </div>
        </div>
      ) : (
        <div className="flex flex-col items-center justify-center py-12">
          <ScanFace className="w-12 h-12 text-slate-300 dark:text-slate-600" />
          <p className="mt-3 text-sm text-slate-500">暂无验证截图</p>
          <p className="text-xs text-slate-400 mt-1">当需要人脸验证时，截图会自动保存在这里</p>
        </div>
      )}
    </Modal>

    <ConfirmModal
      isOpen={deleteFaceConfirm}
      title="删除验证截图"
      message="删除后该账号的人脸验证截图将不再展示，需要重新验证时会重新生成，确定删除吗？"
      confirmText="删除"
      cancelText="取消"
      type="danger"
      loading={deleting}
      onConfirm={handleDeleteFaceVerification}
      onCancel={() => setDeleteFaceConfirm(false)}
    />
  </>
  )
}
