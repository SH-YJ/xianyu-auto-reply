/**
 * 卡券编辑/复制弹窗组件
 * 
 * 功能：编辑卡券或复制卡券（预填数据，新建模式）
 * 参照商品管理中的发货配置编辑弹窗
 */
import { useState, useEffect, useRef } from 'react'
import { Checkbox } from '@/components/common/form/Checkbox'
import { Button } from '@/components/common/form/Button'
import { Input } from '@/components/common/form/Input'
import NumberInput from '@/components/common/form/NumberInput'
import { Modal } from '@/components/common/feedback/Modal'
import type { FormEvent, ChangeEvent } from 'react'
import { X, Loader2, ImagePlus, Search } from 'lucide-react'
import { updateCard, createCard, uploadCardImage, getCard, type CardData } from '@/api/cards/cards'
import { getItems, getItemsPaginated } from '@/api/items/items'
import { getAccountDetails } from '@/api/accounts/accounts'
import type { Item, ItemSku, AccountDetail } from '@/types'
import { useUIStore } from '@/store/uiStore'
import { useAuthStore } from '@/store/authStore'
import { Select } from '@/components/common/form/Select'
import FieldHint from '@/components/common/form/FieldHint'
import { getSystemSettings } from '@/api/system/settings'
import { getApiErrorMessage } from '@/utils/apiError'

// 卡券类型选项
const cardTypeOptions = [
  { value: 'text', label: '固定文字' },
  { value: 'data', label: '批量数据' },
  { value: 'api', label: 'API接口' },
  { value: 'image', label: '图片' },
  { value: 'group_buy', label: '团购券码' },
]

// 请求方法选项
const apiMethodOptions = [
  { value: 'GET', label: 'GET' },
  { value: 'POST', label: 'POST' },
]

// POST 请求可用参数
const postParams = [
  { name: 'order_id', desc: '订单编号' },
  { name: 'item_id', desc: '商品编号' },
  { name: 'item_detail', desc: '商品详情' },
  { name: 'order_amount', desc: '订单金额' },
  { name: 'order_quantity', desc: '订单数量' },
  { name: 'spec_name', desc: '规格名称' },
  { name: 'spec_value', desc: '规格值' },
  { name: 'cookie_id', desc: 'cookies账号id' },
  { name: 'buyer_id', desc: '买家id' },
]

// 卡券表单数据类型
interface CardFormData {
  name: string
  type: 'api' | 'text' | 'data' | 'image' | 'group_buy' | ''
  apiUrl: string
  apiMethod: 'GET' | 'POST'
  /** 超时秒数，表单内保留原始字符串，便于清空重填 */
  apiTimeout: string
  apiHeaders: string
  apiParams: string
  apiResponseField: string
  textContent: string
  dataContent: string
  imageUrls: string[]
  /** 延时秒数，表单内保留原始字符串，便于清空重填 */
  delaySeconds: string
  useNoLogisticsForm: boolean
  price: string
  isDockable: boolean
  feePayer: string
  minPrice: string
  dockVisibility: string
  description: string
  isMultiSpec: boolean
  specName: string
  specValue: string
  /** 团购券码库存预警阈值，表单内保留原始字符串，便于清空重填 */
  lowStockThreshold: string
}

interface CardFormModalProps {
  /** 编辑模式时传入卡券ID，复制/新建模式为null */
  cardId: number | null
  /** 初始表单数据 */
  initialData: CardFormData
  /** 关闭弹窗回调 */
  onClose: () => void
  /** 保存成功后回调 */
  onSaved: () => void
}

/** 从CardData生成表单初始数据（编辑模式） */
export function cardToFormData(card: CardData): CardFormData {
  let imageUrlsList: string[] = []
  if (card.image_urls && card.image_urls.length > 0) {
    imageUrlsList = card.image_urls
  } else if (card.image_url) {
    imageUrlsList = [card.image_url]
  }
  return {
    name: card.name || '',
    type: card.type || '',
    apiUrl: card.api_config?.url || '',
    apiMethod: (card.api_config?.method as 'GET' | 'POST') || 'GET',
    apiTimeout: String(card.api_config?.timeout || 60),
    apiHeaders: card.api_config?.headers || '',
    apiParams: card.api_config?.params || '',
    apiResponseField: card.api_config?.response_field || '',
    textContent: card.text_content || '',
    dataContent: card.data_content || '',
    imageUrls: imageUrlsList,
    delaySeconds: String(card.delay_seconds || 0),
    useNoLogisticsForm: card.use_no_logistics_form || false,
    price: card.price || '',
    isDockable: card.is_dockable || false,
    feePayer: card.fee_payer || '',
    minPrice: card.min_price || '',
    dockVisibility: card.dock_visibility || 'public',
    description: card.description || '',
    isMultiSpec: card.is_multi_spec || false,
    specName: card.spec_name || '',
    specValue: card.spec_value || '',
    lowStockThreshold: String(card.low_stock_threshold ?? 3),
  }
}

/** 从CardData生成表单初始数据（复制模式，名称为空） */
export function cardToCopyFormData(card: CardData): CardFormData {
  const data = cardToFormData(card)
  data.name = ''
  return data
}

/** 空表单初始数据 */
export const emptyCardFormData: CardFormData = {
  name: '',
  type: 'text',
  apiUrl: '',
  apiMethod: 'GET',
  apiTimeout: '60',
  apiHeaders: '',
  apiParams: '',
  apiResponseField: '',
  textContent: '',
  dataContent: '',
  imageUrls: [],
  delaySeconds: '0',
  useNoLogisticsForm: false,
  price: '',
  isDockable: false,
  feePayer: '',
  minPrice: '',
  dockVisibility: 'public',
  description: '',
  isMultiSpec: false,
  specName: '',
  specValue: '',
  lowStockThreshold: '3',
}

export function CardFormModal({ cardId, initialData, onClose, onSaved }: CardFormModalProps) {
  const addToast = useUIStore((s) => s.addToast)
  const user = useAuthStore(state => state.user)
  const [formData, setFormData] = useState<CardFormData>(initialData)
  const [saving, setSaving] = useState(false)
  const [feeRate, setFeeRate] = useState('')
  const [feeType, setFeeType] = useState('fixed')
  // 延时发货时间：失焦/提交后才提示为空，超出上限则即时提示
  const [delayTouched, setDelayTouched] = useState(false)
  const delayInputRef = useRef<HTMLInputElement>(null)
  const apiUrlInputRef = useRef<HTMLInputElement>(null)
  const apiTimeoutInputRef = useRef<HTMLInputElement>(null)

  // 获取系统设置中的分销手续费
  useEffect(() => {
    getSystemSettings().then(res => {
      if (res.success && res.data) {
        setFeeRate(res.data['distribution.fee_rate'] as string || '0')
        setFeeType(res.data['distribution.fee_type'] as string || 'fixed')
      }
    })
  }, [])

  const isEditMode = cardId !== null

  // 延时发货时间：只接受 0-3600 的整数秒；为空时等失焦/提交后再提示，避免边删边报错
  const delayText = formData.delaySeconds.trim()
  const delayNumber = Number(delayText)
  const delayError = delayText === ''
    ? (delayTouched ? '请输入延时秒数，0 表示立即发货' : '')
    : !Number.isInteger(delayNumber) || delayNumber < 0
      ? '请输入 0 - 3600 之间的整数秒'
      : delayNumber > 3600
        ? `最多 3600 秒（1 小时），当前 ${delayNumber} 秒`
        : ''

  // 团购券码库存预警阈值：只接受 0 及以上的整数张
  const lowStockThresholdText = formData.lowStockThreshold.trim()
  const lowStockThresholdNumber = Number(lowStockThresholdText)
  const lowStockThresholdError = formData.type !== 'group_buy'
    ? ''
    : lowStockThresholdText === ''
      ? '请输入库存预警阈值，默认 3 张'
      : !Number.isInteger(lowStockThresholdNumber) || lowStockThresholdNumber < 0
        ? '请输入 0 及以上的整数张'
        : ''

  // API 地址/超时时间：去掉原生 type=url / number 校验，统一由 FieldHint 提示
  const apiUrlText = formData.apiUrl.trim()
  const apiUrlError = formData.type === 'api' && apiUrlText !== '' && !/^https?:\/\/\S+$/i.test(apiUrlText)
    ? '请输入以 http:// 或 https:// 开头的完整接口地址'
    : ''
  const apiTimeoutText = formData.apiTimeout.trim()
  const apiTimeoutNumber = Number(apiTimeoutText)
  const apiTimeoutError = formData.type === 'api'
    && (apiTimeoutText === '' || !Number.isInteger(apiTimeoutNumber) || apiTimeoutNumber < 1)
    ? '超时时间需为不小于 1 的整数秒'
    : ''

  // ==================== 团购券码：券码卡池选择 ====================
  const [gbAccounts, setGbAccounts] = useState<AccountDetail[]>([])
  const [gbAccountId, setGbAccountId] = useState('')
  const [gbItemKeyword, setGbItemKeyword] = useState('')
  // 所选账号的商品一次性载入，搜索框只在前端按商品ID/标题过滤（与关键词回复页一致）
  const [gbAllItems, setGbAllItems] = useState<Item[]>([])
  const [gbItemLoading, setGbItemLoading] = useState(false)
  const [gbSelectedItem, setGbSelectedItem] = useState<{ item_id: string; title: string; skus: ItemSku[] } | null>(null)
  // 商品加载请求序号与当前账号引用：切换账号后丢弃旧账号的过期响应
  const gbItemsRequestSeqRef = useRef(0)
  const gbAccountIdRef = useRef(gbAccountId)

  // 切到团购券码类型时加载账号列表
  useEffect(() => {
    if (formData.type !== 'group_buy' || gbAccounts.length > 0) return
    getAccountDetails()
      .then(setGbAccounts)
      .catch(() => {})
  }, [formData.type, gbAccounts.length])

  const gbAccountOptions = [
...gbAccounts.map(a => ({
      value: a.id,
      label: a.note ? `${a.id} (${a.note})` : a.id,
      key: a.pk?.toString() || a.id,
    })),
  ]

  // 编辑模式：从卡券自身字段预载券码卡池（pool_account_id + pool_item_id），不改关联的适用商品
  useEffect(() => {
    if (!isEditMode || formData.type !== 'group_buy' || !cardId) return
    let cancelled = false
    getCard(cardId)
      .then(card => {
        if (cancelled || !card) return
        const poolItemId = card.pool_item_id || ''
        const poolAccId = card.pool_account_id || ''
        if (poolAccId) {
          setGbAccountId(poolAccId)
          void loadGbItems(poolAccId)
        }
        if (!poolItemId) return
        setGbSelectedItem({ item_id: poolItemId, title: '', skus: [] })
        // 尽力按商品ID反查标题/规格，仅用于展示与切换规格
        return getItemsPaginated(1, 5, undefined, { keyword: poolItemId })
          .then(r => {
            if (cancelled) return
            const hit = (r.data || []).find(i => i.item_id === poolItemId)
            if (hit) {
              setGbSelectedItem(prev => prev && prev.item_id === poolItemId
                ? { item_id: poolItemId, title: hit.title || hit.item_title || '', skus: hit.item_sku_list || [] }
                : prev)
            }
          })
          .catch(() => {})
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cardId, formData.type])

  // 切换账号：清空上一账号的商品、已选商品与搜索词，选中后一次性预载该账号全部商品
  const handleGbAccountChange = (value: string) => {
    setGbAccountId(value)
    gbAccountIdRef.current = value
    setGbSelectedItem(null)
    setGbAllItems([])
    setGbItemKeyword('')
    if (value) void loadGbItems(value)
  }

  // 一次性载入所选账号的商品，供搜索框在前端过滤（避免每次搜索都请求后端）
  const loadGbItems = async (accountId: string) => {
    const seq = ++gbItemsRequestSeqRef.current
    gbAccountIdRef.current = accountId
    try {
      setGbItemLoading(true)
      const res = await getItems(accountId)
      // 过期响应（已切换账号或发起了更新的请求）：不覆盖当前状态
      if (seq !== gbItemsRequestSeqRef.current || gbAccountIdRef.current !== accountId) return
      setGbAllItems(res.data || [])
    } catch {
      if (seq !== gbItemsRequestSeqRef.current || gbAccountIdRef.current !== accountId) return
      addToast({ type: 'error', message: '加载商品失败' })
      setGbAllItems([])
    } finally {
      if (seq === gbItemsRequestSeqRef.current) setGbItemLoading(false)
    }
  }

  // 在售商品按搜索词前端过滤：匹配商品ID或标题（口径同关键词回复页）
  const gbItemOptions = gbAllItems.filter((item) => {
    if (item.item_status === 'off_shelf') return false
    const keyword = gbItemKeyword.trim().toLowerCase()
    if (!keyword) return true
    const title = (item.title || item.item_title || '').toLowerCase()
    return title.includes(keyword) || item.item_id.toLowerCase().includes(keyword)
  })

  // 选中商品：名称按「团购券码-账号备注-商品名称」自动拼接；
  // 多规格商品自动开启多规格并填入首个规格组合（可点规格 chips 切换）
  const handleSelectGbItem = (item: Item) => {
    const title = item.title || item.item_title || ''
    const skus = item.item_sku_list || []
    setGbSelectedItem({ item_id: item.item_id, title, skus })
    const account = gbAccounts.find(a => a.id === gbAccountId)
    const accountLabel = account?.note || gbAccountId || ''
    const namePrefix = accountLabel ? `团购券码-${accountLabel}-` : '团购券码-'
    updateField('name', `${namePrefix}${title}`.slice(0, 250))
    if (skus.length > 1) {
      const first = (skus[0].specs || [])[0]
      if (first) {
        updateField('isMultiSpec', true)
        updateField('specName', first.name)
        updateField('specValue', first.value)
      }
    } else {
      updateField('isMultiSpec', false)
      updateField('specName', '')
      updateField('specValue', '')
    }
  }

  // 点击规格组合 chip：填入该组合的规格名/值
  const handlePickGbSpec = (sku: ItemSku) => {
    const first = (sku.specs || [])[0]
    if (first) {
      updateField('isMultiSpec', true)
      updateField('specName', first.name)
      updateField('specValue', first.value)
    }
  }

  // 更新表单字段
  const updateField = <K extends keyof CardFormData>(field: K, value: CardFormData[K]) => {
    setFormData(prev => ({ ...prev, [field]: value }))
  }

  // 插入POST参数
  const insertParam = (paramName: string) => {
    const currentParams = formData.apiParams.trim()
    let jsonObj: Record<string, string> = {}
    if (currentParams && currentParams !== '{}') {
      try {
        jsonObj = JSON.parse(currentParams)
      } catch {
        // 解析失败，使用空对象
      }
    }
    jsonObj[paramName] = `{${paramName}}`
    updateField('apiParams', JSON.stringify(jsonObj, null, 2))
    addToast({ type: 'success', message: `已添加参数 ${paramName}` })
  }

  // 验证表单
  const validateForm = (): boolean => {
    if (!formData.name.trim()) {
      addToast({ type: 'warning', message: '请输入卡券名称' })
      return false
    }
    if (!formData.type) {
      addToast({ type: 'warning', message: '请选择卡券类型' })
      return false
    }
    if (formData.type === 'group_buy' && (!gbSelectedItem || !gbAccountId)) {
      addToast({ type: 'warning', message: '团购券码卡券请选择券码卡池（选择所属账号与商品）' })
      return false
    }
    if (formData.type === 'group_buy' && lowStockThresholdError) {
      addToast({ type: 'warning', message: lowStockThresholdError })
      return false
    }
    if (formData.type === 'api') {
      if (!apiUrlText) {
        addToast({ type: 'warning', message: '请输入API地址' })
        requestAnimationFrame(() => {
          apiUrlInputRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' })
          apiUrlInputRef.current?.focus({ preventScroll: true })
        })
        return false
      }
      if (!/^https?:\/\/\S+$/i.test(apiUrlText)) {
        requestAnimationFrame(() => {
          apiUrlInputRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' })
          apiUrlInputRef.current?.focus({ preventScroll: true })
        })
        return false
      }
      if (!apiTimeoutText || !Number.isInteger(apiTimeoutNumber) || apiTimeoutNumber < 1) {
        requestAnimationFrame(() => {
          apiTimeoutInputRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' })
          apiTimeoutInputRef.current?.focus({ preventScroll: true })
        })
        return false
      }
    }
    if (formData.type === 'text' && !formData.textContent.trim()) {
      addToast({ type: 'warning', message: '请输入固定文字内容' })
      return false
    }
    if (formData.type === 'data' && !formData.dataContent.trim()) {
      addToast({ type: 'warning', message: '请输入批量数据' })
      return false
    }
    if (formData.isMultiSpec && (!formData.specName.trim() || !formData.specValue.trim())) {
      addToast({ type: 'warning', message: '多规格卡券必须填写规格名称和规格值' })
      return false
    }
    // 延时发货时间：0-3600 的整数秒（不再依赖浏览器原生校验气泡）
    if (!delayText || !Number.isInteger(delayNumber) || delayNumber < 0 || delayNumber > 3600) {
      setDelayTouched(true)
      requestAnimationFrame(() => {
        delayInputRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' })
        delayInputRef.current?.focus({ preventScroll: true })
      })
      return false
    }
    // 对接价格校验
    if (formData.isDockable) {
      if (!formData.price.trim()) {
        addToast({ type: 'warning', message: '勾选可对接时，对接价格必填' })
        return false
      }
      if (!formData.feePayer) {
        addToast({ type: 'warning', message: '勾选可对接时，手续费支付方式必选' })
        return false
      }
      if (!formData.dockVisibility) {
        addToast({ type: 'warning', message: '勾选可对接时，对接类型必选' })
        return false
      }
    }
    if (formData.price.trim()) {
      const priceVal = Number(formData.price.trim())
      if (isNaN(priceVal) || priceVal <= 0) {
        addToast({ type: 'warning', message: '对接价格必须是大于0的数字' })
        return false
      }
      if (!/^\d+(\.\d{1,2})?$/.test(formData.price.trim())) {
        addToast({ type: 'warning', message: '对接价格最多保留两位小数' })
        return false
      }
    }
    // 最低售价校验（可为空，有值时必须大于0、最多2位小数）
    if (formData.minPrice.trim()) {
      const minPriceVal = Number(formData.minPrice.trim())
      if (isNaN(minPriceVal) || minPriceVal <= 0) {
        addToast({ type: 'warning', message: '最低售价必须是大于0的数字' })
        return false
      }
      if (!/^\d+(\.\d{1,2})?$/.test(formData.minPrice.trim())) {
        addToast({ type: 'warning', message: '最低售价最多保留两位小数' })
        return false
      }
    }
    // 非图片类型卡券填写备注时，{DELIVERY_CONTENT} 为必填变量，其他变量可选
    if (formData.type !== 'image' && formData.type !== 'group_buy' && formData.description.trim()) {
      if (!formData.description.includes('{DELIVERY_CONTENT}')) {
        addToast({ type: 'warning', message: '非图片类型卡券的备注中必须包含 {DELIVERY_CONTENT} 变量' })
        return false
      }
    }
    if (formData.apiHeaders.trim()) {
      try { JSON.parse(formData.apiHeaders) } catch {
        addToast({ type: 'warning', message: '请求头格式错误，请输入有效的JSON' })
        return false
      }
    }
    if (formData.apiParams.trim()) {
      try { JSON.parse(formData.apiParams) } catch {
        addToast({ type: 'warning', message: '请求参数格式错误，请输入有效的JSON' })
        return false
      }
    }
    return true
  }

  // 提交表单
  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault()
    if (!validateForm()) return

    setSaving(true)
    try {
      // 非团购券码类型：新建时名称自动拼上当前登录用户名（已带前缀则不重复）
      let finalName = formData.name.trim()
      if (formData.type !== 'group_buy' && !isEditMode) {
        const username = user?.username || ''
        if (username && finalName && !finalName.startsWith(`${username}-`)) {
          finalName = `${username}-${finalName}`
        }
      }
      const cardData: Partial<CardData> = {
        name: finalName.slice(0, 250),
        type: formData.type as 'api' | 'text' | 'data' | 'image' | 'group_buy',
        description: formData.description.trim() || undefined,
        enabled: true,
        delay_seconds: Number(formData.delaySeconds),
        use_no_logistics_form: formData.type === 'text' && formData.useNoLogisticsForm,
        price: formData.price.trim() || null,
        is_dockable: formData.type === 'group_buy' ? false : formData.isDockable,
        fee_payer: formData.isDockable ? formData.feePayer : null,
        min_price: formData.isDockable ? (formData.minPrice.trim() || null) : null,
        dock_visibility: formData.isDockable ? formData.dockVisibility : null,
        is_multi_spec: formData.isMultiSpec,
        spec_name: formData.isMultiSpec ? formData.specName.trim() : undefined,
        spec_value: formData.isMultiSpec ? formData.specValue.trim() : undefined,
        low_stock_threshold: formData.type === 'group_buy'
          ? Number(formData.lowStockThreshold)
          : undefined,
      }

      // 团购券码：提交券码卡池（固定池）；适用商品绑定由「关联商品」/商品侧「关联卡券」独立维护
      if (formData.type === 'group_buy' && gbSelectedItem) {
        cardData.pool_item_id = gbSelectedItem.item_id
        cardData.pool_account_id = gbAccountId || undefined
        cardData.pool_item_title = gbSelectedItem.title || undefined
      }

      if (formData.type === 'api') {
        cardData.api_config = {
          url: formData.apiUrl.trim(),
          method: formData.apiMethod,
          timeout: Number(formData.apiTimeout),
          headers: formData.apiHeaders.trim() || undefined,
          params: formData.apiParams.trim() || undefined,
          response_field: formData.apiResponseField.trim() || undefined,
        }
      } else if (formData.type === 'text') {
        cardData.text_content = formData.textContent.trim()
      } else if (formData.type === 'data') {
        cardData.data_content = formData.dataContent.trim()
      }

      if (formData.imageUrls.length > 0) {
        cardData.image_urls = formData.imageUrls
      }

      if (isEditMode) {
        const updRes = await updateCard(String(cardId), cardData)
        // 失败时后端是 HTTP 200 + {success:false}，不抛异常，必须显式判断
        if (updRes.success === false) {
          addToast({ type: 'error', message: updRes.message || '更新卡券失败' })
          return
        }
      } else {
        const res = await createCard(cardData as Parameters<typeof createCard>[0])
        if (res.success === false || !res.id) {
          addToast({ type: 'error', message: res.message || '创建卡券失败' })
          return
        }
      }
      // 团购券码：卡池已在 create/update 接口落库；新建卡后端默认把池商品作为首个适用商品绑定，不再覆盖关联表

      addToast({ type: 'success', message: isEditMode ? '卡券更新成功' : '卡券创建成功' })

      onSaved()
      onClose()
    } catch (error) {
      // 后端拒绝（重名 / 该商品已有团购券码卡等）时把具体原因透出
      addToast({
        type: 'error',
        message: getApiErrorMessage(error, isEditMode ? '更新卡券失败' : '创建卡券失败'),
      })
    } finally {
      setSaving(false)
    }
  }

  return (
        <Modal
      open
      title={<>
{isEditMode ? '编辑卡券' : '新建卡券'}
</>}
      onCancel={onClose}
      className="max-w-2xl max-h-[90vh] overflow-y-auto"
      bodyClassName="space-y-4"
      footer={
        <>
          <Button type="default" onClick={onClose} disabled={saving}>
            取消
          </Button>
          <Button type="primary" onClick={handleSubmit} disabled={saving}>
            {saving ? (
              <span className="flex items-center gap-2">
                <Loader2 className="w-4 h-4 animate-spin" />
                保存中...
              </span>
            ) : (
              '保存'
            )}
          </Button>
        </>
      }
    >
      {/* 基本信息 */}
      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        <div>
          <label className="input-label">卡券名称 <span className="text-red-500">*</span></label>
          <Input
            type="text"
            value={formData.name}
            onChange={(e) => updateField('name', e.target.value)}
            placeholder="例如：游戏点卡、会员卡等"
          />
        </div>
        <div>
          <label className="input-label">卡券类型 <span className="text-red-500">*</span></label>
          <Select
            value={formData.type}
            onChange={(v) => {
              updateField('type', v as CardFormData['type'])
              if (v !== 'text') updateField('useNoLogisticsForm', false)
            }}
            options={cardTypeOptions}
          />
        </div>
      </div>

      {/* 团购券码说明 + 单商品绑定 */}
      {formData.type === 'group_buy' && (
        <>
          <div className="p-3 bg-blue-50 dark:bg-blue-900/20 rounded-lg">
            <p className="text-sm text-blue-600 dark:text-blue-400 leading-relaxed">
              团购券码类型无需填写内容：先在下方选择一个券码卡池（账号 + 商品，单选），到「团购券码」页面按该账号+商品导入券码。
              保存后可在列表「关联商品」或商品侧「关联卡券」绑定多个适用商品，这些商品卖出后都从该卡池取码；规格强一致匹配（匹配不到直接失败并通知卖家），以票夹图发给买家。
            </p>
          </div>

          <div className="border border-gray-200 dark:border-gray-700 rounded-lg p-4 space-y-3">
            <h3 className="font-medium text-gray-900 dark:text-white">选择券码卡池<span className="text-red-500">*</span></h3>
            <div>
              <label className="input-label">所属账号</label>
              <Select
                value={gbAccountId}
                onChange={handleGbAccountChange}
                options={gbAccountOptions}
              placeholder="请选择"
              />
            </div>
            <div>
              <label className="input-label">选择卡池商品（决定从哪个池取码）</label>
              <div className="flex items-center gap-2">
                <div className="relative flex-1">
                  <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-gray-400" />
                  <Input
                    type="text"
                    value={gbItemKeyword}
                    onChange={(e) => setGbItemKeyword(e.target.value)}
                    placeholder="输入商品ID或标题过滤"
                    className="pl-9"
                    disabled={!gbAccountId}
                  />
                </div>
              </div>
            </div>

            {gbSelectedItem ? (
              <div className="space-y-2">
                <div className="flex items-center justify-between rounded-lg border border-blue-200 bg-blue-50 dark:bg-blue-900/20 px-3 py-2 text-sm">
                  <div className="min-w-0">
                    <div className="truncate font-medium text-blue-700 dark:text-blue-400" title={gbSelectedItem.title}>
                      {gbSelectedItem.title || '未命名商品'}
                    </div>
                    <div className="text-xs text-blue-500">{gbSelectedItem.item_id}</div>
                  </div>
                  <Button type="ghost"
                    onClick={() => setGbSelectedItem(null)}
                    className="ml-2 !p-1 text-blue-500 hover:bg-blue-100 dark:hover:bg-blue-900/40 rounded"
                    title="重新选择"
          >
                    <X className="w-4 h-4" />
                  </Button>
                </div>
                {gbSelectedItem.skus.length > 1 && (
                  <div>
                    <p className="text-xs text-gray-500 mb-1">
                      多规格商品：已自动开启「多规格卡券」并填入首个规格。自动发货按订单规格精确匹配，可点击切换规格组合：
                    </p>
                    <div className="flex flex-wrap gap-2">
                      {gbSelectedItem.skus.map((sku, i) => {
                        const skuSpecs = sku.specs || []
                        const label = skuSpecs.map(s => `${s.name}:${s.value}`).join(' / ') || `规格${i + 1}`
                        const active = skuSpecs[0]
                          ? formData.specName.trim() === (skuSpecs[0].name || '').trim()
                            && formData.specValue.trim() === (skuSpecs[0].value || '').trim()
                          : false
                        return (
                          <Button type="ghost"
                            key={sku.sku_id || i}
                            
                            onClick={() => handlePickGbSpec(sku)}
                            className={`px-2 py-1 rounded text-xs border transition-colors ${
                              active
                                ? 'bg-blue-100 dark:bg-blue-900/40 border-blue-300 dark:border-blue-700 text-blue-700 dark:text-blue-300'
                                : 'bg-white dark:bg-gray-800 border-gray-200 dark:border-gray-700 text-gray-600 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-700'
                            }`}
                          >
                            {label}
                          </Button>
                        )
                      })}
                    </div>
                  </div>
                )}
              </div>
            ) : gbItemOptions.length > 0 ? (
              <div className="max-h-48 overflow-y-auto rounded-lg border border-gray-200 dark:border-gray-700 divide-y divide-gray-100 dark:divide-gray-700">
                {gbItemOptions.map((item) => (
                  <button
                    key={item.item_id}
                    type="button"
                    onClick={() => handleSelectGbItem(item)}
                    className="w-full px-3 py-2 text-left hover:bg-gray-50 dark:hover:bg-gray-700"
                  >
                    <div className="truncate text-sm text-gray-800 dark:text-gray-200" title={item.title || item.item_title || ''}>
                      {item.title || item.item_title || '未命名商品'}
                    </div>
                    <div className="text-xs text-gray-400">{item.item_id}</div>
                  </button>
                ))}
              </div>
            ) : gbItemLoading ? (
              <p className="text-xs text-gray-400">正在加载商品...</p>
            ) : !gbAccountId ? (
              <p className="text-xs text-gray-400">选择账号后自动加载该账号的在售商品</p>
            ) : gbItemKeyword.trim() ? (
              <p className="text-xs text-gray-400">未找到匹配的商品，请更换关键词</p>
            ) : (
              <p className="text-xs text-gray-400">该账号暂无在售商品</p>
            )}
          </div>

          <div className="border border-gray-200 dark:border-gray-700 rounded-lg p-4 space-y-3">
            <h3 className="font-medium text-gray-900 dark:text-white">库存预警</h3>
            <div>
              <label className="input-label">预警阈值（张）</label>
              <NumberInput
                value={formData.lowStockThreshold}
                onChange={(v) => updateField('lowStockThreshold', v)}
                min={0}
                max={99999}
                placeholder="3"
              />
              <FieldHint id="cardLowStockThresholdHint" error={lowStockThresholdError}>
                剩余可用券码 ≤ 该值时通过消息通知提醒补货，默认 3 张；填 0 表示仅在券码用完时提醒。
              </FieldHint>
            </div>
          </div>
        </>
      )}

      {/* API 配置 */}
      {formData.type === 'api' && (
        <div className="border border-gray-200 dark:border-gray-700 rounded-lg p-4 space-y-4">
          <h3 className="font-medium text-gray-900 dark:text-white">API配置</h3>
          <div>
            <label className="input-label">API地址</label>
            <input
              ref={apiUrlInputRef}
              type="text"
              inputMode="url"
              value={formData.apiUrl}
              onChange={(e) => updateField('apiUrl', e.target.value)}
              className={`${apiUrlError ? 'input-ios-error' : 'input-ios'}`}
              placeholder="https://api.example.com/get-card"
              aria-invalid={Boolean(apiUrlError)}
              aria-describedby="cardApiUrlHint"
            />
            <FieldHint id="cardApiUrlHint" error={apiUrlError}>
              填写接口完整地址，需以 http:// 或 https:// 开头
            </FieldHint>
          </div>
          <div className="grid grid-cols-2 gap-4">
            <div>
              <label className="input-label">请求方法</label>
              <Select
                value={formData.apiMethod}
                onChange={(v) => updateField('apiMethod', v as 'GET' | 'POST')}
                options={apiMethodOptions}
              />
            </div>
            <div>
              <label className="input-label">超时时间(秒)</label>
              <input
                ref={apiTimeoutInputRef}
                type="text"
                inputMode="numeric"
                value={formData.apiTimeout}
                onChange={(e) => updateField('apiTimeout', e.target.value.replace(/\D/g, ''))}
                onBlur={() => {
                  const trimmed = formData.apiTimeout.trim()
                  if (trimmed !== '') updateField('apiTimeout', String(Number(trimmed)))
                }}
                className={`${apiTimeoutError ? 'input-ios-error' : 'input-ios'}`}
                placeholder="60"
                aria-invalid={Boolean(apiTimeoutError)}
                aria-describedby="cardApiTimeoutHint"
              />
              <FieldHint id="cardApiTimeoutHint" error={apiTimeoutError}>
                请求超时时间，单位秒，最小 1 秒
              </FieldHint>
            </div>
          </div>
          <div>
            <label className="input-label">请求头 (JSON格式)</label>
            <Input.TextArea
              value={formData.apiHeaders}
              onChange={(e) => updateField('apiHeaders', e.target.value)}
              className="h-20 font-mono text-sm"
              placeholder='{"Authorization": "Bearer token"}'
            />
          </div>
          <div>
            <label className="input-label">请求参数 (JSON格式)</label>
            <Input.TextArea
              value={formData.apiParams}
              onChange={(e) => updateField('apiParams', e.target.value)}
              className="h-20 font-mono text-sm"
              placeholder='{"type": "card", "count": 1}'
            />
            {formData.apiMethod === 'POST' && (
              <div className="mt-2 p-3 bg-blue-50 dark:bg-blue-900/20 rounded-lg">
                <p className="text-sm text-blue-600 dark:text-blue-400 mb-2 font-medium">POST请求可用参数（点击添加）：</p>
                <div className="flex flex-wrap gap-2">
                  {postParams.map(p => (
                    <Button type="ghost"
                      key={p.name}
                      
                      onClick={() => insertParam(p.name)}
                      className="px-2 py-1 bg-white dark:bg-gray-800 border border-blue-200 dark:border-blue-800 rounded text-xs hover:bg-blue-100 dark:hover:bg-blue-900/40 transition-colors"
                      title={p.desc}
                    >
                      <code>{p.name}</code>
                    </Button>
                  ))}
                </div>
              </div>
            )}
          </div>
          <div>
            <label className="input-label">响应取值字段（选填）</label>
            <Input
              type="text"
              value={formData.apiResponseField}
              onChange={(e) => updateField('apiResponseField', e.target.value)}
              placeholder="data.cards[0].key"
            />
            <FieldHint className="space-y-1">
              <p>当卡密藏在 JSON 的某一层里时，填写路径精确取出该值。</p>
              <p>
                写法：用点号进入对象、用中括号取数组下标，例如
                <code className="mx-1 px-1 rounded bg-slate-100 dark:bg-slate-700">data.cards[0].key</code>、
                <code className="mx-1 px-1 rounded bg-slate-100 dark:bg-slate-700">result.card</code>。
                数组下标只能用 <code className="px-1 rounded bg-slate-100 dark:bg-slate-700">[0]</code>，区分大小写。
              </p>
              <p>
                <span className="text-amber-600 dark:text-amber-400 font-medium">以下情况请留空：</span>
                接口直接返回纯文本卡密、或想要整个返回内容。留空时会自动按
                <code className="mx-1 px-1 rounded bg-slate-100 dark:bg-slate-700">data → content → card</code>
                取值，取不到则返回整个内容。
              </p>
              <p className="text-amber-600 dark:text-amber-400">
                注意：接口返回纯文本时若填写本字段，会因无法解析而取值失败，请务必留空。
              </p>
            </FieldHint>
          </div>
        </div>
      )}

      {/* 固定文字配置 */}
      {formData.type === 'text' && (
        <div className="border border-gray-200 dark:border-gray-700 rounded-lg p-4">
          <h3 className="font-medium text-gray-900 dark:text-white mb-3">固定文字配置</h3>
          <div>
            <label className="input-label">固定文字内容</label>
            <Input.TextArea
              value={formData.textContent}
              onChange={(e) => updateField('textContent', e.target.value)}
              className="h-32"
              placeholder="请输入要发送的固定文字内容..."
            />
          </div>
          <label className="mt-3 flex items-start gap-2 cursor-pointer">
            <Checkbox
              checked={formData.useNoLogisticsForm}
              onChange={(e) => updateField('useNoLogisticsForm', e.target.checked)}
              className="mt-0.5"
            />
            <span>
              <span className="block text-sm font-medium text-gray-900 dark:text-white">填写到无需邮寄凭证</span>
              <span className="block text-xs text-gray-500 mt-0.5">开启后不再向买家发送卡券聊天消息</span>
            </span>
          </label>
        </div>
      )}

      {/* 批量数据配置 */}
      {formData.type === 'data' && (
        <div className="border border-gray-200 dark:border-gray-700 rounded-lg p-4">
          <h3 className="font-medium text-gray-900 dark:text-white mb-3">批量数据配置</h3>
          <div>
            <label className="input-label">数据内容 (一行一个)</label>
            <Input.TextArea
              value={formData.dataContent}
              onChange={(e) => updateField('dataContent', e.target.value)}
              className="h-40 font-mono text-sm"
              placeholder="请输入数据，每行一个：&#10;卡号1:密码1&#10;卡号2:密码2&#10;或者&#10;兑换码1&#10;兑换码2"
            />
            <FieldHint>支持格式：卡号:密码 或 单独的兑换码</FieldHint>
          </div>
        </div>
      )}

      {/* 图片配置（团购券码自动渲染票夹图，不支持附加图片） */}
      {formData.type !== 'group_buy' && (
      <div className="border border-gray-200 dark:border-gray-700 rounded-lg p-4">
        <h3 className="font-medium text-gray-900 dark:text-white mb-3">图片配置（可选，最多3张）</h3>
        <div className="space-y-4">
          <div className="flex flex-wrap gap-3">
            {formData.imageUrls.map((url, index) => (
              <div key={index} className="relative group">
                <img
                  src={url}
                  alt={`图片${index + 1}`}
                  className="w-24 h-24 object-cover rounded-lg border border-gray-200 dark:border-gray-700"
                />
                <Button type="ghost"
                  
                  onClick={() => {
                    const newUrls = [...formData.imageUrls]
                    newUrls.splice(index, 1)
                    updateField('imageUrls', newUrls)
                  }}
                  className="!p-0 absolute -top-2 -right-2 w-6 h-6 bg-red-500 text-white rounded-full flex items-center justify-center hover:bg-red-600 opacity-0 group-hover:opacity-100 transition-opacity"
                >
                  <X className="w-3 h-3" />
                </Button>
                <span className="absolute bottom-1 left-1 bg-black/50 text-white text-xs px-1 rounded">
                  {index + 1}
                </span>
              </div>
            ))}
            {formData.imageUrls.length < 3 && (
              <label className="w-24 h-24 border-2 border-dashed border-gray-300 dark:border-gray-600 rounded-lg flex flex-col items-center justify-center cursor-pointer hover:border-blue-500 dark:hover:border-blue-400 transition-colors">
                <input
                  type="file"
                  accept="image/*"
                  className="hidden"
                  onChange={async (e: ChangeEvent<HTMLInputElement>) => {
                    const file = e.target.files?.[0]
                    if (!file) return
                    if (file.size > 5 * 1024 * 1024) {
                      addToast({ type: 'error', message: '图片大小不能超过5MB' })
                      return
                    }
                    try {
                      const result = await uploadCardImage(file)
                      if (result.success && result.image_url) {
                        const newUrls = [...formData.imageUrls, result.image_url]
                        updateField('imageUrls', newUrls)
                        addToast({ type: 'success', message: '图片上传成功' })
                      } else {
                        addToast({ type: 'error', message: result.message || '图片上传失败' })
                      }
                    } catch {
                      addToast({ type: 'error', message: '图片上传失败' })
                    }
                    e.target.value = ''
                  }}
                />
                <ImagePlus className="w-6 h-6 text-gray-400" />
                <span className="text-xs text-gray-400 mt-1">添加图片</span>
              </label>
            )}
          </div>
          <FieldHint>支持JPG、PNG、GIF格式，最大5MB，最多上传3张图片（可选）</FieldHint>
        </div>
      </div>
      )}

      {/* 对接信息（团购券码按账号+商品归属，不开放分销对接） */}
      {formData.type !== 'group_buy' && (
      <>
      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        <div>
          <label className="input-label">
            对接价格 {formData.isDockable && <span className="text-red-500">*</span>}
          </label>
          <Input
            type="text"
            value={formData.price}
            onChange={(e) => {
              const val = e.target.value
              // 只允许输入数字和小数点，最多2位小数
              if (val === '' || /^\d*\.?\d{0,2}$/.test(val)) {
                updateField('price', val)
              }
            }}
            placeholder="例如：9.90"
          />
        </div>
        <div className="flex items-end">
          <label className="flex items-center gap-2 h-[42px] cursor-pointer">
            <Checkbox
              checked={formData.isDockable}
              onChange={(e) => {
                updateField('isDockable', e.target.checked)
                if (!e.target.checked) {
                  updateField('feePayer', '')
                  updateField('minPrice', '')
                  updateField('dockVisibility', 'public')
                }
              }}
            />
            <span className="text-sm font-medium text-gray-900 dark:text-white">是否可对接</span>
          </label>
        </div>
      </div>

      {/* 对接类型 - 勾选可对接时显示 */}
      {formData.isDockable && (
        <div>
          <label className="input-label">对接类型 <span className="text-red-500">*</span></label>
          <Select
            value={formData.dockVisibility}
            onChange={(v) => updateField('dockVisibility', v)}
            options={[
              { value: 'public', label: '所有人可见' },
              { value: 'dealer_only', label: '仅分销商可见' },
            ]}
          />
          <FieldHint>
            {formData.dockVisibility === 'public' ? '所有用户都可以在货源广场看到并对接此卡券' : '仅已对接过您卡券的分销商可以看到此卡券'}
          </FieldHint>
        </div>
      )}

      {/* 手续费支付方式 - 勾选可对接时显示 */}
      {formData.isDockable && (
        <div>
          <label className="input-label">手续费支付方式 <span className="text-red-500">*</span></label>
          <Select
            value={formData.feePayer}
            onChange={(v) => updateField('feePayer', v)}
            options={[
              { value: 'distributor', label: '分销主支付' },
              { value: 'dealer', label: '分销商支付' },
            ]}
          />
          {formData.feePayer === 'distributor' && (
            <p className="text-sm text-amber-600 dark:text-amber-400 mt-1">
              {feeType === 'percent'
                ? `每笔订单您需要支付订单金额的 ${feeRate}% 作为手续费`
                : `每笔订单您需要支付 ${feeRate} 元手续费`}
            </p>
          )}
          {formData.feePayer === 'dealer' && (
            <p className="text-sm text-amber-600 dark:text-amber-400 mt-1">
              {feeType === 'percent'
                ? `每笔订单您的代理需要支付订单金额的 ${feeRate}% 作为手续费`
                : `每笔订单您的代理需要支付 ${feeRate} 元手续费`}
            </p>
          )}
        </div>
      )}

      {/* 最低售价 - 勾选可对接时显示 */}
      {formData.isDockable && (
        <div>
          <label className="input-label">最低售价</label>
          <Input
            type="text"
            value={formData.minPrice}
            onChange={(e) => {
              const val = e.target.value
              // 允许清空，或输入大于0的数字（最多2位小数）
              if (val === '' || /^\d*\.?\d{0,2}$/.test(val)) {
                updateField('minPrice', val)
              }
            }}
            placeholder="可选，例如：5.00"
          />
          <FieldHint>设置最低售价后，分销商的售价不能低于此价格（可为空）</FieldHint>
        </div>
      )}
      </>
      )}

      {/* 延时发货时间 */}
      <div>
        <label className="input-label" htmlFor="cardDelaySeconds">延时发货时间</label>
        <div className="flex items-center gap-2">
          <input
            id="cardDelaySeconds"
            ref={delayInputRef}
            type="text"
            inputMode="numeric"
            value={formData.delaySeconds}
            onChange={(e) => updateField('delaySeconds', e.target.value.replace(/\D/g, ''))}
            onBlur={() => {
              setDelayTouched(true)
              const trimmed = formData.delaySeconds.trim()
              if (trimmed !== '') updateField('delaySeconds', String(Number(trimmed)))
            }}
            className={`w-32 ${delayError ? 'input-ios-error' : 'input-ios'}`}
            placeholder="0"
            aria-invalid={Boolean(delayError)}
            aria-describedby="cardDelaySecondsHint"
          />
          <span className={`text-sm ${delayError ? 'text-red-500' : 'text-gray-500'}`}>秒</span>
        </div>
        <FieldHint id="cardDelaySecondsHint" error={delayError}>
          设置自动发货的延时时间，0表示立即发货，最大3600秒(1小时)
        </FieldHint>
      </div>

      {/* 备注信息（团购券码发货只发票夹图，不支持备注） */}
      {formData.type !== 'group_buy' && (
      <div>
        <label className="input-label">备注信息</label>
        <Input.TextArea
          value={formData.description}
          onChange={(e) => updateField('description', e.target.value)}
          className="h-24"
          placeholder={formData.type === 'image'
            ? "可选的备注信息，图片发送后会发送此内容\n支持变量：{order_id} {item_id} {item_title} {buyer_name} {buyer_id} {seller_name}\n使用 ###### 分隔符可拆分为多条消息发送"
            : "可选的备注信息，填写后必须包含 {DELIVERY_CONTENT} 变量（必填）\n可选变量：{order_id} {item_id} {item_title} {buyer_name} {buyer_id} {seller_name}\n使用 ###### 分隔符可拆分为多条消息发送"
          }
        />
        <FieldHint className="space-y-1">
          {formData.type === 'image' ? (
            <>
              <p>
                图片类型卡券的备注会在图片发送后作为文字内容发送。<span className="text-amber-600 dark:text-amber-400">注意：图片类型不支持 {'{DELIVERY_CONTENT}'} 变量替换。</span>
              </p>
              <p>
                支持变量：<code className="bg-gray-100 dark:bg-gray-800 px-1 rounded">{'{order_id}'}</code> 订单ID、
                <code className="bg-gray-100 dark:bg-gray-800 px-1 rounded">{'{item_id}'}</code> 商品ID、
                <code className="bg-gray-100 dark:bg-gray-800 px-1 rounded">{'{item_title}'}</code> 商品标题、
                <code className="bg-gray-100 dark:bg-gray-800 px-1 rounded">{'{buyer_name}'}</code> 买家昵称、
                <code className="bg-gray-100 dark:bg-gray-800 px-1 rounded">{'{buyer_id}'}</code> 买家ID、
                <code className="bg-gray-100 dark:bg-gray-800 px-1 rounded">{'{seller_name}'}</code> 卖家昵称
              </p>
            </>
          ) : (
            <>
              <p>
                备注内容会与发货内容一起发送。<span className="text-red-500 font-medium">非图片类型卡券填写备注时，必须包含 {'{DELIVERY_CONTENT}'} 变量。</span>
              </p>
              <p>
                必填变量：<code className="bg-gray-100 dark:bg-gray-800 px-1 rounded text-red-600 dark:text-red-400">{'{DELIVERY_CONTENT}'}</code> 发货内容。可选变量：
                <code className="bg-gray-100 dark:bg-gray-800 px-1 rounded">{'{order_id}'}</code> 订单ID、
                <code className="bg-gray-100 dark:bg-gray-800 px-1 rounded">{'{item_id}'}</code> 商品ID、
                <code className="bg-gray-100 dark:bg-gray-800 px-1 rounded">{'{item_title}'}</code> 商品标题、
                <code className="bg-gray-100 dark:bg-gray-800 px-1 rounded">{'{buyer_name}'}</code> 买家昵称、
                <code className="bg-gray-100 dark:bg-gray-800 px-1 rounded">{'{buyer_id}'}</code> 买家ID、
                <code className="bg-gray-100 dark:bg-gray-800 px-1 rounded">{'{seller_name}'}</code> 卖家昵称
              </p>
            </>
          )}
          <p className="text-amber-600 dark:text-amber-400">
            使用 <code className="bg-amber-100 dark:bg-amber-900/30 px-1 rounded">######</code> 分隔符可将内容拆分为多条消息依次发送，每条消息间隔0.5秒。
          </p>
        </FieldHint>
      </div>
      )}

      {/* 多规格设置 */}
      <div className="border border-gray-200 dark:border-gray-700 rounded-lg p-4">
        <div className="flex items-center gap-3 mb-3">
          <Checkbox
            id="cardFormIsMultiSpec"
            checked={formData.isMultiSpec}
            onChange={(e) => updateField('isMultiSpec', e.target.checked)}
          />
          <label htmlFor="cardFormIsMultiSpec" className="font-medium text-gray-900 dark:text-white">
            多规格卡券
          </label>
        </div>
        <p className="text-xs text-gray-500 mb-3">
          开启后可以为同一商品的不同规格创建不同的卡券。
          <span className="text-blue-500">不知道怎么填写？先下一单，在订单管理中可以看到规格信息。</span>
        </p>
        {formData.isMultiSpec && (
          <>
            <div className="grid grid-cols-2 gap-4">
              <div>
                <label className="input-label">规格名称 <span className="text-red-500">*</span></label>
                <Input
                  type="text"
                  value={formData.specName}
                  onChange={(e) => updateField('specName', e.target.value)}
                  placeholder="例如：套餐类型、颜色、尺寸"
                />
              </div>
              <div>
                <label className="input-label">规格值 <span className="text-red-500">*</span></label>
                <Input
                  type="text"
                  value={formData.specValue}
                  onChange={(e) => updateField('specValue', e.target.value)}
                  placeholder="例如：30天、红色、XL"
                />
              </div>
            </div>
            <div className="mt-3 p-3 bg-blue-50 dark:bg-blue-900/20 rounded-lg text-sm text-blue-600 dark:text-blue-400">
              <strong>多规格说明：</strong>
              <ul className="list-disc list-inside mt-1 space-y-1">
                <li>同一卡券名称可以创建多个不同规格的卡券</li>
                <li>卡券名称+规格名称+规格值必须唯一</li>
                <li>自动发货时会精确匹配订单规格，规格不匹配则不发货</li>
              </ul>
            </div>
          </>
        )}
      </div>
    </Modal>
  )
}
