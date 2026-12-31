/**
 * 门店库管理页面
 *
 * 功能：按品牌查看门店库 + 全局门店 CRUD + 分页 + 城市/关键词/状态过滤。
 * 默认展示品牌卡片网格，点击品牌进入该品牌的门店列表；也可通过关键词跨品牌搜索。
 * 菜单入口：侧边栏「团购券门店」（key: voucher-stores）。
 */
import { useEffect, useRef, useState } from 'react'
import { Button } from '@/components/common/form/Button'
import { Input } from '@/components/common/form/Input'
import { Form } from '@/components/common/form/Form'
import { Select } from '@/components/common/form/Select'
import { Modal } from '@/components/common/feedback/Modal'
import { ConfirmModal } from '@/components/common/feedback/ConfirmModal'
import { DataTable, type DataTableColumn } from '@/components/common/display/DataTable'
import { Tag } from '@/components/common/display/Tag'
import {
  ArrowLeft,
  Building2,
  ChevronRight,
  Loader2,
  Pencil,
  Plus,
  Search,
  Store,
  Trash2,
} from 'lucide-react'
import {
  createVoucherStore,
  deleteVoucherStore,
  getVoucherStoreBrands,
  getVoucherStores,
  updateVoucherStore,
  type VoucherStore,
  type VoucherStoreBrand,
  type VoucherStoreUpsertPayload,
} from '@/api/voucher/voucher'
import { useUIStore } from '@/store/uiStore'

type ViewMode = 'brands' | 'stores'

interface StoreFilter {
  city: string
  keyword: string
  status: '' | 'active' | 'inactive'
}

const EMPTY_FILTER: StoreFilter = { city: '', keyword: '', status: '' }

interface StoreEditor {
  editingId: number | null
  brand: string
  city: string
  store_name: string
  aliases: string
  address: string
  status: 'active' | 'inactive'
}

const EMPTY_EDITOR: StoreEditor = {
  editingId: null,
  brand: '',
  city: '',
  store_name: '',
  aliases: '',
  address: '',
  status: 'active',
}

export function VoucherStores() {
  const addToast = useUIStore((s) => s.addToast)

  // 视图状态：默认按品牌展示，进入某品牌后展示门店列表
  const [viewMode, setViewMode] = useState<ViewMode>('brands')
  const [selectedBrand, setSelectedBrand] = useState('')
  const [filter, setFilter] = useState<StoreFilter>({ ...EMPTY_FILTER })

  // 品牌视图
  const [brands, setBrands] = useState<VoucherStoreBrand[]>([])
  const [brandLoading, setBrandLoading] = useState(true)
  const brandsRequestSeqRef = useRef(0)

  // 门店视图
  const [stores, setStores] = useState<VoucherStore[]>([])
  const [total, setTotal] = useState(0)
  const [page, setPage] = useState(1)
  const [pageSize, setPageSize] = useState(20)
  const [loading, setLoading] = useState(false)
  const storesRequestSeqRef = useRef(0)

  const [editor, setEditor] = useState<StoreEditor | null>(null)
  const [saving, setSaving] = useState(false)
  const [deleteTarget, setDeleteTarget] = useState<VoucherStore | null>(null)
  const [deleting, setDeleting] = useState(false)

  // 计算删除后加载页码：当前页只剩这一条时回退一页（P3-13）
  const pageAfterRemove = () => {
    const remaining = total - 1
    if (remaining > 0 && page > 1 && (page - 1) * pageSize >= remaining) {
      return page - 1
    }
    return page
  }

  // 加载品牌列表（关键词/城市/状态过滤）
  const loadBrands = async (filterOverride?: StoreFilter) => {
    const seq = ++brandsRequestSeqRef.current
    setBrandLoading(true)
    try {
      const f = filterOverride ?? filter
      const result = await getVoucherStoreBrands({
        keyword: f.keyword,
        city: f.city,
        status: f.status,
      })
      if (seq !== brandsRequestSeqRef.current) return
      if (!result.success) {
        addToast({ type: 'error', message: result.message || '加载品牌列表失败' })
        return
      }
      setBrands(Array.isArray(result.data) ? result.data : [])
    } catch (error) {
      if (seq !== brandsRequestSeqRef.current) return
      addToast({ type: 'error', message: (error as Error).message || '加载品牌列表失败' })
    } finally {
      if (seq === brandsRequestSeqRef.current) setBrandLoading(false)
    }
  }

  // 加载某品牌下的门店列表（brand 固定为当前选中品牌）
  const loadStores = async (
    targetPage = page,
    targetPageSize = pageSize,
    filterOverride?: StoreFilter,
    brandOverride?: string,
  ) => {
    const brand = brandOverride ?? selectedBrand
    if (!brand) return
    const seq = ++storesRequestSeqRef.current
    setLoading(true)
    try {
      const f = filterOverride ?? filter
      const result = await getVoucherStores({
        page: targetPage,
        page_size: targetPageSize,
        city: f.city,
        brand,
        keyword: f.keyword,
        status: f.status,
      })
      if (seq !== storesRequestSeqRef.current) return
      if (!result.success) {
        addToast({ type: 'error', message: result.message || '加载门店列表失败' })
        return
      }
      setStores(result.data?.list ?? [])
      setTotal(result.data?.total ?? 0)
      setPage(result.data?.page ?? targetPage)
      setPageSize(result.data?.page_size ?? targetPageSize)
    } catch (error) {
      if (seq !== storesRequestSeqRef.current) return
      addToast({ type: 'error', message: (error as Error).message || '加载门店列表失败' })
    } finally {
      if (seq === storesRequestSeqRef.current) setLoading(false)
    }
  }

  useEffect(() => {
    loadBrands({ ...EMPTY_FILTER })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // 进入品牌视图并刷新品牌列表（保留城市/状态筛选，清空关键词）
  const enterBrandsView = async () => {
    const nextFilter = { ...filter, keyword: '' }
    setViewMode('brands')
    setSelectedBrand('')
    setPage(1)
    setFilter(nextFilter)
    await loadBrands(nextFilter)
  }

  // 点击品牌卡片：进入该品牌的门店视图
  const handleOpenBrand = (brand: string) => {
    const nextFilter = { ...filter, keyword: '' }
    setSelectedBrand(brand)
    setViewMode('stores')
    setPage(1)
    setFilter(nextFilter)
    loadStores(1, pageSize, nextFilter, brand)
  }

  const handleBackToBrands = () => {
    enterBrandsView()
  }

  const handleSearch = () => {
    if (viewMode === 'brands') {
      loadBrands()
    } else {
      loadStores(1, pageSize)
    }
  }

  const handleResetFilters = () => {
    const next = { ...EMPTY_FILTER }
    setFilter(next)
    if (viewMode === 'brands') {
      loadBrands(next)
    } else {
      setPage(1)
      loadStores(1, pageSize, next)
    }
  }

  // 新增门店：门店视图下默认预填当前品牌
  const handleOpenCreate = () => {
    setEditor({ ...EMPTY_EDITOR, brand: viewMode === 'stores' ? selectedBrand : '' })
  }

  const handleSaveEditor = async () => {
    if (!editor) return
    const payload: VoucherStoreUpsertPayload = {
      brand: editor.brand.trim(),
      city: editor.city.trim(),
      store_name: editor.store_name.trim(),
      aliases: editor.aliases.split(/[,，\n]/).map((s) => s.trim()).filter(Boolean),
      address: editor.address.trim() || null,
      status: editor.status,
    }
    if (!payload.brand || !payload.city || !payload.store_name) {
      addToast({ type: 'warning', message: '品牌、城市、门店名称均必填' })
      return
    }
    setSaving(true)
    try {
      const result = editor.editingId !== null
        ? await updateVoucherStore(editor.editingId, payload)
        : await createVoucherStore(payload)
      if (!result.success) {
        addToast({ type: 'error', message: result.message || '保存门店失败' })
        return
      }
      addToast({ type: 'success', message: editor.editingId !== null ? '门店已更新' : '门店已创建' })
      setEditor(null)
      if (viewMode === 'stores') {
        // 门店视图下：品牌未变则刷新当前门店列表；品牌改变（如编辑换了品牌）则回到品牌视图刷新品牌列表
        if (payload.brand === selectedBrand) {
          await loadStores()
        } else {
          await enterBrandsView()
        }
      } else {
        await loadBrands()
      }
    } catch (error) {
      addToast({ type: 'error', message: (error as Error).message || '保存门店失败' })
    } finally {
      setSaving(false)
    }
  }

  const handleDelete = async () => {
    if (!deleteTarget) return
    setDeleting(true)
    const targetPage = pageAfterRemove()
    try {
      const result = await deleteVoucherStore(deleteTarget.id)
      if (!result.success) {
        addToast({ type: 'error', message: result.message || '删除门店失败' })
        return
      }
      addToast({ type: 'success', message: '门店已删除' })
      setDeleteTarget(null)
      await loadStores(targetPage)
    } catch (error) {
      addToast({ type: 'error', message: (error as Error).message || '删除门店失败' })
    } finally {
      setDeleting(false)
    }
  }

  const columns: DataTableColumn<VoucherStore>[] = [
    {
      key: 'store_name',
      title: '门店名称',
      minWidth: 200,
      render: (store) => (
        <div className="flex items-center gap-2">
          <Store className="w-4 h-4 text-blue-500 shrink-0" />
          <span className="font-medium text-slate-700 dark:text-slate-200">{store.store_name}</span>
        </div>
      ),
    },
    { key: 'brand', title: '品牌', minWidth: 130, render: (store) => store.brand },
    { key: 'city', title: '城市', minWidth: 100, render: (store) => store.city },
    {
      key: 'aliases',
      title: '别名',
      minWidth: 160,
      render: (store) =>
        store.aliases.length === 0 ? (
          <span className="text-slate-400">-</span>
        ) : (
          <div className="flex flex-wrap gap-1">
            {store.aliases.slice(0, 3).map((alias) => (
              <Tag key={alias} color="bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-300">
                {alias}
              </Tag>
            ))}
            {store.aliases.length > 3 && <Tag color="bg-slate-100 text-slate-400">+{store.aliases.length - 3}</Tag>}
          </div>
        ),
    },
    {
      key: 'address',
      title: '地址',
      minWidth: 200,
      render: (store) => (store.address ? <span className="text-slate-500">{store.address}</span> : <span className="text-slate-400">-</span>),
    },
    {
      key: 'status',
      title: '状态',
      width: 90,
      align: 'center',
      render: (store) => (
        <Tag
          color={
            store.status === 'active'
              ? 'bg-green-100 text-green-700 dark:bg-green-900/30 dark:text-green-400'
              : 'bg-gray-100 text-gray-500 dark:bg-gray-800 dark:text-gray-400'
          }
        >
          {store.status === 'active' ? '营业中' : '已停用'}
        </Tag>
      ),
    },
    {
      key: 'actions',
      title: '操作',
      width: 110,
      render: (store) => (
        <div className="flex gap-1">
          <Button
            type="ghost"
            className="table-action-btn hover:!bg-blue-50"
            title="编辑"
            onClick={() =>
              setEditor({
                editingId: store.id,
                brand: store.brand,
                city: store.city,
                store_name: store.store_name,
                aliases: store.aliases.join(', '),
                address: store.address ?? '',
                status: store.status,
              })
            }
          >
            <Pencil className="w-4 h-4 text-blue-500" />
          </Button>
          <Button type="ghost" className="table-action-btn hover:!bg-red-50" title="删除" onClick={() => setDeleteTarget(store)}>
            <Trash2 className="w-4 h-4 text-red-500" />
          </Button>
        </div>
      ),
    },
  ]

  const listLoading = viewMode === 'brands' ? brandLoading : loading

  return (
    <div className="flex flex-col gap-4 h-[calc(100vh-144px)] min-h-0">
      {/* Header（flex-shrink-0 防止内容挤压时标题被裁切） */}
      <div className="page-header flex-between flex-wrap gap-4 flex-shrink-0">
        <div className="min-w-0">
          {viewMode === 'stores' && (
            <Button
              type="link"
              size="sm"
              onClick={handleBackToBrands}
              className="mb-1 !px-0"
            >
              <ArrowLeft className="w-4 h-4" />
              返回品牌列表
            </Button>
          )}
          <h1 className="page-title truncate">{viewMode === 'stores' ? selectedBrand : '门店管理'}</h1>
          <p className="page-description">
            {viewMode === 'stores'
              ? `当前品牌共 ${total} 家门店`
              : '团购券适用门店库，按品牌查看与管理，供商品配置适用门店与 AI 客服门店查询使用'}
          </p>
        </div>
        <Button type="primary" onClick={handleOpenCreate}>
          <Plus className="w-4 h-4" />
          新增门店
        </Button>
      </div>

      {/* 筛选区（vben-card-body 提供内边距；flex-shrink-0 保持固定高度） */}
      <div className="vben-card flex-shrink-0">
        <div className="vben-card-body">
          <Form layout="vertical" className="flex flex-wrap items-end gap-4">
            <Form.Item label="关键词" className="w-[200px] shrink-0">
              <Input
                value={filter.keyword}
                onChange={(e) => setFilter((prev) => ({ ...prev, keyword: e.target.value }))}
                placeholder={viewMode === 'brands' ? '搜索品牌名' : '门店名/别名/地址'}
                allowClear
              />
            </Form.Item>
            <Form.Item label="城市" className="w-[140px] shrink-0">
              <Input
                value={filter.city}
                onChange={(e) => setFilter((prev) => ({ ...prev, city: e.target.value }))}
                placeholder="城市名"
                allowClear
              />
            </Form.Item>
            <Form.Item label="状态" className="w-[120px] shrink-0">
              <Select
                value={filter.status}
                onChange={(value) => setFilter((prev) => ({ ...prev, status: value as StoreFilter['status'] }))}
                options={[
                  { value: '', label: '全部' },
                  { value: 'active', label: '营业中' },
                  { value: 'inactive', label: '已停用' },
                ]}
                placeholder="全部"
              />
            </Form.Item>
            <div className="flex items-end gap-2 ml-auto shrink-0">
              <Button type="primary" onClick={handleSearch} disabled={listLoading}>
                <Search className="w-4 h-4" />
                查询
              </Button>
              <Button type="default" className="text-red-500" onClick={handleResetFilters}>
                重置筛选
              </Button>
            </div>
          </Form>
        </div>
      </div>

      {/* 列表：品牌视图 / 门店视图 */}
      <div className="vben-card flex flex-col flex-1 min-h-0">
        {viewMode === 'brands' ? (
          <>
            <div className="vben-card-header flex-shrink-0">
              <h2 className="vben-card-title">
                <Building2 className="w-4 h-4" />
                品牌列表
              </h2>
              <Tag color="blue">{brands.length} 个品牌</Tag>
            </div>
            <div className="relative flex-1 min-h-0 overflow-y-auto">
              {brandLoading ? (
                <div className="flex items-center justify-center py-16">
                  <Loader2 className="w-6 h-6 animate-spin text-blue-500" />
                </div>
              ) : brands.length === 0 ? (
                <div className="flex flex-col items-center justify-center gap-2 py-16 text-slate-400">
                  <Store className="w-8 h-8" />
                  <span className="text-sm">暂无品牌，点击右上角「新增门店」创建</span>
                </div>
              ) : (
                <div className="vben-card-body">
                  <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-4 gap-4">
                    {brands.map((item) => (
                      <button
                        key={item.brand}
                        type="button"
                        onClick={() => handleOpenBrand(item.brand)}
                        className="group flex flex-col gap-3 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 p-4 text-left transition-all hover:border-blue-300 hover:shadow-md dark:hover:border-blue-700"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <div className="flex items-center gap-2 min-w-0">
                            <Building2 className="w-4 h-4 text-blue-500 shrink-0" />
                            <span className="font-medium text-slate-800 dark:text-slate-100 truncate">
                              {item.brand}
                            </span>
                          </div>
                          <ChevronRight className="w-4 h-4 text-slate-300 group-hover:text-blue-500 shrink-0" />
                        </div>
                        <div className="flex items-center gap-1.5 text-xs text-slate-500 dark:text-slate-400">
                          <Store className="w-3.5 h-3.5" />
                          {item.store_count} 家门店
                        </div>
                      </button>
                    ))}
                  </div>
                </div>
              )}
            </div>
          </>
        ) : (
          <>
            <div className="vben-card-header flex-shrink-0">
              <h2 className="vben-card-title">
                <Store className="w-4 h-4" />
                {selectedBrand} 门店列表
              </h2>
              <Tag color="blue">{total} 家门店</Tag>
            </div>
            <div className="relative flex-1 min-h-0 flex flex-col">
              <DataTable
                columns={columns}
                dataSource={stores}
                rowKey="id"
                loading={loading}
                empty={{ icon: Store, text: '该品牌暂无门店，点击右上角「新增门店」创建' }}
                pagination={{
                  page,
                  pageSize,
                  total,
                  onPageChange: (p) => loadStores(p, pageSize),
                  onPageSizeChange: (s) => loadStores(1, s),
                }}
              />
            </div>
          </>
        )}
      </div>

      {/* 新增/编辑弹窗 */}
      {editor && (
        <Modal
          open
          title={editor.editingId !== null ? '编辑门店' : '新增门店'}
          onCancel={() => setEditor(null)}
          className="max-w-lg"
          bodyClassName="space-y-3"
          footer={
            <>
              <Button type="default" onClick={() => setEditor(null)} disabled={saving}>
                取消
              </Button>
              <Button type="primary" onClick={handleSaveEditor} disabled={saving}>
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
          <div className="input-group">
            <label className="input-label">品牌名称 *</label>
            <Input value={editor.brand} onChange={(e) => setEditor((prev) => prev && { ...prev, brand: e.target.value })} placeholder="如：海底捞" maxLength={120} />
          </div>
          <div className="input-group">
            <label className="input-label">所在城市 *</label>
            <Input value={editor.city} onChange={(e) => setEditor((prev) => prev && { ...prev, city: e.target.value })} placeholder="如：北京" maxLength={64} />
          </div>
          <div className="input-group">
            <label className="input-label">门店名称 *</label>
            <Input value={editor.store_name} onChange={(e) => setEditor((prev) => prev && { ...prev, store_name: e.target.value })} placeholder="如：朝阳大悦城店" maxLength={200} />
          </div>
          <div className="input-group">
            <label className="input-label">门店别名（逗号分隔，供 AI 模糊匹配）</label>
            <Input value={editor.aliases} onChange={(e) => setEditor((prev) => prev && { ...prev, aliases: e.target.value })} placeholder="如：大悦城店, 朝阳店" />
          </div>
          <div className="input-group">
            <label className="input-label">详细地址</label>
            <Input value={editor.address} onChange={(e) => setEditor((prev) => prev && { ...prev, address: e.target.value })} placeholder="选填" maxLength={500} />
          </div>
          <div className="input-group">
            <label className="input-label">状态</label>
            <Select
              value={editor.status}
              onChange={(value) => setEditor((prev) => prev && { ...prev, status: value as 'active' | 'inactive' })}
              options={[
                { value: 'active', label: '营业中' },
                { value: 'inactive', label: '已停用' },
              ]}
            />
          </div>
        </Modal>
      )}

      {/* 删除确认 */}
      <ConfirmModal
        isOpen={deleteTarget !== null}
        title="删除门店"
        message={`确定要删除门店「${deleteTarget?.store_name ?? ''}」吗？同时会移除所有商品对该门店的适用关联。`}
        confirmText="删除"
        cancelText="取消"
        type="danger"
        loading={deleting}
        onConfirm={handleDelete}
        onCancel={() => setDeleteTarget(null)}
      />
    </div>
  )
}

export default VoucherStores
