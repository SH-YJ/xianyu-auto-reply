/**
 * 上新监控任务表单弹窗
 *
 * 功能：
 * 1. 新建上新监控任务
 * 2. 编辑上新监控任务
 * 3. 配置关键字、价格区间、任务间隔与关联账号（多选）
 */
import { useEffect, useMemo, useState } from 'react'
import { Checkbox } from '@/components/common/form/Checkbox'
import { Button } from '@/components/common/form/Button'
import { Input } from '@/components/common/form/Input'
import { Form } from '@/components/common/form/Form'
import { Loader2, X } from 'lucide-react'
import {
  createListingMonitorTask,
  updateListingMonitorTask,
  MONITOR_TYPE_OPTIONS,
  type ListingMonitorTask,
  type MonitorType,
} from '@/api/monitor/listingMonitor'
import { getAccountDetails } from '@/api/accounts/accounts'
import { getListingMonitorCategories } from '@/api/monitor/listingMonitorCategory'
import { Loading } from '@/components/common/feedback/Loading'
import { Select } from '@/components/common/form/Select'
import FieldHint from '@/components/common/form/FieldHint'
import { RegionSelector } from '@/components/common/business/RegionSelector'
import { useUIStore } from '@/store/uiStore'
import { getApiErrorMessage } from '@/utils/apiError'

interface AccountOption {
  value: string
  label: string
  enabled: boolean
}

interface ListingMonitorFormModalProps {
  initial?: ListingMonitorTask | null
  onClose: () => void
  onSaved: (task: ListingMonitorTask, mode: 'create' | 'update') => void
}

interface ListingMonitorFormState {
  monitorType: MonitorType
  categoryId: string
  keyword: string
  priceMin: string
  priceMax: string
  publishDays: string
  personalOnly: boolean
  freeShippingOnly: boolean
  regionProvince: string
  regionCity: string
  regionDistrict: string
  includeKeywordsText: string
  excludeKeywordsText: string
  minSellerCreditLevel: string
  notificationChannelIds: string[]
  intervalMinutes: string
  collectPages: string
  proxyUrl: string
  accountIds: string[]
  orderAccountIds: string[]
  dmContent: string
  dmBatchSize: string
  orderBatchSize: string
  directOrder: boolean
}

const buildInitialState = (initial?: ListingMonitorTask | null): ListingMonitorFormState => ({
  monitorType: initial?.monitor_type ?? 'listing',
  categoryId: initial?.category_id != null ? String(initial.category_id) : '',
  keyword: initial?.keyword ?? '',
  priceMin: initial?.price_min != null ? String(initial.price_min) : '',
  priceMax: initial?.price_max != null ? String(initial.price_max) : '',
  publishDays: initial?.publish_days != null ? String(initial.publish_days) : '',
  personalOnly: initial?.personal_only ?? true,
  freeShippingOnly: initial?.free_shipping_only ?? false,
  regionProvince: initial?.region_province ?? '',
  regionCity: initial?.region_city ?? '',
  regionDistrict: initial?.region_district ?? '',
  includeKeywordsText: (initial?.include_keywords ?? []).join('，'),
  excludeKeywordsText: (initial?.exclude_keywords ?? []).join('，'),
  minSellerCreditLevel: initial?.min_seller_credit_level != null ? String(initial.min_seller_credit_level) : '',
  notificationChannelIds: (initial?.notification_channel_ids ?? []).map(String),
  intervalMinutes: initial?.interval_minutes != null ? String(initial.interval_minutes) : '5',
  collectPages: initial?.collect_pages != null ? String(initial.collect_pages) : '1',
  proxyUrl: initial?.proxy_url ?? '',
  accountIds: initial?.account_ids ? [...initial.account_ids] : [],
  orderAccountIds: initial?.order_account_ids ? [...initial.order_account_ids] : [],
  dmContent: initial?.dm_content ?? '',
  dmBatchSize: initial?.dm_batch_size != null ? String(initial.dm_batch_size) : '5',
  orderBatchSize: initial?.order_batch_size != null ? String(initial.order_batch_size) : '5',
  directOrder: Boolean(initial?.direct_order),
})

export function ListingMonitorFormModal({ initial, onClose, onSaved }: ListingMonitorFormModalProps) {
  const addToast = useUIStore((s) => s.addToast)
  const [monitorForm] = Form.useForm()
  const isEditMode = Boolean(initial)
  const [saving, setSaving] = useState(false)
  const [form, setForm] = useState<ListingMonitorFormState>(() => buildInitialState(initial))

  const [accountOptions, setAccountOptions] = useState<AccountOption[]>([])
  const [accountLoading, setAccountLoading] = useState(false)
  const [categoryOptions, setCategoryOptions] = useState<{ value: string; label: string }[]>([])

  // 加载分类下拉选项（普通用户仅见自己的分类，管理员可见全部）
  useEffect(() => {
    const loadCategories = async () => {
      try {
        const result = await getListingMonitorCategories()
        if (result.success && result.data) {
          setCategoryOptions(result.data.map((c) => ({ value: String(c.id), label: c.name })))
        }
      } catch (error) {
        addToast({ type: 'error', message: getApiErrorMessage(error, '加载分类列表失败') })
      }
    }
    void loadCategories()
  }, [addToast])

  // 加载账号下拉选项
  useEffect(() => {
    const loadAccounts = async () => {
      try {
        setAccountLoading(true)
        const details = await getAccountDetails()
        setAccountOptions(
          details.map((item) => ({
            value: item.id,
            label: item.note ? `${item.note}（${item.id}）` : item.id,
            enabled: Boolean(item.enabled),
          }))
        )
      } catch (error) {
        addToast({ type: 'error', message: getApiErrorMessage(error, '加载账号列表失败') })
      } finally {
        setAccountLoading(false)
      }
    }
    void loadAccounts()
  }, [addToast])

  // 账号多选仅展示启用账号（采集/下单共用同一份选项）
  const enabledAccountOptions = useMemo(
    () => accountOptions.filter((o) => o.enabled).map((o) => ({ value: o.value, label: o.label })),
    [accountOptions]
  )

  const handleSubmit = async () => {
    const keyword = form.keyword.trim()
    // Ant 风格：提交时统一校验，错误直接显示在对应控件下方
    if (!monitorForm.validate()) {
      return
    }

    const priceMin = form.priceMin.trim() === '' ? null : Number(form.priceMin)
    const priceMax = form.priceMax.trim() === '' ? null : Number(form.priceMax)
    const intervalMinutes = Number(form.intervalMinutes)
    const collectPages = Number(form.collectPages)
    const dmBatchSize = Number(form.dmBatchSize)
    const orderBatchSize = Number(form.orderBatchSize)

    setSaving(true)
    try {
      const parseKeywords = (value: string) => [...new Set(
        value.split(/[，,\n]/).map((item) => item.trim()).filter(Boolean)
      )]
      const payload = {
        monitor_type: form.monitorType,
        category_id: Number(form.categoryId),
        keyword,
        price_min: priceMin,
        price_max: priceMax,
        publish_days: form.monitorType === 'listing'
          ? (form.publishDays === '' ? null : Number(form.publishDays))
          : null,
        personal_only: form.personalOnly,
        free_shipping_only: form.freeShippingOnly,
        region_province: form.regionProvince.trim() || null,
        region_city: form.regionCity.trim() || null,
        region_district: form.regionDistrict.trim() || null,
        include_keywords: parseKeywords(form.includeKeywordsText),
        exclude_keywords: parseKeywords(form.excludeKeywordsText),
        min_seller_credit_level: form.minSellerCreditLevel ? Number(form.minSellerCreditLevel) : null,
        notification_channel_ids: form.notificationChannelIds.map(Number),
        interval_minutes: intervalMinutes,
        collect_pages: collectPages,
        proxy_url: form.proxyUrl.trim() || null,
        account_ids: form.accountIds,
        order_account_ids: form.orderAccountIds,
        dm_content: form.dmContent.trim() || null,
        dm_batch_size: dmBatchSize,
        order_batch_size: orderBatchSize,
        direct_order: form.directOrder,
      }
      const result = isEditMode && initial
        ? await updateListingMonitorTask(initial.id, payload)
        : await createListingMonitorTask(payload)

      if (!result.success || !result.data?.task) {
        addToast({ type: 'error', message: result.message || (isEditMode ? '保存监控任务失败' : '创建监控任务失败') })
        return
      }

      addToast({
        type: 'success',
        message: result.message || (isEditMode ? '监控任务保存成功' : '监控任务创建成功'),
      })
      onSaved(result.data.task, isEditMode ? 'update' : 'create')
    } catch (error) {
      addToast({ type: 'error', message: getApiErrorMessage(error, isEditMode ? '保存监控任务失败' : '创建监控任务失败') })
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="modal-overlay">
      {saving && <Loading fullScreen text={isEditMode ? '正在保存监控任务...' : '正在创建监控任务...'} />}
      <div
        className="modal-content relative"
        style={{
          width: 'min(42rem, calc(100vw - 2rem))',
          height: 'min(85vh, calc(100vh - 2rem))',
          minWidth: 'min(36rem, calc(100vw - 2rem))',
          minHeight: 'min(32rem, calc(100vh - 2rem))',
          maxWidth: 'calc(100vw - 2rem)',
          maxHeight: 'calc(100vh - 2rem)',
          overflow: 'hidden',
          resize: 'both',
        }}
      >
        <div className="modal-header">
          <h2 className="modal-title">{isEditMode ? '编辑上新监控任务' : '新建上新监控任务'}</h2>
          <Button type="ghost" className="modal-close" onClick={onClose} disabled={saving}>
            <X className="w-5 h-5" />
          </Button>
        </div>

        <div className="modal-body">
          <Form form={monitorForm} className="space-y-4">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                            <Form.Item
                label={<>监控类型</>}
                name="monitorType"
                required
                rules={[{ required: true, message: '请选择监控类型' }]}
              >
                <Select
                  value={form.monitorType}
                  onChange={(value) => setForm((prev) => ({ ...prev, monitorType: value as MonitorType }))}
                  options={MONITOR_TYPE_OPTIONS}
                  placeholder="请选择监控类型"
                />
              </Form.Item>

                            <Form.Item
                label={<>所属分类</>}
                name="categoryId"
                required
                rules={[{ required: true, message: '请选择分类' }]}
              >
                <Select
                  value={form.categoryId}
                  onChange={(value) => setForm((prev) => ({ ...prev, categoryId: value }))}
                  options={categoryOptions}
                  placeholder={categoryOptions.length === 0 ? '暂无分类，请先到「监控分类」新建' : '请选择分类'}
                />
              </Form.Item>
            </div>

                        <Form.Item
              label={<>商品关键字</>}
              name="keyword"
              required
              rules={[
                { required: true, message: '请填写商品关键字' },
                {
                  validator: (value) => (String(value ?? '').trim() ? undefined : '请填写商品关键字'),
                },
              ]}
            >
              <Input
                placeholder="如：iPhone 15 黄金"
                value={form.keyword}
                onChange={(e) => setForm((prev) => ({ ...prev, keyword: e.target.value }))}
              />
            </Form.Item>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                            <Form.Item
                label="商品价格最低"
                name="priceMin"
                rules={[
                  {
                    validator: (value, values) => {
                      const text = String(value ?? '').trim()
                      if (!text) return undefined
                      const price = Number(text)
                      if (!Number.isFinite(price) || price < 0) {
                        return '最低价格必须为大于等于0的数字'
                      }
                      const maxText = String(values.priceMax ?? '').trim()
                      if (maxText) {
                        const maxPrice = Number(maxText)
                        if (Number.isFinite(maxPrice) && price > maxPrice) {
                          return '最低价格不能大于最高价格'
                        }
                      }
                      return undefined
                    },
                  },
                ]}
              >
                <Input
                  type="number"
                  min={0}
                  step="0.01"
                  placeholder="不限则留空"
                  value={form.priceMin}
                  onChange={(e) => setForm((prev) => ({ ...prev, priceMin: e.target.value }))}
                />
              </Form.Item>
                            <Form.Item
                label="商品价格最高"
                name="priceMax"
                rules={[
                  {
                    validator: (value) => {
                      const text = String(value ?? '').trim()
                      if (!text) return undefined
                      const price = Number(text)
                      return Number.isFinite(price) && price >= 0
                        ? undefined
                        : '最高价格必须为大于等于0的数字'
                    },
                  },
                ]}
              >
                <Input
                  type="number"
                  min={0}
                  step="0.01"
                  placeholder="不限则留空"
                  value={form.priceMax}
                  onChange={(e) => setForm((prev) => ({ ...prev, priceMax: e.target.value }))}
                />
              </Form.Item>
            </div>

            {form.monitorType === 'listing' && (
                            <Form.Item
                label={<>监控天数 
                  <span className="text-xs text-slate-400 ml-1">（上新监控按发布时间筛选；"最新"为不限天数仅按上新排序）</span></>}
                name="publishDays"
              >
                <Select
                  value={form.publishDays}
                  onChange={(value) => setForm((prev) => ({ ...prev, publishDays: value }))}
                  options={[
                    { value: '', label: '最新' },
                    { value: '1', label: '1天内' },
                    { value: '3', label: '3天内' },
                    { value: '7', label: '7天内' },
                    { value: '14', label: '14天内' },
                  ]}
                  placeholder="最新"
                />
              </Form.Item>
            )}

                        <Form.Item
              label="商品筛选条件"
            >
              <div className="rounded-xl border border-slate-200 dark:border-slate-700 p-4 space-y-4">
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <label className="flex items-center gap-2 cursor-pointer select-none">
                  <Checkbox
                    checked={form.personalOnly}
                    onChange={(e) => setForm((prev) => ({ ...prev, personalOnly: e.target.checked }))}
                  />
                  <span className="input-label mb-0">仅个人卖家</span>
                </label>
                <label className="flex items-center gap-2 cursor-pointer select-none">
                  <Checkbox
                    checked={form.freeShippingOnly}
                    onChange={(e) => setForm((prev) => ({ ...prev, freeShippingOnly: e.target.checked }))}
                  />
                  <span className="input-label mb-0">仅包邮商品</span>
                </label>
                </div>

                <RegionSelector
                  province={form.regionProvince}
                  city={form.regionCity}
                  district={form.regionDistrict}
                  onChange={({ province, city, district }) => setForm((prev) => ({
                    ...prev,
                    regionProvince: province,
                    regionCity: city,
                    regionDistrict: district,
                  }))}
                />

                                <Form.Item
                  label="必须包含关键词"
                >
                  <Input.TextArea rows={2} placeholder="如：国行，全新（逗号或换行分隔）" value={form.includeKeywordsText} onChange={(e) => setForm((prev) => ({ ...prev, includeKeywordsText: e.target.value }))} />
                </Form.Item>
                                <Form.Item
                  label="排除关键词"
                >
                  <Input.TextArea rows={2} placeholder="如：维修，换屏，仅展示（逗号或换行分隔）" value={form.excludeKeywordsText} onChange={(e) => setForm((prev) => ({ ...prev, excludeKeywordsText: e.target.value }))} />
                </Form.Item>

                                <Form.Item
                  label="卖家信用"
                >
                  <Select
                    value={form.minSellerCreditLevel}
                    onChange={(value) => setForm((prev) => ({ ...prev, minSellerCreditLevel: value }))}
                    options={[
                      { value: '', label: '不限' },
                      { value: '1', label: '信用较差及以上（1级）' },
                      { value: '2', label: '信用中等及以上（2级）' },
                      { value: '3', label: '信用良好及以上（3级）' },
                      { value: '4', label: '信用优秀及以上（4级）' },
                      { value: '5', label: '仅信用极好（5级）' },
                    ]}
                    placeholder="不限"
                  />
                  <FieldHint>卖家信用读取闲鱼商品详情的官方信用等级；无法确认的商品按不匹配处理。</FieldHint>
                </Form.Item>
              </div>
            </Form.Item>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                            <Form.Item
                label={<>任务间隔（分钟）</>}
                name="intervalMinutes"
                required
                rules={[
                  { required: true, message: '任务间隔必须为大于等于1的整数分钟' },
                  {
                    validator: (value) => {
                      const text = String(value ?? '').trim()
                      if (!text) return undefined
                      const interval = Number(text)
                      return Number.isInteger(interval) && interval >= 1
                        ? undefined
                        : '任务间隔必须为大于等于1的整数分钟'
                    },
                  },
                ]}
              >
                <Input
                  type="number"
                  min={1}
                  step="1"
                  placeholder="如：5"
                  value={form.intervalMinutes}
                  onChange={(e) => setForm((prev) => ({ ...prev, intervalMinutes: e.target.value }))}
                />
              </Form.Item>
                            <Form.Item
                label={<>采集页数</>}
                name="collectPages"
                required
                rules={[
                  { required: true, message: '采集页数必须为大于等于1的整数' },
                  {
                    validator: (value) => {
                      const text = String(value ?? '').trim()
                      if (!text) return undefined
                      const pages = Number(text)
                      return Number.isInteger(pages) && pages >= 1
                        ? undefined
                        : '采集页数必须为大于等于1的整数'
                    },
                  },
                ]}
              >
                <Input
                  type="number"
                  min={1}
                  step="1"
                  placeholder="默认 1"
                  value={form.collectPages}
                  onChange={(e) => setForm((prev) => ({ ...prev, collectPages: e.target.value }))}
                />
              </Form.Item>
            </div>

                        <Form.Item
              label={<>代理API地址
                <span className="text-xs text-slate-400 ml-1">（选填；调用该API获取代理IP，采集与详情请求走代理。留空=直连）</span></>}
            >
              <Input
                placeholder="如：http://proxy-provider.com/get?type=text  （留空不使用代理）"
                value={form.proxyUrl}
                onChange={(e) => setForm((prev) => ({ ...prev, proxyUrl: e.target.value }))}
              />
            </Form.Item>

                        <Form.Item
              label={<>采集账号（可多选）
                <span className="text-xs text-slate-400 ml-1">（非必填，未配置或失效时回退用户级兜底采集账号）</span></>}
            >
              <Select mode="multiple"
                value={form.accountIds}
                onChange={(values) => setForm((prev) => ({ ...prev, accountIds: values }))}
                options={enabledAccountOptions}
                placeholder={accountLoading ? '正在加载账号...' : '不使用（请选择采集账号）'}
                className="mt-1"
              />
            </Form.Item>

                        <Form.Item
              label={<>下单账号（可多选）
                <span className="text-xs text-slate-400 ml-1">（启用账号，私信与下单共用，非必填）</span></>}
              name="orderAccountIds"
              rules={[
                {
                  validator: (value) => {
                    const ids = Array.isArray(value) ? value : []
                    if (form.directOrder && ids.length === 0) {
                      return '开启采集后直接下单需配置下单账号'
                    }
                    return undefined
                  },
                },
              ]}
            >
              <Select mode="multiple"
                value={form.orderAccountIds}
                onChange={(values) => setForm((prev) => ({ ...prev, orderAccountIds: values }))}
                options={enabledAccountOptions}
                placeholder={accountLoading ? '正在加载账号...' : '不使用（请选择下单账号）'}
                className="mt-1"
              />
            </Form.Item>

                        <Form.Item
              label={<>私信内容
                {form.orderAccountIds.length > 0 ? <span className="text-red-500">*</span> : <span className="text-xs text-slate-400 ml-1">（配置下单账号后必填）</span>}</>}
              name="dmContent"
              required={form.orderAccountIds.length > 0 && !form.directOrder}
              rules={[
                {
                  required: form.orderAccountIds.length > 0 && !form.directOrder,
                  message: '配置了下单账号后，私信内容必填（或开启采集后直接下单）',
                },
                {
                  validator: (value) => {
                    const required = form.orderAccountIds.length > 0 && !form.directOrder
                    if (required && !String(value ?? '').trim()) {
                      return '配置了下单账号后，私信内容必填（或开启采集后直接下单）'
                    }
                    return undefined
                  },
                },
              ]}
            >
              <Input.TextArea
                rows={3}
                placeholder="命中商品后向卖家发送的私信内容"
                value={form.dmContent}
                onChange={(e) => setForm((prev) => ({ ...prev, dmContent: e.target.value }))}
              />
            </Form.Item>

                        <Form.Item
              label={<>每次私信处理条数 
                <span className="text-xs text-slate-400 ml-1">（定时私信任务每轮最多处理的商品数，1~100）</span></>}
              name="dmBatchSize"
              required
              rules={[
                { required: true, message: '每次私信处理条数必须为 1~100 的整数' },
                {
                  validator: (value) => {
                    const text = String(value ?? '').trim()
                    if (!text) return undefined
                    const size = Number(text)
                    return Number.isInteger(size) && size >= 1 && size <= 100
                      ? undefined
                      : '每次私信处理条数必须为 1~100 的整数'
                  },
                },
              ]}
            >
              <Input
                type="number"
                min={1}
                max={100}
                step="1"
                placeholder="默认 5"
                value={form.dmBatchSize}
                onChange={(e) => setForm((prev) => ({ ...prev, dmBatchSize: e.target.value }))}
              />
            </Form.Item>

                        <Form.Item
              label={<>每次下单处理条数 
                <span className="text-xs text-slate-400 ml-1">（定时下单任务每轮最多处理的商品数，1~100）</span></>}
              name="orderBatchSize"
              required
              rules={[
                { required: true, message: '每次下单处理条数必须为 1~100 的整数' },
                {
                  validator: (value) => {
                    const text = String(value ?? '').trim()
                    if (!text) return undefined
                    const size = Number(text)
                    return Number.isInteger(size) && size >= 1 && size <= 100
                      ? undefined
                      : '每次下单处理条数必须为 1~100 的整数'
                  },
                },
              ]}
            >
              <Input
                type="number"
                min={1}
                max={100}
                step="1"
                placeholder="默认 5"
                value={form.orderBatchSize}
                onChange={(e) => setForm((prev) => ({ ...prev, orderBatchSize: e.target.value }))}
              />
            </Form.Item>

            <div className="input-group">
              <label className="flex items-center gap-2 cursor-pointer select-none">
                <Checkbox
                  checked={form.directOrder}
                  onChange={(e) => setForm((prev) => ({ ...prev, directOrder: e.target.checked }))}
                />
                <span className="input-label mb-0">采集后直接下单</span>
              </label>
              <FieldHint>开启后，新采集到的商品立即用下单账号下单（跳过私信），下单完成后再入库，避免与定时下单任务并发。需配置下单账号。</FieldHint>
            </div>
          </Form>
        </div>

        <div className="modal-footer">
          <Button type="default" onClick={onClose} disabled={saving}>取消</Button>
          <Button type="primary" onClick={handleSubmit} disabled={saving}>
            {saving && <Loader2 className="w-4 h-4 animate-spin" />}
            {isEditMode ? '保存修改' : '确认新建'}
          </Button>
        </div>
      </div>
    </div>
  )
}

export default ListingMonitorFormModal
