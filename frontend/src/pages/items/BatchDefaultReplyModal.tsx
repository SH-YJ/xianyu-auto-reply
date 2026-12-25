/**
 * 批量新增默认回复弹窗组件
 *
 * 功能：
 * 1. 为当前账号下勾选的多个商品批量配置相同的默认回复（启用/只回复一次/回复类型：默认回复、API接口、站外联系方式）
 * 2. 商品选择列表支持标题/ID搜索与全选切换
 * 3. 默认回复内容支持变量与多段消息（ReplySegmentInput），可选上传回复图片（最大 5MB，所有选中商品共用）
 * 4. 站外联系方式类型使用位置聊天配置（LocationContactReplyFields），保存前校验远程URL配置
 *
 * 说明：父组件按 `open && <BatchDefaultReplyModal/>` 条件挂载本组件，
 * 关闭即卸载，表单状态随卸载自动重置（与原 open/close 时的重置逻辑等价）。
 */
import { useRef, useState } from 'react'
import { Checkbox } from '@/components/common/form/Checkbox'
import { Button } from '@/components/common/form/Button'
import { Input } from '@/components/common/form/Input'
import { Form } from '@/components/common/form/Form'
import { Modal } from '@/components/common/feedback/Modal'
import { X, Loader2, ImagePlus, MessageSquare, Search } from 'lucide-react'
import { batchSaveItemDefaultReply, uploadBatchDefaultReplyImage } from '@/api/items/items'
import { getUserSetting } from '@/api/system/settings'
import { ReplySegmentInput } from '@/components/common/form/ReplySegmentInput'
import FieldHint from '@/components/common/form/FieldHint'
import LocationContactReplyFields, { DEFAULT_LOCATION_TITLE, type LocationContactReplyValue } from '@/pages/common/LocationContactReplyFields'
import { useUIStore } from '@/store/uiStore'
import type { Item } from '@/types'

type DefaultReplyType = 'text' | 'api' | 'external_contact'

const EMPTY_LOCATION_REPLY: LocationContactReplyValue = {
  location_name: '',
  location_longitude: '',
  location_latitude: '',
  location_title: DEFAULT_LOCATION_TITLE,
  location_subtitle: '',
}

interface Props {
  selectedAccount: string
  /** 父组件的 filteredItems（当前列表数据），组件内按账号过滤展示 */
  items: Item[]
  onClose: () => void
  onSaved: () => void | Promise<void>
}

export function BatchDefaultReplyModal({ selectedAccount, items, onClose, onSaved }: Props) {
  const addToast = useUIStore((s) => s.addToast)
  const [batchDefaultReplyForm] = Form.useForm()
  const [batchSelectedItemIds, setBatchSelectedItemIds] = useState<string[]>([])
  const [batchReplyContent, setBatchReplyContent] = useState('')
  const [batchReplyImage, setBatchReplyImage] = useState('')
  const [batchReplyEnabled, setBatchReplyEnabled] = useState(true)
  const [batchReplyOnce, setBatchReplyOnce] = useState(false)
  const [batchReplyType, setBatchReplyType] = useState<DefaultReplyType>('text')
  const [batchReplyApiUrl, setBatchReplyApiUrl] = useState('')
  const [batchReplyApiTimeout, setBatchReplyApiTimeout] = useState(80)
  const [batchReplyLocation, setBatchReplyLocation] = useState<LocationContactReplyValue>(EMPTY_LOCATION_REPLY)
  const [savingBatchReply, setSavingBatchReply] = useState(false)
  const [batchItemSearch, setBatchItemSearch] = useState('')
  const [batchReplyImageUploading, setBatchReplyImageUploading] = useState(false)
  const batchReplyImageInputRef = useRef<HTMLInputElement>(null)

  // 切换商品选择
  const toggleBatchItemSelect = (itemId: string) => {
    setBatchSelectedItemIds((prev) => {
      if (prev.includes(itemId)) {
        return prev.filter((id) => id !== itemId)
      } else {
        return [...prev, itemId]
      }
    })
  }

  // 全选/取消全选
  const toggleBatchSelectAll = () => {
    const currentAccountItems = items.filter((item) => item.cookie_id === selectedAccount)
    if (batchSelectedItemIds.length === currentAccountItems.length) {
      setBatchSelectedItemIds([])
    } else {
      setBatchSelectedItemIds(currentAccountItems.map((item) => item.item_id))
    }
  }

  // 保存批量默认回复
  const handleSaveBatchDefaultReply = async () => {
    if (!selectedAccount) {
      addToast({ type: 'warning', message: '请先选择账号' })
      return
    }
    if (batchSelectedItemIds.length === 0) {
      addToast({ type: 'warning', message: '请选择至少一个商品' })
      return
    }
    // Ant 风格：提交时统一校验，错误直接显示在对应控件下方
    if (!batchDefaultReplyForm.validate()) {
      return
    }
    if (batchReplyType === 'external_contact') {
      const [remoteUrl, remoteSecret] = await Promise.all([
        getUserSetting('location_chat.remote_url'),
        getUserSetting('location_chat.remote_secret_key'),
      ])
      if (!remoteUrl.success || !remoteUrl.value?.trim() || !remoteSecret.success || !remoteSecret.value?.trim()) {
        addToast({ type: 'warning', message: '请先到个人设置的远程URL配置中填写位置聊天远程URL和秘钥' })
        return
      }
      if (!batchReplyLocation.location_name || !batchReplyLocation.location_longitude || !batchReplyLocation.location_latitude) {
        addToast({ type: 'warning', message: '请选择带经纬度的定位信息' })
        return
      }
      if (!batchReplyLocation.location_title.trim()) {
        setBatchReplyLocation((current) => ({ ...current, location_title: DEFAULT_LOCATION_TITLE }))
      }
    }

    setSavingBatchReply(true)
    try {
      const result = await batchSaveItemDefaultReply(selectedAccount, {
        item_ids: batchSelectedItemIds,
        reply_content: batchReplyContent,
        reply_image: batchReplyImage,
        enabled: batchReplyEnabled,
        reply_once: batchReplyOnce,
        reply_type: batchReplyType,
        api_url: batchReplyApiUrl,
        api_timeout: batchReplyApiTimeout,
        ...batchReplyLocation,
        location_title: batchReplyLocation.location_title.trim() || DEFAULT_LOCATION_TITLE,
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
      setSavingBatchReply(false)
    }
  }

  // 上传批量默认回复图片
  const handleBatchReplyImageUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0]
    if (!file || !selectedAccount) return

    if (!file.type.startsWith('image/')) {
      addToast({ type: 'error', message: '只支持上传图片文件' })
      return
    }

    if (file.size > 5 * 1024 * 1024) {
      addToast({ type: 'error', message: '图片大小不能超过5MB' })
      return
    }

    try {
      setBatchReplyImageUploading(true)
      const result = await uploadBatchDefaultReplyImage(selectedAccount, file)
      if (result.success && result.image_url) {
        setBatchReplyImage(result.image_url)
        addToast({ type: 'success', message: '图片上传成功' })
      } else {
        addToast({ type: 'error', message: result.message || '图片上传失败' })
      }
    } catch {
      addToast({ type: 'error', message: '图片上传失败' })
    } finally {
      setBatchReplyImageUploading(false)
      if (batchReplyImageInputRef.current) {
        batchReplyImageInputRef.current.value = ''
      }
    }
  }

  return (
        <Modal
      open
      title={
        <>
          <div>
                      <h2 className="modal-title flex items-center gap-2">
                        <MessageSquare className="w-5 h-5 text-purple-500" />
                        批量新增默认回复
                      </h2>
                      <p className="text-sm text-gray-500 mt-1">
                        为多个商品配置相同的默认回复
                      </p>
                    </div>
        </>
      }
      onCancel={onClose}
      className="max-w-2xl"
      bodyClassName="space-y-4"
      footer={
        <>
          <Button type="default" onClick={onClose} disabled={savingBatchReply}>
            取消
          </Button>
          <Button type="primary"
            onClick={handleSaveBatchDefaultReply}
            disabled={savingBatchReply || batchSelectedItemIds.length === 0}
          >
            {savingBatchReply ? (
              <span className="flex items-center gap-2">
                <Loader2 className="w-4 h-4 animate-spin" />
                保存中...
              </span>
            ) : (
              `保存 (${batchSelectedItemIds.length})`
            )}
          </Button>
        </>
      }
    >
                <Form form={batchDefaultReplyForm}>
                {/* 商品选择区域 */}
                <div className="input-group">
                  <div className="flex items-center justify-between mb-2">
                    <label className="input-label mb-0">选择商品</label>
                    <Button type="ghost"
                      onClick={toggleBatchSelectAll}
                      className="text-sm text-blue-600 hover:text-blue-700"
                    >
                      {batchSelectedItemIds.length === items.filter((item) => item.cookie_id === selectedAccount).length
                        ? '取消全选'
                        : '全选'}
                    </Button>
                  </div>
                  {/* 商品搜索框 */}
                  <div className="relative mb-2">
                    <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-gray-400" />
                    <Input
                      type="text"
                      value={batchItemSearch}
                      onChange={(e) => setBatchItemSearch(e.target.value)}
                      placeholder="搜索商品标题或ID..."
                      className="pl-9 py-2 text-sm"
                    />
                  </div>
                  <div className="border border-gray-200 dark:border-gray-700 rounded-lg max-h-48 overflow-y-auto">
                    {items
                      .filter((item) => item.cookie_id === selectedAccount)
                      .filter((item) => {
                        if (!batchItemSearch) return true
                        const search = batchItemSearch.toLowerCase()
                        const title = (item.item_title || item.title || '').toLowerCase()
                        return title.includes(search) || item.item_id.includes(search)
                      }).length === 0 ? (
                      <div className="p-4 text-center text-gray-500">
                        {batchItemSearch ? '未找到匹配的商品' : '当前账号暂无商品'}
                      </div>
                    ) : (
                      items
                        .filter((item) => item.cookie_id === selectedAccount)
                        .filter((item) => {
                          if (!batchItemSearch) return true
                          const search = batchItemSearch.toLowerCase()
                          const title = (item.item_title || item.title || '').toLowerCase()
                          return title.includes(search) || item.item_id.includes(search)
                        })
                        .map((item) => (
                          <label
                            key={item.item_id}
                            className="flex items-center gap-3 p-3 hover:bg-gray-50 dark:hover:bg-gray-800 cursor-pointer border-b border-gray-100 dark:border-gray-700 last:border-b-0"
                          >
                            <Checkbox
                              checked={batchSelectedItemIds.includes(item.item_id)}
                              onChange={() => toggleBatchItemSelect(item.item_id)}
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
                    已选择 {batchSelectedItemIds.length} 个商品
                  </FieldHint>
                </div>

                {/* 启用开关 */}
                <div className="flex items-center gap-3">
                  <Checkbox
                    id="batchReplyEnabled"
                    checked={batchReplyEnabled}
                    onChange={(e) => setBatchReplyEnabled(e.target.checked)}
                  />
                  <label htmlFor="batchReplyEnabled" className="font-medium text-gray-900 dark:text-white">
                    启用默认回复
                  </label>
                </div>

                {/* 回复类型选择 */}
                                <Form.Item
                  label="回复类型"
                >
                  <div className="flex gap-2">
                    {([
                      { value: 'text', label: '默认回复' },
                      { value: 'api', label: 'API接口' },
                      { value: 'external_contact', label: '站外联系方式' },
                    ] as const).map((opt) => (
                      <Button type="ghost"
                        key={opt.value}
                        
                        onClick={() => setBatchReplyType(opt.value)}
                        disabled={!batchReplyEnabled}
                        className={`flex-1 px-3 py-2 rounded-lg text-sm font-medium transition-colors border disabled:opacity-50 disabled:cursor-not-allowed ${
                          batchReplyType === opt.value
                            ? 'bg-purple-600 text-white border-purple-600'
                            : 'bg-white dark:bg-slate-700 text-slate-600 dark:text-slate-300 border-slate-300 dark:border-slate-600 hover:border-purple-400'
                        }`}
                      >
                        {opt.label}
                      </Button>
                    ))}
                  </div>
                </Form.Item>

                {/* API 接口配置（仅 API 类型显示） */}
                {batchReplyType === 'api' && (
                  <>
                                        <Form.Item
                      label="API 地址"
                      name="apiUrl"
                      required
                      rules={[
                        { required: true, message: '请输入 API 地址' },
                        { pattern: /^https?:\/\//, message: '请输入以 http:// 或 https:// 开头的地址' },
                      ]}
                    >
                      <Input
                        type="text"
                        value={batchReplyApiUrl}
                        onChange={(e) => setBatchReplyApiUrl(e.target.value)}
                        placeholder="https://example.com/api/reply"
                        disabled={!batchReplyEnabled}
                      />
                    </Form.Item>
                                        <Form.Item
                      label="超时时间（秒）"
                    >
                      <Input
                        type="number"
                        min={1}
                        max={120}
                        value={batchReplyApiTimeout}
                        onChange={(e) => setBatchReplyApiTimeout(Number(e.target.value) || 80)}
                        placeholder="80"
                        disabled={!batchReplyEnabled}
                      />
                    </Form.Item>
                    <div className="p-3 bg-purple-50 dark:bg-purple-900/20 rounded-lg space-y-2">
                      <p className="text-xs text-purple-600 dark:text-purple-400">
                        <strong>调用说明：</strong>触发默认回复时，系统会向上述地址发起 <code className="bg-purple-100 dark:bg-purple-800 px-1 rounded">POST</code> 请求，请求体为 JSON：
                      </p>
                      <pre className="text-xs bg-purple-100 dark:bg-purple-800 p-2 rounded overflow-x-auto whitespace-pre-wrap break-all">{`{
        "account_id": "闲鱼账号标识",
        "message": "买家发来的消息内容"
      }`}</pre>
                      <p className="text-xs text-purple-600 dark:text-purple-400">
                        <strong>返回格式：</strong>兼容以下两种，任选其一：
                      </p>
                      <pre className="text-xs bg-purple-100 dark:bg-purple-800 p-2 rounded overflow-x-auto whitespace-pre-wrap break-all">{`// 方式一：JSON
      { "success": true, "reply": "要发送给买家的内容" }

      // 方式二：纯文本
      要发送给买家的内容`}</pre>
                      <p className="text-xs text-amber-600 dark:text-amber-400">
                        返回内容支持用 <code className="bg-purple-100 dark:bg-purple-800 px-1 rounded">######</code> 分隔为多条消息依次发送。所有选中商品将使用相同的 API 配置。接口调用失败、超时或返回空内容时，将不发送任何回复。
                      </p>
                    </div>
                  </>
                )}

                {batchReplyType === 'external_contact' && (
                  <LocationContactReplyFields
                    value={batchReplyLocation}
                    onChange={setBatchReplyLocation}
                    disabled={!batchReplyEnabled}
                  />
                )}

                {/* 回复内容（API 类型时隐藏） */}
                {batchReplyType === 'text' && (
                                <Form.Item
                  label="回复内容"
                  name="replyContent"
                  rules={[
                    {
                      validator: (value) => {
                        if (String(value ?? '').trim() || batchReplyImage.trim()) return undefined
                        return '请输入回复内容或上传图片'
                      },
                    },
                  ]}
                >
                  <ReplySegmentInput
                    value={batchReplyContent}
                    onChange={setBatchReplyContent}
                    placeholder="输入默认回复内容"
                    disabled={!batchReplyEnabled}
                  />
                  <FieldHint>
                    每条输入框对应一条独立消息，按顺序依次发送，可点击「添加一条消息」继续添加<br />
                    支持变量：{'{send_user_name}'} 用户昵称、{'{send_user_id}'} 用户ID、{'{send_message}'} 用户消息内容、{'{item_id}'} 商品ID
                  </FieldHint>
                </Form.Item>
                )}

                {/* 图片上传（API 类型时隐藏） */}
                {batchReplyType === 'text' && (
                                <Form.Item
                  label="回复图片（可选）"
                >
                  <input
                    ref={batchReplyImageInputRef}
                    type="file"
                    accept="image/*"
                    onChange={handleBatchReplyImageUpload}
                    className="hidden"
                    disabled={!batchReplyEnabled}
                  />
                  {batchReplyImage ? (
                    <div className="relative inline-block">
                      <img
                        src={batchReplyImage}
                        alt="回复图片"
                        className="max-w-[200px] max-h-[150px] rounded-lg border border-slate-200 dark:border-slate-700"
                      />
                      <Button type="ghost"
                        onClick={() => setBatchReplyImage('')}
                        disabled={!batchReplyEnabled}
                        className="!p-0 absolute -top-2 -right-2 w-6 h-6 bg-red-500 text-white rounded-full flex items-center justify-center hover:bg-red-600 disabled:opacity-50"
                      >
                        <X className="w-3 h-3" />
                      </Button>
                    </div>
                  ) : (
                    <Button type="ghost"
                      onClick={() => batchReplyImageInputRef.current?.click()}
                      disabled={batchReplyImageUploading || !batchReplyEnabled}
                      className="flex items-center gap-2 px-4 py-2 border-2 border-dashed border-slate-300 dark:border-slate-600 rounded-lg hover:border-purple-500 dark:hover:border-purple-400 transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
                    >
                      {batchReplyImageUploading ? (
                        <>
                          <Loader2 className="w-4 h-4 animate-spin" />
                          <span className="text-sm text-slate-500">上传中...</span>
                        </>
                      ) : (
                        <>
                          <ImagePlus className="w-4 h-4 text-slate-400" />
                          <span className="text-sm text-slate-500">点击上传图片</span>
                        </>
                      )}
                    </Button>
                  )}
                  <FieldHint>支持 JPG、PNG、GIF 格式，最大 5MB，所有选中商品将使用相同图片</FieldHint>
                  <p className="text-xs text-amber-600 dark:text-amber-400 mt-1">
                    发送顺序：如果同时配置了图片和文字，将先发送图片，再发送文字内容
                  </p>
                </Form.Item>
                )}

                {/* 只回复一次 */}
                <div className="flex items-center gap-3">
                  <Checkbox
                    id="batchReplyOnce"
                    checked={batchReplyOnce}
                    onChange={(e) => setBatchReplyOnce(e.target.checked)}
                    disabled={!batchReplyEnabled}
                  />
                  <label htmlFor="batchReplyOnce" className="text-gray-700 dark:text-gray-300">
                    只回复一次（同一用户咨询该商品只回复一次）
                  </label>
                </div>

                {/* 说明 */}
                <div className="p-3 bg-purple-50 dark:bg-purple-900/20 rounded-lg text-sm text-purple-600 dark:text-purple-400">
                  <strong>说明：</strong>
                  <ul className="list-disc list-inside mt-1 space-y-1">
                    <li>已存在配置的商品将被更新，不存在的将新增</li>
                    <li>商品默认回复优先级高于账号默认回复</li>
                  </ul>
                </div>
                </Form>
    </Modal>
  )
}
