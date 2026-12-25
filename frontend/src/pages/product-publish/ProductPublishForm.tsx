/**
 * 单品发布左侧信息表单。
 * 将截图中的基础信息、规格、价格、发货和所在地交互集中管理。
 */
import { useState } from 'react'
import { Checkbox } from '@/components/common/form/Checkbox'
import { Button } from '@/components/common/form/Button'
import { Input } from '@/components/common/form/Input'
import { Form } from '@/components/common/form/Form'
import { ChevronRight, HelpCircle, Loader2, MapPin, RefreshCw, Trash2 } from 'lucide-react'
import type { MaterialPriceModeOption, PublishAccountCapability, PublishServiceOption } from '@/api/publish/productPublish'
import { Select } from '@/components/common/form/Select'
import NumberInput from '@/components/common/form/NumberInput'
import ProductSpecificationsEditor from './ProductSpecificationsEditor'
import AddressPickerModal from './AddressPickerModal'
import PlatformCategoryRecommender from './PlatformCategoryRecommender'
import PublishServiceCard from './PublishServiceCard'
import type { ProductSpecification, PublishForm, ShippingMethod, SkuRow } from './publishTypes'

const SHIPPING_OPTIONS: Array<{ value: ShippingMethod; label: string }> = [
  { value: 'free', label: '包邮' },
  { value: 'distance', label: '按距离计费' },
  { value: 'fixed', label: '一口价' },
  { value: 'template', label: '运费模板' },
  { value: 'none', label: '无需邮寄' },
]

interface ProductPublishFormProps {
  form: PublishForm
  setForm: React.Dispatch<React.SetStateAction<PublishForm>>
  accounts: any[]
  onUploadSpecImage: (file: File) => Promise<string | null>
  showAccount?: boolean
  categoryLocked?: boolean
  onCategoryEdit?: () => void
  /**
   * 修改标题/描述时是否自动解锁类目并重新推荐。
   * 平台商品编辑（鱼小铺）必须传 false：解锁会触发推荐接口回写类目并清空
   * platform_attributes/brand/condition，导致只改标题也会覆盖平台已保存的成色、品牌等属性。
   */
  unlockCategoryOnTextChange?: boolean
  accountCapability?: PublishAccountCapability | null
  capabilityLoading?: boolean
  /** 是否展示动态服务承诺卡片（素材库弹窗不持久化服务开关，传 false 关闭） */
  showServiceCard?: boolean
  /** 编辑详情已下发的服务列表（避免重复请求接口） */
  serviceInitialOptions?: PublishServiceOption[]
  /** 显式指定是否鱼小铺账号（如编辑弹窗已知目标账号类型），不传则取 accountCapability */
  serviceFishShop?: boolean | null
  /** 拉取服务列表所用的账号ID（如卖同款选了别的发布账号），默认取 form.account_id */
  serviceAccountId?: string
  materialPriceConfig?: {
    mode: 'fixed' | 'random'
    min: string
    max: string
    options: MaterialPriceModeOption[]
    loading: boolean
    error: string
    onModeChange: (mode: 'fixed' | 'random') => void
    onMinChange: (value: string) => void
    onMaxChange: (value: string) => void
    onRetry: () => void
  }
}

export function ProductPublishForm({ form, setForm, accounts, onUploadSpecImage, showAccount = true, categoryLocked = false, onCategoryEdit, unlockCategoryOnTextChange = true, accountCapability = null, capabilityLoading = false, showServiceCard = true, serviceInitialOptions, serviceFishShop, serviceAccountId, materialPriceConfig }: ProductPublishFormProps) {
  const [showAddressPicker, setShowAddressPicker] = useState(false)
  // 未传账号能力时保持公共表单原有功能；只有明确检测为普通卖家才收起鱼小铺字段。
  const isFishShop = accountCapability?.is_fish_shop !== false
  const shippingOptions = isFishShop
    ? SHIPPING_OPTIONS
    : SHIPPING_OPTIONS.filter((option) => option.value !== 'template')
  const hasUnsupportedPersonalSpecifications = !isFishShop
    && (form.specifications.length > 0 || form.sku_rows.length > 0)

  const update = (patch: Partial<PublishForm>) => {
    if (unlockCategoryOnTextChange && (patch.title !== undefined || patch.description !== undefined) && onCategoryEdit) onCategoryEdit()
    setForm((current) => ({ ...current, ...patch }))
  }
  const updateSpecs = (specifications: ProductSpecification[], skuRows: SkuRow[]) => update({ specifications, sku_rows: skuRows, price: skuRows[0]?.price || form.price })

  // 服务费与预估到手价：鱼小铺固定 1.6%，普通账号取能力检测返回的基础费率（默认 0.6%）
  const normalFeeRateRaw = Number(accountCapability?.commission_config.percent)
  const feeRate = isFishShop
    ? 0.016
    : (Number.isFinite(normalFeeRateRaw) && normalFeeRateRaw > 0 ? normalFeeRateRaw : 0.006)
  const feeRatePercent = `${Number((feeRate * 100).toFixed(2))}%`
  const feeLabel = isFishShop ? '鱼小铺软件服务费' : '基础软件服务费'
  const feeTip = isFishShop
    ? `鱼小铺软件服务费按成交额（含运费）的${feeRatePercent}计收`
    : `基础软件服务费 = 成交额（含运费）*${feeRatePercent}`
  const priceValue = Number(form.price) || 0
  const postageValue = form.shipping_method === 'free' || form.shipping_method === 'none' ? 0 : Number(form.postage) || 0
  const dealAmount = Math.round((priceValue + postageValue) * 100) / 100
  const feeAmount = Math.round(dealAmount * feeRate * 100) / 100
  const netAmount = Math.round((dealAmount - feeAmount) * 100) / 100
  const showPriceEstimate = materialPriceConfig?.mode !== 'random'

  const setShippingMethod = (shipping_method: ShippingMethod) => {
    update({ shipping_method, delivery_method: shipping_method === 'none' ? 'pickup' : 'express' })
  }

  return (
    <>
      <div className="vben-card relative">
        <div className="vben-card-header"><h2 className="vben-card-title">商品信息</h2></div>
        <div className="vben-card-body space-y-5">
          {showAccount &&           <Form.Item
            label={<>发布账号</>}
            required
          >
            <Select
              value={form.account_id}
              onChange={(value) => update({ account_id: value })}
              options={[
...accounts.map((account: any) => ({
                  value: account.id,
                  label: `${account.note ? `${account.note} (${account.id})` : account.id}${account.enabled === false ? '（未启动）' : ''}`,
                  key: account.id,
                })),
              ]}
              placeholder="请选择"
            />
            {accountCapability && <div className="mt-2 flex items-center gap-2 text-xs text-slate-500 dark:text-slate-400"><span className={`h-2 w-2 rounded-full ${accountCapability.is_fish_shop ? 'bg-emerald-500' : 'bg-slate-400'}`} /><span>{accountCapability.is_fish_shop ? '鱼小铺账号' : '普通卖家账号'}</span></div>}
          </Form.Item>}

          {hasUnsupportedPersonalSpecifications && (
            <div className="flex flex-col gap-3 rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-amber-800 dark:border-amber-700 dark:bg-amber-900/20 dark:text-amber-300 sm:flex-row sm:items-center sm:justify-between">
              <span>当前表单仍包含鱼小铺规格数据，普通卖家发布前需要清除。</span>
              <Button type="default" className="flex-shrink-0 px-3 py-1.5 text-xs" onClick={() => updateSpecs([], [])}>
                <Trash2 className="h-3.5 w-3.5" />清除规格数据
              </Button>
            </div>
          )}

          <section className="space-y-3">
            <h3 className="text-base font-semibold text-slate-800 dark:text-slate-100">基础信息</h3>
                        <Form.Item
              label={<>商品标题 <span className="text-xs text-slate-400 ml-2 font-normal">仅本系统展示，不发布到闲鱼</span><span className="text-xs text-slate-400 ml-2 font-normal">{form.title.length}/30</span></>}
              required
            >
              <Input maxLength={30} placeholder="请输入商品标题（最多30字）" value={form.title} onChange={(event) => update({ title: event.target.value })} />
            </Form.Item>
                        <Form.Item
              label={<>宝贝描述</>}
              required
            >
              <Input.TextArea className="min-h-32" rows={6} maxLength={1500} placeholder="第一行将作为闲鱼商品标题（最多30字），请先填写标题再换行；例如：iPhone 15 256G 黑色 95新" value={form.description} onChange={(event) => update({ description: event.target.value })} />
              <div className="flex justify-between text-xs text-slate-400 mt-1"><span>属性规格　上传主图/填写内容后将为你智能识别属性</span><span>{form.description.length}/1500</span></div>
            </Form.Item>
            <PlatformCategoryRecommender
              form={form}
              onChange={update}
              categoryLocked={categoryLocked}
              onReselectCategory={onCategoryEdit}
            />
          </section>

          {materialPriceConfig && (
            <section className="space-y-3">
              <h3 className="text-base font-semibold text-slate-800 dark:text-slate-100">价格模式</h3>
              {materialPriceConfig.error ? (
                <div className="rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-700 dark:border-red-800 dark:bg-red-900/20 dark:text-red-300">
                  <p>{materialPriceConfig.error}</p>
                  <Button type="default" className="mt-2" onClick={materialPriceConfig.onRetry}>
                    <RefreshCw className="h-4 w-4" />重新加载
                  </Button>
                </div>
              ) : (
                                <Form.Item
                  label={<>价格模式</>}
                  required
                >
                  <Select
                    value={materialPriceConfig.mode}
                    disabled={materialPriceConfig.loading || materialPriceConfig.options.length === 0}
                    onChange={(value) => materialPriceConfig.onModeChange(value as 'fixed' | 'random')}
                    options={[
                      ...(materialPriceConfig.loading ? [{ value: '', label: '加载中...', key: 'loading' }] : []),
                      ...materialPriceConfig.options.map((option) => ({ value: option.value, label: option.label, key: option.value })),
                    ]}
                  />
                </Form.Item>
              )}
              {materialPriceConfig.mode === 'random' && !materialPriceConfig.error && form.specifications.length === 0 && (
                <>
                  <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                                        <Form.Item
                      label={<>最小价格</>}
                      required
                    >
                      <NumberInput prefix="¥" min={0.01} step={0.01} placeholder="0.00" value={materialPriceConfig.min} onChange={materialPriceConfig.onMinChange} />
                    </Form.Item>
                                        <Form.Item
                      label={<>最大价格</>}
                      required
                    >
                      <NumberInput prefix="¥" min={0.01} step={0.01} placeholder="0.00" value={materialPriceConfig.max} onChange={materialPriceConfig.onMaxChange} />
                    </Form.Item>
                  </div>
                  <p className="text-xs text-slate-400">发布时会在该区间内随机生成一个价格并保留两位小数；原价和库存保持不变。</p>
                </>
              )}
              {materialPriceConfig.mode === 'random' && !materialPriceConfig.error && form.specifications.length > 0 && (
                <p className="text-xs text-slate-400">请在下方每个规格组合中分别设置最小价格和最大价格；发布时各规格按自己的区间独立随机。</p>
              )}
            </section>
          )}

          {isFishShop && <section className="space-y-3">
            <div className="flex items-center justify-between"><h3 className="text-base font-semibold text-slate-800 dark:text-slate-100">商品规格</h3><span className="text-xs text-slate-400">最多添加2个规格类型</span></div>
            <ProductSpecificationsEditor
              specifications={form.specifications}
              skuRows={form.sku_rows}
              onChange={updateSpecs}
              onUploadImage={onUploadSpecImage}
              priceMode={materialPriceConfig?.mode || 'fixed'}
            />
          </section>}

          {(!isFishShop || form.specifications.length === 0) && (
            <section className="space-y-3">
              <h3 className="text-base font-semibold text-slate-800 dark:text-slate-100">价格</h3>
              <div className={`grid grid-cols-1 gap-3 ${isFishShop ? 'md:grid-cols-3' : 'md:grid-cols-2'}`}>
                {materialPriceConfig?.mode !== 'random' &&                 <Form.Item
                  label={<>价格</>}
                  required
                >
                  <NumberInput prefix="¥" min={0} step={0.01} placeholder="0.00" value={form.price} onChange={(value) => update({ price: value })} />
                </Form.Item>}
                                <Form.Item
                  label="原价"
                >
                  <NumberInput prefix="¥" min={0} step={0.01} placeholder="0.00" value={form.original_price} onChange={(value) => update({ original_price: value })} />
                </Form.Item>
                {isFishShop &&                 <Form.Item
                  label="库存"
                >
                  <NumberInput min={1} step={1} value={String(form.quantity)} onChange={(value) => update({ quantity: value.trim() === '' ? 1 : Math.max(1, Math.floor(Number(value) || 1)) })} />
                </Form.Item>}
              </div>
              {showPriceEstimate && (
                <div className="space-y-1.5 text-xs leading-5 text-slate-500 dark:text-slate-400">
                  <div className="flex items-center gap-1.5">
                    <span>{feeLabel}({feeRatePercent})</span>
                    <span title={feeTip} className="inline-flex cursor-help items-center text-slate-400"><HelpCircle className="h-3.5 w-3.5" /></span>
                    <span className="text-slate-600 dark:text-slate-300">¥{feeAmount.toFixed(2)}</span>
                  </div>
                  <div className="flex items-center gap-1.5">
                    <span>预估到手价（含运费）</span>
                    <span className="text-slate-600 dark:text-slate-300">¥{netAmount.toFixed(2)}</span>
                  </div>
                </div>
              )}
            </section>
          )}

          {showServiceCard && (
            <PublishServiceCard
              accountId={serviceAccountId !== undefined ? serviceAccountId : form.account_id}
              categoryId={form.platform_category_id}
              categoryName={form.platform_category_name || form.category}
              channelCategoryId={form.platform_channel_category_id}
              tbCategoryId={form.platform_tb_category_id}
              isFishShop={serviceFishShop !== undefined ? serviceFishShop : accountCapability?.is_fish_shop}
              initialOptions={serviceInitialOptions}
              value={form.user_rights}
              onChange={(user_rights) => setForm((current) => ({ ...current, user_rights }))}
            />
          )}

          <section className="space-y-3">
            <h3 className="text-base font-semibold text-slate-800 dark:text-slate-100">发货设置</h3>
            <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
              {shippingOptions.map((option) => (
                <label key={option.value} className="inline-flex items-center gap-1.5 text-sm text-slate-600 dark:text-slate-300 cursor-pointer">
                  <input type="radio" name="shipping_method" checked={form.shipping_method === option.value} onChange={() => setShippingMethod(option.value)} />{option.label}
                </label>
              ))}
              <label className="inline-flex items-center gap-2 text-sm text-slate-600 dark:text-slate-300 cursor-pointer"><span>支持自提</span><Checkbox checked={form.support_pickup} onChange={(event) => update({ support_pickup: event.target.checked })} /></label>
            </div>
            {!isFishShop && form.shipping_method === 'template' && <p className="text-xs text-amber-600 dark:text-amber-400">普通卖家不支持运费模板，请重新选择发货方式</p>}
            {form.shipping_method !== 'free' && form.shipping_method !== 'none' && <div className="grid grid-cols-1 md:grid-cols-2 gap-3">            <Form.Item
              label="运费（元）"
            >
              <NumberInput min={0} step={0.01} placeholder="0.00" value={form.postage} onChange={(value) => update({ postage: value })} />
            </Form.Item></div>}
                        <Form.Item
              label="宝贝所在地"
            >
              <button type="button" className="input-ios text-left flex items-center gap-2" onClick={() => setShowAddressPicker(true)}><MapPin className="w-4 h-4 text-slate-500" /><span className="truncate flex-1">{form.address || '请选择宝贝所在地'}</span><ChevronRight className="w-4 h-4 text-slate-400" /></button>
            </Form.Item>
          </section>
        </div>
        {capabilityLoading && <div className="absolute inset-0 z-20 flex items-center justify-center rounded-lg bg-white/75 backdrop-blur-sm dark:bg-slate-800/75"><div className="flex items-center gap-2 text-sm font-medium text-slate-600 dark:text-slate-300"><Loader2 className="h-5 w-5 animate-spin text-blue-500" />正在检测账号发布能力...</div></div>}
      </div>
      <AddressPickerModal open={showAddressPicker} currentValue={form.address} onClose={() => setShowAddressPicker(false)} onSelect={(address, expectedText) => { update({ address, address_expected_text: expectedText }); setShowAddressPicker(false) }} />
    </>
  )
}

export default ProductPublishForm
