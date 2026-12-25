/**
 * 团购券码图片预览弹窗（单张券码）
 *
 * 从券码明细行打开：按该券码绑定的账号+商品+规格渲染买家实际收到的票夹图，
 * 支持下载 / 复制图片。待使用的券码在下载或复制成功后标记为「已导出」，
 * 不再参与自动发货和手动发码；其他状态的券码只预览，不改状态。
 */
import { useEffect, useState } from 'react'
import { Button } from '@/components/common/form/Button'
import { Modal } from '@/components/common/feedback/Modal'
import { PlatformTag } from '@/components/common/business/PlatformTag'
import { Copy, Download, Image as ImageIcon, Loader2 } from 'lucide-react'
import { GROUP_BUY_CODE_STATUS_META } from '@/constants/enums'
import {
  exportGroupBuyCode,
  previewGroupBuyCodeImage,
  type GroupBuyCode,
  type GroupBuyCodePreviewResult,
} from '@/api/cards/groupBuyCodes'
import { useUIStore } from '@/store/uiStore'
import { base64ToBlob, copyImageToClipboard } from '@/utils/clipboard'
import FieldHint from '@/components/common/form/FieldHint'

interface GroupBuyCodePreviewModalProps {
  /** 要预览的券码（明细行） */
  code: GroupBuyCode
  onClose: () => void
  /** 券码被标记为已导出后回调（刷新明细与汇总） */
  onExported: () => void
}

/** 下载文件名中的非法字符替换为下划线 */
function sanitizeFileName(text: string): string {
  return text.replace(/[\\/:*?"<>|]/g, '_')
}

export function GroupBuyCodePreviewModal({ code, onClose, onExported }: GroupBuyCodePreviewModalProps) {
  const addToast = useUIStore((s) => s.addToast)
  const [preview, setPreview] = useState<GroupBuyCodePreviewResult | null>(null)
  const [loading, setLoading] = useState(true)
  const [exporting, setExporting] = useState(false)
  // 待使用券码下载/复制成功后转为已导出；弹窗内据此切换状态徽章与提示
  const [exported, setExported] = useState(code.status === 'exported')

  useEffect(() => {
    let cancelled = false
    previewGroupBuyCodeImage(code.id)
      .then((res) => {
        if (cancelled) return
        if (res.success && res.data) setPreview(res.data)
        else addToast({ type: 'error', message: res.message || '生成预览失败' })
      })
      .catch((e: any) => {
        if (!cancelled) addToast({ type: 'error', message: e?.message || '生成预览失败' })
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => { cancelled = true }
  }, [code.id]) // eslint-disable-line react-hooks/exhaustive-deps

  // 下载/复制成功后把待使用的券码标记为已导出；其他状态（含已导出）只提示操作结果
  const markExported = async (actionText: string) => {
    if (code.status !== 'available' || exported) {
      addToast({ type: 'success', message: `${actionText}图片` })
      return
    }
    setExporting(true)
    try {
      const res = await exportGroupBuyCode(code.id)
      if (res.success) {
        setExported(true)
        onExported()
      }
      addToast({ type: res.success ? 'success' : 'warning', message: `${actionText}图片，${res.message || '券码已标记为已导出'}` })
    } catch (e: any) {
      addToast({ type: 'warning', message: `${actionText}图片，但标记「已导出」失败，请刷新后重试` })
    } finally {
      setExporting(false)
    }
  }

  const handleDownload = () => {
    if (!preview || exporting) return
    try {
      const url = URL.createObjectURL(base64ToBlob(preview.image_base64))
      const a = document.createElement('a')
      a.href = url
      a.download = `团购券码-${sanitizeFileName(preview.code)}.png`
      a.click()
      URL.revokeObjectURL(url)
    } catch {
      addToast({ type: 'error', message: '下载失败，请重试' })
      return
    }
    void markExported('已下载')
  }

  const handleCopy = async () => {
    if (!preview || exporting) return
    const result = await copyImageToClipboard(base64ToBlob(preview.image_base64))
    if (result !== 'copied') {
      addToast({
        type: 'error',
        message: result === 'unsupported'
          ? '当前为 HTTP 访问，浏览器禁止网页直接写入图片剪贴板；请右键点击图片选择「复制图片」，或使用下载图片'
          : '复制失败，请右键点击图片选择「复制图片」，或使用下载图片',
      })
      return
    }
    await markExported('已复制')
  }

  const statusMeta = GROUP_BUY_CODE_STATUS_META[exported ? 'exported' : code.status] || GROUP_BUY_CODE_STATUS_META.available
  const specText = code.spec_name || code.spec_value ? `${code.spec_name}:${code.spec_value}` : ''

  return (
    <Modal
      open
      title={<>预览券码图片</>}
      onCancel={onClose}
      className="max-w-2xl"
      bodyClassName="space-y-4"
      footer={
        <>
          <Button type="default" onClick={onClose} disabled={exporting}>
            取消
          </Button>
          <Button type="default" onClick={handleDownload} disabled={!preview || exporting}>
            <Download className="w-4 h-4" />
            下载图片
          </Button>
          <Button type="default" onClick={handleCopy} disabled={!preview || exporting} loading={exporting}>
            <Copy className="w-4 h-4" />
            复制图片
          </Button>
        </>
      }
    >
      <div className="flex items-start justify-between gap-3 rounded-lg bg-gray-50 dark:bg-gray-700/50 px-3 py-2">
        <div className="min-w-0">
          <div className="text-sm break-all flex items-center gap-2 flex-wrap">
            {code.platform && <PlatformTag platform={code.platform} />}
            <span className="font-mono">{code.code}</span>
          </div>
          <div className="text-xs text-gray-400 mt-0.5 break-all">
            {code.item_title || '未命名商品'} · {code.item_id}{specText ? ` · ${specText}` : ''}
          </div>
          {code.qr_content && code.qr_content !== code.code && (
            <div className="text-xs text-gray-400 mt-0.5 break-all font-mono" title={code.qr_content}>
              二维码内容：{code.qr_content}
            </div>
          )}
        </div>
        <span className={`${statusMeta.className} whitespace-nowrap`}>{statusMeta.label}</span>
      </div>

      {loading ? (
        <div className="flex items-center justify-center rounded-lg border border-dashed border-gray-300 dark:border-gray-600 py-12">
          <Loader2 className="w-6 h-6 animate-spin text-blue-500" />
        </div>
      ) : preview ? (
        <>
          <div className="rounded-lg border border-gray-200 dark:border-gray-700 bg-gray-50 dark:bg-slate-900 p-3">
            <img
              src={`data:image/png;base64,${preview.image_base64}`}
              alt={`券码 ${preview.code}`}
              className="mx-auto max-h-[420px] w-auto max-w-full rounded-md"
            />
          </div>
          <FieldHint>
            {code.status === 'exported' || (code.status === 'available' && exported)
              ? '该券码已导出，不再参与自动发货和手动发码'
              : code.status === 'available'
                ? '下载或复制图片后，券码将标记为「已导出」，不再参与自动发货和手动发码'
                : `${preview.width} × ${preview.height} · 与买家收到的发货图一致`}
          </FieldHint>
        </>
      ) : (
        <div className="flex flex-col items-center justify-center rounded-lg border border-dashed border-gray-300 dark:border-gray-600 py-12 text-gray-400">
          <ImageIcon className="w-8 h-8 mb-2" />
          <p className="text-sm">券码图片生成失败，请关闭后重试</p>
        </div>
      )}
    </Modal>
  )
}
