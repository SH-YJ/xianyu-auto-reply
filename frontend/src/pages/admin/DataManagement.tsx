import { useState, useEffect } from 'react'
import { Button } from '@/components/common/form/Button'
import { Database, RefreshCw, Trash2, Table } from 'lucide-react'
import { getTableData, clearTableData } from '@/api/system/admin'
import { useUIStore } from '@/store/uiStore'
import { useAuthStore } from '@/store/authStore'
import { PageLoading, ButtonLoading } from '@/components/common/feedback/Loading'
import { DataTable, type DataTableColumn } from '@/components/common/display/DataTable'
import { Select } from '@/components/common/form/Select'
import { ConfirmModal } from '@/components/common/feedback/ConfirmModal'

// 可选择的数据表
const tableOptions = [
  { value: 'default_replies', label: '默认回复表' },
  { value: 'keywords', label: '关键词表' },
  { value: 'cookies', label: '账号表' },
  { value: 'cards', label: '卡券表' },
  { value: 'orders', label: '订单表' },
  { value: 'item_info', label: '商品信息表' },
  { value: 'notification_channels', label: '通知渠道表' },
  { value: 'risk_control_logs', label: '风控日志表' },
]

export function DataManagement() {
  const addToast = useUIStore((s) => s.addToast)
  const isAuthenticated = useAuthStore((s) => s.isAuthenticated)
  const token = useAuthStore((s) => s.token)
  const _hasHydrated = useAuthStore((s) => s._hasHydrated)
  const [loading, setLoading] = useState(false)
  const [selectedTable, setSelectedTable] = useState('default_replies')
  const [tableData, setTableData] = useState<Record<string, unknown>[]>([])
  const [columns, setColumns] = useState<string[]>([])
  const [count, setCount] = useState(0)
  const [clearing, setClearing] = useState(false)

  // 清空确认弹窗状态
  const [clearConfirmStep, setClearConfirmStep] = useState<0 | 1 | 2>(0) // 0=关闭, 1=第一次确认, 2=第二次确认

  const loadTableData = async () => {
    if (!_hasHydrated || !isAuthenticated || !token) return
    try {
      setLoading(true)
      const result = await getTableData(selectedTable)
      if (result.success) {
        setTableData(result.data || [])
        setColumns(result.columns || [])
        setCount(result.count || 0)
      } else {
        addToast({ type: 'error', message: '加载数据失败' })
      }
    } catch {
      addToast({ type: 'error', message: '加载数据失败' })
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    if (_hasHydrated && isAuthenticated && token) {
      loadTableData()
    }
  }, [_hasHydrated, isAuthenticated, token, selectedTable])

  const handleClearTable = async () => {
    try {
      setClearing(true)
      const result = await clearTableData(selectedTable)
      if (result.success) {
        addToast({ type: 'success', message: '清空成功' })
        setClearConfirmStep(0)
        loadTableData()
      } else {
        addToast({ type: 'error', message: result.message || '清空失败' })
      }
    } catch {
      addToast({ type: 'error', message: '清空失败' })
    } finally {
      setClearing(false)
    }
  }

  if (!_hasHydrated) {
    return <PageLoading />
  }

  // 表结构动态：由后端返回的字段名数组生成列配置
  const dataColumns: DataTableColumn<Record<string, unknown>>[] = columns.map((col, index) => ({
    key: col,
    title: col,
    headerClassName: index === 0 ? 'w-32' : 'min-w-[120px]',
    className: 'truncate',
    render: (row) => (
      <span title={String(row[col] ?? '')}>{String(row[col] ?? '-')}</span>
    ),
  }))

  // rowKey 不支持下标，给每行附加内部唯一 id
  const tableRows = tableData.slice(0, 100).map((row, index) => ({ ...row, __rowKey: index }))

  return (
    // 页面锁定在可视区域内，数据表卡片自适应撑满剩余高度，滚动交给表格内部
    <div className="flex h-[calc(100vh-144px)] min-h-0 flex-col gap-4 overflow-hidden">
      {/* 数据表选择 */}
      <div className="vben-card flex-shrink-0">
        <div className="vben-card-header">
          <h2 className="vben-card-title">
            <Table className="w-4 h-4" />
            数据表选择
          </h2>
        </div>
        <div className="vben-card-body">
          <div className="grid grid-cols-1 sm:grid-cols-12 gap-4 items-end">
            <div className="sm:col-span-6">
              <label className="input-label mb-1">选择数据表</label>
              <Select
                value={selectedTable}
                onChange={setSelectedTable}
                options={tableOptions}
                placeholder="选择数据表"
              />
            </div>
            <div className="sm:col-span-2 text-center py-2 px-4 bg-slate-50 dark:bg-slate-800/50 rounded-lg">
              <p className="text-xs text-slate-500 dark:text-slate-400">数据统计</p>
              <p className="text-xl font-bold text-slate-900 dark:text-slate-100">{count}</p>
              <p className="text-xs text-slate-400">条记录</p>
            </div>
            <div className="sm:col-span-4 flex justify-end">
              <Button type="primary" className="w-full sm:w-auto"
                onClick={loadTableData}
                disabled={loading}
              >
                {loading ? <ButtonLoading /> : <RefreshCw className="w-4 h-4" />}
                刷新数据
              </Button>
            </div>
          </div>
        </div>
      </div>

      {/* 数据表展示 */}
      <div className="vben-card flex min-h-0 flex-1 flex-col">
        <div className="vben-card-header flex items-center justify-between flex-shrink-0">
          <h2 className="vben-card-title">
            <Database className="w-4 h-4" />
            {tableOptions.find(t => t.value === selectedTable)?.label || selectedTable}
          </h2>
          <Button type="danger" className="text-sm"
            onClick={() => setClearConfirmStep(1)}
            disabled={clearing || count === 0}
          >
            {clearing ? <ButtonLoading /> : <Trash2 className="w-4 h-4" />}
            清空
          </Button>
        </div>
        <div className="vben-card-body flex min-h-0 flex-1 flex-col p-0">
          <DataTable
            columns={dataColumns}
            dataSource={tableRows}
            rowKey="__rowKey"
            loading={loading}
            empty={{ icon: Database, text: '该表暂无数据' }}
          />
          {tableData.length > 100 && (
            <div className="flex-shrink-0 p-3 text-center text-sm text-slate-500 bg-slate-50 dark:bg-slate-800/30 border-t border-slate-200 dark:border-slate-700">
              仅显示前 100 条记录，共 {tableData.length} 条
            </div>
          )}
        </div>
      </div>

      {/* 第一次确认弹窗 */}
      <ConfirmModal
        isOpen={clearConfirmStep === 1}
        title="清空确认"
        message={`确定要清空 ${tableOptions.find(t => t.value === selectedTable)?.label} 吗？此操作不可恢复！`}
        confirmText="确定"
        cancelText="取消"
        type="danger"
        onConfirm={() => setClearConfirmStep(2)}
        onCancel={() => setClearConfirmStep(0)}
      />

      {/* 第二次确认弹窗 */}
      <ConfirmModal
        isOpen={clearConfirmStep === 2}
        title="再次确认"
        message="是否真的要清空该表的所有数据？"
        confirmText="确定清空"
        cancelText="取消"
        type="danger"
        loading={clearing}
        onConfirm={handleClearTable}
        onCancel={() => setClearConfirmStep(0)}
      />
    </div>
  )
}
