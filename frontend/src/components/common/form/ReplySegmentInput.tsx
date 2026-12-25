import { useEffect, useRef, useState } from 'react'
import { Button } from '@/components/common/form/Button'
import { Input } from '@/components/common/form/Input'
import { createPortal } from 'react-dom'
import { ClipboardPaste, Copy, Plus, X } from 'lucide-react'
import { useUIStore } from '@/store/uiStore'
import { copyToClipboard } from '@/utils/clipboard'

// 后端沿用 ###### 作为多段回复的分隔符，这里只在前端做拆分/拼接
const SEGMENT_SEPARATOR = '######'
// 拼接时让分隔符单独占一行，保证存库/复制出来的排版与用户粘贴的原文一致
const SEGMENT_JOINER = `\n${SEGMENT_SEPARATOR}\n`

const normalizeNewlines = (text: string) => text.replace(/\r\n?/g, '\n')

/** 按 ###### 拆分；段内换行原样保留，只去掉每段首尾空白 */
const splitSegments = (value: string): string[] =>
  normalizeNewlines(value)
    .split(SEGMENT_SEPARATOR)
    .map((item) => item.trim())

/** 分段用 ###### 单独一行拼接，段内换行原样保留 */
const joinSegments = (segments: string[]): string =>
  segments
    .map((item) => item.trim())
    .filter((item) => item.length > 0)
    .join(SEGMENT_JOINER)

interface ReplySegmentInputProps {
  /** 原始值：多段用 ###### 拼接的字符串，与后端存储格式保持一致 */
  value: string
  onChange: (value: string) => void
  disabled?: boolean
  placeholder?: string
  addLabel?: string
}

/**
 * 默认回复分段输入框
 *
 * 每个分段是一个多行输入框（内容少时高度自动收缩），可自由增删；
 * 段内换行原样保留，对外读写仍是 ###### 拼接的字符串，与后端存储/发送逻辑保持一致。
 */
export function ReplySegmentInput({
  value,
  onChange,
  disabled = false,
  placeholder,
  addLabel = '添加一条消息',
}: ReplySegmentInputProps) {
  const addToast = useUIStore((s) => s.addToast)
  const [segments, setSegments] = useState<string[]>(() => splitSegments(value))
  // 剪贴板不可用（无权限/非安全环境）时的手动粘贴弹窗
  const [pasteText, setPasteText] = useState('')
  const [pasteDialogOpen, setPasteDialogOpen] = useState(false)
  // 记录最近一次由本组件输出的值，避免外部回填时被打回旧值
  const lastEmittedRef = useRef(value)
  const textareaRefs = useRef<Array<HTMLTextAreaElement | null>>([])

  useEffect(() => {
    if (value === lastEmittedRef.current) return
    lastEmittedRef.current = value
    setSegments(splitSegments(value))
  }, [value])

  // 多行内容按实际高度撑开输入框（无滚动条，高度随内容增减）
  const resizeTextarea = (el: HTMLTextAreaElement | null) => {
    if (!el) return
    el.style.height = 'auto'
    // scrollHeight 不含边框，border-box 下需补上边框高度，否则刚好差 2px 会冒出滚动条
    const borderHeight = el.offsetHeight - el.clientHeight
    el.style.height = `${el.scrollHeight + borderHeight}px`
  }

  useEffect(() => {
    segments.forEach((_, index) => resizeTextarea(textareaRefs.current[index]))
  }, [segments])

  const commit = (next: string[]) => {
    setSegments(next)
    const joined = joinSegments(next)
    lastEmittedRef.current = joined
    onChange(joined)
  }

  const updateSegment = (index: number, text: string) => {
    const next = [...segments]
    next[index] = text
    commit(next)
  }

  const addSegment = (afterIndex?: number) => {
    const next = [...segments]
    const insertAt = afterIndex === undefined ? next.length : afterIndex + 1
    next.splice(insertAt, 0, '')
    commit(next)
    // 新增后聚焦新输入框，方便连续录入
    requestAnimationFrame(() => textareaRefs.current[insertAt]?.focus())
  }

  const removeSegment = (index: number) => {
    if (segments.length <= 1) {
      commit([''])
      return
    }
    commit(segments.filter((_, i) => i !== index))
  }

  // 解析粘贴内容：仅按 ###### 分段，换行符保留在原内容中，不做拆分
  const applyParsedText = (text: string): boolean => {
    const parsed = splitSegments(text).filter((item) => item.length > 0)
    if (parsed.length === 0) {
      return false
    }
    // 粘贴解析直接替换原内容，避免重复拼接
    commit(parsed)
    return true
  }

  // 复制现有内容：按 ###### 单独一行拼接，保留分段与段内换行，便于再次粘贴解析或分享
  const handleCopyContent = async () => {
    const text = joinSegments(segments)
    if (!text) {
      addToast({ type: 'warning', message: '当前没有可复制的内容' })
      return
    }
    const ok = await copyToClipboard(text)
    addToast({
      type: ok ? 'success' : 'error',
      message: ok ? '已复制回复内容' : '复制失败，请手动选择复制',
    })
  }

  // 一键读取系统剪贴板并解析；不可用时退化为手动粘贴弹窗
  const handlePasteFromClipboard = async () => {
    try {
      if (typeof navigator === 'undefined' || !navigator.clipboard?.readText) {
        throw new Error('clipboard unavailable')
      }
      const text = await navigator.clipboard.readText()
      if (!applyParsedText(text)) {
        addToast({ type: 'warning', message: '剪贴板没有可用内容' })
        return
      }
      addToast({ type: 'success', message: '已解析剪贴板内容' })
    } catch {
      setPasteText('')
      setPasteDialogOpen(true)
    }
  }

  const handleConfirmPaste = () => {
    if (!applyParsedText(pasteText)) {
      addToast({ type: 'warning', message: '请先粘贴需要解析的内容' })
      return
    }
    setPasteDialogOpen(false)
    setPasteText('')
    addToast({ type: 'success', message: '已解析粘贴内容' })
  }

  return (
    <div className="space-y-2">
      {segments.map((segment, index) => (
        <div key={index} className="flex items-start gap-2">
          <span className="w-12 shrink-0 pt-2 text-xs text-slate-400 dark:text-slate-500">
            第{index + 1}条
          </span>
          <Input.TextArea
            ref={(el) => {
              textareaRefs.current[index] = el
            }}
            rows={1}
            value={segment}
            onChange={(event) => {
              updateSegment(index, event.target.value)
              resizeTextarea(event.target)
            }}
            onKeyDown={(event) => {
              // 回车保留换行；Ctrl/Cmd + 回车快速新增下一条
              if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
                event.preventDefault()
                addSegment(index)
              }
            }}
            className="min-h-[38px] flex-1 resize-y leading-5"
            placeholder={placeholder ? `${placeholder}（第${index + 1}条）` : `第${index + 1}条消息内容`}
            title="支持多行输入，回车换行；Ctrl+Enter 新增下一条"
            disabled={disabled}
          />
          <button
            type="button"
            onClick={() => removeSegment(index)}
            className="p-2 rounded-md text-slate-400 hover:text-red-500 hover:bg-red-50 dark:hover:bg-red-900/20 disabled:opacity-40"
            title="删除该条消息"
            disabled={disabled}
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      ))}
      <div className="flex items-center gap-3">
        <button
          type="button"
          onClick={() => addSegment()}
          className="inline-flex items-center gap-1 px-2 py-1 text-xs rounded-md text-blue-600 hover:bg-blue-50 dark:text-blue-400 dark:hover:bg-blue-900/20 disabled:opacity-40"
          disabled={disabled}
        >
          <Plus className="w-3.5 h-3.5" />
          {addLabel}
        </button>
        <button
          type="button"
          onClick={handlePasteFromClipboard}
          className="inline-flex items-center gap-1 px-2 py-1 text-xs rounded-md text-slate-600 hover:bg-slate-100 dark:text-slate-300 dark:hover:bg-slate-700 disabled:opacity-40"
          title="读取剪贴板内容，仅按 ###### 自动拆分为多条消息（段内换行原样保留，会替换当前内容）"
          disabled={disabled}
        >
          <ClipboardPaste className="w-3.5 h-3.5" />
          粘贴解析
        </button>
        <button
          type="button"
          onClick={handleCopyContent}
          className="inline-flex items-center gap-1 px-2 py-1 text-xs rounded-md text-slate-600 hover:bg-slate-100 dark:text-slate-300 dark:hover:bg-slate-700 disabled:opacity-40"
          title="复制当前所有回复内容（用 ###### 连接）"
          disabled={disabled}
        >
          <Copy className="w-3.5 h-3.5" />
          复制内容
        </button>
      </div>

      {pasteDialogOpen && createPortal(
        <div
          className="fixed inset-0 z-[200] flex items-center justify-center bg-black/40 p-4"
          onClick={() => setPasteDialogOpen(false)}
        >
          <div
            className="w-full max-w-lg rounded-xl bg-white p-4 shadow-xl dark:bg-slate-800"
            onClick={(event) => event.stopPropagation()}
          >
            <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">粘贴内容解析</h3>
            <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
              在此粘贴内容，仅按 ###### 自动拆分为多条消息，段内换行原样保留，并替换当前内容。
            </p>
            <Input.TextArea
              autoFocus
              value={pasteText}
              onChange={(event) => setPasteText(event.target.value)}
              className="mt-3 h-40 resize-none"
              placeholder="在此粘贴内容（Ctrl+V）..."
            />
            <div className="mt-3 flex justify-end gap-2">
              <Button type="default" onClick={() => setPasteDialogOpen(false)}>
                取消
              </Button>
              <Button type="primary" onClick={handleConfirmPaste}>
                解析
              </Button>
            </div>
          </div>
        </div>,
        document.body,
      )}
    </div>
  )
}
