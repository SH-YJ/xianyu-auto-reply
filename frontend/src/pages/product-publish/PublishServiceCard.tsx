/**
 * 发布/编辑页「服务」承诺卡片组件（可复用）。
 * 对应闲鱼发布页的「服务」区域：按平台分类调用 service.cards.list 下发服务列表，
 * 支持开关修改与互斥（excludeServiceCodes）处理。
 *
 * 编辑场景若后端已随详情一并下发 initialOptions，则优先直接展示（与快照开启状态合并），
 * 仅当用户改动分类或点击刷新时重新请求接口。
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { Switch } from '@/components/common/form/Switch'
import { Loader2, RefreshCw } from 'lucide-react'
import { queryPublishServiceCards, type PublishServiceOption } from '@/api/publish/productPublish'

export interface PublishServiceCardProps {
  accountId?: string
  categoryId: string
  categoryName?: string
  channelCategoryId?: string
  tbCategoryId?: string
  /** 是否鱼小铺账号：false 时不展示动态服务卡片（普通账号无权限调接口） */
  isFishShop?: boolean | null
  /** 初始服务选项（如编辑详情接口已返回） */
  initialOptions?: PublishServiceOption[]
  value: Record<string, boolean>
  onChange: (value: Record<string, boolean>) => void
}

/** 开启某服务时按 excludeServiceCodes 关闭互斥项 */
function applyServiceToggle(
  options: PublishServiceOption[],
  current: Record<string, boolean>,
  code: string,
  checked: boolean,
): Record<string, boolean> {
  const next: Record<string, boolean> = { ...current, [code]: checked }
  if (checked) {
    const target = options.find((item) => item.code === code)
    for (const excluded of target?.exclude_service_codes || []) {
      if (excluded !== code) next[excluded] = false
    }
  }
  return next
}

export function PublishServiceCard({
  accountId = '',
  categoryId,
  categoryName = '',
  channelCategoryId = '',
  tbCategoryId = '',
  isFishShop = true,
  initialOptions,
  value,
  onChange,
}: PublishServiceCardProps) {
  const [options, setOptions] = useState<PublishServiceOption[]>(() => initialOptions || [])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [retryNonce, setRetryNonce] = useState(0)
  const requestRef = useRef(0)
  // 记录最近一次已同步到 value 的选项来源 key，避免 value 更新触发重复请求
  const loadedKeyRef = useRef('')
  // 追踪已自动初始化的分类 key，避免编辑回填覆盖用户手动关掉的开关
  const initializedKeyRef = useRef('')
  const valueRef = useRef(value)
  valueRef.current = value
  const onChangeRef = useRef(onChange)
  onChangeRef.current = onChange

  useEffect(() => {
    if (isFishShop === false) {
      setOptions([])
      setError('')
      setLoading(false)
      return
    }
    if (!categoryId) {
      setOptions([])
      setError('')
      setLoading(false)
      return
    }

    const key = `${accountId} ${categoryId} ${channelCategoryId} ${tbCategoryId} ${initialOptions ? 'init' : 'query'}`
    // 首次有 initialOptions 时直接用编辑详情下发的服务列表展示，不重复请求
    if (initialOptions && initialOptions.length >= 0 && loadedKeyRef.current === '' && retryNonce === 0) {
      loadedKeyRef.current = key
      initializedKeyRef.current = key
      setOptions(initialOptions)
      return
    }
    if (loadedKeyRef.current === key) return

    const requestId = requestRef.current + 1
    requestRef.current = requestId
    setLoading(true)
    setError('')
    queryPublishServiceCards({
      account_id: accountId || undefined,
      platform_category_id: categoryId,
      platform_category_name: categoryName || undefined,
      platform_channel_category_id: channelCategoryId || undefined,
      platform_tb_category_id: tbCategoryId || undefined,
    })
      .then((res) => {
        if (requestRef.current !== requestId) return
        if (!res.success || !res.data) {
          setError(res.message || '获取服务承诺失败')
          return
        }
        if (!res.data.is_fish_shop) {
          loadedKeyRef.current = key
          setOptions([])
          return
        }
        loadedKeyRef.current = key
        const list = res.data.services || []
        setOptions(list)
        // 分类切换后按默认开启项重置该分类下的开关
        if (initializedKeyRef.current !== key) {
          initializedKeyRef.current = key
          const nextValue: Record<string, boolean> = {}
          for (const service of list) {
            nextValue[service.code] = service.force_chosen || service.default_enable
          }
          onChangeRef.current(nextValue)
        }
      })
      .catch((err: unknown) => {
        if (requestRef.current !== requestId) return
        setError(err instanceof Error ? err.message : '获取服务承诺失败')
      })
      .finally(() => {
        if (requestRef.current === requestId) setLoading(false)
      })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [accountId, categoryId, channelCategoryId, tbCategoryId, isFishShop, retryNonce])

  const toggle = useCallback(
    (code: string, checked: boolean) => {
      onChange(applyServiceToggle(options, value, code, checked))
    },
    [options, value, onChange],
  )

  if (isFishShop === false || !categoryId) return null
  if (!loading && !error && options.length === 0) return null

  return (
    <section className="space-y-3">
      <div className="flex items-center justify-between">
        <h3 className="text-base font-semibold text-slate-800 dark:text-slate-100">服务</h3>
        <button
          type="button"
          onClick={() => {
            loadedKeyRef.current = ''
            setRetryNonce((n) => n + 1)
          }}
          disabled={loading}
          className="inline-flex items-center gap-1 text-xs text-slate-500 hover:text-blue-600 disabled:opacity-50 dark:text-slate-400"
          title="按当前分类刷新可用服务承诺"
        >
          <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
          刷新
        </button>
      </div>

      {error && (
        <div className="rounded-lg border border-amber-200 bg-amber-50 p-2.5 text-xs text-amber-700 dark:border-amber-800 dark:bg-amber-900/20 dark:text-amber-300">
          <div className="flex items-center justify-between gap-2">
            <span>{error}</span>
            <button type="button" onClick={() => { loadedKeyRef.current = ''; setRetryNonce((n) => n + 1) }} className="flex-shrink-0 text-blue-600 hover:underline">重试</button>
          </div>
        </div>
      )}

      {loading && options.length === 0 ? (
        <div className="flex items-center gap-2 rounded-xl border border-slate-200 p-4 text-xs text-slate-500 dark:border-slate-700 dark:text-slate-400">
          <Loader2 className="h-4 w-4 animate-spin text-blue-500" />
          正在加载当前分类的服务承诺…
        </div>
      ) : options.length > 0 ? (
        <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
          {options.map((service) => (
            <div
              key={service.code}
              className="flex items-center justify-between gap-3 rounded-xl border border-slate-200 p-3.5 dark:border-slate-700"
            >
              <div className="min-w-0">
                <div className="text-sm font-medium text-slate-700 dark:text-slate-200">{service.name}</div>
                <div className="mt-0.5 text-xs text-slate-400 dark:text-slate-500 break-words">
                  {service.desc || service.name}
                </div>
              </div>
              <Switch
                size="sm"
                checked={Boolean(value[service.code])}
                disabled={service.force_chosen}
                ariaLabel={service.name}
                onChange={(checked) => toggle(service.code, checked)}
              />
            </div>
          ))}
        </div>
      ) : null}
    </section>
  )
}

export default PublishServiceCard
