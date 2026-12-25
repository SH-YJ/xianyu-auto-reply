/**
 * 公共弹窗组件（API 参照 Ant Design Modal）
 *
 * 设计：
 * 1. 页面只声明 `open` / `title` / `footer` 与内容，不再手写
 *    `<div className="modal-overlay">…<div className="modal-content">…` 这几层重复结构；
 * 2. `footer` 不传时按 `onOk` 自动渲染「取消 / 确定」，传 `null` 隐藏底部，传节点则完全自定义；
 * 3. `width` 支持像素数字或 Tailwind max-w 类名，`bodyClassName` / `className` 用于少量个性化；
 * 4. 默认 `centered`（上下居中）、`maskClosable=false`（与项目既有约定一致，避免误点遮罩丢输入）、
 *    `keyboard`（Esc 关闭）、关闭即卸载（等价 Ant 的 `destroyOnClose`）；
 * 5. 通过 portal 挂到 body，避免被页面 overflow / transform 容器裁剪或压住层级。
 */
import { useEffect } from 'react'
import { Button } from '@/components/common/form/Button'
import { createPortal } from 'react-dom'
import type { CSSProperties, ReactNode } from 'react'
import { Loader2, X } from 'lucide-react'
import { cn } from '@/utils/cn'

export interface ModalProps {
  /** 是否显示 */
  open: boolean
  /** 标题；不传且 closable=false 时不渲染头部 */
  title?: ReactNode
  /** 弹窗内容（渲染在 modal-body 内） */
  children?: ReactNode
  /** 底部：不传=默认取消/确定；null=不显示；节点=完全自定义 */
  footer?: ReactNode | null
  /** 关闭（右上角 X / 取消按钮 / Esc / 点击遮罩） */
  onCancel?: () => void
  /** 确定按钮回调（未传 footer 时生效） */
  onOk?: () => void
  okText?: string
  cancelText?: string
  /** 确定按钮 loading */
  confirmLoading?: boolean
  /** 宽度：数字按 px，字符串原样作为 maxWidth（也可传 Tailwind 类名到 className） */
  width?: number | string
  /** 是否显示右上角关闭按钮 */
  closable?: boolean
  /** 点击遮罩是否关闭 */
  maskClosable?: boolean
  /** Esc 是否关闭 */
  keyboard?: boolean
  /** 上下居中；false 时靠上显示（top 10vh） */
  centered?: boolean
  /** 内容区去掉默认内边距（表格/列表类弹窗） */
  noBodyPadding?: boolean
  /** 追加到 modal-content 的类名 */
  className?: string
  /** 追加到 modal-content 的内联样式（固定宽高场景） */
  style?: CSSProperties
  /** 追加到 modal-body 的类名 */
  bodyClassName?: string
  /** 追加到 modal-footer 的类名 */
  footerClassName?: string
  /** 遮罩层级（默认沿用 modal-overlay 的 z-50） */
  zIndex?: number
  /** 关闭后是否保留内容（默认关闭即卸载） */
  destroyOnClose?: boolean
  /** 点击内容区阻止冒泡（默认开启） */
  stopPropagation?: boolean
}

export function Modal({
  open,
  title,
  children,
  footer,
  onCancel,
  onOk,
  okText = '确定',
  cancelText = '取消',
  confirmLoading = false,
  width,
  closable = true,
  maskClosable = false,
  keyboard = true,
  centered = true,
  noBodyPadding = false,
  className,
  style: modalStyle,
  bodyClassName,
  footerClassName,
  zIndex,
  destroyOnClose = true,
  stopPropagation = true,
}: ModalProps) {
  useEffect(() => {
    if (!open || !keyboard) return
    const handler = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onCancel?.()
    }
    window.addEventListener('keydown', handler)
    return () => window.removeEventListener('keydown', handler)
  }, [open, keyboard, onCancel])

  if (!open && destroyOnClose) return null

  const showHeader = title !== undefined || closable
  const style: CSSProperties | undefined = {
    ...(typeof width === 'number' ? { maxWidth: width } : width ? { maxWidth: width } : undefined),
    ...modalStyle,
  }

  return createPortal(
    <div
      className={cn(
        'modal-overlay',
        !centered && 'items-start pt-[10vh]',
        !open && 'hidden',
      )}
      style={zIndex ? { zIndex } : undefined}
      onClick={maskClosable ? onCancel : undefined}
    >
      <div
        className={cn('modal-content', className)}
        style={style}
        onClick={stopPropagation ? (event) => event.stopPropagation() : undefined}
      >
        {showHeader && (
          <div className="modal-header">
            <div className="modal-title">{title}</div>
            {closable && (
              <button type="button" onClick={onCancel} className="modal-close" aria-label="关闭">
                <X className="w-4 h-4" />
              </button>
            )}
          </div>
        )}

        <div className={cn('modal-body', noBodyPadding && 'p-0', bodyClassName)}>{children}</div>

        {footer !== null && (
          <div className={cn('modal-footer', footerClassName)}>
            {footer ?? (
              <>
                <Button type="default"
                  onClick={onCancel}
                  disabled={confirmLoading}
                >
                  {cancelText}
                </Button>
                <Button type="primary"
                  onClick={onOk}
                  disabled={confirmLoading}
                >
                  {confirmLoading && <Loader2 className="w-4 h-4 animate-spin" />}
                  {okText}
                </Button>
              </>
            )}
          </div>
        )}
      </div>
    </div>,
    document.body,
  )
}