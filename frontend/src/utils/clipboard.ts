/**
 * 剪贴板工具
 *
 * 功能：
 * 1. 文本复制优先使用 navigator.clipboard（仅 HTTPS / localhost / file:// 等 secure context 可用），
 *    自动 fallback 到 document.execCommand('copy') + 临时 textarea
 *    （兼容云服务器 HTTP 部署、旧浏览器、iframe 内嵌等场景）
 * 2. 图片复制只能走 navigator.clipboard.write：HTTP 非安全上下文中浏览器不提供 Clipboard API，
 *    execCommand 选中 <img> 在 Chrome/Edge 只会写入 HTML（blob URL），不会写入位图，
 *    粘贴和系统剪贴板历史都会拿不到图片，因此不再做假成功的 fallback，由调用方提示用户右键复制图片
 * 3. 任一阶段失败时返回失败结果，由调用方决定提示文案
 *
 * 用法：
 *   const ok = await copyToClipboard(text)
 *   addToast({ type: ok ? 'success' : 'error', message: ok ? '已复制' : '复制失败' })
 *
 *   const result = await copyImageToClipboard(blob)
 *   if (result === 'copied') addToast({ type: 'success', message: '图片已复制' })
 */

/** base64 图片数据转 Blob（后端返回的 image_base64 直接传入） */
export function base64ToBlob(base64: string, mimeType = 'image/png'): Blob {
  const byteStr = atob(base64)
  const bytes = new Uint8Array(byteStr.length)
  for (let i = 0; i < byteStr.length; i++) bytes[i] = byteStr.charCodeAt(i)
  return new Blob([bytes], { type: mimeType })
}

/** 图片复制结果：copied=已写入剪贴板 / unsupported=当前环境不支持（HTTP 非安全上下文等）/ failed=写入失败 */
export type CopyImageResult = 'copied' | 'unsupported' | 'failed'

/**
 * 复制图片到剪贴板
 * @param blob 图片 Blob（如 base64ToBlob 的结果）
 * @returns copied=复制成功；unsupported=当前环境不支持，调用方应提示右键复制或下载；failed=复制失败
 */
export async function copyImageToClipboard(blob: Blob): Promise<CopyImageResult> {
  // 图片只能走原生 Clipboard API（异步），仅 secure context（HTTPS / localhost）可用
  if (typeof navigator === 'undefined' || !navigator.clipboard || !window.isSecureContext || typeof ClipboardItem === 'undefined') {
    return 'unsupported'
  }
  try {
    await navigator.clipboard.write([new ClipboardItem({ [blob.type || 'image/png']: blob })])
    return 'copied'
  } catch {
    return 'failed'
  }
}

/**
 * 复制文本到剪贴板
 * @param text 需要复制的文本
 * @returns true=复制成功，false=复制失败（应提示用户手动复制）
 */
export async function copyToClipboard(text: string): Promise<boolean> {
  if (text === undefined || text === null) {
    return false
  }

  const value = String(text)

  // 优先走原生 Clipboard API（异步），仅 secure context 可用
  if (typeof navigator !== 'undefined' && navigator.clipboard && window.isSecureContext) {
    try {
      await navigator.clipboard.writeText(value)
      return true
    } catch {
      // 落到 execCommand fallback
    }
  }

  // 兼容方案：临时 textarea + execCommand('copy')
  // 适用于 HTTP 环境（非 secure context）以及 navigator.clipboard 被禁用的情况
  try {
    const textArea = document.createElement('textarea')
    textArea.value = value
    textArea.setAttribute('readonly', 'readonly')
    // 移到屏幕外避免视觉抖动
    textArea.style.position = 'fixed'
    textArea.style.left = '-9999px'
    textArea.style.top = '0'
    textArea.style.opacity = '0'
    document.body.appendChild(textArea)

    textArea.focus()
    textArea.select()
    // iOS Safari 上 select() 不一定生效，需要再调用 setSelectionRange
    textArea.setSelectionRange(0, value.length)

    const ok = document.execCommand('copy')
    document.body.removeChild(textArea)
    return ok
  } catch {
    return false
  }
}
