/**
 * 在线聊天工作台 - 右侧快捷短语面板
 *
 * 点击短语把内容填入聊天输入框（可先修改再发），行尾发送按钮直接发送。
 * 支持搜索、新增/编辑/删除；新增表单默认收起，避免挤占列表空间。
 * 仅负责渲染与本地 UI 状态，数据与业务逻辑由父组件 ChatNew 维护。
 */
import { useEffect, useRef, useState } from 'react'
import { Tag } from '@/components/common/display/Tag'
import { Input } from '@/components/common/form/Input'
import { Loader2, MessageSquareText, Pencil, Plus, Save, Search, Send, Trash2, X } from 'lucide-react'
import type { QuickPhrase } from '@/api/chat/chatNew'

interface QuickPhrasesPanelProps {
  /** 快捷短语列表 */
  phrases: QuickPhrase[]
  /** 当前选中的会话ID，为空时禁止发送/插入 */
  activeCid: string
  /** 消息发送中（禁止重复发送） */
  sending: boolean
  /** 正在编辑的短语ID，null 表示新增 */
  editingPhraseId: number | null
  /** 表单：标题 */
  phraseTitle: string
  /** 表单：内容 */
  phraseContent: string
  /** 保存中 */
  savingPhrase: boolean
  /** 点击短语：填入聊天输入框 */
  onInsert: (content: string) => void
  /** 直接发送短语内容 */
  onSend: (content: string) => void
  /** 进入编辑态 */
  onEdit: (phrase: QuickPhrase) => void
  /** 删除短语 */
  onDelete: (id: number) => void
  /** 重置表单（新增态） */
  onReset: () => void
  /** 标题输入变化 */
  onTitleChange: (value: string) => void
  /** 内容输入变化 */
  onContentChange: (value: string) => void
  /** 保存（新增或更新），返回是否成功 */
  onSave: () => Promise<boolean>
}

export function QuickPhrasesPanel({
  phrases,
  activeCid,
  sending,
  editingPhraseId,
  phraseTitle,
  phraseContent,
  savingPhrase,
  onInsert,
  onSend,
  onEdit,
  onDelete,
  onReset,
  onTitleChange,
  onContentChange,
  onSave,
}: QuickPhrasesPanelProps) {
  const [searchOpen, setSearchOpen] = useState(false)
  const [searchText, setSearchText] = useState('')
  const [formOpen, setFormOpen] = useState(false)
  // 正在编辑的列表项：表单展开后确保该行仍在可视区
  const editingRowRef = useRef<HTMLDivElement>(null)

  // 从列表点「编辑」时自动展开底部表单
  useEffect(() => {
    if (editingPhraseId != null) setFormOpen(true)
  }, [editingPhraseId])

  // 表单展开会压缩列表高度，把被编辑的短语滚回可视区
  useEffect(() => {
    if (editingPhraseId == null) return
    requestAnimationFrame(() => editingRowRef.current?.scrollIntoView({ block: 'nearest' }))
  }, [editingPhraseId, formOpen])

  const keyword = searchText.trim().toLowerCase()
  const visiblePhrases = keyword
    ? phrases.filter(
        (phrase) =>
          phrase.title.toLowerCase().includes(keyword) || phrase.content.toLowerCase().includes(keyword),
      )
    : phrases

  const handleStartCreate = () => {
    onReset()
    setFormOpen(true)
  }

  const handleCancelForm = () => {
    onReset()
    setFormOpen(false)
  }

  // 关闭搜索时清空关键词，避免列表继续被旧关键词过滤
  const handleToggleSearch = () => {
    if (searchOpen) {
      setSearchText('')
      setSearchOpen(false)
    } else {
      setSearchOpen(true)
    }
  }

  const handleSubmit = async () => {
    if (!phraseTitle.trim() || !phraseContent.trim() || savingPhrase) return
    const saved = await onSave()
    if (saved) {
      setFormOpen(false)
      // 新增/修改成功后清空搜索，避免新内容被筛选条件隐藏
      setSearchText('')
    }
  }

  return (
    <div className="basis-2/5 min-h-0 flex flex-col rounded-lg border border-gray-200 bg-white shadow-sm dark:border-gray-700 dark:bg-gray-800">
      {/* 面板头部：图标 + 标题 + 数量 + 搜索/新增 */}
      <div className="flex items-center justify-between gap-2 border-b border-gray-200 px-3 py-2.5 dark:border-gray-700">
        <div className="flex min-w-0 items-center gap-2">
          <span className="flex h-6 w-6 flex-shrink-0 items-center justify-center rounded-md bg-indigo-50 text-indigo-500 dark:bg-indigo-900/30 dark:text-indigo-300">
            <MessageSquareText className="h-3.5 w-3.5" />
          </span>
          <span className="text-sm font-medium text-gray-700 dark:text-gray-300">快捷短语</span>
          {phrases.length > 0 && (
            <Tag color="gray" >
              {phrases.length}
            </Tag>
          )}
        </div>
        <div className="flex flex-shrink-0 items-center gap-0.5">
          <button
            onClick={handleToggleSearch}
            className={`rounded-md p-1 hover:bg-gray-100 dark:hover:bg-gray-700 ${
              searchOpen ? 'text-blue-500' : 'text-gray-500 hover:text-gray-700 dark:text-gray-400 dark:hover:text-gray-200'
            }`}
            title={searchOpen ? '关闭搜索' : '搜索短语'}
          >
            <Search className="h-4 w-4" />
          </button>
          <button
            onClick={handleStartCreate}
            className="rounded-md p-1 text-blue-500 hover:bg-gray-100 dark:text-blue-400 dark:hover:bg-gray-700"
            title="新增短语"
          >
            <Plus className="h-4 w-4" />
          </button>
        </div>
      </div>
      {/* 搜索框：按需展开 */}
      {searchOpen && (
        <div className="border-b border-gray-200 px-2 py-1.5 dark:border-gray-700">
          <div className="relative">
            <Search className="pointer-events-none absolute left-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-gray-400" />
            <Input
              autoFocus
              value={searchText}
              onChange={(e) => setSearchText(e.target.value)}
              placeholder="搜索标题或内容"
              className="w-full py-1 pl-7 pr-7 text-xs placeholder-gray-400 focus:border-blue-400 dark:border-gray-600 dark:bg-gray-700 dark:text-gray-200"
            />
            {searchText && (
              <button
                onClick={() => setSearchText('')}
                className="absolute right-1 top-1/2 -translate-y-1/2 rounded p-0.5 text-gray-400 hover:text-gray-600 dark:hover:text-gray-200"
                title="清空搜索"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            )}
          </div>
        </div>
      )}
      {/* 短语列表 */}
      <div className="flex-1 min-h-0 space-y-1.5 overflow-y-auto p-2">
        {phrases.length === 0 ? (
          <div className="flex flex-col items-center justify-center gap-2 py-8 text-center">
            <div className="flex h-10 w-10 items-center justify-center rounded-full bg-gray-50 dark:bg-gray-700/50">
              <MessageSquareText className="h-5 w-5 text-gray-300 dark:text-gray-500" />
            </div>
            <div>
              <p className="text-xs font-medium text-gray-500 dark:text-gray-400">还没有快捷短语</p>
              <p className="mt-0.5 text-[11px] text-gray-400 dark:text-gray-500">
                {formOpen ? '在下方填写名称和内容' : '点击下方「新增快捷短语」开始'}
              </p>
            </div>
          </div>
        ) : visiblePhrases.length === 0 ? (
          <div className="flex flex-col items-center justify-center gap-2 py-8 text-center">
            <Search className="h-5 w-5 text-gray-300 dark:text-gray-500" />
            <p className="text-xs text-gray-400 dark:text-gray-500">没有匹配的短语，换个关键词试试</p>
          </div>
        ) : visiblePhrases.map((phrase) => {
          const editing = editingPhraseId === phrase.id
          return (
            <div
              key={phrase.id}
              ref={editing ? editingRowRef : undefined}
              className={`group flex items-center gap-1 rounded-lg border px-1.5 py-1.5 transition-colors ${
                editing
                  ? 'border-blue-300 bg-blue-50/60 dark:border-blue-700 dark:bg-blue-900/20'
                  : 'border-gray-200 hover:border-blue-200 hover:bg-gray-50/70 dark:border-gray-700 dark:hover:border-blue-800 dark:hover:bg-gray-700/40'
              }`}
            >
              <button
                onClick={() => onInsert(phrase.content)}
                disabled={!activeCid}
                className="min-w-0 flex-1 px-1 py-0.5 text-left disabled:opacity-40"
                title="点击填入输入框"
              >
                <span className="flex items-center gap-1.5">
                  <span className="truncate text-xs font-medium text-gray-700 dark:text-gray-200">{phrase.title}</span>
                  {editing && (
                    <Tag color="blue" className="flex-shrink-0">
                      编辑中
                    </Tag>
                  )}
                </span>
                <span className="mt-0.5 block truncate text-[11px] text-gray-400 dark:text-gray-500">{phrase.content}</span>
              </button>
              <div className="flex flex-shrink-0 items-center gap-0.5 transition-opacity md:pointer-events-none md:opacity-0 md:group-hover:pointer-events-auto md:group-hover:opacity-100 md:group-focus-within:pointer-events-auto md:group-focus-within:opacity-100">
                <button
                  onClick={() => onSend(phrase.content)}
                  disabled={!activeCid || sending}
                  className="rounded p-1 text-blue-500 hover:bg-blue-50 disabled:opacity-40 dark:text-blue-400 dark:hover:bg-blue-900/30"
                  title="直接发送"
                >
                  <Send className="h-3.5 w-3.5" />
                </button>
                <button
                  onClick={() => onEdit(phrase)}
                  className="rounded p-1 text-gray-400 hover:bg-gray-100 hover:text-blue-500 dark:hover:bg-gray-700 dark:hover:text-blue-400"
                  title="编辑"
                >
                  <Pencil className="h-3.5 w-3.5" />
                </button>
                <button
                  onClick={() => onDelete(phrase.id)}
                  className="rounded p-1 text-gray-400 hover:bg-gray-100 hover:text-red-500 dark:hover:bg-gray-700 dark:hover:text-red-400"
                  title="删除"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </button>
              </div>
            </div>
          )
        })}
      </div>
      {/* 底部：折叠的新增/编辑表单 */}
      <div className="border-t border-gray-200 p-2 dark:border-gray-700">
        {!formOpen ? (
          <button
            onClick={handleStartCreate}
            className="flex w-full items-center justify-center gap-1 rounded-lg border border-dashed border-gray-300 py-2 text-xs text-gray-500 hover:border-blue-300 hover:bg-blue-50/50 hover:text-blue-500 dark:border-gray-600 dark:text-gray-400 dark:hover:border-blue-700 dark:hover:bg-blue-900/20 dark:hover:text-blue-300"
          >
            <Plus className="h-3.5 w-3.5" />
            新增快捷短语
          </button>
        ) : (
          <div className="space-y-1.5 rounded-lg border border-gray-200 bg-gray-50/60 p-2 dark:border-gray-700 dark:bg-gray-900/30">
            <div className="flex items-center justify-between">
              <span className="text-[11px] font-medium text-gray-500 dark:text-gray-400">
                {editingPhraseId ? '编辑短语' : '新增短语'}
              </span>
              <button
                onClick={handleCancelForm}
                className="rounded p-0.5 text-gray-400 hover:bg-gray-200 hover:text-gray-600 dark:hover:bg-gray-700 dark:hover:text-gray-200"
                title="取消"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
            <Input
              value={phraseTitle}
              onChange={(e) => onTitleChange(e.target.value)}
              placeholder="短语名称，例如：催付款"
              className="w-full px-2 text-xs placeholder-gray-400 focus:border-blue-400 dark:border-gray-600 dark:bg-gray-700 dark:text-gray-200 dark:placeholder-gray-500"
            />
            <Input.TextArea
              value={phraseContent}
              onChange={(e) => onContentChange(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                  e.preventDefault()
                  void handleSubmit()
                }
              }}
              rows={2}
              placeholder="输入内容，Enter 保存，Shift+Enter 换行"
              className="w-full resize-none px-2 text-xs leading-5 placeholder-gray-400 focus:border-blue-400 dark:border-gray-600 dark:bg-gray-700 dark:text-gray-200 dark:placeholder-gray-500"
            />
            <button
              onClick={() => void handleSubmit()}
              disabled={!phraseTitle.trim() || !phraseContent.trim() || savingPhrase}
              className="flex w-full items-center justify-center gap-1 rounded-md bg-blue-500 py-1.5 text-xs font-medium text-white hover:bg-blue-600 disabled:cursor-not-allowed disabled:opacity-40"
            >
              {savingPhrase ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Save className="h-3.5 w-3.5" />}
              {editingPhraseId ? '保存修改' : '添加短语'}
            </button>
          </div>
        )}
      </div>
    </div>
  )
}
