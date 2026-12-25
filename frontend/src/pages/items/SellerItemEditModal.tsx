import { Modal } from '@/components/common/feedback/Modal'
import { Button } from '@/components/common/form/Button'
import { Input } from '@/components/common/form/Input'
import { Select } from '@/components/common/form/Select'
import { Form } from '@/components/common/form/Form'
/**
 * 闲鱼商品编辑弹窗（鱼小铺 / 普通账号）。
 * 界面复用单品发布表单（ProductPublishForm），提交后直接同步到闲鱼平台。
 * 平台类目默认锁定，可点「重新选择分类」解锁；类目属性（成色/品牌等）可直接修改。
 */
import React, { useEffect, useRef, useState } from 'react'
import { Loader2, Trash2, Upload } from 'lucide-react'
import { useUIStore } from '@/store/uiStore'
import {
  getSellerItemEditDetail,
  sellSameItem,
  updateItem,
  updateSellerItem,
  type SellerItemEditForm,
  type SellerItemEditPayload,
} from '@/api/items/items'
import { uploadProductImages, uploadProductVideos, type MaterialVideo, type PublishServiceOption, type PublishSkuRow, type PublishSpecification } from '@/api/publish/productPublish'
import { getApiErrorMessage } from '@/utils/apiError'
import { ImagePreviewModal } from '@/components/common/feedback/ImagePreviewModal'
import type { Account } from '@/types'
import ProductPublishForm from '@/pages/product-publish/ProductPublishForm'
import ProductVideoUploader from '@/pages/product-publish/ProductVideoUploader'
import {
  buildSkuKey,
  findDuplicateSpecificationValue,
  type ProductSpecification,
  type PublishForm,
  type SkuRow,
} from '@/pages/product-publish/publishTypes'

type SellerEditFormState = PublishForm & { images: string[] }

interface Props {
  cookieId: string
  itemId: string
  itemTitle?: string
  initialCostPrice?: string
  /** edit-编辑原商品；sell-same-按原商品配置发布全新商品并复用本地配置 */
  mode?: 'edit' | 'sell-same'
  /** 卖同款可选的发布账号（默认原商品账号），账号属性用于前端校验普通卖家限制 */
  accounts?: Array<Account & { account_type?: string }>
  onClose: () => void
  onSaved: () => void
}

const emptyForm = (): SellerEditFormState => ({
  account_id: '',
  title: '',
  description: '',
  price: '',
  original_price: '',
  category: '',
  platform_category_id: '',
  platform_category_name: '',
  platform_channel_category_id: '',
  platform_channel_category_name: '',
  platform_leaf_id: '',
  platform_tb_category_id: '',
  platform_category_path: [],
  platform_attributes: [],
  category_source: 'manual',
  videos: [],
  quantity: 1,
  address: '',
  address_expected_text: undefined,
  delivery_method: 'express',
  shipping_method: 'free',
  support_pickup: false,
  postage: '0',
  brand: '',
  condition: '全新',
  specifications: [],
  sku_rows: [],
  user_rights: {},
  images: [],
})

const createInternalSpecifications = (specifications: PublishSpecification[] = []): ProductSpecification[] =>
  specifications.map((spec, specIndex) => ({
    id: `spec-${specIndex}-${Date.now()}`,
    name: spec.name,
    supportImage: Boolean(spec.support_image),
    values: (spec.values || []).map((value, valueIndex) => ({
      id: `value-${specIndex}-${valueIndex}-${Date.now()}`,
      name: value.name,
      image: value.image || null,
    })),
  }))

const createInternalSkuRows = (
  rows: PublishSkuRow[] = [],
  specifications: ProductSpecification[] = [],
): SkuRow[] =>
  rows.map((row) => ({
    key: buildSkuKey(specifications, row.specs || {}),
    specs: row.specs || {},
    price: String(row.price ?? ''),
    price_min: row.price_min == null ? '' : String(row.price_min),
    price_max: row.price_max == null ? '' : String(row.price_max),
    stock: row.stock == null ? '' : String(row.stock),
  }))

/** 把后端返回的平台商品详情转成发布表单同构的内部状态。 */
const toFormState = (detail: SellerItemEditForm, forSellSame = false): SellerEditFormState => {
  const specifications = createInternalSpecifications(detail.specifications)
  // 编辑回填平台当前开启状态；卖同款是新发布，按平台下发 defaultEnable 默认勾选
  const userRights: Record<string, boolean> = {}
  if (forSellSame && detail.service_options?.length) {
    for (const opt of detail.service_options) {
      userRights[opt.code] = Boolean(opt.default_enable)
    }
  } else {
    for (const opt of detail.service_options || []) {
      userRights[opt.code] = Boolean(opt.enable)
    }
  }
  return {
    ...emptyForm(),
    user_rights: userRights,
    title: detail.title || '',
    description: detail.description || '',
    price: detail.price == null ? '' : String(detail.price),
    original_price: detail.original_price == null ? '' : String(detail.original_price),
    category: detail.category || '',
    platform_category_id: detail.platform_category_id || '',
    platform_category_name: detail.platform_category_name || '',
    platform_channel_category_id: detail.platform_channel_category_id || '',
    platform_channel_category_name: detail.platform_channel_category_name || '',
    platform_leaf_id: detail.platform_leaf_id || '',
    platform_tb_category_id: detail.platform_tb_category_id || '',
    platform_category_path: detail.platform_category_path || [],
    platform_attributes: detail.platform_attributes || [],
    category_source: detail.category_source || 'manual',
    videos: detail.videos || [],
    // 平台售罄商品库存允许为 0，不能用 || 把它回填成 1。
    quantity: detail.quantity ?? 1,
    address: detail.address || '',
    address_expected_text: detail.address_expected_text || undefined,
    delivery_method: detail.delivery_method || 'express',
    shipping_method: detail.shipping_method || 'free',
    support_pickup: Boolean(detail.support_pickup),
    postage: String(detail.postage ?? 0),
    brand: detail.brand || '',
    condition: detail.condition || '全新',
    specifications,
    sku_rows: createInternalSkuRows(detail.sku_rows, specifications),
    images: detail.images || [],
  }
}

/** 组装提交到闲鱼平台的编辑参数。 */
const toEditPayload = (form: SellerEditFormState): SellerItemEditPayload => {
  const price = form.specifications.length > 0 ? Number(form.sku_rows[0]?.price || form.price) : Number(form.price)
  return {
    title: form.title.trim(),
    description: form.description,
    price,
    original_price: form.original_price.trim() ? Number(form.original_price) : null,
    images: form.images,
    // 平台已有视频带 file_id，后端凭此原样回传不重复上传；
    // 空数组表示用户删光了视频，后端会真正清空平台视频
    videos: form.videos,
    platform_category_id: form.platform_category_id.trim() || null,
    platform_category_name: form.platform_category_name.trim() || null,
    platform_channel_category_id: form.platform_channel_category_id.trim() || null,
    platform_channel_category_name: form.platform_channel_category_name.trim() || null,
    platform_leaf_id: form.platform_leaf_id.trim() || null,
    platform_tb_category_id: form.platform_tb_category_id.trim() || null,
    platform_attributes: form.platform_attributes,
    specifications: form.specifications.map((spec) => ({
      name: spec.name,
      support_image: spec.supportImage,
      values: spec.values.map((value) => ({ name: value.name, image: value.image || undefined })),
    })),
    sku_rows: form.sku_rows.map((row) => ({
      specs: row.specs,
      price: Number(row.price),
      stock: Number(row.stock) || 0,
    })),
    quantity: form.specifications.length > 0 ? 1 : form.quantity,
    address: form.address.trim() || null,
    address_expected_text: form.address_expected_text?.trim() || null,
    delivery_method: form.delivery_method,
    shipping_method: form.shipping_method,
    support_pickup: form.support_pickup,
    postage: Number(form.postage) || 0,
    brand: form.brand.trim() || null,
    condition: form.condition || null,
    user_rights: form.user_rights,
  }
}

export function SellerItemEditModal({ cookieId, itemId, itemTitle, initialCostPrice, mode = 'edit', accounts = [], onClose, onSaved }: Props) {
  const addToast = useUIStore((s) => s.addToast)
  const isSellSame = mode === 'sell-same'
  // 卖同款发布账号：默认原商品账号，可切换到同一用户下的其他账号
  const [publishAccountId, setPublishAccountId] = useState(cookieId)
  const fileInputRef = useRef<HTMLInputElement>(null)
  // 平台原始发货设置：未改动时后端会原样复用平台快照（运费模板/一口价也能保住），
  // 一旦改动则只支持抓包已确认的包邮/无需邮寄，需要在提交前拦下来给出中文提示
  const initialShippingRef = useRef<{ method: string; postage: number } | null>(null)
  const [form, setForm] = useState<SellerEditFormState>(() => emptyForm())
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState('')
  // 平台已有类目默认锁定，避免弹窗内的推荐请求覆盖平台已保存的类目与属性
  const [categoryLocked, setCategoryLocked] = useState(true)
  // 编辑详情接口下发的鱼小铺标记与服务选项（用于不重复拉取动态服务列表）
  const [sourceIsFishShop, setSourceIsFishShop] = useState<boolean | null>(null)
  const [serviceOptions, setServiceOptions] = useState<PublishServiceOption[] | undefined>(undefined)
  const [saving, setSaving] = useState(false)
  const [uploading, setUploading] = useState(false)
  // 图片预览：点击缩略图放大，可翻看全部图片
  const [previewIndex, setPreviewIndex] = useState<number | null>(null)
  // 成本价仅存本地商品表，用于订单利润计算，不随平台编辑请求提交
  const [costPrice, setCostPrice] = useState(initialCostPrice || '0.00')

  useEffect(() => {
    let cancelled = false
    const load = async () => {
      setLoading(true)
      setLoadError('')
      // 账号不存在等场景后端返回 HTTP 错误，统一取后端 message 展示，避免控制台报错
      const response = await getSellerItemEditDetail(cookieId, itemId).catch((error: unknown) => ({
        success: false,
        message: getApiErrorMessage(error, '获取商品详情失败'),
        data: undefined,
      }))
      if (cancelled) return
      if (!response.success || !response.data?.form) {
        setLoadError(response.message || '获取商品详情失败')
        setLoading(false)
        return
      }
      const nextForm = toFormState(response.data.form, isSellSame)
      setSourceIsFishShop(response.data.is_fish_shop ?? null)
      setServiceOptions(isSellSame ? undefined : response.data.form.service_options)
      // 卖同款是重新发布在售商品：售罄商品库存为 0，直接沿用会被发布校验拦下，
      // 单规格统一按至少 1 件回填；多规格库存仍以各 SKU 为准，由用户确认
      if (isSellSame && nextForm.specifications.length === 0) {
        nextForm.quantity = Math.max(1, Number(nextForm.quantity) || 1)
      }
      setForm(nextForm)
      initialShippingRef.current = {
        method: response.data.form.shipping_method || 'free',
        postage: Number(response.data.form.postage ?? 0) || 0,
      }
      setLoading(false)
    }
    load()
    return () => {
      cancelled = true
    }
  }, [cookieId, itemId, isSellSame])

  const setPublishForm: React.Dispatch<React.SetStateAction<PublishForm>> = (value) => {
    setForm((current) => {
      const next = typeof value === 'function' ? value(current) : value
      return { ...current, ...next }
    })
  }

  const publishAccount = accounts.find((account) => account.id === publishAccountId)
  const isPersonalPublishAccount = publishAccount?.account_type === 'personal'
  const accountTypeText = (accountType?: string) => (
    accountType === 'personal' ? '（普通卖家）' : accountType === 'fish_shop' ? '（鱼小铺）' : ''
  )
  const publishAccountOptions = [
    ...(accounts.some((account) => account.id === cookieId)
      ? []
      : [{ value: cookieId, label: cookieId, key: cookieId }]),
    ...accounts.map((account) => ({
      value: account.id,
      label: `${account.note ? `${account.note} (${account.id})` : account.id}${accountTypeText(account.account_type)}${account.enabled === false ? '（未启动）' : ''}`,
      key: account.id,
    })),
  ]

  const changePublishAccount = (value: string) => {
    setPublishAccountId(value)
    const nextAccount = accounts.find((account) => account.id === value)
    // 与单品发布页一致：普通卖家账号不支持视频，切换时直接移除并提示，
    // 避免发布链路静默丢弃视频
    if (nextAccount?.account_type === 'personal' && form.videos.length > 0) {
      setForm((current) => ({ ...current, videos: [] }))
      addToast({ type: 'warning', message: '普通卖家账号不支持视频，已移除当前视频' })
    }
  }

  const handleUpload = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(event.target.files || [])
    if (!files.length) return
    if (form.images.length + files.length > 9) {
      addToast({ type: 'warning', message: '最多上传9张图片' })
      return
    }
    setUploading(true)
    const response = await uploadProductImages(files).catch((error: unknown) => ({
      success: false,
      message: getApiErrorMessage(error, '图片上传失败'),
      data: undefined,
    }))
    setUploading(false)
    if (fileInputRef.current) fileInputRef.current.value = ''
    if (!response.success || !response.data) {
      addToast({ type: 'error', message: response.message || '图片上传失败' })
      return
    }
    setForm((current) => ({ ...current, images: [...current.images, ...response.data!.urls] }))
  }

  const handleSpecUpload = async (file: File) => {
    setUploading(true)
    const response = await uploadProductImages([file]).catch((error: unknown) => ({
      success: false,
      message: getApiErrorMessage(error, '规格图片上传失败'),
      data: undefined,
    }))
    setUploading(false)
    if (!response.success || !response.data) {
      addToast({ type: 'error', message: response.message || '规格图片上传失败' })
      return null
    }
    return response.data.urls[0] || null
  }

  const handleVideoUpload = async (file: File): Promise<MaterialVideo | null> => {
    setUploading(true)
    const response = await uploadProductVideos([file]).catch((error: unknown) => ({
      success: false,
      message: getApiErrorMessage(error, '视频上传失败'),
      data: undefined,
    }))
    setUploading(false)
    if (!response.success || !response.data) {
      addToast({ type: 'error', message: response.message || '视频上传失败' })
      return null
    }
    addToast({ type: 'success', message: '视频上传成功' })
    return (
      response.data.videos[0]
      || { url: response.data.urls[0], path: response.data.paths[0], name: file.name, size: file.size }
    )
  }

  const handleSave = async () => {
    if (!form.title.trim()) return addToast({ type: 'warning', message: '请填写商品标题' })
    if (!form.description.trim()) return addToast({ type: 'warning', message: '请填写商品描述' })
    // 编辑允许平台已有的长描述；发布接口沿用单品发布限制，超过 1500 字会被拒绝
    if (isSellSame && form.description.length > 1500) {
      return addToast({ type: 'warning', message: '发布同款时宝贝描述不能超过1500字' })
    }
    if (form.description.length > 5000) return addToast({ type: 'warning', message: '商品描述不能超过5000字' })
    if (!form.images.length) return addToast({ type: 'warning', message: '请至少上传一张商品图片' })
    if (!form.address.trim()) return addToast({ type: 'warning', message: '请选择宝贝所在地' })
    const invalidSpec = form.specifications.find((spec) => !spec.name.trim() || !spec.values.some((value) => value.name.trim()))
    if (invalidSpec) return addToast({ type: 'warning', message: '请完善商品规格类型和规格值' })
    const duplicateSpecValue = findDuplicateSpecificationValue(form.specifications)
    if (duplicateSpecValue) {
      return addToast({
        type: 'warning',
        message: `规格“${duplicateSpecValue.specificationName}”存在重复规格值：${duplicateSpecValue.valueName}`,
      })
    }
    if (form.specifications.length > 0 && !form.sku_rows.length) {
      return addToast({ type: 'warning', message: '请等待规格组合生成后再保存' })
    }
    const invalidSku = form.sku_rows.find((row) => !row.price || Number(row.price) <= 0 || !row.stock.trim() || Number(row.stock) < 0)
    if (invalidSku) return addToast({ type: 'warning', message: '请完善所有规格的价格和库存' })
    // 平台库存只接受整数，带小数会被后端校验拒绝，提前拦下来给中文提示
    const fractionalStock = form.sku_rows.find((row) => !Number.isInteger(Number(row.stock)))
    if (fractionalStock) return addToast({ type: 'warning', message: '规格库存必须是整数' })
    if (!Number.isInteger(Number(form.quantity))) return addToast({ type: 'warning', message: '商品库存必须是整数' })
    if (isSellSame && form.specifications.length === 0 && Number(form.quantity) < 1) {
      return addToast({ type: 'warning', message: '发布同款时库存至少为 1 件' })
    }
    if (isSellSame && isPersonalPublishAccount) {
      if (form.specifications.length > 0 || form.sku_rows.length > 0) {
        return addToast({ type: 'warning', message: '普通卖家账号不支持多规格/独立库存商品，请改选鱼小铺账号或清除规格' })
      }
      if (form.shipping_method === 'template') {
        return addToast({ type: 'warning', message: '普通卖家账号不支持运费模板，请重新选择发货方式' })
      }
    }
    const payload = toEditPayload(form)
    if (!payload.price || payload.price <= 0) return addToast({ type: 'warning', message: '请填写有效价格' })
    const initialShipping = initialShippingRef.current
    const shippingChanged = !initialShipping
      || initialShipping.method !== form.shipping_method
      || initialShipping.postage !== (Number(form.postage) || 0)
    if (shippingChanged && form.shipping_method !== 'free' && form.shipping_method !== 'none') {
      return addToast({
        type: 'warning',
        message: '发货方式目前只支持改为「包邮」或「无需邮寄」；保持平台原有设置不变可正常保存，其它方式请在闲鱼后台修改',
      })
    }

    setSaving(true)
    if (isSellSame) {
      // 发布全新商品：本地配置（成本价、默认回复、卡券等）由后端沿用原商品
      const response = await sellSameItem(cookieId, itemId, {
        ...payload,
        account_id: publishAccountId,
        cost_price: Number(costPrice) || 0,
      }).catch((error: unknown) => ({
        success: false,
        message: getApiErrorMessage(error, '发布同款失败'),
      }))
      setSaving(false)
      if (!response.success) {
        addToast({ type: 'error', message: response.message || '发布同款失败' })
        return
      }
      addToast({ type: 'success', message: response.message || '同款商品发布成功' })
      onSaved()
      return
    }

    const response = await updateSellerItem(cookieId, itemId, payload).catch((error: unknown) => ({
      success: false,
      message: getApiErrorMessage(error, '商品编辑失败'),
    }))
    setSaving(false)
    if (!response.success) {
      addToast({ type: 'error', message: response.message || '商品编辑失败' })
      return
    }
    // 平台保存成功后，再把成本价写入本地商品表（失败不影响平台已保存的结果）
    const costResponse = await updateItem(cookieId, itemId, {
      cost_price: costPrice || '0',
    }).catch(() => null)
    if (!costResponse?.success) {
      addToast({
        type: 'warning',
        message: '商品已同步到闲鱼，但成本价保存失败，请稍后在商品列表重新设置',
      })
    } else {
      addToast({ type: 'success', message: response.message || '商品编辑成功' })
    }
    onSaved()
  }

  return (
        <>
      <Modal
      open
      title={isSellSame
        ? <>卖同款{itemTitle ? `：${itemTitle}` : ''}<span className="ml-2 text-xs font-normal text-slate-400">将以新商品发布，原商品不变</span></>
        : <>编辑闲鱼商品{itemTitle ? `：${itemTitle}` : ''}</>}
      onCancel={onClose}
      zIndex={40}
      className="max-w-4xl max-h-[94vh] flex flex-col"
      bodyClassName="overflow-y-auto space-y-4 relative"
      footer={
        <>
          <Button type="default" onClick={onClose} disabled={saving}>取消</Button>
          <Button type="primary" onClick={handleSave} disabled={loading || saving || uploading || Boolean(loadError)}>
            {saving && <Loader2 className="w-4 h-4 animate-spin" />}{isSellSame ? '发布同款商品' : '保存并同步到闲鱼'}
          </Button>
        </>
      }
    >
      {loading && (
        <div className="absolute inset-0 z-10 flex flex-col items-center justify-center gap-2 bg-white/70 text-sm text-slate-500 dark:bg-slate-900/70 dark:text-slate-300">
          <Loader2 className="h-6 w-6 animate-spin" />
          <span>正在读取闲鱼商品详情…</span>
        </div>
      )}
      {saving && (
        <div className="absolute inset-0 z-10 flex flex-col items-center justify-center gap-2 bg-white/70 text-sm text-slate-500 dark:bg-slate-900/70 dark:text-slate-300">
          <Loader2 className="h-6 w-6 animate-spin" />
          <span>{isSellSame ? '正在发布全新商品并复用本地配置…' : '正在提交到闲鱼并重新同步商品…'}</span>
        </div>
      )}
      {loadError ? (
        <div className="rounded-lg border border-red-200 bg-red-50 p-4 text-sm text-red-700 dark:border-red-800 dark:bg-red-900/20 dark:text-red-300">
          {loadError}
        </div>
      ) : (
        <>
          {isSellSame && (
            <div className="vben-card">
              <div className="vben-card-header">
                <h2 className="vben-card-title">发布设置</h2>
                <span className="text-xs text-slate-400">默认发布到原商品账号</span>
              </div>
              <div className="vben-card-body space-y-2">
                <Form.Item label="发布账号" required>
                  <Select
                    value={publishAccountId}
                    disabled={saving}
                    onChange={changePublishAccount}
                    options={publishAccountOptions}
                  />
                </Form.Item>
                <p className="text-xs text-slate-400">
                  发布到其他账号时会使用目标账号重新上传图片/视频并应用其发布能力；普通卖家账号不支持多规格和视频。
                </p>
              </div>
            </div>
          )}

          <div className="vben-card">
            <div className="vben-card-header">
              <h2 className="vben-card-title">商品图片与视频</h2>
              <span className="text-xs text-slate-400">{form.images.length}/9 图 · {form.videos.length}/3 视频</span>
            </div>
            <div className="vben-card-body">
              <div className="flex flex-wrap gap-2">
                {form.images.map((url, index) => (
                  <div key={`${url}-${index}`} className="relative h-20 w-20 overflow-hidden rounded-lg border border-slate-200 dark:border-slate-600 group">
                    <img src={url} alt="" title="点击预览" className="h-full w-full cursor-pointer object-cover transition-opacity hover:opacity-90" onClick={() => setPreviewIndex(index)} />
                    {index === 0 && <span className="absolute bottom-0 left-0 right-0 bg-blue-500/80 py-0.5 text-center text-[10px] text-white">首图</span>}
                    <Button type="ghost"
                      title="移除图片"
                      onClick={() => setForm((current) => ({ ...current, images: current.images.filter((_, itemIndex) => itemIndex !== index) }))}
                      className="absolute right-0.5 top-0.5 rounded bg-black/60 !p-0.5 text-white opacity-0 transition-opacity group-hover:opacity-100 hover:bg-red-500"
          >
                      <Trash2 className="h-3 w-3" />
                    </Button>
                  </div>
                ))}
                {form.images.length < 9 && (
                  <Button type="ghost"
                    onClick={() => fileInputRef.current?.click()}
                    disabled={uploading}
                    className="flex h-20 w-20 flex-col items-center justify-center rounded-lg border-2 border-dashed border-slate-300 text-slate-400 transition-colors hover:border-blue-400 hover:text-blue-500 disabled:opacity-50 dark:border-slate-600"
                  >
                    {uploading ? <Loader2 className="h-5 w-5 animate-spin" /> : <Upload className="h-5 w-5" />}
                    <span className="mt-1 text-xs">{uploading ? '上传中' : '添加图片'}</span>
                  </Button>
                )}
              </div>
              <input ref={fileInputRef} type="file" accept="image/*" multiple className="hidden" onChange={handleUpload} />
              <ProductVideoUploader
                videos={form.videos}
                onUploadVideo={handleVideoUpload}
                onChange={(videos) => setForm((current) => ({ ...current, videos }))}
              />
              <p className="mt-2 text-xs text-slate-400">
                {isSellSame
                  ? '平台已有视频已回填，发布同款时会重新上传到新商品；删除后不会出现在新商品中。'
                  : '平台已有视频已回填，保存时原样保留；删除后保存会同步清空平台视频。'}
              </p>
            </div>
          </div>

          {form.specifications.length > 0 && (
            <div className="rounded-lg border border-blue-200 bg-blue-50 p-3 text-sm text-blue-800 dark:border-blue-700 dark:bg-blue-900/20 dark:text-blue-300">
              平台原有规格图已回填到下方规格中，{isSellSame ? '发布同款时会提交到新商品' : '保存后会原样提交'}。闲鱼只允许一组规格带图片，勾选另一组会清空当前组的规格图。
            </div>
          )}

          <div className="vben-card">
            <div className="vben-card-header">
              <h2 className="vben-card-title">成本价（仅本地）</h2>
            </div>
            <div className="vben-card-body">
              <label className="block">
                <span className="mb-1 block text-sm text-slate-600 dark:text-slate-300">成本价（元）</span>
                <Input
                  type="number"
                  min="0"
                  step="0.01"
                  className="w-full max-w-xs"
                  value={costPrice}
                  onChange={(e) => setCostPrice(e.target.value)}
                  placeholder="0.00"
                />
              </label>
              <p className="mt-2 text-xs text-slate-400">
                {isSellSame
                  ? '成本价以这里为准写入新商品；默认回复、关键词、关联卡券、自动发货模式、自动上架等本地配置会从原商品一并复用。'
                  : '仅保存到本地商品表用于计算订单利润，不会修改闲鱼平台上的商品价格。'}
              </p>
            </div>
          </div>

          <ProductPublishForm
            form={form}
            setForm={setPublishForm}
            accounts={[]}
            showAccount={false}
            onUploadSpecImage={handleSpecUpload}
            categoryLocked={categoryLocked}
            onCategoryEdit={() => setCategoryLocked(false)}
            unlockCategoryOnTextChange={false}
            serviceAccountId={isSellSame ? publishAccountId : cookieId}
            serviceFishShop={isSellSame
              ? (publishAccount?.account_type === 'personal' ? false : publishAccount?.account_type === 'fish_shop' ? true : null)
              : sourceIsFishShop}
            serviceInitialOptions={isSellSame ? undefined : serviceOptions}
          />
        </>
      )}
    </Modal>
      {previewIndex !== null && form.images.length > 0 && (
        <ImagePreviewModal
          images={form.images}
          initialIndex={previewIndex}
          onClose={() => setPreviewIndex(null)}
        />
      )}
    </>
  )
}

export default SellerItemEditModal
