import { Modal } from '@/components/common/feedback/Modal'
import { Tag } from '@/components/common/display/Tag'
import { Button } from '@/components/common/form/Button'
import { Input } from '@/components/common/form/Input'
import { Form } from '@/components/common/form/Form'
/**
 * 团购券码批量导入弹窗
 *
 * 选择账号并搜索绑定商品，粘贴多行券码后批量导入。
 * 同一商品下重复的券码会自动跳过。
 * 传入 preset 时为快速导入：账号、商品、规格锁定为券码页「按商品汇总」里点的那一行。
 */
import { useRef, useState } from 'react'
import { Loader2, Search, X } from 'lucide-react'
import { getItems } from '@/api/items/items'
import {
  batchImportGroupBuyCodes,
  getAvailableGroupBuyCodes,
} from '@/api/cards/groupBuyCodes'
import type { AccountDetail } from '@/types'
import type { Item, ItemSku } from '@/types'
import { useUIStore } from '@/store/uiStore'
import { Select } from '@/components/common/form/Select'
import FieldHint from '@/components/common/form/FieldHint'
import { GROUP_BUY_PLATFORM_OPTIONS } from '@/constants/enums'

/** 规格下拉 value 编码为 `规格名:规格值`，空串表示不区分规格 */
function parseSelectedSpec(specSelectValue: string): { name: string; value: string } | undefined {
  if (!specSelectValue) return undefined
  const idx = specSelectValue.indexOf(':')
  if (idx <= 0 || idx === specSelectValue.length - 1) return undefined
  return { name: specSelectValue.slice(0, idx), value: specSelectValue.slice(idx + 1) }
}

/** 快速导入预填（券码页「按商品汇总」的规格行进入）：规格均为空即「不区分规格」 */
export interface GroupBuyCodeImportPreset {
  accountId: string
  itemId: string
  itemTitle?: string
  specName?: string
  specValue?: string
  /** 快速导入时预填的平台名称（来自汇总行已知的平台） */
  platform?: string
}

interface GroupBuyCodeImportModalProps {
  accounts: AccountDetail[]
  onClose: () => void
  onImported: () => void
  /** 快速导入：锁定账号 + 商品 + 规格，弹窗内只需粘贴券码 */
  preset?: GroupBuyCodeImportPreset
}

export function GroupBuyCodeImportModal({
  accounts,
  onClose,
  onImported,
  preset,
}: GroupBuyCodeImportModalProps) {
  const addToast = useUIStore((s) => s.addToast)
  const [importForm] = Form.useForm()
  const [accountId, setAccountId] = useState(preset?.accountId ?? '')
  const [itemKeyword, setItemKeyword] = useState('')
  // 所选账号的商品一次性载入，搜索框只在前端按商品ID/标题过滤（与关键词回复页一致）
  const [allItems, setAllItems] = useState<Item[]>([])
  const [itemLoading, setItemLoading] = useState(false)
  const [selectedItem, setSelectedItem] = useState<{ item_id: string; title: string; skus: ItemSku[] } | null>(
    preset ? { item_id: preset.itemId, title: preset.itemTitle || '', skus: [] } : null,
  )
  // 快速导入时初始即锁定的规格（`名:值`），空串=不区分规格
  const [specValue, setSpecValue] = useState(
    preset?.specName && preset?.specValue ? `${preset.specName}:${preset.specValue}` : '',
  )
  const presetAccount = preset && accounts.find((account) => account.id === preset.accountId)
  const [availableCount, setAvailableCount] = useState<number | null>(null)
  const [remark, setRemark] = useState('')
  const [platform, setPlatform] = useState(preset?.platform || '')
  const [codes, setCodes] = useState('')
  const [submitting, setSubmitting] = useState(false)
  // 请求序号与当前账号引用：切换账号/商品后丢弃过期响应
  const itemsRequestSeqRef = useRef(0)
  const availableCodesRequestSeqRef = useRef(0)
  const accountIdRef = useRef(accountId)
  accountIdRef.current = accountId

  const accountOptions = [
...accounts.map((account) => ({
      value: account.id,
      label: account.note ? `${account.id} (${account.note})` : account.id,
      key: account.pk?.toString() || account.id,
    })),
  ]

  const handleAccountChange = (value: string) => {
    setAccountId(value)
    accountIdRef.current = value
    setSelectedItem(null)
    setAllItems([])
    setItemKeyword('')
    setSpecValue('')
    setAvailableCount(null)
    // 作废上一账号在途的商品/待用券码数请求
    availableCodesRequestSeqRef.current += 1
    setItemLoading(false)
    if (value) void loadItems(value)
    else itemsRequestSeqRef.current += 1
  }

  const handleSelectItem = (item: Item) => {
    setSelectedItem({ item_id: item.item_id, title: item.title || '', skus: item.item_sku_list || [] })
    setSpecValue('')
    setAvailableCount(null)
    if (!accountId) return
    const seq = ++availableCodesRequestSeqRef.current
    const requestAccountId = accountId
    getAvailableGroupBuyCodes(requestAccountId, item.item_id)
      .then((list) => {
        // 过期响应（已切换账号/商品或已取消选择）：不覆盖当前待用数量
        if (seq !== availableCodesRequestSeqRef.current || accountIdRef.current !== requestAccountId) return
        setAvailableCount(list.length)
      })
      .catch(() => {
        if (seq !== availableCodesRequestSeqRef.current || accountIdRef.current !== requestAccountId) return
        setAvailableCount(null)
      })
  }

  // 一次性载入所选账号的商品，供搜索框在前端过滤（避免每次搜索都请求后端）
  const loadItems = async (loadAccountId: string) => {
    const seq = ++itemsRequestSeqRef.current
    try {
      setItemLoading(true)
      const res = await getItems(loadAccountId)
      if (seq !== itemsRequestSeqRef.current || accountIdRef.current !== loadAccountId) return
      setAllItems(res.data || [])
    } catch {
      if (seq !== itemsRequestSeqRef.current || accountIdRef.current !== loadAccountId) return
      addToast({ type: 'error', message: '加载商品失败' })
      setAllItems([])
    } finally {
      if (seq === itemsRequestSeqRef.current) setItemLoading(false)
    }
  }

  // 在售商品按搜索词前端过滤：匹配商品ID或标题（口径同关键词回复页）
  const itemOptions = allItems.filter((item) => {
    if (item.item_status === 'off_shelf') return false
    const keyword = itemKeyword.trim().toLowerCase()
    if (!keyword) return true
    const title = (item.title || item.item_title || '').toLowerCase()
    return title.includes(keyword) || item.item_id.toLowerCase().includes(keyword)
  })

  const handleSubmit = async () => {
    if (submitting) return
    if (!accountId) {
      addToast({ type: 'warning', message: '请选择账号' })
      return
    }
    // Ant 风格：提交时统一校验，错误直接显示在对应控件下方
    if (!importForm.validate()) {
      return
    }
    // 未选择商品已在表单校验中拦截，这里仅用于类型收窄
    if (!selectedItem) return
    try {
      setSubmitting(true)
      const spec = parseSelectedSpec(specValue)
      const res = await batchImportGroupBuyCodes({
        account_id: accountId,
        item_id: selectedItem.item_id,
        item_title: selectedItem.title,
        remark: remark.trim() || undefined,
        platform: platform.trim(),
        spec_name: spec?.name,
        spec_value: spec?.value,
        codes,
      })
      addToast({ type: res.success ? 'success' : 'error', message: res.message || '导入完成' })
      if (res.success) {
        onImported()
        onClose()
      }
    } catch (e: any) {
      addToast({ type: 'error', message: e?.message || '导入失败' })
    } finally {
      setSubmitting(false)
    }
  }

  return (
        <Modal
      open
      title={<>{preset ? '快速导入券码' : '导入团购券码'}</>}
      onCancel={onClose}
      className="max-w-2xl"
      bodyClassName="space-y-4 max-h-[70vh] overflow-y-auto"
      footer={
        <>
          <Button type="default" onClick={onClose} disabled={submitting}>
            取消
          </Button>
          <Button type="primary" onClick={handleSubmit} disabled={submitting}>
            {submitting && <Loader2 className="w-4 h-4 animate-spin" />}
            确认导入
          </Button>
        </>
      }
    >
      <Form form={importForm}>
      {preset && selectedItem ? (
        // 快速导入：账号 + 商品 + 规格锁定为汇总里点的那一行，只展示不可改
                <Form.Item
          label="导入到"
        >
          <div className="rounded-lg border border-blue-200 bg-blue-50 px-3 py-2 text-sm">
            <div className="text-xs text-gray-400">
              {presetAccount?.note ? `${preset.accountId} (${presetAccount.note})` : preset.accountId}
            </div>
            <div className="truncate font-medium text-blue-700" title={selectedItem.title}>
              {selectedItem.title || '未命名商品'}
            </div>
            <div className="text-xs text-blue-500">{selectedItem.item_id}</div>
            <div className="mt-1.5 flex items-center gap-1.5 text-xs text-gray-400">
              规格
              <Tag color={specValue ? 'bg-purple-100 text-purple-700' : 'bg-gray-100 text-gray-500'}
                
               className="whitespace-nowrap">
                {specValue || '不区分规格'}
              </Tag>
            </div>
          </div>
        </Form.Item>
      ) : (
        <>
                    <Form.Item
            label="闲鱼账号"
          >
            <Select value={accountId} onChange={handleAccountChange} options={accountOptions}
              placeholder="请选择账号" />
          </Form.Item>

                    <Form.Item
            label="绑定商品"
            name="itemId"
            required
            rules={[{ required: true, message: '请选择要绑定的商品' }]}
          >
            {/* 隐藏值：Form.Item 从子元素 value 读取当前绑定商品，用于校验 */}
            <input type="hidden" value={selectedItem?.item_id ?? ''} readOnly />
            <div className="flex items-center gap-2">
              <div className="relative flex-1">
                <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-gray-400" />
                <Input
                  type="text"
                  value={itemKeyword}
                  onChange={(e) => setItemKeyword(e.target.value)}
                  placeholder="输入商品ID或标题过滤"
                  className="pl-9"
                  disabled={!accountId}
                />
              </div>
            </div>

            {selectedItem ? (
              <div className="mt-2 flex items-center justify-between rounded-lg border border-blue-200 bg-blue-50 px-3 py-2 text-sm">
                <div className="min-w-0">
                  <div className="truncate font-medium text-blue-700" title={selectedItem.title}>
                    {selectedItem.title || '未命名商品'}
                  </div>
                  <div className="text-xs text-blue-500">{selectedItem.item_id}</div>
                  {availableCount !== null && (
                    <div className="text-xs text-blue-400 mt-0.5">当前待使用券码 {availableCount} 个</div>
                  )}
                </div>
                <Button type="ghost"
                  onClick={() => {
                    availableCodesRequestSeqRef.current += 1
                    setSelectedItem(null)
                    setAvailableCount(null)
                  }}
                  className="ml-2 !p-1 text-blue-500 hover:bg-blue-100 rounded"
                  title="取消选择"
          >
                  <X className="w-4 h-4" />
                </Button>
              </div>
            ) : itemOptions.length > 0 ? (
              <div className="mt-2 max-h-48 overflow-y-auto rounded-lg border border-gray-200 dark:border-gray-700 divide-y divide-gray-100 dark:divide-gray-700">
                {itemOptions.map((item) => (
                  <button
                    key={item.item_id}
                    onClick={() => handleSelectItem(item)}
                    className="w-full px-3 py-2 text-left hover:bg-gray-50 dark:hover:bg-gray-700"
                  >
                    <div className="truncate text-sm text-gray-800 dark:text-gray-200" title={item.title}>
                      {item.title || '未命名商品'}
                    </div>
                    <div className="text-xs text-gray-400">{item.item_id}</div>
                  </button>
                ))}
              </div>
            ) : itemLoading ? (
              <p className="mt-2 text-xs text-gray-400">正在加载商品...</p>
            ) : !accountId ? (
              <p className="mt-2 text-xs text-gray-400">选择账号后自动加载该账号的在售商品</p>
            ) : itemKeyword.trim() ? (
              <p className="mt-2 text-xs text-gray-400">未找到匹配的商品，请更换关键词</p>
            ) : (
              <p className="mt-2 text-xs text-gray-400">该账号暂无在售商品，券码将绑定到所选商品</p>
            )}

            {selectedItem && selectedItem.skus.length > 1 && (
              <div className="mt-2">
                <label className="input-label">券码规格</label>
                <Select
                  value={specValue}
                  onChange={setSpecValue}
                  options={[
                    { value: '', label: '不区分规格（供无规格卡券/兜底领取）' },
                    ...selectedItem.skus.map((sku, i) => {
                      const specs = sku.specs || []
                      const first = specs[0]
                      const label = specs.map(s => `${s.name}:${s.value}`).join(' / ') || `规格${i + 1}`
                      return { value: first ? `${first.name}:${first.value}` : `__sku_${i}`, label }
                    }),
                  ]}
                />
                <FieldHint>
                  多规格商品建议按规格分批导入：自动发货时，多规格卡券只领取对应规格的券码，无规格卡券只领取不区分规格的券码
                </FieldHint>
              </div>
            )}
          </Form.Item>
        </>
      )}

      <Form.Item
        label="券码平台"
        name="platform"
        required
        rules={[{ required: true, message: '请选择券码平台' }]}
      >
        <Select
          value={platform}
          onChange={(val) => setPlatform(val || '')}
          options={GROUP_BUY_PLATFORM_OPTIONS}
          placeholder="请选择券码平台（美团 / 大众点评 / 抖音）"
        />
      </Form.Item>

            <Form.Item
        label={platform === 'dy' ? '券码与二维码内容（每行：券码 空格/Tab 二维码内容）' : '券码内容（一行一个）'}
        name="codes"
        required
        rules={[
          { required: true, message: '请粘贴券码内容' },
          {
            validator: (value) =>
              String(value ?? '').trim() ? undefined : '请粘贴券码内容',
          },
        ]}
      >
        {/* 快速导入直接落到券码输入框，点开即可粘贴 */}
        <Input.TextArea
          value={codes}
          onChange={(e) => setCodes(e.target.value)}
          autoFocus={!!preset}
          rows={8}
          placeholder={platform === 'dy'
            ? '券码与二维码内容不同时，一行一组（Tab 或空格分隔，也可直接从表格复制两列）：\n882736451029  https://v.douyin.com/xxxxxxxx\n882736451030  https://v.douyin.com/xxxxxxx'
            : 'XXXX-XXXX-XXXX-0001\nXXXX-XXXX-XXXX-0002\nXXXX-XXXX-XXXX-0003'}
          className="font-mono text-sm resize-y"
        />
        {platform === 'dy' ? (
          <FieldHint>
            抖音券请同时填写券码和二维码内容：第一列为券码（票夹图底部展示、判重），第二列为二维码内容（图片二维码编码，为空则默认同券码）。支持 Tab、空格或逗号分隔，单次最多导入 1000 个
          </FieldHint>
        ) : (
          <FieldHint>
            一行一个券码，也支持「券码 Tab/空格/逗号 二维码内容」格式；重复券码自动跳过，单次最多导入 1000 个
          </FieldHint>
        )}
      </Form.Item>

            <Form.Item
        label="备注（可选）"
      >
        <Input
          type="text"
          value={remark}
          onChange={(e) => setRemark(e.target.value)}
          placeholder="如：11月团购批次"
        />
      </Form.Item>
      </Form>
    </Modal>
  )
}
