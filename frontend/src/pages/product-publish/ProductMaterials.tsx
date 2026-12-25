﻿﻿﻿﻿/**
 * 商品素材库页面
 *
 * 功能：
 * 1. 分页展示所有商品素材
 * 2. 新建/编辑/删除素材
 * 3. 筛选（标题、分类、成色）
 * 4. 勾选批量删除
 * 5. 素材用于单品发布和批量发布
 * 6. AI 铺货：批量生成素材（弹窗内配置与进度，进度由后端落库，刷新页面可恢复）
 */
import { useState, useEffect } from 'react'
import { Tag } from '@/components/common/display/Tag'
import { Button } from '@/components/common/form/Button'
import { Input } from '@/components/common/form/Input'
import { motion } from 'framer-motion'
import { Plus, Pencil, Trash2, RefreshCw, Image, Search, Sparkles, X, Repeat2 } from 'lucide-react'
import { useUIStore } from '@/store/uiStore'
import { getMaterials, deleteMaterial, batchDeleteMaterials, type ProductMaterial } from '@/api/publish/productPublish'
import { PageLoading } from '@/components/common/feedback/Loading'
import { ConfirmModal } from '@/components/common/feedback/ConfirmModal'
import { ImagePreviewModal } from '@/components/common/feedback/ImagePreviewModal'
import { DataTable, type DataTableColumn } from '@/components/common/display/DataTable'
import { Select } from '@/components/common/form/Select'
import { MaterialFormModal } from './MaterialFormModal'
import { AiListingModal } from './ai-listing/AiListingModal'
import { AutoRelistModal } from './AutoRelistModal'
import { useAiListingTask } from './ai-listing/useAiListingTask'
import { formatMaterialPrice } from './materialPrice'

const CONDITIONS = ['全新', '99新', '95新', '9成新', '8成新', '7成新以下']

function getPlatformSummary(material: ProductMaterial): string[] {
  return [
    material.platform_category_path?.length ? `路径：${material.platform_category_path.map(item => item.name).filter(Boolean).join(' / ')}` : '',
    material.platform_category_name && `分类：${material.platform_category_name}`,
    material.platform_channel_category_name && `频道：${material.platform_channel_category_name}`,
    material.platform_leaf_id && `叶子ID：${material.platform_leaf_id}`,
    material.platform_tb_category_id && `淘宝ID：${material.platform_tb_category_id}`,
  ].filter((value): value is string => Boolean(value))
}

export function ProductMaterials() {
  const addToast = useUIStore((s) => s.addToast)
  const [loading, setLoading] = useState(true)
  const [tableLoading, setTableLoading] = useState(false)
  const [materials, setMaterials] = useState<ProductMaterial[]>([])
  const [total, setTotal] = useState(0)
  const [page, setPage] = useState(1)
  const [pageSize, setPageSize] = useState(20)
  const [showModal, setShowModal] = useState(false)
  const [editTarget, setEditTarget] = useState<ProductMaterial | null>(null)
  const [deleteConfirm, setDeleteConfirm] = useState<{ open: boolean; item: ProductMaterial | null }>({ open: false, item: null })
  const [deleting, setDeleting] = useState(false)

  // 图片预览：点击媒体列缩略图放大，可翻看该素材全部图片
  const [previewState, setPreviewState] = useState<{ images: string[]; index: number } | null>(null)

  // 筛选状态
  const [filterTitle, setFilterTitle] = useState('')
  const [filterCategory, setFilterCategory] = useState('')
  const [filterCondition, setFilterCondition] = useState('')
  const [filterPlatformCategoryId, setFilterPlatformCategoryId] = useState('')

  // 批量选择状态
  const [selectedIds, setSelectedIds] = useState<number[]>([])
  const [batchDeleteConfirm, setBatchDeleteConfirm] = useState(false)
  const [batchDeleting, setBatchDeleting] = useState(false)

  // AI 铺货
  const [showAiModal, setShowAiModal] = useState(false)
  const [relistTarget, setRelistTarget] = useState<ProductMaterial | null>(null)

  /** 加载素材列表 */
  const load = async (p = page, size = pageSize) => {
    setTableLoading(true)
    try {
      const filters: { title?: string; category?: string; condition?: string; platform_category_id?: string } = {}
      if (filterTitle.trim()) filters.title = filterTitle.trim()
      if (filterCategory) filters.category = filterCategory
      if (filterCondition) filters.condition = filterCondition
      if (filterPlatformCategoryId.trim()) filters.platform_category_id = filterPlatformCategoryId.trim()
      const res = await getMaterials(p, size, Object.keys(filters).length > 0 ? filters : undefined)
      if (res.success) {
        setMaterials(res.data.list)
        setTotal(res.data.total)
        // 清除不在当前页的选中项
        const currentIds = new Set(res.data.list.map(m => m.id))
        setSelectedIds(prev => prev.filter(id => currentIds.has(id)))
      } else {
        addToast({ type: 'error', message: res.message || '加载失败' })
      }
    } catch {
      addToast({ type: 'error', message: '网络错误，请重试' })
    } finally {
      setLoading(false)
      setTableLoading(false)
    }
  }

  useEffect(() => { load(page, pageSize) }, [page, pageSize])

  // AI 铺货任务进度（轮询放在页面级，关闭弹窗后按钮徽章仍会更新）
  const aiTask = useAiListingTask({
    onFinished: (task) => {
      addToast({
        type: task.failed === 0 && task.success > 0 ? 'success' : 'warning',
        message: `AI 铺货结束：成功 ${task.success} 条，失败 ${task.failed} 条`,
      })
      load(page, pageSize)
    },
  })

  // 进入页面时恢复上次未结束的铺货任务
  useEffect(() => { void aiTask.restoreTracking() }, [aiTask.restoreTracking])

  const aiRunning = Boolean(aiTask.task && !aiTask.task.finished)

  /** 执行筛选 */
  const handleFilter = () => {
    setPage(1)
    setSelectedIds([])
    load(1, pageSize)
  }

  /** 重置筛选 */
  const handleResetFilter = () => {
    setFilterTitle('')
    setFilterCategory('')
    setFilterCondition('')
    setFilterPlatformCategoryId('')
    setPage(1)
    setSelectedIds([])
    // 直接用空筛选加载
    setTableLoading(true)
    getMaterials(1, pageSize).then(res => {
      if (res.success) {
        setMaterials(res.data.list)
        setTotal(res.data.total)
        setSelectedIds([])
      }
    }).catch(() => {
      addToast({ type: 'error', message: '加载失败' })
    }).finally(() => {
      setLoading(false)
      setTableLoading(false)
    })
  }

  /** 确认删除单条 */
  const handleConfirmDelete = async () => {
    if (!deleteConfirm.item) return
    setDeleting(true)
    try {
      const res = await deleteMaterial(deleteConfirm.item.id)
      if (res.success) {
        addToast({ type: 'success', message: '素材已移出素材库' })
        setDeleteConfirm({ open: false, item: null })
        setSelectedIds(prev => prev.filter(id => id !== deleteConfirm.item!.id))
        load(page, pageSize)
      } else {
        addToast({ type: 'error', message: res.message || '删除失败' })
      }
    } catch {
      addToast({ type: 'error', message: '删除失败，请重试' })
    } finally {
      setDeleting(false)
    }
  }

  /** 批量删除 */
  const handleBatchDelete = async () => {
    if (selectedIds.length === 0) return
    setBatchDeleting(true)
    try {
      const res = await batchDeleteMaterials(selectedIds)
      if (res.success) {
        addToast({ type: 'success', message: res.message || `已移出 ${selectedIds.length} 条素材` })
        setBatchDeleteConfirm(false)
        setSelectedIds([])
        load(page, pageSize)
      } else {
        addToast({ type: 'error', message: res.message || '批量删除失败' })
      }
    } catch {
      addToast({ type: 'error', message: '批量删除失败，请重试' })
    } finally {
      setBatchDeleting(false)
    }
  }

  const handlePageSizeChange = (size: number) => { setPageSize(size); setPage(1) }

  const columns: DataTableColumn<ProductMaterial>[] = [
    {
      key: 'title',
      title: '标题',
      className: 'max-w-[200px]',
      render: (m) => (
        <span className='truncate block font-medium text-slate-800 dark:text-slate-100' title={m.title}>{m.title}</span>
      ),
    },
    {
      key: 'price',
      title: '价格',
      render: (m) => (
        <>
          <span className='text-amber-600 font-medium whitespace-nowrap'>{formatMaterialPrice(m)}</span>
          {m.original_price && (
            <span className='text-xs text-slate-400 line-through ml-1'>{m.original_price}</span>
          )}
        </>
      ),
    },
    {
      key: 'category',
      title: '分类',
      className: 'text-slate-500',
      render: (m) => m.category || '-',
    },
    {
      key: 'platform_category',
      title: '平台分类',
      className: 'max-w-[180px]',
      render: (m) => (
        <>
          {getPlatformSummary(m).length > 0
            ? getPlatformSummary(m).map((item) => <span key={item} className='block truncate text-slate-700 dark:text-slate-200' title={item}>{item}</span>)
            : <span className='text-slate-400'>-</span>}
          {m.platform_category_id && <span className='block text-xs text-slate-400 truncate' title={m.platform_category_id}>分类ID：{m.platform_category_id}</span>}
        </>
      ),
    },
    {
      key: 'condition',
      title: '成色',
      render: (m) => <Tag color="slate">{m.condition}</Tag>,
    },
    {
      key: 'media',
      title: '媒体',
      render: (m) => (
        <div className='flex items-center gap-2'>
          {(m.images || []).length > 0 ? (
            <img
              src={m.images[0]}
              alt=''
              className='h-10 w-10 cursor-pointer rounded object-cover transition-opacity hover:opacity-80'
              title='点击预览图片'
              onClick={() => setPreviewState({ images: m.images, index: 0 })}
            />
          ) : (
            <div className='flex h-10 w-10 items-center justify-center rounded bg-slate-100 text-[10px] text-slate-400 dark:bg-slate-700'>无图</div>
          )}
          <Tag color="blue">{(m.images || []).length} 图 / {(m.videos || []).length} 视频</Tag>
        </div>
      ),
    },
    {
      key: 'created_at',
      title: '创建时间',
      className: 'text-sm text-slate-500 whitespace-nowrap',
      render: (m) => (m.created_at ? new Date(m.created_at).toLocaleString('zh-CN', { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }) : '-'),
    },
    {
      key: 'auto_relist',
      title: '自动续售',
      render: (m) => (
        <div className='flex items-center gap-1'>
          <Tag color={`badge-${m.auto_relist?.status === 'active' ? 'success' : m.auto_relist ? 'warning' : 'gray'}`}>
            {m.auto_relist ? (m.auto_relist.status_text || m.auto_relist.status) : '未配置'}
          </Tag>
        </div>
      ),
    },
    {
      key: 'actions',
      title: '操作',
      render: (m) => (
        <div className='table-actions'>
          <Button type="ghost" className='table-action-btn' title={m.auto_relist_can_configure === false ? '管理员只读，查看自动续售' : '自动续售'}
            onClick={() => setRelistTarget(m)}>
            <Repeat2 className={`w-4 h-4 ${m.auto_relist_can_configure === false ? 'text-slate-300' : 'text-emerald-500'}`} />
          </Button>
          <Button type="ghost" className='table-action-btn' title='编辑'
            onClick={() => { setEditTarget(m); setShowModal(true) }}>
            <Pencil className='w-4 h-4 text-blue-500' />
          </Button>
          <Button type="ghost" className='table-action-btn' title='删除'
            onClick={() => setDeleteConfirm({ open: true, item: m })}>
            <Trash2 className='w-4 h-4 text-red-500' />
          </Button>
        </div>
      ),
    },
  ]


  if (loading) return <PageLoading />

  return (
    // 页面整体锁定在可视区域内，列表卡片自适应收缩，避免整页上下滚动
    <div className="flex h-[calc(100vh-144px)] min-h-0 flex-col gap-3 sm:gap-4">
      {/* 标题栏 */}
      <div className="flex-shrink-0 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
        <div>
          <h1 className="page-title">商品素材库</h1>
          <p className="page-description">管理商品素材，用于单品发布和批量发布</p>
        </div>
        <div className="flex gap-2">
          {selectedIds.length > 0 && (
            <Button type="danger" onClick={() => setBatchDeleteConfirm(true)}>
              <Trash2 className="w-4 h-4" />批量删除 ({selectedIds.length})
            </Button>
          )}
          <Button type="default" onClick={() => load(page, pageSize)} disabled={tableLoading}>
            <RefreshCw className={`w-4 h-4 ${tableLoading ? 'animate-spin' : ''}`} />刷新
          </Button>
          <Button type="default" onClick={() => setShowAiModal(true)}>
            <Sparkles className="w-4 h-4" />AI 铺货
            {aiRunning && aiTask.task && (
              <Tag color="blue" className="ml-1">
                生成中 {aiTask.task.success + aiTask.task.failed}/{aiTask.task.total}
              </Tag>
            )}
          </Button>
          <Button type="primary" onClick={() => { setEditTarget(null); setShowModal(true) }}>
            <Plus className="w-4 h-4" />新建素材
          </Button>
        </div>
      </div>

      {/* 筛选栏 */}
      <div className="vben-card flex-shrink-0">
        <div className="vben-card-body py-3 px-4">
          <div className="flex flex-wrap items-center gap-3">
            <div className="flex items-center gap-2">
              <Input
                className="w-48"
                placeholder="搜索标题..."
                value={filterTitle}
                onChange={e => setFilterTitle(e.target.value)}
                onKeyDown={e => e.key === 'Enter' && handleFilter()}
              />
            </div>
            <Input className="w-40" placeholder="本地分类..." value={filterCategory} onChange={e => setFilterCategory(e.target.value)} />
            <Input className="w-40" placeholder="平台分类ID..." value={filterPlatformCategoryId} onChange={e => setFilterPlatformCategoryId(e.target.value)} />
            <Select
              className="w-28"
              value={filterCondition}
              onChange={value => setFilterCondition(value)}
              options={[
                ...CONDITIONS.map(c => ({ value: c, label: c, key: c })),
              ]}
              placeholder="全部成色"
            />
            <Button type="primary" size="sm" onClick={handleFilter}>
              <Search className="w-3.5 h-3.5" />查询
            </Button>
            {(filterTitle || filterCategory || filterCondition || filterPlatformCategoryId) && (
              <Button type="default" size="sm" onClick={handleResetFilter}>
                <X className="w-3.5 h-3.5" />重置
              </Button>
            )}
          </div>
        </div>
      </div>

      {/* 表格卡片 */}
      <motion.div
        initial={{ opacity: 0, y: 20 }} animate={{ opacity: 1, y: 0 }}
        className="vben-card flex min-h-0 flex-1 flex-col"
      >
        <div className="vben-card-header">
          <h2 className="vben-card-title"><Image className="w-4 h-4" />素材列表</h2>
          <Tag color="blue" >共 {total} 条</Tag>
        </div>
        <DataTable
          columns={columns}
          dataSource={materials}
          rowKey="id"
          loading={tableLoading}
          empty={{ icon: Image, text: '暂无素材，点击「新建素材」添加' }}
          rowClassName={(m) => (selectedIds.includes(m.id) ? 'bg-blue-50 dark:bg-blue-900/10' : '')}
          rowSelection={{
            selectedKeys: selectedIds,
            onChange: (keys) => setSelectedIds(keys as number[]),
          }}
          pagination={{
            page,
            pageSize,
            total,
            onPageChange: setPage,
            onPageSizeChange: handlePageSizeChange,
          }}
        />
      </motion.div>

      {/* 新建/编辑弹窗 */}
      {showModal && (
        <MaterialFormModal
          initial={editTarget}
          onClose={() => setShowModal(false)}
          onSaved={() => { setShowModal(false); load(page, pageSize) }}
        />
      )}

      {/* AI 铺货弹窗 */}
      {showAiModal && (
        <AiListingModal
          task={aiTask.task}
          onStartTracking={aiTask.startTracking}
          onResetTask={aiTask.resetTask}
          onClose={() => setShowAiModal(false)}
        />
      )}

      {relistTarget && (
        <AutoRelistModal
          material={relistTarget}
          onClose={() => setRelistTarget(null)}
          onSaved={() => { setRelistTarget(null); load(page, pageSize) }}
        />
      )}

      {/* 删除确认弹窗 */}
      <ConfirmModal
        isOpen={deleteConfirm.open}
        title="确认删除"
        message={`确认将素材「${deleteConfirm.item?.title ?? ''}」移出素材库吗？历史发布日志不会受影响。`}
        confirmText="移出素材库"
        type="danger"
        loading={deleting}
        onConfirm={handleConfirmDelete}
        onCancel={() => setDeleteConfirm({ open: false, item: null })}
      />

      {/* 素材图片预览弹窗 */}
      {previewState && (
        <ImagePreviewModal
          images={previewState.images}
          initialIndex={previewState.index}
          onClose={() => setPreviewState(null)}
        />
      )}

      {/* 批量删除确认弹窗 */}
      <ConfirmModal
        isOpen={batchDeleteConfirm}
        title="确认批量移出"
        message={`确认将选中的 ${selectedIds.length} 条素材移出素材库吗？历史发布日志不会受影响。`}
        confirmText={`移出 ${selectedIds.length} 条`}
        type="danger"
        loading={batchDeleting}
        onConfirm={handleBatchDelete}
        onCancel={() => setBatchDeleteConfirm(false)}
      />
    </div>
  )
}

export default ProductMaterials
