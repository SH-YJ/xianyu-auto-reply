/**
 * 批量新增AI提示词弹窗组件
 *
 * 功能：
 * 1. 为当前账号下勾选的多个商品批量配置相同的AI提示词（batchSaveItemAiPrompt）
 * 2. 商品选择列表支持标题/ID搜索，全选/取消全选按当前搜索结果计算
 *
 * 说明：父组件按 `open && <BatchAiPromptModal/>` 条件挂载本组件，
 * 关闭即卸载，表单状态随卸载自动重置（与原 open/close 时的重置逻辑等价）。
 */
import { useState } from 'react'
import { Checkbox } from '@/components/common/form/Checkbox'
import { Button } from '@/components/common/form/Button'
import { Input } from '@/components/common/form/Input'
import { Form } from '@/components/common/form/Form'
import { Modal } from '@/components/common/feedback/Modal'
import { Loader2, Bot, Search, FileText } from 'lucide-react'
import { PromptApplyModal } from './PromptApplyModal'
import { batchSaveItemAiPrompt } from '@/api/items/items'
import { useUIStore } from '@/store/uiStore'
import FieldHint from '@/components/common/form/FieldHint'
import type { Item } from '@/types'

interface Props {
  selectedAccount: string
  /** 父组件的列表数据（原 filteredItems），组件内按账号过滤展示 */
  items: Item[]
  onClose: () => void
  onSaved: () => void | Promise<void>
}

export function BatchAiPromptModal({ selectedAccount, items, onClose, onSaved }: Props) {
  const addToast = useUIStore((s) => s.addToast)
  const [batchAiPromptForm] = Form.useForm()
  const [batchAiPromptSelectedItemIds, setBatchAiPromptSelectedItemIds] = useState<string[]>([])
  const [batchAiPromptContent, setBatchAiPromptContent] = useState('')
  // 是否同时为选中商品开启AI回复（选中商品的原开关会被覆盖）
  const [batchAiEnableReply, setBatchAiEnableReply] = useState(false)
  // 从模板导入弹窗（应用到批量提示词内容）
  const [showPromptApply, setShowPromptApply] = useState(false)
  const [savingBatchAiPrompt, setSavingBatchAiPrompt] = useState(false)
  const [batchAiPromptItemSearch, setBatchAiPromptItemSearch] = useState('')

  // 切换商品选择（AI提示词）
  const toggleBatchAiPromptItemSelect = (itemId: string) => {
    setBatchAiPromptSelectedItemIds((prev) => {
      if (prev.includes(itemId)) {
        return prev.filter((id) => id !== itemId)
      } else {
        return [...prev, itemId]
      }
    })
  }

  // 全选/取消全选（AI提示词）
  const toggleBatchAiPromptSelectAll = () => {
    const currentAccountItems = items.filter((item) => item.cookie_id === selectedAccount)
    const filteredBySearch = currentAccountItems.filter((item) => {
      if (!batchAiPromptItemSearch) return true
      const search = batchAiPromptItemSearch.toLowerCase()
      const title = (item.item_title || item.title || '').toLowerCase()
      return title.includes(search) || item.item_id.includes(search)
    })
    if (batchAiPromptSelectedItemIds.length === filteredBySearch.length) {
      setBatchAiPromptSelectedItemIds([])
    } else {
      setBatchAiPromptSelectedItemIds(filteredBySearch.map((item) => item.item_id))
    }
  }

  // 保存批量AI提示词
  const handleSaveBatchAiPrompt = async () => {
    if (!selectedAccount) {
      addToast({ type: 'warning', message: '请先选择账号' })
      return
    }
    if (batchAiPromptSelectedItemIds.length === 0) {
      addToast({ type: 'warning', message: '请选择至少一个商品' })
      return
    }
    // Ant 风格：提交时统一校验，错误直接显示在对应控件下方
    if (!batchAiPromptForm.validate()) {
      return
    }

    setSavingBatchAiPrompt(true)
    try {
      const result = await batchSaveItemAiPrompt(selectedAccount, {
        item_ids: batchAiPromptSelectedItemIds,
        ai_prompt: batchAiPromptContent,
        // 勾选「同时开启AI回复」才传开关，否则保持各商品原开关不动
        ...(batchAiEnableReply ? { ai_reply_enabled: true } : {}),
      })
      if (result.success) {
        addToast({ type: 'success', message: result.message || '批量保存成功' })
        await onSaved()
        onClose()
      } else {
        addToast({ type: 'error', message: result.message || '保存失败' })
      }
    } catch {
      addToast({ type: 'error', message: '保存失败' })
    } finally {
      setSavingBatchAiPrompt(false)
    }
  }

  return (
        <>
      {/* 从模板导入弹窗（叠在批量弹窗之上） */}
      {showPromptApply && (
              <PromptApplyModal
                onClose={() => setShowPromptApply(false)}
                onApply={(text) => {
                  setBatchAiPromptContent(text)
                  setShowPromptApply(false)
                }}
              />
            )}
    <Modal
      open
      title={
        <>
          <div>
                      <h2 className="modal-title flex items-center gap-2">
                        <Bot className="w-5 h-5 text-blue-500" />
                        批量新增AI提示词
                      </h2>
                      <p className="text-sm text-gray-500 mt-1">
                        为多个商品配置相同的AI提示词
                      </p>
                    </div>
        </>
      }
      onCancel={onClose}
      zIndex={60}
      className="max-w-2xl"
      bodyClassName="space-y-4"
      footer={
        <>
          <Button type="default" onClick={onClose} disabled={savingBatchAiPrompt}>
            取消
          </Button>
          <Button type="primary"
            onClick={handleSaveBatchAiPrompt}
            disabled={savingBatchAiPrompt || batchAiPromptSelectedItemIds.length === 0}
          >
            {savingBatchAiPrompt ? (
              <span className="flex items-center gap-2">
                <Loader2 className="w-4 h-4 animate-spin" />
                保存中...
              </span>
            ) : (
              `保存 (${batchAiPromptSelectedItemIds.length})`
            )}
          </Button>
        </>
      }
    >
      <Form form={batchAiPromptForm}>
      {/* 商品选择区域 */}
      <div className="input-group">
        <div className="flex items-center justify-between mb-2">
          <label className="input-label mb-0">选择商品</label>
          <Button type="ghost"
            onClick={toggleBatchAiPromptSelectAll}
            className="text-sm text-blue-600 hover:text-blue-700"
          >
            {batchAiPromptSelectedItemIds.length === items.filter((item) => item.cookie_id === selectedAccount).filter((item) => {
              if (!batchAiPromptItemSearch) return true
              const search = batchAiPromptItemSearch.toLowerCase()
              const title = (item.item_title || item.title || '').toLowerCase()
              return title.includes(search) || item.item_id.includes(search)
            }).length
              ? '取消全选'
              : '全选'}
          </Button>
        </div>
        {/* 商品搜索框 */}
        <div className="relative mb-2">
          <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-gray-400" />
          <Input
            type="text"
            value={batchAiPromptItemSearch}
            onChange={(e) => setBatchAiPromptItemSearch(e.target.value)}
            placeholder="搜索商品标题或ID..."
            className="pl-9 py-2 text-sm"
          />
        </div>
        <div className="border border-gray-200 dark:border-gray-700 rounded-lg max-h-48 overflow-y-auto">
          {items
            .filter((item) => item.cookie_id === selectedAccount)
            .filter((item) => {
              if (!batchAiPromptItemSearch) return true
              const search = batchAiPromptItemSearch.toLowerCase()
              const title = (item.item_title || item.title || '').toLowerCase()
              return title.includes(search) || item.item_id.includes(search)
            }).length === 0 ? (
            <div className="p-4 text-center text-gray-500">
              {batchAiPromptItemSearch ? '未找到匹配的商品' : '当前账号暂无商品'}
            </div>
          ) : (
            items
              .filter((item) => item.cookie_id === selectedAccount)
              .filter((item) => {
                if (!batchAiPromptItemSearch) return true
                const search = batchAiPromptItemSearch.toLowerCase()
                const title = (item.item_title || item.title || '').toLowerCase()
                return title.includes(search) || item.item_id.includes(search)
              })
              .map((item) => (
                <label
                  key={item.item_id}
                  className="flex items-center gap-3 p-3 hover:bg-gray-50 dark:hover:bg-gray-800 cursor-pointer border-b border-gray-100 dark:border-gray-700 last:border-b-0"
                >
                  <Checkbox
                    checked={batchAiPromptSelectedItemIds.includes(item.item_id)}
                    onChange={() => toggleBatchAiPromptItemSelect(item.item_id)}
                  />
                  <div className="flex-1 min-w-0">
                    <p className="text-sm font-medium text-gray-900 dark:text-white truncate">
                      {item.item_title || item.title || item.item_id}
                    </p>
                    <p className="text-xs text-gray-500 truncate">
                      ID: {item.item_id}
                    </p>
                  </div>
                </label>
              ))
          )}
        </div>
        <FieldHint>
          已选择 {batchAiPromptSelectedItemIds.length} 个商品
        </FieldHint>
      </div>

      {/* AI提示词内容 */}
      <div className="input-group">
        <div className="flex items-center justify-between mb-1">
          <label className="input-label mb-0">AI提示词内容</label>
          <Button type="ghost"
            onClick={() => setShowPromptApply(true)}
            className="text-xs text-blue-600 hover:text-blue-700 font-medium flex items-center gap-1"
          >
            <FileText className="w-3.5 h-3.5" />
            从模板导入
          </Button>
        </div>
        <Form.Item
          name="aiPrompt"
          required
          rules={[
            { required: true, message: '请输入AI提示词内容' },
            {
              validator: (value) =>
                String(value ?? '').trim() ? undefined : '请输入AI提示词内容',
            },
          ]}
        >
          <Input.TextArea
            value={batchAiPromptContent}
            onChange={(e) => setBatchAiPromptContent(e.target.value)}
            className="h-40 resize-none"
            maxLength={3000}
            placeholder="输入商品提示词"
          />
        </Form.Item>
        <p className="text-[10px] text-slate-400 dark:text-slate-500 -mt-1 text-right leading-none">
          {batchAiPromptContent.length}/3000（发送给AI时按此上限截断）
        </p>
      </div>

      {/* 同时开启AI回复 */}
      <label className="flex cursor-pointer items-center justify-between gap-3 rounded-lg border border-gray-200 p-3 dark:border-gray-700">
        <span>
          <span className="block text-sm font-medium text-gray-800 dark:text-gray-200">
            同时开启这些商品的AI回复
          </span>
          <span className="mt-0.5 block text-xs text-gray-500">
            勾选后选中商品的AI回复开关将被打开（账号AI总开关需同时开启）
          </span>
        </span>
        <Checkbox
          checked={batchAiEnableReply}
          onChange={(e) => setBatchAiEnableReply(e.target.checked)}
        />
      </label>

      {/* 说明 */}
      <div className="p-3 bg-blue-50 dark:bg-blue-900/20 rounded-lg text-sm text-blue-600 dark:text-blue-400">
        <strong>说明：</strong>
        <ul className="list-disc list-inside mt-1 space-y-1">
          <li>已存在配置的商品将被更新，不存在的将新增</li>
          <li>商品AI提示词会与系统提示词合并使用</li>
          <li>可以用于补充商品特有的回复要求或注意事项</li>
        </ul>
      </div>
      </Form>
    </Modal>
    </>
  )
}
