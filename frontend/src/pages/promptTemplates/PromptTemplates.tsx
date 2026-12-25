/**
 * 提示词模板管理页面
 *
 * 功能：
 * 1. 展示全部用户的模板（所有登录用户可见，附创建者），仅创建者可编辑/删除
 * 2. 新建/编辑模板：标题（留空自动取内容第一行）+ 内容，内容支持 {变量名} 占位，
 *    输入时实时解析变量徽标；直接粘贴大段文本即完成「导入」
 *
 * 模板应用到商品在商品列表「AI设置」弹窗的「从模板导入」入口完成。
 */
import { useEffect, useMemo, useState } from 'react'
import { Tag } from '@/components/common/display/Tag'
import { Button } from '@/components/common/form/Button'
import { Input } from '@/components/common/form/Input'
import { Form } from '@/components/common/form/Form'
import { Modal } from '@/components/common/feedback/Modal'
import { Bot, FileText, Loader2, Pencil, Plus, Trash2 } from 'lucide-react'
import {
  getPromptTemplates,
  createPromptTemplate,
  updatePromptTemplate,
  deletePromptTemplate,
  extractVariables,
  type PromptTemplate,
} from '@/api/chat/promptTemplates'
import { ConfirmModal } from '@/components/common/feedback/ConfirmModal'
import { useUIStore } from '@/store/uiStore'
import { useAuthStore } from '@/store/authStore'

interface EditorState {
  /** 编辑中的模板 id，null 表示新增 */
  editingId: number | null
  title: string
  content: string
}

const EMPTY_EDITOR: EditorState = { editingId: null, title: '', content: '' }

export function PromptTemplates() {
  const addToast = useUIStore((s) => s.addToast)
  const [promptForm] = Form.useForm()
  const currentUserId = useAuthStore((s) => s.user?.user_id)
  const [templates, setTemplates] = useState<PromptTemplate[]>([])
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  // 新建/编辑弹窗
  const [editor, setEditor] = useState<EditorState | null>(null)
  // 删除确认
  const [deleteTarget, setDeleteTarget] = useState<PromptTemplate | null>(null)

  const loadTemplates = async () => {
    setLoading(true)
    try {
      setTemplates(await getPromptTemplates())
    } catch (error) {
      addToast({ type: 'error', message: (error as Error).message || '加载模板失败' })
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    loadTemplates()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const editorVariables = useMemo(
    () => (editor ? extractVariables(editor.content) : []),
    [editor]
  )

  const handleSaveEditor = async () => {
    if (!editor) return
    if (!promptForm.validate()) return
    // 标题留空时自动取内容第一行（兼容原「导入」习惯：粘贴即建）
    const content = editor.content.trim()
    const title = editor.title.trim() || content.split('\n')[0].slice(0, 40)
    setSaving(true)
    try {
      const payload = { title, content }
      const result = editor.editingId !== null
        ? await updatePromptTemplate(editor.editingId, payload)
        : await createPromptTemplate(payload)
      if (!result.success) {
        addToast({ type: 'error', message: result.message || '保存失败' })
        return
      }
      addToast({ type: 'success', message: editor.editingId !== null ? '模板已更新' : '模板已创建' })
      setEditor(null)
      await loadTemplates()
    } catch (error) {
      addToast({ type: 'error', message: (error as Error).message || '保存失败' })
    } finally {
      setSaving(false)
    }
  }

  const handleDelete = async () => {
    if (!deleteTarget) return
    setSaving(true)
    try {
      const result = await deletePromptTemplate(deleteTarget.id)
      if (!result.success) {
        addToast({ type: 'error', message: result.message || '删除失败' })
        return
      }
      addToast({ type: 'success', message: '模板已删除' })
      setDeleteTarget(null)
      await loadTemplates()
    } catch (error) {
      addToast({ type: 'error', message: (error as Error).message || '删除失败' })
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="p-6 max-w-6xl mx-auto space-y-4">
      {/* 页头 */}
      <div className="flex items-center justify-between gap-4">
        <div className="flex items-center gap-3">
          <div className="w-10 h-10 rounded-lg bg-blue-50 dark:bg-blue-900/30 flex items-center justify-center">
            <FileText className="w-5 h-5 text-blue-600 dark:text-blue-400" />
          </div>
          <div>
            <h1 className="text-lg font-semibold text-slate-900 dark:text-white">提示词模板</h1>
            <p className="text-sm text-slate-500 dark:text-slate-400">
              可复用的商品AI提示词模板，内容支持 {'{变量名}'} 占位；在商品「AI设置」弹窗中从模板导入并填入变量
            </p>
          </div>
        </div>
        <div className="flex gap-2">
          <Button type="primary" className="flex items-center gap-1.5"
            onClick={() => setEditor({ ...EMPTY_EDITOR })}
          >
            <Plus className="w-4 h-4" />
            新建模板
          </Button>
        </div>
      </div>

      {/* 模板列表 */}
      {loading ? (
        <div className="flex items-center justify-center py-16">
          <Loader2 className="w-6 h-6 animate-spin text-blue-500" />
        </div>
      ) : templates.length === 0 ? (
        <div className="text-center py-16 text-slate-500 dark:text-slate-400">
          <Bot className="w-10 h-10 mx-auto mb-3 text-slate-300 dark:text-slate-600" />
          <p>还没有模板，点击右上角「新建模板」创建第一个（可直接粘贴大段文本）</p>
        </div>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
          {templates.map((template) => {
            const isOwner = currentUserId !== undefined && Number(currentUserId) === template.owner_id
            return (
              <div
                key={template.id}
                className="bg-white dark:bg-slate-800 rounded-xl border border-slate-200 dark:border-slate-700 p-4 space-y-2"
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <p className="font-medium text-slate-900 dark:text-white truncate">{template.title}</p>
                    <p className="text-xs text-slate-400 dark:text-slate-500 mt-0.5">
                      创建者：{template.owner_username || `用户#${template.owner_id}`}
                    </p>
                  </div>
                  {isOwner && (
                    <div className="flex gap-1 shrink-0">
                      <Button type="ghost"
                        onClick={() => setEditor({ editingId: template.id, title: template.title, content: template.content })}
                        className="!p-1.5 rounded text-slate-400 hover:text-blue-600 hover:bg-blue-50 dark:hover:bg-blue-900/30"
                        title="编辑"
          >
                        <Pencil className="w-4 h-4" />
                      </Button>
                      <Button type="ghost"
                        onClick={() => setDeleteTarget(template)}
                        className="!p-1.5 rounded text-slate-400 hover:text-rose-600 hover:bg-rose-50 dark:hover:bg-rose-900/30"
                        title="删除"
          >
                        <Trash2 className="w-4 h-4" />
                      </Button>
                    </div>
                  )}
                </div>
                <p className="text-sm text-slate-600 dark:text-slate-300 line-clamp-2 whitespace-pre-wrap break-all">
                  {template.content}
                </p>
                {extractVariables(template.content).length > 0 && (
                  <div className="flex flex-wrap gap-1">
                    {extractVariables(template.content).map((name) => (
                      <Tag color="blue"
                        key={name}
                        
                      >
                        {'{'}
                        {name}
                        {'}'}
                      </Tag>
                    ))}
                  </div>
                )}
              </div>
            )
          })}
        </div>
      )}

      {/* 新建/编辑弹窗 */}
      {editor && (
                <Modal
          open
          title={<>
{editor.editingId !== null ? '编辑模板' : '新建模板'}
</>}
          onCancel={() => setEditor(null)}
          zIndex={60}
          className="max-w-lg"
          bodyClassName="space-y-3"
          footer={
            <>
              <Button type="default" onClick={() => setEditor(null)} disabled={saving}>取消</Button>
              <Button type="primary" onClick={handleSaveEditor} disabled={saving}>
                {saving ? <Loader2 className="w-4 h-4 animate-spin" /> : '保存'}
              </Button>
            </>
          }
        >
          <Form form={promptForm} className="flex flex-col space-y-3">
                    <Form.Item
            label="模板标题"
            name="title"
          >
            <Input
              value={editor.title}
              onChange={(e) => setEditor({ ...editor, title: e.target.value })}
              placeholder="如：团购券码发货说明（留空自动取内容第一行）"
              maxLength={80}
            />
          </Form.Item>
                    <Form.Item
            label={<>模板内容（支持 {'{变量名}'} 占位）</>}
            name="content"
            required
            rules={[
              { required: true, message: '请填写模板内容' },
              { validator: (value) => (String(value ?? '').trim() ? undefined : '请填写模板内容') },
            ]}
            extra={editorVariables.length > 0 ? (
              <div className="flex flex-wrap items-center gap-1 mt-1">
                <span className="text-xs text-slate-500 dark:text-slate-400">识别到变量：</span>
                {editorVariables.map((name) => (
                  <Tag color="blue"
                    key={name}
                    
                  >
                    {'{'}
                    {name}
                    {'}'}
                  </Tag>
                ))}
              </div>
            ) : (
              <p className="text-xs text-slate-500 dark:text-slate-400 mt-1">未识别到变量，保存后将直接使用原文</p>
            )}
          >
            <Input.TextArea
              className="h-48 resize-none"
              value={editor.content}
              onChange={(e) => setEditor({ ...editor, content: e.target.value })}
              placeholder={'例如：本店{商品名}支持{发货时间}发货，{售后政策}…'}
            />
          </Form.Item>
          </Form>
        </Modal>
      )}

      {/* 删除确认 */}
      <ConfirmModal
        isOpen={deleteTarget !== null}
        title="删除模板"
        message={`确定删除模板「${deleteTarget?.title ?? ''}」？已应用到商品的提示词不受影响。`}
        type="danger"
        loading={saving}
        onConfirm={handleDelete}
        onCancel={() => setDeleteTarget(null)}
      />
    </div>
  )
}
