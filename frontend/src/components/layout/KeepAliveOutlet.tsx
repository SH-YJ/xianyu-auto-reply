import React, { Suspense, useEffect, useRef, useState } from 'react'
import { useLocation, useOutlet } from 'react-router-dom'
import { cn } from '@/utils/cn'
import { PageLoading } from '@/components/common/feedback/Loading'
import { routeTitles, useTabsStore } from './TabsBar'

interface KeepAliveOutletProps {
  /**
   * 允许缓存的路径白名单（由管理员在「权限管理」按菜单开启，默认空 = 全部不缓存）。
   * 不在名单里的页面切换菜单时照旧卸载。
   */
  keepAlivePaths?: string[]
  /** 不参与缓存的路径（重定向占位、由 MainLayout 单独渲染的页面等） */
  excludePaths?: string[]
  /** 按路径返回包裹层额外的 class（如固定高度页面需要撑满父容器） */
  getWrapperClassName?: (path: string) => string | undefined
}

// 缓存上限：不在标签栏里的动态路由（如批次详情）不会随标签关闭被回收，
// 用小上限兜底，避免长时间使用后内存无限增长
const MAX_CACHED_PAGES = 30

/**
 * 页面 KeepAlive（按权限配置生效）：
 * 管理员在「权限管理」里给菜单打开「页面缓存」后，该页面首次进入时缓存路由元素，
 * 之后切换菜单只隐藏不卸载，页面内部状态、已加载的数据都得以保留。
 * 未开启的页面走普通 Outlet，切换即卸载。
 * 标签页被关闭时释放对应缓存（重新打开即为全新页面）。
 */
export function KeepAliveOutlet({
  keepAlivePaths,
  excludePaths,
  getWrapperClassName,
}: KeepAliveOutletProps) {
  const location = useLocation()
  const outlet = useOutlet()
  const path = location.pathname
  const tabs = useTabsStore((s) => s.tabs)
  const cacheRef = useRef(new Map<string, React.ReactNode>())
  const [, forceUpdate] = useState(0)
  const allowedSet = React.useMemo(() => new Set(keepAlivePaths ?? []), [keepAlivePaths])
  const excluded = excludePaths?.includes(path) ?? false
  const keepAliveEnabled = !excluded && allowedSet.has(path)

  // 渲染期登记当前页面：缓存的是本次路由元素，之后重复渲染命中同一实例
  if (keepAliveEnabled && !cacheRef.current.has(path)) {
    cacheRef.current.set(path, outlet)
  }

  // 标签被关闭（或页面失去访问权限）时释放缓存
  useEffect(() => {
    const alive = new Set(tabs.map((tab) => tab.path))
    let pruned = false
    for (const key of Array.from(cacheRef.current.keys())) {
      if (key !== path && routeTitles[key] && !alive.has(key)) {
        cacheRef.current.delete(key)
        pruned = true
      }
    }
    if (pruned) forceUpdate((v) => v + 1)
  }, [tabs, path])

  // 超出上限时淘汰最早进入的页面（当前页除外）
  useEffect(() => {
    if (cacheRef.current.size <= MAX_CACHED_PAGES) {
      return
    }
    for (const key of Array.from(cacheRef.current.keys())) {
      if (cacheRef.current.size <= MAX_CACHED_PAGES) {
        break
      }
      if (key !== path) {
        cacheRef.current.delete(key)
      }
    }
    forceUpdate((v) => v + 1)
  }, [path, tabs])

  // 未开启缓存的页面按普通 Outlet 处理；已缓存的页面必须继续挂载，否则状态全部丢失
  return (
    <>
      {!keepAliveEnabled && <div className={getWrapperClassName?.(path)}>{outlet}</div>}
      {Array.from(cacheRef.current.entries())
        .filter(([key]) => allowedSet.has(key))
        .map(([key, element]) => (
          <div
            key={key}
            className={cn(getWrapperClassName?.(key))}
            style={key === path ? undefined : { display: 'none' }}
          >
            {/* 每个页面独立 Suspense：首次加载某页时不影响其它已挂载页面 */}
            <Suspense fallback={<PageLoading />}>{element}</Suspense>
          </div>
        ))}
    </>
  )
}