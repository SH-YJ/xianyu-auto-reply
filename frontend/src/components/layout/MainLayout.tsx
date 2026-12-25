import React, { Suspense, useEffect, useState } from 'react'
import { useLocation } from 'react-router-dom'
import { Sidebar } from './Sidebar'
import { TopNavbar } from './TopNavbar'
import { TabsBar } from './TabsBar'
import { KeepAliveOutlet } from './KeepAliveOutlet'
import { Toast } from '@/components/common/feedback/Toast'
import { PageLoading } from '@/components/common/feedback/Loading'
import { PopupAnnouncementModal } from '@/components/common/business/PopupAnnouncementModal'
import { getDefaultLoginBrandingSettings, getSystemSettings, LOGIN_BRANDING_UPDATED_EVENT, normalizeLoginBrandingSettings } from '@/api/system/settings'
import type { LoginBrandingSettings } from '@/types'
import { useUIStore } from '@/store/uiStore'
import { useAuthStore } from '@/store/authStore'
import { cn } from '@/utils/cn'

// 懒加载 ChatNew，由 MainLayout 直接管理生命周期以实现 KeepAlive
const ChatNew = React.lazy(() => import('@/pages/chat-new/ChatNew').then(m => ({ default: m.ChatNew })))

// 这些路径是重定向占位或由 MainLayout 单独渲染，不进入 KeepAlive 缓存。
// 注意：重定向路由的 <Navigate> 不能缓存——navigate 引用会随 location 变化，
// 被隐藏的旧 <Navigate> 会在每次路由变化时重新跳转，把页面拉回旧地址。
const KEEP_ALIVE_EXCLUDED_PATHS = [
  '/online-chat-new',
  '/shared-scan',
  '/account-login-logs',
  '/admin/auto-reply-logs',
  '/admin/risk-logs',
]

// 固定高度页面需要撑满父容器，交由 KeepAlive 包裹层透传
function getKeepAliveWrapperClassName(path: string) {
  return path === '/accounts' ? 'h-full min-h-0' : undefined
}

export function MainLayout() {
  const sidebarCollapsed = useUIStore((s) => s.sidebarCollapsed)
  // 页面缓存开关由管理员在「权限管理」里按菜单配置，未配置的页面切换时照旧卸载
  const keepAlivePaths = useAuthStore((s) => s.user?.keep_alive_paths)
  const [systemName, setSystemName] = useState(getDefaultLoginBrandingSettings()['login.system_name'])
  const location = useLocation()
  const isChatNew = location.pathname === '/online-chat-new'
  // 账号管理页同样占满视口高度，页面本身不滚动，滚动交给内部的账号列表表格
  const isAccountsPage = location.pathname === '/accounts'
  const isFixedHeightPage = isChatNew || isAccountsPage
  // 首次访问后始终挂载，切换菜单时仅隐藏不卸载
  const [chatNewMounted, setChatNewMounted] = useState(false)

  useEffect(() => {
    if (isChatNew && !chatNewMounted) setChatNewMounted(true)
  }, [isChatNew, chatNewMounted])

  useEffect(() => {
    let cancelled = false
    let brandingUpdated = false

    const loadSystemName = async () => {
      try {
        const result = await getSystemSettings()
        if (!cancelled && !brandingUpdated && result.success) {
          setSystemName(normalizeLoginBrandingSettings(result.data)['login.system_name'])
        }
      } catch {
        if (!cancelled && !brandingUpdated) {
          setSystemName(getDefaultLoginBrandingSettings()['login.system_name'])
        }
      }
    }

    loadSystemName()

    const handleBrandingUpdated = (event: Event) => {
      const customEvent = event as CustomEvent<LoginBrandingSettings>
      brandingUpdated = true
      setSystemName(customEvent.detail?.['login.system_name'] || getDefaultLoginBrandingSettings()['login.system_name'])
    }

    window.addEventListener(LOGIN_BRANDING_UPDATED_EVENT, handleBrandingUpdated as EventListener)

    return () => {
      cancelled = true
      window.removeEventListener(LOGIN_BRANDING_UPDATED_EVENT, handleBrandingUpdated as EventListener)
    }
  }, [])

  return (
    <div className={cn(
      'min-h-screen bg-slate-50 dark:bg-slate-900 transition-colors duration-200',
      // 固定高度页占满视口高度，页面本身不滚动，滚动交给内部的会话/消息/表格区域
      isFixedHeightPage && 'h-screen overflow-hidden'
    )}>
      <Sidebar systemName={systemName} />
      
      {/* Main content area - 响应侧边栏收缩状态 */}
      <div className={cn(
        'flex flex-col transition-[margin] duration-200',
        isFixedHeightPage ? 'h-screen min-h-0 overflow-hidden' : 'min-h-screen',
        // <640px 无边距，>=640px 根据收缩状态调整（16px / 56px）
        'ml-0 sm:ml-16',
        !sidebarCollapsed && 'sm:ml-56'
      )}>
        {/* Fixed header area */}
        <div className="sticky top-0 z-40 bg-slate-50 dark:bg-slate-900">
          {/* Top navbar */}
          <TopNavbar systemName={systemName} />
          
          {/* Tabs bar */}
          <TabsBar />
        </div>
        
        {/* Page content */}
        <main className={cn(
          'flex-1 p-3 sm:p-4 lg:p-6 overflow-x-hidden',
          isFixedHeightPage && 'flex min-h-0 flex-col overflow-hidden'
        )}>
          {/* 其他页面通过 KeepAliveOutlet 渲染（是否常驻由权限管理的「页面缓存」开关决定），ChatNew 活跃时整体隐藏 */}
          <div
            className={cn(isAccountsPage && 'min-h-0 flex-1')}
            style={{ display: isChatNew ? 'none' : undefined }}
          >
            {/* 只让主内容区域进入加载态，侧边栏与顶部导航保持可用 */}
            <Suspense fallback={<PageLoading />}>
              <KeepAliveOutlet
                keepAlivePaths={keepAlivePaths}
                excludePaths={KEEP_ALIVE_EXCLUDED_PATHS}
                getWrapperClassName={getKeepAliveWrapperClassName}
              />
            </Suspense>
          </div>
          {/* ChatNew KeepAlive：首次访问后始终挂载，切换菜单时仅隐藏 */}
          {chatNewMounted && (
            <div className="min-h-0 flex-1" style={{ display: isChatNew ? undefined : 'none' }}>
              <Suspense fallback={<PageLoading />}>
                <ChatNew />
              </Suspense>
            </div>
          )}
        </main>
      </div>

      {/* Toast notifications */}
      <Toast />

      {/* 登录弹窗公告 */}
      <PopupAnnouncementModal />
    </div>
  )
}
