/**
 * 团购券配置内容弹窗
 *
 * 功能（团购券配置维度维护，可被多个商品复用）：
 * 1. 适用门店：选择品牌（下拉可搜索）后展示该品牌门店，逐个或一键添加 + usable 开关（全量替换保存）
 * 2. 套餐列表：人数 / 内容 / 价格 / 排序（批量保存，全量替换）
 * 3. 使用规则：有效期 / 可用时段 / 预约 / 核销方式 / 退款政策 + 标记已确认
 *
 * 交互与 ItemDefaultReplyModal 等既有弹窗保持一致（Modal + Toast 反馈）。
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { Button } from '@/components/common/form/Button'
import { Input } from '@/components/common/form/Input'
import { Select } from '@/components/common/form/Select'
import { Modal } from '@/components/common/feedback/Modal'
import { Checkbox } from '@/components/common/form/Checkbox'
import { Switch } from '@/components/common/form/Switch'
import NumberInput from '@/components/common/form/NumberInput'
import { DateTimePicker } from '@/components/common/form/DateTimePicker'
import { ConfirmModal } from '@/components/common/feedback/ConfirmModal'
import { Tag } from '@/components/common/display/Tag'
import {
  AlertCircle,
  Store,
  Layers,
  ScrollText,
  Loader2,
  Plus,
  RefreshCw,
  Trash2,
  X,
  CheckCircle2,
} from 'lucide-react'
import {
  batchSetConfigStores,
  batchSaveVoucherPackages,
  confirmVoucherUsageRule,
  getConfigStores,
  getVoucherPackages,
  getVoucherStoreBrands,
  getVoucherStores,
  getVoucherUsageRule,
  upsertVoucherUsageRule,
  type ConfigStoreEntry,
  type VoucherPackagePayload,
  type VoucherStore,
  type VoucherStoreBrand,
  type VoucherUsageRule,
} from '@/api/voucher/voucher'
import { useUIStore } from '@/store/uiStore'

const WEEKDAY_OPTIONS = ['周一', '周二', '周三', '周四', '周五', '周六', '周日']
/** 适用门店数量上限，与后端配置-门店批量设置 max_length=100 对齐 */
const MAX_STORES = 100

interface PackageDraft {
  package_name: string
  people_count: string
  package_content: string
  price: string
  sort_order: string
  /** 原样往返：弹窗无停用开关，保存时不得静默改写已有套餐状态 */
  status: 'active' | 'inactive'
}

const EMPTY_PACKAGE: PackageDraft = {
  package_name: '',
  people_count: '',
  package_content: '',
  price: '',
  sort_order: '0',
  status: 'active',
}

type ConfigLoadState = 'loading' | 'ready' | 'error'

interface VoucherConfigModalProps {
  configId: number
  configName: string
  onClose: () => void
}

export function VoucherConfigModal({ configId, configName, onClose }: VoucherConfigModalProps) {
  const addToast = useUIStore((s) => s.addToast)

  // ===== 加载状态 =====
  // 只有三个 GET 全部成功后才进入 ready 可编辑态；失败时展示错误态并允许重试
  const [loadState, setLoadState] = useState<ConfigLoadState>('loading')
  const [loadError, setLoadError] = useState('')
  const [reloadNonce, setReloadNonce] = useState(0)

  // ===== 适用门店 =====
  const [selectedStores, setSelectedStores] = useState<ConfigStoreEntry[]>([])
  // 品牌选择器：先选品牌（下拉支持搜索），再展示该品牌下门店
  const [brands, setBrands] = useState<VoucherStoreBrand[]>([])
  const [brandsLoading, setBrandsLoading] = useState(false)
  const [brandsError, setBrandsError] = useState('')
  const [brandsReloadNonce, setBrandsReloadNonce] = useState(0)
  const [selectedBrand, setSelectedBrand] = useState('')
  // 当前选中品牌下的门店列表
  const [brandStores, setBrandStores] = useState<VoucherStore[]>([])
  const [brandStoresTotal, setBrandStoresTotal] = useState(0)
  const [brandStoresLoading, setBrandStoresLoading] = useState(false)
  const [brandStoresError, setBrandStoresError] = useState('')
  const brandStoresSeqRef = useRef(0)

  // ===== 套餐 =====
  const [packages, setPackages] = useState<PackageDraft[]>([])

  // ===== 使用规则 =====
  const [validityStart, setValidityStart] = useState('')
  const [validityEnd, setValidityEnd] = useState('')
  const [availableDays, setAvailableDays] = useState<string[]>([])
  const [timeSlots, setTimeSlots] = useState('')
  const [needBooking, setNeedBooking] = useState(false)
  const [holidayLimit, setHolidayLimit] = useState('')
  const [roomLimit, setRoomLimit] = useState('')
  const [stacking, setStacking] = useState('')
  const [redeemMethod, setRedeemMethod] = useState('')
  const [refundPolicy, setRefundPolicy] = useState('')
  const [ruleSource, setRuleSource] = useState('')
  const [confirmedAt, setConfirmedAt] = useState<string | null>(null)

  // ===== 保存状态 =====
  const [savingStores, setSavingStores] = useState(false)
  const [savingPackages, setSavingPackages] = useState(false)
  const [savingRule, setSavingRule] = useState(false)
  const [confirmingRule, setConfirmingRule] = useState(false)
  const [removeStoreConfirm, setRemoveStoreConfirm] = useState<number | null>(null)

  // 门店ID -> 门店信息映射（P3-14：回显名称不依赖当前门店列表）
  // 初次加载用关联响应自带的 brand/city/store_name 建映射；加载品牌门店时持续合并
  const [storeMap, setStoreMap] = useState<Map<number, { brand?: string; city?: string; store_name?: string }>>(new Map())

  // 初次加载：门店关联 + 套餐 + 使用规则
  // 任一必要 GET 失败（异常或 success:false）都不进入可编辑态，避免空表单保存覆盖已有数据
  useEffect(() => {
    let cancelled = false
    const load = async () => {
      setLoadState('loading')
      setLoadError('')
      try {
        const [storesRes, packagesRes, ruleRes] = await Promise.all([
          getConfigStores(configId),
          getVoucherPackages(configId),
          getVoucherUsageRule(configId),
        ])
        if (cancelled) return
        if (!storesRes?.success) {
          throw new Error(storesRes?.message || '加载适用门店失败')
        }
        if (!Array.isArray(storesRes.data)) {
          throw new Error('适用门店数据格式异常')
        }
        if (!packagesRes?.success) {
          throw new Error(packagesRes?.message || '加载套餐失败')
        }
        if (!Array.isArray(packagesRes.data)) {
          throw new Error('套餐数据格式异常')
        }
        if (!ruleRes?.success) {
          throw new Error(ruleRes?.message || '加载使用规则失败')
        }
        // 全部加载成功后再写入状态，避免部分失败留下半成品数据
        setSelectedStores(
          storesRes.data.map((s) => ({
            store_id: s.store_id,
            usable: s.usable,
          })),
        )
        // 用关联响应自带的门店信息建立名称映射（P3-14）
        const initialMap = new Map<number, { brand?: string; city?: string; store_name?: string }>()
        for (const s of storesRes.data) {
          initialMap.set(s.store_id, { brand: s.brand, city: s.city, store_name: s.store_name })
        }
        setStoreMap(initialMap)
        setPackages(
          packagesRes.data.map((p) => ({
            package_name: p.package_name,
            people_count: p.people_count === null || p.people_count === undefined ? '' : String(p.people_count),
            package_content: p.package_content ?? '',
            price: p.price ?? '',
            sort_order: String(p.sort_order),
            status: p.status === 'inactive' ? 'inactive' : 'active',
          })),
        )
        const rule = ruleRes.data as VoucherUsageRule | null | undefined
        setValidityStart(rule?.validity_start ? rule.validity_start.slice(0, 16) : '')
        setValidityEnd(rule?.validity_end ? rule.validity_end.slice(0, 16) : '')
        setAvailableDays([...(rule?.available_days || [])])
        setTimeSlots((rule?.time_slots || []).join(', '))
        setNeedBooking(Boolean(rule?.need_booking))
        setHolidayLimit(rule?.holiday_limit ?? '')
        setRoomLimit(rule?.room_limit ?? '')
        setStacking(rule?.stacking ?? '')
        setRedeemMethod(rule?.redeem_method ?? '')
        setRefundPolicy(rule?.refund_policy ?? '')
        setRuleSource(rule?.source ?? '')
        setConfirmedAt(rule?.confirmed_at ?? null)
        setLoadState('ready')
      } catch (error) {
        if (!cancelled) {
          setLoadError((error as Error).message || '加载团购券配置失败')
          setLoadState('error')
        }
      }
    }
    load()
    return () => {
      cancelled = true
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [configId, reloadNonce])

  // 合并门店信息到回显映射（P3-14：来源：加载响应自带字段 + 品牌下门店列表，不覆盖已有项）
  const mergeStoreMap = useCallback((stores: VoucherStore[]) => {
    if (stores.length === 0) return
    setStoreMap((prev) => {
      const next = new Map(prev)
      for (const store of stores) {
        if (!next.has(store.id)) {
          next.set(store.id, { brand: store.brand, city: store.city, store_name: store.store_name })
        }
      }
      return next
    })
  }, [])

  // 加载品牌列表（供品牌选择器下拉与搜索）
  useEffect(() => {
    let cancelled = false
    setBrandsLoading(true)
    setBrandsError('')
    getVoucherStoreBrands()
      .then((res) => {
        if (cancelled) return
        if (!res.success) {
          setBrands([])
          setBrandsError(res.message || '加载品牌列表失败')
          return
        }
        setBrands(Array.isArray(res.data) ? res.data : [])
      })
      .catch((error) => {
        if (cancelled) return
        setBrands([])
        setBrandsError((error as Error).message || '加载品牌列表失败')
      })
      .finally(() => {
        if (!cancelled) setBrandsLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [brandsReloadNonce])

  // 选中品牌后加载该品牌下门店
  useEffect(() => {
    const brand = selectedBrand.trim()
    // 清空品牌时同样推进序号，使在途请求结果失效
    const seq = ++brandStoresSeqRef.current
    if (!brand) {
      setBrandStores([])
      setBrandStoresTotal(0)
      setBrandStoresError('')
      setBrandStoresLoading(false)
      return
    }
    setBrandStoresLoading(true)
    setBrandStoresError('')
    getVoucherStores({ brand, page_size: 100 })
      .then((res) => {
        if (seq !== brandStoresSeqRef.current) return
        if (!res.success) {
          setBrandStores([])
          setBrandStoresTotal(0)
          setBrandStoresError(res.message || '加载门店失败')
          return
        }
        const list = res.data?.list ?? []
        setBrandStores(list)
        setBrandStoresTotal(res.data?.total ?? list.length)
        mergeStoreMap(list)
      })
      .catch((error) => {
        if (seq !== brandStoresSeqRef.current) return
        setBrandStores([])
        setBrandStoresTotal(0)
        setBrandStoresError((error as Error).message || '加载门店失败')
      })
      .finally(() => {
        if (seq === brandStoresSeqRef.current) setBrandStoresLoading(false)
      })
  }, [selectedBrand, mergeStoreMap])

  const addStore = (store: VoucherStore) => {
    if (selectedStores.some((s) => s.store_id === store.id)) {
      addToast({ type: 'warning', message: '该门店已在适用列表中' })
      return
    }
    if (selectedStores.length >= MAX_STORES) {
      addToast({ type: 'warning', message: `适用门店最多 ${MAX_STORES} 家，请先移除部分门店` })
      return
    }
    // 新选门店并入映射，保证保存后仍能回显名称（P3-14）
    setStoreMap((prev) => {
      const next = new Map(prev)
      next.set(store.id, { brand: store.brand, city: store.city, store_name: store.store_name })
      return next
    })
    setSelectedStores((prev) => [...prev, { store_id: store.id, usable: true }])
  }

  // 一键添加当前品牌下尚未添加的门店（受后端 100 家上限约束）
  const addAllStores = () => {
    const existingIds = new Set(selectedStores.map((s) => s.store_id))
    const pending = brandStores.filter((s) => !existingIds.has(s.id))
    if (pending.length === 0) {
      addToast({ type: 'info', message: '该品牌下的门店均已添加' })
      return
    }
    const remaining = MAX_STORES - selectedStores.length
    if (remaining <= 0) {
      addToast({ type: 'warning', message: `适用门店最多 ${MAX_STORES} 家，请先移除部分门店` })
      return
    }
    const accepted = pending.slice(0, remaining)
    setStoreMap((prev) => {
      const next = new Map(prev)
      for (const store of accepted) {
        next.set(store.id, { brand: store.brand, city: store.city, store_name: store.store_name })
      }
      return next
    })
    setSelectedStores((prev) => [
      ...prev,
      ...accepted.map((store) => ({ store_id: store.id, usable: true })),
    ])
    if (accepted.length < pending.length) {
      addToast({
        type: 'warning',
        message: `已达上限 ${MAX_STORES} 家，已添加 ${accepted.length} 家，剩余 ${pending.length - accepted.length} 家未添加`,
      })
    } else {
      addToast({ type: 'success', message: `已添加 ${accepted.length} 家门店` })
    }
  }

  const removeStore = (storeId: number) => {
    setSelectedStores((prev) => prev.filter((s) => s.store_id !== storeId))
    setRemoveStoreConfirm(null)
  }

  const updateSelectedStore = (storeId: number, patch: Partial<ConfigStoreEntry>) => {
    setSelectedStores((prev) => prev.map((s) => (s.store_id === storeId ? { ...s, ...patch } : s)))
  }

  const handleSaveStores = async () => {
    if (selectedStores.length > 100) {
      addToast({ type: 'warning', message: `适用门店最多 100 家，当前已选 ${selectedStores.length} 家，请移除多余门店后再保存` })
      return
    }
    setSavingStores(true)
    try {
      const result = await batchSetConfigStores(
        configId,
        selectedStores.map((s) => ({ store_id: s.store_id, usable: s.usable })),
      )
      if (!result.success) {
        addToast({ type: 'error', message: result.message || '保存适用门店失败' })
        return
      }
      addToast({ type: 'success', message: '适用门店已保存' })
    } catch (error) {
      addToast({ type: 'error', message: (error as Error).message || '保存适用门店失败' })
    } finally {
      setSavingStores(false)
    }
  }

  const updatePackage = (index: number, patch: Partial<PackageDraft>) => {
    setPackages((prev) => prev.map((p, i) => (i === index ? { ...p, ...patch } : p)))
  }

  const handleSavePackages = async () => {
    // 后端 PackageBatchRequest.packages max_length=100
    if (packages.length > 100) {
      addToast({ type: 'warning', message: `套餐数量最多 100 个，当前 ${packages.length} 个，请删除多余套餐后再保存` })
      return
    }
    const payload: VoucherPackagePayload[] = []
    for (const [index, p] of packages.entries()) {
      const name = p.package_name.trim()
      if (!name) {
        addToast({ type: 'warning', message: `第 ${index + 1} 个套餐名称不能为空` })
        return
      }
      // 与后端 Pydantic 约束对齐：people_count 1~999 整数
      const peopleCount = p.people_count.trim() === '' ? null : Number(p.people_count)
      if (peopleCount !== null && (!Number.isInteger(peopleCount) || peopleCount < 1 || peopleCount > 999)) {
        addToast({ type: 'warning', message: `第 ${index + 1} 个套餐适用人数需为 1~999 的整数` })
        return
      }
      // 与后端 Pydantic 约束对齐：price 0~99999999.99，最多两位小数
      const priceRaw = p.price.trim()
      let price: string | null = null
      if (priceRaw !== '') {
        const priceNumber = Number(priceRaw)
        if (
          !/^\d+(\.\d{1,2})?$/.test(priceRaw) ||
          !Number.isFinite(priceNumber) ||
          priceNumber < 0 ||
          priceNumber > 99999999.99
        ) {
          addToast({ type: 'warning', message: `第 ${index + 1} 个套餐价格需为 0~99999999.99，最多两位小数` })
          return
        }
        price = priceNumber.toFixed(2)
      }
      // 与后端 Pydantic 约束对齐：sort_order 0~99999 整数
      const sortOrder = p.sort_order.trim() === '' ? 0 : Number(p.sort_order)
      if (!Number.isInteger(sortOrder) || sortOrder < 0 || sortOrder > 99999) {
        addToast({ type: 'warning', message: `第 ${index + 1} 个套餐排序号需为 0~99999 的整数` })
        return
      }
      payload.push({
        package_name: name,
        people_count: peopleCount,
        package_content: p.package_content.trim() || null,
        price,
        sort_order: sortOrder,
        status: p.status,
      })
    }
    setSavingPackages(true)
    try {
      const result = await batchSaveVoucherPackages(configId, payload)
      if (!result.success) {
        addToast({ type: 'error', message: result.message || '保存套餐失败' })
        return
      }
      addToast({ type: 'success', message: '套餐已保存' })
    } catch (error) {
      addToast({ type: 'error', message: (error as Error).message || '保存套餐失败' })
    } finally {
      setSavingPackages(false)
    }
  }

  const handleSaveRule = async () => {
    if (validityStart && validityEnd && validityStart > validityEnd) {
      addToast({ type: 'warning', message: '有效期开始时间不能晚于结束时间' })
      return
    }
    // 可用日期里勾选的星期 + 手动输入的其它说明（逗号分隔）
    const days = [...availableDays]
    setSavingRule(true)
    try {
      const result = await upsertVoucherUsageRule({
        config_id: configId,
        validity_start: validityStart || null,
        validity_end: validityEnd || null,
        available_days: days,
        time_slots: timeSlots.split(/[,，\n]/).map((s) => s.trim()).filter(Boolean),
        holiday_limit: holidayLimit.trim() || null,
        need_booking: needBooking,
        room_limit: roomLimit.trim() || null,
        stacking: stacking.trim() || null,
        redeem_method: redeemMethod.trim() || null,
        refund_policy: refundPolicy.trim() || null,
        source: ruleSource.trim() || null,
      })
      if (!result.success) {
        addToast({ type: 'error', message: result.message || '保存使用规则失败' })
        return
      }
      // 内容变更后后端会重置 confirmed_at，以响应实际值为准同步「已确认」标签
      const saved = result.data as VoucherUsageRule | undefined
      setConfirmedAt(saved?.confirmed_at ?? null)
      addToast({ type: 'success', message: '使用规则已保存' })
    } catch (error) {
      addToast({ type: 'error', message: (error as Error).message || '保存使用规则失败' })
    } finally {
      setSavingRule(false)
    }
  }

  const handleConfirmRule = async () => {
    setConfirmingRule(true)
    try {
      const result = await confirmVoucherUsageRule(configId)
      if (!result.success) {
        addToast({ type: 'error', message: result.message || '标记确认失败' })
        return
      }
      const saved = result.data as VoucherUsageRule | undefined
      setConfirmedAt(saved?.confirmed_at ?? new Date().toISOString())
      addToast({ type: 'success', message: '使用规则已标记确认' })
    } catch (error) {
      addToast({ type: 'error', message: (error as Error).message || '标记确认失败' })
    } finally {
      setConfirmingRule(false)
    }
  }

  const toggleDay = (day: string) => {
    setAvailableDays((prev) => (prev.includes(day) ? prev.filter((d) => d !== day) : [...prev, day]))
  }

  // 门店候选项（当前品牌下门店列表）
  const renderStoreOption = (store: VoucherStore) => {
    const added = selectedStores.some((s) => s.store_id === store.id)
    return (
      <button
        key={store.id}
        type="button"
        onClick={() => addStore(store)}
        className={`w-full flex items-center justify-between gap-2 px-3 py-2 text-left text-xs transition-colors ${
          added
            ? 'bg-slate-50 dark:bg-slate-800/50 text-slate-400'
            : 'hover:bg-blue-50 dark:hover:bg-blue-900/20'
        }`}
      >
        <span className="min-w-0">
          <span className="font-medium text-slate-700 dark:text-slate-200">{store.store_name}</span>
          <span className="ml-2 text-slate-400">
            {store.brand} · {store.city}
          </span>
        </span>
        <Tag color={added ? 'bg-gray-100 text-gray-400' : 'bg-blue-100 text-blue-600'}>
          {added ? '已添加' : '添加'}
        </Tag>
      </button>
    )
  }

  // 品牌选择器选项：显示品牌与门店数量
  const brandOptions = brands.map((item) => ({
    value: item.brand,
    label: `${item.brand}（${item.store_count} 家）`,
  }))

  const titleNode = (
    <div>
      <h2 className="modal-title flex items-center gap-2">
        <Store className="w-5 h-5 text-blue-500" />
        团购券配置
      </h2>
      <p className="text-sm text-gray-500 mt-1 truncate max-w-[560px]">{configName || `配置 #${configId}`}</p>
    </div>
  )

  if (loadState === 'loading') {
    return (
      <Modal open title={titleNode} onCancel={onClose} width={720} footer={null}>
        <div className="flex items-center justify-center py-16">
          <Loader2 className="w-6 h-6 animate-spin text-blue-500" />
        </div>
      </Modal>
    )
  }

  if (loadState === 'error') {
    return (
      <Modal
        open
        title={titleNode}
        onCancel={onClose}
        className="max-w-3xl"
        footer={
          <Button type="default" onClick={onClose}>
            关闭
          </Button>
        }
      >
        <div className="flex flex-col items-center justify-center gap-3 py-12 text-center">
          <AlertCircle className="w-8 h-8 text-red-500" />
          <p className="text-sm text-slate-600 dark:text-slate-300">
            加载团购券配置失败：{loadError || '请稍后重试'}
          </p>
          <Button
            type="primary"
            size="sm"
            onClick={() => {
              setLoadState('loading')
              setReloadNonce((n) => n + 1)
            }}
          >
            <RefreshCw className="w-3.5 h-3.5" />
            重试
          </Button>
        </div>
      </Modal>
    )
  }

  return (
    <Modal
      open
      title={titleNode}
      onCancel={onClose}
      className="max-w-3xl"
      bodyClassName="space-y-6"
      footer={
        <Button type="default" onClick={onClose}>
          关闭
        </Button>
      }
    >
      {/* ==================== 适用门店 ==================== */}
      <section className="rounded-lg border border-slate-200 dark:border-slate-700 p-4 space-y-3">
        <div className="flex items-center justify-between">
          <h3 className="flex items-center gap-2 text-sm font-semibold text-slate-800 dark:text-slate-200">
            <Store className="w-4 h-4 text-blue-500" />
            适用门店（{selectedStores.length}）
          </h3>
          <Button type="primary" size="sm" onClick={handleSaveStores} disabled={savingStores}>
            {savingStores ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : '保存门店'}
          </Button>
        </div>

        {/* 选择品牌（下拉可搜索），展示该品牌下门店 */}
        <div className="space-y-2">
          <Select
            value={selectedBrand}
            onChange={(value) => setSelectedBrand(value)}
            options={brandOptions}
            placeholder="请选择品牌"
            searchPlaceholder="搜索品牌..."
            showSearch
            allowClear
          />

          {brandsError ? (
            <div className="flex items-center justify-between gap-2 rounded-md border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-600 dark:border-red-900/40 dark:bg-red-900/10 dark:text-red-400">
              <span>{brandsError}</span>
              <button
                type="button"
                className="shrink-0 underline"
                onClick={() => setBrandsReloadNonce((n) => n + 1)}
              >
                重试
              </button>
            </div>
          ) : brandsLoading ? (
            <p className="text-xs text-slate-400">正在加载品牌列表...</p>
          ) : brands.length === 0 ? (
            <p className="text-xs text-slate-400">门店库暂无品牌，请先在「门店管理」中添加门店</p>
          ) : selectedBrand ? (
            <div className="space-y-1">
              <div className="max-h-40 overflow-y-auto rounded-md border border-slate-200 dark:border-slate-700 divide-y divide-slate-100 dark:divide-slate-800">
                {brandStoresLoading ? (
                  <div className="flex items-center justify-center py-3 text-xs text-slate-400">
                    <Loader2 className="w-4 h-4 animate-spin" />
                  </div>
                ) : brandStoresError ? (
                  <div className="py-3 text-center text-xs text-red-500">{brandStoresError}</div>
                ) : brandStores.length === 0 ? (
                  <div className="py-3 text-center text-xs text-slate-400">该品牌下暂无门店，请先在「门店管理」中添加</div>
                ) : (
                  brandStores.map(renderStoreOption)
                )}
              </div>
              {brandStores.length > 0 && (
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[11px] text-slate-400">
                    {brandStoresTotal > brandStores.length
                      ? `共 ${brandStoresTotal} 家门店，仅显示前 ${brandStores.length} 家`
                      : `共 ${brandStores.length} 家门店`}
                  </span>
                  <Button
                    type="default"
                    size="sm"
                    onClick={addAllStores}
                    disabled={brandStoresLoading || brandStores.every((s) => selectedStores.some((item) => item.store_id === s.id))}
                  >
                    一键添加
                  </Button>
                </div>
              )}
            </div>
          ) : (
            <p className="text-xs text-slate-400">选择品牌查看该品牌下门店，可逐个或一键添加</p>
          )}
        </div>

        {/* 已选门店列表 */}
        {selectedStores.length === 0 ? (
          <p className="text-xs text-slate-400">尚未配置适用门店，该配置对应团购券默认在所有门店可用</p>
        ) : (
          <div className="space-y-2 max-h-64 overflow-y-auto pr-1">
            {selectedStores.map((entry) => {
              // P3-14：从映射取门店信息回显（来源：加载响应自带字段 + 品牌门店列表合并），不依赖当前列表
              const store = storeMap.get(entry.store_id)
              return (
                <div
                  key={entry.store_id}
                  className="rounded-md border border-slate-200 dark:border-slate-700 p-3 space-y-2"
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="min-w-0 flex items-center gap-2 text-xs">
                      <span className="font-medium text-slate-700 dark:text-slate-200 truncate">
                        {store?.store_name || `门店 #${entry.store_id}`}
                      </span>
                      {(store?.brand || store?.city) && (
                        <span className="text-slate-400 whitespace-nowrap">
                          {store?.brand} · {store?.city}
                        </span>
                      )}
                    </div>
                    <div className="flex items-center gap-3 shrink-0">
                      <label className="flex items-center gap-1.5 text-xs text-slate-500">
                        可用
                        <Switch
                          checked={entry.usable}
                          size="sm"
                          ariaLabel="该门店是否可用"
                          onChange={(checked) => updateSelectedStore(entry.store_id, { usable: checked })}
                        />
                      </label>
                      <Button
                        type="ghost"
                        className="p-1"
                        title="移除该门店"
                        onClick={() => setRemoveStoreConfirm(entry.store_id)}
                      >
                        <X className="w-4 h-4 text-red-400 hover:text-red-500" />
                      </Button>
                    </div>
                  </div>
                </div>
              )
            })}
          </div>
        )}
      </section>

      {/* ==================== 套餐 ==================== */}
      <section className="rounded-lg border border-slate-200 dark:border-slate-700 p-4 space-y-3">
        <div className="flex items-center justify-between">
          <h3 className="flex items-center gap-2 text-sm font-semibold text-slate-800 dark:text-slate-200">
            <Layers className="w-4 h-4 text-emerald-500" />
            套餐列表（{packages.length}）
          </h3>
          <div className="flex gap-2">
            <Button type="default" size="sm" onClick={() => setPackages((prev) => [...prev, { ...EMPTY_PACKAGE, sort_order: String(prev.length) }])}>
              <Plus className="w-3.5 h-3.5" />
              添加套餐
            </Button>
            <Button type="primary" size="sm" onClick={handleSavePackages} disabled={savingPackages}>
              {savingPackages ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : '保存套餐'}
            </Button>
          </div>
        </div>

        {packages.length === 0 ? (
          <p className="text-xs text-slate-400">尚未配置套餐，点击「添加套餐」创建（如：单人餐 / 双人餐）</p>
        ) : (
          <div className="space-y-3 max-h-72 overflow-y-auto pr-1">
            {packages.map((pkg, index) => (
              <div key={index} className="rounded-md border border-slate-200 dark:border-slate-700 p-3 space-y-2">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-medium text-slate-400">套餐 {index + 1}</span>
                  <Button type="ghost" className="p-1" title="删除套餐" onClick={() => setPackages((prev) => prev.filter((_, i) => i !== index))}>
                    <Trash2 className="w-4 h-4 text-red-400 hover:text-red-500" />
                  </Button>
                </div>
                <div className="grid grid-cols-2 gap-2">
                  <div>
                    <label className="text-xs text-slate-500">套餐名称 *</label>
                    <Input value={pkg.package_name} onChange={(e) => updatePackage(index, { package_name: e.target.value })} placeholder="如：双人餐" className="h-8 text-xs" maxLength={200} />
                  </div>
                  <div>
                    <label className="text-xs text-slate-500">价格（元）</label>
                    <Input value={pkg.price} onChange={(e) => updatePackage(index, { price: e.target.value })} placeholder="如：128.00" className="h-8 text-xs" inputMode="decimal" />
                  </div>
                  <div>
                    <label className="text-xs text-slate-500">适用人数</label>
                    <NumberInput
                      value={pkg.people_count}
                      onChange={(value: string) => updatePackage(index, { people_count: value })}
                      min={1}
                      step={1}
                      className="h-8 text-xs"
                    />
                  </div>
                  <div>
                    <label className="text-xs text-slate-500">排序（越小越靠前）</label>
                    <NumberInput
                      value={pkg.sort_order}
                      onChange={(value: string) => updatePackage(index, { sort_order: value })}
                      min={0}
                      step={1}
                      className="h-8 text-xs"
                    />
                  </div>
                </div>
                <div>
                  <label className="text-xs text-slate-500">套餐内容明细</label>
                  <Input.TextArea
                    value={pkg.package_content}
                    onChange={(e) => updatePackage(index, { package_content: e.target.value })}
                    placeholder="如：招牌烤鱼1条 + 凉菜2份 + 饮品2杯"
                    className="text-xs"
                    rows={2}
                  />
                </div>
              </div>
            ))}
          </div>
        )}
      </section>

      {/* ==================== 使用规则 ==================== */}
      <section className="rounded-lg border border-slate-200 dark:border-slate-700 p-4 space-y-3">
        <div className="flex items-center justify-between">
          <h3 className="flex items-center gap-2 text-sm font-semibold text-slate-800 dark:text-slate-200">
            <ScrollText className="w-4 h-4 text-amber-500" />
            使用规则
          </h3>
          <div className="flex items-center gap-2">
            {confirmedAt && (
              <Tag color="bg-green-100 text-green-700" title={confirmedAt}>
                <CheckCircle2 className="w-3 h-3 inline mr-1" />
                已确认
              </Tag>
            )}
            <Button
              type="default"
              size="sm"
              onClick={handleConfirmRule}
              disabled={confirmingRule}
              title="标记规则已确认（AI 回答使用规则时会更可信）"
            >
              {confirmingRule ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : '标记已确认'}
            </Button>
            <Button type="primary" size="sm" onClick={handleSaveRule} disabled={savingRule}>
              {savingRule ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : '保存规则'}
            </Button>
          </div>
        </div>

        <div className="grid grid-cols-2 gap-3">
          <div>
            <label className="text-xs text-slate-500">有效期开始</label>
            <DateTimePicker value={validityStart} onChange={setValidityStart} placeholder="选择开始时间" />
          </div>
          <div>
            <label className="text-xs text-slate-500">有效期结束</label>
            <DateTimePicker value={validityEnd} onChange={setValidityEnd} placeholder="选择结束时间" />
          </div>
        </div>

        <div>
          <label className="text-xs text-slate-500">可用日期（星期）</label>
          <div className="flex flex-wrap gap-2 mt-1">
            {WEEKDAY_OPTIONS.map((day) => (
              <label
                key={day}
                className={`flex items-center gap-1.5 px-2.5 py-1.5 rounded-md border text-xs cursor-pointer transition-colors ${
                  availableDays.includes(day)
                    ? 'border-blue-300 bg-blue-50 text-blue-600 dark:border-blue-700 dark:bg-blue-900/20 dark:text-blue-400'
                    : 'border-slate-200 dark:border-slate-700 text-slate-500 hover:border-blue-200'
                }`}
              >
                <Checkbox checked={availableDays.includes(day)} onChange={() => toggleDay(day)} className="pointer-events-none" />
                {day}
              </label>
            ))}
          </div>
          <p className="text-[10px] text-slate-400 mt-1">不勾选表示不限日期；其它限制可写入下方「节假日限制」</p>
        </div>

        <div>
          <label className="text-xs text-slate-500">可用时段（逗号分隔，如 11:00-14:00, 17:00-21:00）</label>
          <Input value={timeSlots} onChange={(e) => setTimeSlots(e.target.value)} placeholder="11:00-14:00, 17:00-21:00" className="h-9" />
        </div>

        <label className="flex cursor-pointer items-center justify-between gap-3 rounded-md border border-slate-200 p-2.5 dark:border-slate-700">
          <span className="text-sm text-slate-700 dark:text-slate-200">需要提前预约</span>
          <Switch checked={needBooking} onChange={setNeedBooking} ariaLabel="是否需要提前预约" />
        </label>

        <div className="grid grid-cols-2 gap-3">
          <div>
            <label className="text-xs text-slate-500">节假日限制说明</label>
            <Input.TextArea value={holidayLimit} onChange={(e) => setHolidayLimit(e.target.value)} placeholder="如：法定节假日不可用" className="text-xs" rows={2} />
          </div>
          <div>
            <label className="text-xs text-slate-500">房间/包间限制</label>
            <Input.TextArea value={roomLimit} onChange={(e) => setRoomLimit(e.target.value)} placeholder="如：包间需另收服务费" className="text-xs" rows={2} />
          </div>
          <div>
            <label className="text-xs text-slate-500">叠加使用规则</label>
            <Input.TextArea value={stacking} onChange={(e) => setStacking(e.target.value)} placeholder="如：不可与其他优惠同享" className="text-xs" rows={2} />
          </div>
          <div>
            <label className="text-xs text-slate-500">核销方式</label>
            <Input.TextArea value={redeemMethod} onChange={(e) => setRedeemMethod(e.target.value)} placeholder="如：到店出示券码核销" className="text-xs" rows={2} />
          </div>
        </div>

        <div>
          <label className="text-xs text-slate-500">退款政策</label>
          <Input.TextArea value={refundPolicy} onChange={(e) => setRefundPolicy(e.target.value)} placeholder="如：未核销随时退，过期自动退款" className="text-xs" rows={2} />
        </div>

        <div>
          <label className="text-xs text-slate-500">数据来源说明</label>
          <Input value={ruleSource} onChange={(e) => setRuleSource(e.target.value)} placeholder="如：商家确认 / 商品页" className="h-9" maxLength={120} />
        </div>
      </section>

      {/* 移除门店确认 */}
      <ConfirmModal
        isOpen={removeStoreConfirm !== null}
        title="移除门店"
        message="确定将该门店从配置适用列表中移除吗？保存后生效。"
        confirmText="移除"
        cancelText="取消"
        type="warning"
        onConfirm={() => removeStoreConfirm !== null && removeStore(removeStoreConfirm)}
        onCancel={() => setRemoveStoreConfirm(null)}
      />
    </Modal>
  )
}

export default VoucherConfigModal
