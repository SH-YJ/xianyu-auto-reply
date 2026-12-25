/**
 * 从模板导入商品AI提示词弹窗
 *
 * 流程：点选模板 → 识别 {变量} 并逐个填写 → 实时预览替换结果 → 应用。
 * 应用后以成品全文【替换】商品「AI提示词内容」原有内容（商品存全文，引擎无感知）。
 */
import { useEffect, useMemo, useState } from 'react'
import { Button } from '@/components/common/form/Button'
import { Input } from '@/components/common/form/Input'
import { Modal } from '@/components/common/feedback/Modal'
import { FileText, Loader2, Search } from 'lucide-react'
import {
  getPromptTemplates,
  applyTemplate,
  extractVariables,
  type PromptTemplate,
} from '@/api/chat/promptTemplates'
import { useUIStore } from '@/store/uiStore'

interface Props {
  onClose: () => void
  /** 应用：传入替换后的成品全文 */
  onApply: (text: string) => void
}

export function PromptApplyModal({ onClose, onApply }: Props) {
  const addToast = useUIStore((s) => s.addToast)
  const [templates, setTemplates] = useState<PromptTemplate[]>([])
  const [loading, setLoading] = useState(true)
  const [search, setSearch] = useState('')
  const [selected, setSelected] = useState<PromptTemplate | null>(null)
  const [variableValues, setVariableValues] = useState<Record<string, string>>({})

  useEffect(() => {
    let alive = true
    ;(async () => {
      try {
        const list = await getPromptTemplates()
        if (alive) setTemplates(list)
      } catch (error) {
        if (alive) addToast({ type: 'error', message: (error as Error).message || '加载模板失败' })
      } finally {
        if (alive) setLoading(false)
      }
    })()
    return () => { alive = false }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const filtered = useMemo(() => {
    if (!search.trim()) return templates
    const keyword = search.trim().toLowerCase()
    return templates.filter(
      (t) => t.title.toLowerCase().includes(keyword) || t.content.toLowerCase().includes(keyword)
    )
  }, [templates, search])

  const variables = useMemo(
    () => (selected ? extractVariables(selected.content) : []),
    [selected]
  )
  const preview = useMemo(
    () => (selected ? applyTemplate(selected.content, variableValues) : ''),
    [selected, variableValues]
  )
  const allVariablesFilled = variables.every((name) => (variableValues[name] ?? '').trim() !== '')

  const handleApply = () => {
    if (!selected) return
    onApply(preview.trim())
  }

  return (
        <Modal
      open
      title={
        <>
          <div>
                      <h2 className="modal-title flex items-center gap-2">
                        <FileText className="w-5 h-5 text-blue-500" />
                        从模板导入
                      </h2>
                      <p className="text-sm text-gray-500 mt-1">
                        {selected ? '填写变量后应用，将替换当前商品提示词全部内容' : '选择一个模板'}
                      </p>
                    </div>
        </>
      }
      onCancel={onClose}
      className="max-w-2xl"
      bodyClassName="space-y-3"
      footer={
        <>
          <Button type="default" onClick={onClose}>取消</Button>
          <Button type="primary"
            onClick={handleApply}
            disabled={!selected || loading}
          >
            应用（替换现有内容）
          </Button>
        </>
      }
    >
      {loading ? (
        <div className="flex items-center justify-center py-8">
          <Loader2 className="w-6 h-6 animate-spin text-blue-500" />
        </div>
      ) : !selected ? (
        <>
          <div className="relative">
            <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-gray-400" />
            <Input
              className="pl-9 py-2 text-sm"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="搜索模板标题或内容..."
            />
          </div>
          <div className="border border-gray-200 dark:border-gray-700 rounded-lg max-h-72 overflow-y-auto">
            {filtered.length === 0 ? (
              <div className="p-6 text-center text-sm text-gray-500">
                没有匹配的模板；可到「提示词模板」页面新建或导入
              </div>
            ) : (
              filtered.map((t) => (
                <button
                  key={t.id}
                  type="button"
                  onClick={() => setSelected(t)}
                  className="block w-full text-left p-3 hover:bg-gray-50 dark:hover:bg-gray-800 border-b border-gray-100 dark:border-gray-700 last:border-b-0"
                >
                  <p className="text-sm font-medium text-gray-900 dark:text-white truncate">{t.title}</p>
                  <p className="text-xs text-gray-500 mt-0.5 line-clamp-2 whitespace-pre-wrap break-all">{t.content}</p>
                  {extractVariables(t.content).length > 0 && (
                    <p className="text-xs text-blue-500 mt-1">
                      含 {extractVariables(t.content).length} 个变量
                    </p>
                  )}
                </button>
              ))
            )}
          </div>
        </>
      ) : (
        <>
          <div className="rounded-lg border border-gray-200 dark:border-gray-700 p-3">
            <div className="flex items-center justify-between gap-2">
              <p className="text-sm font-medium text-gray-900 dark:text-white truncate">{selected.title}</p>
              <Button type="ghost"
                onClick={() => { setSelected(null); setVariableValues({}) }}
                className="text-xs text-blue-600 hover:text-blue-700 shrink-0"
              >
                重新选择
              </Button>
            </div>
            {variables.length > 0 && (
              <div className="space-y-2 mt-3">
                {variables.map((name) => (
                  <div key={name} className="flex items-center gap-2">
                    <label className="text-xs text-gray-500 dark:text-gray-400 w-28 shrink-0 truncate" title={name}>
                      {name}
                    </label>
                    <Input
                      className="py-1.5 text-sm"
                      value={variableValues[name] ?? ''}
                      onChange={(e) => setVariableValues((prev) => ({ ...prev, [name]: e.target.value }))}
                      placeholder={`请输入 ${name}`}
                    />
                  </div>
                ))}
                {!allVariablesFilled && (
                  <p className="text-xs text-amber-600 dark:text-amber-400">
                    还有未填写的变量，应用时将保留原占位符
                  </p>
                )}
              </div>
            )}
            <div className="mt-3">
              <p className="text-xs text-gray-500 dark:text-gray-400 mb-1">预览（替换后的成品）：</p>
              <div className="rounded bg-gray-50 dark:bg-gray-900/60 p-2 text-xs text-gray-700 dark:text-gray-300 whitespace-pre-wrap break-all max-h-40 overflow-y-auto">
                {preview}
              </div>
              <p className="text-[10px] text-gray-400 -mt-1 text-right leading-none">{preview.length}/3000</p>
              {preview.length > 3000 && (
                <p className="text-xs text-amber-600 dark:text-amber-400">
                  替换后共 {preview.length} 字，超过 3000 字上限，发送给AI时将按 3000 字截断，建议精简模板或变量值
                </p>
              )}
            </div>
          </div>
        </>
      )}
    </Modal>
  )
}
