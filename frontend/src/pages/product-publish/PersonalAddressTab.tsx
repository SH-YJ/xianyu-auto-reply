/**
 * 个人地址库 Tab
 *
 * 功能：
 * 1. 分页查看本人的个人地址库
 * 2. 新增、编辑、批量删除本人地址
 * 3. Excel 导入（按地址文本去重）、导出
 */
import { useEffect, useRef, useState } from 'react'
import { Tag } from '@/components/common/display/Tag'
import { Button } from '@/components/common/form/Button'
import { Input } from '@/components/common/form/Input'
import { Form } from '@/components/common/form/Form'
import {
  Download,
  Loader2,
  MapPin,
  Pencil,
  Plus,
  RefreshCw,
  Search,
  Trash2,
  Upload,
} from 'lucide-react'
import {
  batchDeletePersonalAddresses,
  exportPersonalAddresses,
  getPersonalAddresses,
  importPersonalAddresses,
  type PersonalAddress,
} from '@/api/publish/personalAddresses'
import { ConfirmModal } from '@/components/common/feedback/ConfirmModal'
import { DataTable, type DataTableColumn } from '@/components/common/display/DataTable'
import { useUIStore } from '@/store/uiStore'
import { getApiErrorMessage } from '@/utils/apiError'
import { PersonalAddressFormModal } from './PersonalAddressFormModal'

export function PersonalAddressTab() {
  const addToast = useUIStore((s) => s.addToast)
  const fileInputRef = useRef<HTMLInputElement>(null)

  const [tableLoading, setTableLoading] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [importing, setImporting] = useState(false)
  const [exporting, setExporting] = useState(false)
  const [addresses, setAddresses] = useState<PersonalAddress[]>([])
  const [keyword, setKeyword] = useState('')
  const [page, setPage] = useState(1)
  const [pageSize, setPageSize] = useState(20)
  const [total, setTotal] = useState(0)
  const [selectedIds, setSelectedIds] = useState<Set<number>>(new Set())
  const [showFormModal, setShowFormModal] = useState(false)
  const [editingAddress, setEditingAddress] = useState<PersonalAddress | null>(null)
  const [batchDeleteConfirmOpen, setBatchDeleteConfirmOpen] = useState(false)

  const loadAddresses = async (nextPage = page, nextPageSize = pageSize, searchKeyword = keyword) => {
    try {
      setTableLoading(true)
      const result = await getPersonalAddresses(nextPage, nextPageSize, {
        keyword: searchKeyword.trim() || undefined,
      })
      if (!result.success || !result.data) {
        setAddresses([])
        setTotal(0)
        addToast({ type: 'error', message: result.message || '加载个人地址库失败' })
        return
      }
      const currentList = result.data.list || []
      setAddresses(currentList)
      setTotal(result.data.total || 0)
      const currentIdSet = new Set(currentList.map((item) => item.id))
      setSelectedIds((prev) => new Set(Array.from(prev).filter((id) => currentIdSet.has(id))))
    } catch (error) {
      addToast({ type: 'error', message: getApiErrorMessage(error, '加载个人地址库失败') })
    } finally {
      setTableLoading(false)
    }
  }

  useEffect(() => {
    loadAddresses(page, pageSize)
  }, [page, pageSize])

  const handleSearch = async () => {
    if (page === 1) {
      await loadAddresses(1, pageSize)
      return
    }
    setPage(1)
  }

  const handleReset = async () => {
    setKeyword('')
    if (page === 1) {
      await loadAddresses(1, pageSize, '')
      return
    }
    setPage(1)
  }

  const handleOpenCreate = () => {
    setEditingAddress(null)
    setShowFormModal(true)
  }

  const handleOpenEdit = (address: PersonalAddress) => {
    setEditingAddress(address)
    setShowFormModal(true)
  }

  const handleSaved = async () => {
    setShowFormModal(false)
    setEditingAddress(null)
    await loadAddresses(page, pageSize)
  }

  const handleBatchDelete = async () => {
    const addressIds = Array.from(selectedIds)
    if (addressIds.length === 0) {
      addToast({ type: 'warning', message: '请先勾选要删除的地址' })
      return
    }

    setDeleting(true)
    try {
      const result = await batchDeletePersonalAddresses(addressIds)
      if (!result.success) {
        addToast({ type: 'error', message: result.message || '批量删除地址失败' })
        return
      }

      const successCount = result.data?.success_count ?? 0
      addToast({ type: 'success', message: result.message || `成功删除 ${successCount} 条地址` })
      setBatchDeleteConfirmOpen(false)
      setSelectedIds(new Set())

      if (page > 1 && successCount > 0 && successCount >= addresses.length) {
        setPage((prev) => Math.max(1, prev - 1))
        return
      }
      await loadAddresses(page, pageSize)
    } catch (error) {
      addToast({ type: 'error', message: getApiErrorMessage(error, '批量删除地址失败') })
    } finally {
      setDeleting(false)
    }
  }

  const handleExport = async () => {
    setExporting(true)
    try {
      const blob = await exportPersonalAddresses()
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url
      a.download = `个人地址库_${new Date().toLocaleDateString()}.xlsx`
      document.body.appendChild(a)
      a.click()
      document.body.removeChild(a)
      URL.revokeObjectURL(url)
      addToast({ type: 'success', message: '导出成功' })
    } catch (error) {
      addToast({ type: 'error', message: getApiErrorMessage(error, '导出失败') })
    } finally {
      setExporting(false)
    }
  }

  const handleImport = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0]
    if (!file) return
    setImporting(true)
    try {
      const result = await importPersonalAddresses(file)
      if (!result.success) {
        addToast({ type: 'error', message: result.message || '导入失败' })
        return
      }
      addToast({ type: 'success', message: result.message || '导入成功' })
      await loadAddresses(1, pageSize, keyword)
      setPage(1)
    } catch (error) {
      addToast({ type: 'error', message: getApiErrorMessage(error, '导入失败') })
    } finally {
      setImporting(false)
      if (fileInputRef.current) fileInputRef.current.value = ''
    }
  }

  const columns: DataTableColumn<PersonalAddress>[] = [
    {
      key: 'address',
      title: '地址',
      className: 'max-w-[320px] font-medium text-slate-800 dark:text-slate-100',
      render: (item) => <span className="truncate block" title={item.address}>{item.address}</span>,
    },
    {
      key: 'use_count',
      title: '使用次数',
      render: (item) => item.use_count,
    },
    {
      key: 'last_used_at',
      title: '最后使用',
      className: 'whitespace-nowrap text-slate-500 dark:text-slate-400',
      render: (item) => (item.last_used_at ? new Date(item.last_used_at).toLocaleString('zh-CN') : '-'),
    },
    {
      key: 'updated_at',
      title: '更新时间',
      className: 'whitespace-nowrap text-slate-500 dark:text-slate-400',
      render: (item) => (item.updated_at ? new Date(item.updated_at).toLocaleString('zh-CN') : '-'),
    },
    {
      key: 'actions',
      title: '操作',
      render: (item) => (
        <div className="flex flex-wrap gap-2">
          <Button type="ghost"
            onClick={() => handleOpenEdit(item)}
            className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg hover:bg-blue-50 dark:hover:bg-blue-900/20 text-blue-600 dark:text-blue-400 transition-colors"
          >
            <Pencil className="w-4 h-4" />编辑
          </Button>
        </div>
      ),
    },
  ]

  return (
    // 页面整体锁定在可视区域内，列表卡片自适应收缩，避免整页上下滚动
    <div className="flex h-[calc(100vh-144px)] min-h-0 flex-col gap-4">
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 flex-shrink-0">
        <p className="page-description">
          维护你自己的发布地址，发布你名下账号的商品时会优先随机使用这里的地址；个人地址库为空时自动回退到全局随机地址库。
        </p>
        <div className="flex gap-3 flex-wrap">
          {selectedIds.size > 0 && (
            <Button type="danger" onClick={() => setBatchDeleteConfirmOpen(true)} disabled={tableLoading || deleting}>
              <Trash2 className="w-4 h-4" />
              删除选中 ({selectedIds.size})
            </Button>
          )}
          <Button type="default" onClick={handleExport} disabled={exporting}>
            {exporting ? <Loader2 className="w-4 h-4 animate-spin" /> : <Download className="w-4 h-4" />}
            导出
          </Button>
          <Button type="default" onClick={() => fileInputRef.current?.click()} disabled={importing}>
            {importing ? <Loader2 className="w-4 h-4 animate-spin" /> : <Upload className="w-4 h-4" />}
            导入
          </Button>
          <input
            ref={fileInputRef}
            type="file"
            accept=".xlsx,.xls"
            className="hidden"
            onChange={handleImport}
          />
          <Button type="primary" onClick={handleOpenCreate}>
            <Plus className="w-4 h-4" />
            新增地址
          </Button>
          <Button type="default" onClick={() => loadAddresses(page, pageSize)} disabled={tableLoading || deleting}>
            {tableLoading ? <Loader2 className="w-4 h-4 animate-spin" /> : <RefreshCw className="w-4 h-4" />}
            刷新
          </Button>
        </div>
      </div>

      <div className="vben-card flex-shrink-0">
        <div className="vben-card-body">
          <div className="grid grid-cols-1 md:grid-cols-[1fr_auto] gap-3">
                        <Form.Item
              label="关键词"
            >
              <Input
                placeholder="输入地址关键词"
                value={keyword}
                onChange={(e) => setKeyword(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    void handleSearch()
                  }
                }}
              />
            </Form.Item>
            <div className="flex items-end gap-2">
              <Button type="primary" className="flex-1" onClick={() => void handleSearch()}>
                <Search className="w-4 h-4" />查询
              </Button>
              <Button type="default" onClick={() => void handleReset()}>
                重置
              </Button>
            </div>
          </div>
        </div>
      </div>

      <div className="vben-card flex min-h-0 flex-1 flex-col">
        <div className="vben-card-header flex items-center justify-between">
          <h2 className="vben-card-title">
            <MapPin className="w-4 h-4" />
            个人地址列表
          </h2>
          <Tag color="blue" >共 {total} 条</Tag>
        </div>

        <DataTable
          columns={columns}
          dataSource={addresses}
          rowKey="id"
          loading={tableLoading}
          empty={{ icon: MapPin, text: '暂无个人地址数据' }}
          scrollX={720}
          rowSelection={{
            selectedKeys: Array.from(selectedIds),
            onChange: (keys) => setSelectedIds(new Set(keys as number[])),
          }}
          pagination={{
            page,
            pageSize,
            total,
            onPageChange: setPage,
            onPageSizeChange: (nextPageSize) => {
              setPageSize(nextPageSize)
              setPage(1)
            },
          }}
        />
      </div>

      {showFormModal && (
        <PersonalAddressFormModal
          initial={editingAddress}
          onClose={() => {
            setShowFormModal(false)
            setEditingAddress(null)
          }}
          onSaved={handleSaved}
        />
      )}

      <ConfirmModal
        isOpen={batchDeleteConfirmOpen}
        title="批量删除确认"
        message={`确定要删除选中的 ${selectedIds.size} 条个人地址吗？删除后将不会在列表中显示，也不会再参与发布。`}
        confirmText="删除"
        cancelText="取消"
        type="danger"
        loading={deleting}
        onConfirm={() => void handleBatchDelete()}
        onCancel={() => {
          if (!deleting) {
            setBatchDeleteConfirmOpen(false)
          }
        }}
      />
    </div>
  )
}

export default PersonalAddressTab
