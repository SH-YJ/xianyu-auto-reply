/**
 * 图片预览弹窗组件（支持多图切换）
 *
 * 功能：
 * 1. 黑底浮层放大预览（z-70，高于普通弹窗与订单详情弹窗，避免被遮挡）
 * 2. 多图时支持 左右箭头 / 键盘 ←→ 切换，Esc 关闭；底部显示「当前/总数」
 * 3. 单图不显示切换控件，与旧版单图预览行为一致
 *
 * 说明：父组件按条件挂载本组件，images 为空数组时不渲染。
 */
import { useCallback, useEffect, useState } from 'react'
import { ChevronLeft, ChevronRight, X } from 'lucide-react'

interface Props {
  images: string[]
  /** 打开时定位到的图片下标，默认 0 */
  initialIndex?: number
  onClose: () => void
}

export function ImagePreviewModal({ images, initialIndex = 0, onClose }: Props) {
  const [index, setIndex] = useState(() => clampIndex(initialIndex, images.length))

  // 重新打开（images/initialIndex 变化）时重置定位，浏览中仅 images 引用变化也归位
  useEffect(() => {
    setIndex(clampIndex(initialIndex, images.length))
  }, [images, initialIndex])

  const prev = useCallback(() => setIndex((i) => Math.max(0, i - 1)), [])
  const next = useCallback(
    () => setIndex((i) => Math.min(images.length - 1, i + 1)),
    [images.length],
  )

  // 键盘：←→ 切换，Esc 关闭
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
      else if (e.key === 'ArrowLeft') prev()
      else if (e.key === 'ArrowRight') next()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose, prev, next])

  if (images.length === 0) return null
  const multi = images.length > 1

  return (
    <div
      className="fixed inset-0 z-[70] flex items-center justify-center bg-black/80"
      onClick={onClose}
    >
      {/* 关闭按钮 */}
      <button
        className="absolute top-4 right-4 z-10 text-white hover:text-gray-300 transition-colors"
        onClick={onClose}
      >
        <X className="w-8 h-8" />
      </button>

      {multi && (
        <>
          {/* 左右切换按钮（首尾禁用） */}
          <button
            className="absolute left-3 top-1/2 -translate-y-1/2 z-10 rounded-full bg-black/40 p-2 text-white hover:bg-black/60 transition-colors disabled:opacity-30 disabled:hover:bg-black/40"
            onClick={(e) => {
              e.stopPropagation()
              prev()
            }}
            disabled={index === 0}
            aria-label="上一张"
          >
            <ChevronLeft className="w-7 h-7" />
          </button>
          <button
            className="absolute right-3 top-1/2 -translate-y-1/2 z-10 rounded-full bg-black/40 p-2 text-white hover:bg-black/60 transition-colors disabled:opacity-30 disabled:hover:bg-black/40"
            onClick={(e) => {
              e.stopPropagation()
              next()
            }}
            disabled={index === images.length - 1}
            aria-label="下一张"
          >
            <ChevronRight className="w-7 h-7" />
          </button>
        </>
      )}

      <img
        src={images[index]}
        className="max-w-[90vw] max-h-[90vh] object-contain rounded-lg"
        alt="预览"
        onClick={(e) => e.stopPropagation()}
      />

      {multi && (
        <div className="absolute bottom-5 left-1/2 -translate-x-1/2 rounded-full bg-black/50 px-3 py-1 text-sm text-white">
          {index + 1} / {images.length}
        </div>
      )}
    </div>
  )
}

function clampIndex(index: number, length: number): number {
  if (length <= 0) return 0
  return Math.min(Math.max(index, 0), length - 1)
}
