/**
 * 聊天页账号切换器(桌面端)
 *
 * 会话列表头部的账号药丸下拉选择器(选中账号药丸触发器 + 下拉面板),替代原左侧账号栏(手机端仍用 ChatNew 内的账号 Tab)。
 * 受控组件:账号数据与连接状态全部由 ChatNew 持有,本组件只负责展示与回调。
 * 定位/外点关闭逻辑镜像 components/common/Select.tsx 的约定:
 * portal 到 body、fixed 定位、先算位置再挂载、空间不足向上翻。
 */
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { Input } from '@/components/common/form/Input'
import { createPortal } from 'react-dom'
import { ChevronDown, Loader2, LogIn, LogOut, RefreshCw, Search } from 'lucide-react'
import type { ChatAccount } from '@/api/chat/chatNew'
import { cn } from '@/utils/cn'

// ==================== 生成头像 ====================

/** 8 色调色板(600 系,亮暗色模式下均可读) */
const AVATAR_PALETTE = [
  '#3b82f6', '#8b5cf6', '#ec4899', '#f59e0b',
  '#10b981', '#06b6d4', '#f43f5e', '#6366f1',
]

/** 按 account_id 哈希取固定底色,同一账号每次渲染颜色一致 */
function avatarColor(accountId: string): string {
  let hash = 0
  for (let i = 0; i < accountId.length; i++) {
    hash = (hash * 31 + accountId.charCodeAt(i)) >>> 0
  }
  return AVATAR_PALETTE[hash % AVATAR_PALETTE.length]
}

/** 账号展示名(display_name → remark → account_id 依次回落) */
function accountTitle(acc: ChatAccount): string {
  return acc.display_name || acc.remark || acc.account_id
}

/** 轨道芯片显示名:优先备注名(备注是人类起的好认的名字),回落展示名/账号ID */
function railLabel(acc: ChatAccount): string {
  return acc.remark || acc.display_name || acc.account_id
}

function AccountAvatar({ acc, size, label }: { acc: ChatAccount; size: number; label?: string }) {
  return (
    <div
      className="rounded-full flex items-center justify-center flex-shrink-0 font-bold text-white"
      style={{ width: size, height: size, background: avatarColor(acc.account_id), fontSize: size * 0.45 }}
    >
      {(label ?? accountTitle(acc)).charAt(0).toUpperCase()}
    </div>
  )
}

// ==================== 状态展示 ====================

/** 状态点与文案,配色规则沿用原账号卡片 */
function statusMeta(acc: ChatAccount): { dot: string; text: string } {
  if (acc.connected) return { dot: 'bg-green-500', text: '已连接' }
  if (acc.status !== 'active') return { dot: 'bg-orange-400', text: '已禁用' }
  return { dot: 'bg-gray-300', text: '未连接' }
}

// ==================== 共享行组件 ====================

interface AccountListItemProps {
  acc: ChatAccount
  isActive: boolean
  /** 连接中的账号集合（支持多账号并行连接，各自转圈互不影响） */
  connectingIds: string[]
  /** 'remark':主名直接显示备注名(下拉面板用);默认:展示名优先(手机端账号 Tab 保持现状) */
  labelMode?: 'remark'
  onSelect: (acc: ChatAccount) => void
  onConnect: (accountId: string) => void
  onDisconnect: (accountId: string) => void
}

/** 单行账号卡片:切换器面板与手机端「账号」Tab 共用 */
export function AccountListItem({ acc, isActive, connectingIds, labelMode, onSelect, onConnect, onDisconnect }: AccountListItemProps) {
  const isConnecting = connectingIds.includes(acc.account_id)
  const main = labelMode === 'remark' ? railLabel(acc) : accountTitle(acc)
  const sub = labelMode === 'remark'
    ? (acc.remark && acc.remark !== acc.display_name && acc.display_name ? acc.display_name : acc.account_id)
    : (acc.remark && acc.remark !== acc.display_name ? acc.remark : acc.account_id)
  const status = statusMeta(acc)
  return (
    <div
      className={`p-2 rounded-lg transition-colors text-sm cursor-pointer ${
        isActive
          ? 'bg-blue-50 dark:bg-blue-900/30 border border-blue-200 dark:border-blue-700'
          : 'hover:bg-gray-50 dark:hover:bg-gray-700/50 border border-transparent'
      }`}
      onClick={() => onSelect(acc)}
      title={`${main}\n(${acc.account_id})`}
    >
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-2 min-w-0 flex-1">
          <AccountAvatar acc={acc} size={30} label={main} />
          <div className="min-w-0 flex-1">
            <span className="block truncate text-gray-700 dark:text-gray-300">{main}</span>
            {(acc.display_name || acc.remark) && (
              <span className="block truncate text-xs text-gray-400 dark:text-gray-500">{sub}</span>
            )}
            {acc.owner && (
              <span className="block truncate text-xs text-blue-400 dark:text-blue-500">{acc.owner}</span>
            )}
          </div>
        </div>
        {acc.connected ? (
          <button
            onClick={(e) => { e.stopPropagation(); onDisconnect(acc.account_id) }}
            className="p-1 text-red-400 hover:text-red-600 hover:bg-red-50 dark:hover:bg-red-900/30 rounded"
            title="断开"
          >
            <LogOut className="w-3.5 h-3.5" />
          </button>
        ) : (
          <button
            onClick={(e) => { e.stopPropagation(); onConnect(acc.account_id) }}
            disabled={isConnecting}
            className="p-1 text-green-500 hover:text-green-700 hover:bg-green-50 dark:hover:bg-green-900/30 rounded disabled:opacity-50"
            title="连接"
          >
            {isConnecting ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin" />
            ) : (
              <LogIn className="w-3.5 h-3.5" />
            )}
          </button>
        )}
      </div>
      <div className="mt-1 flex items-center gap-1">
        <span className={`inline-block w-1.5 h-1.5 rounded-full ${status.dot}`} />
        <span className="text-xs text-gray-400">{status.text}</span>
      </div>
    </div>
  )
}

// ==================== 切换器 ====================

interface AccountSwitcherProps {
  accounts: ChatAccount[]
  activeAccountId: string
  loadingAccounts: boolean
  accountHasMore: boolean
  /** 连接中的账号集合（支持多账号并行连接，各自转圈互不影响） */
  connectingIds: string[]
  /** 当前账号总未读数(药丸内角标展示,手机端不渲染此组件) */
  unreadCount?: number
  onSelect: (acc: ChatAccount) => void
  onDisconnect: (accountId: string) => void
  onRefresh: () => void
  onLoadMore: () => void
}

const PANEL_WIDTH = 240
const PANEL_MAX_HEIGHT = 360
/** 面板工具行高度(搜索行),用于内部列表 maxHeight 计算 */
const PANEL_HEADER_HEIGHT = 56

export function AccountSwitcher({
  accounts, activeAccountId, loadingAccounts, accountHasMore, connectingIds, unreadCount = 0,
  onSelect, onDisconnect, onRefresh, onLoadMore,
}: AccountSwitcherProps) {
  const [isOpen, setIsOpen] = useState(false)
  const [keyword, setKeyword] = useState('')
  // 默认隐藏,展开前先按触发器位置计算好再显示,避免面板先以错误位置渲染
  const [menuStyle, setMenuStyle] = useState<React.CSSProperties>({
    position: 'fixed', top: 0, left: 0, visibility: 'hidden',
  })
  const triggerRef = useRef<HTMLButtonElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const sentinelRef = useRef<HTMLDivElement>(null)

  // 每次展开时清空上次搜索词,避免带着旧过滤词打开误显「未找到匹配账号」
  useEffect(() => {
    if (isOpen) setKeyword('')
  }, [isOpen])

  // 点外部关闭(面板挂在 body,需单独判断)
  useEffect(() => {
    if (!isOpen) return
    const handleClickOutside = (event: MouseEvent) => {
      if (triggerRef.current?.contains(event.target as Node)) return
      if (menuRef.current?.contains(event.target as Node)) return
      setIsOpen(false)
    }
    document.addEventListener('mousedown', handleClickOutside)
    return () => document.removeEventListener('mousedown', handleClickOutside)
  }, [isOpen])

  // 展开前先按触发器位置计算面板样式,下方空间不足时向上展开
  useLayoutEffect(() => {
    if (!isOpen) return
    const rect = triggerRef.current?.getBoundingClientRect()
    if (!rect) return
    const spaceBelow = window.innerHeight - rect.bottom
    const top = spaceBelow < PANEL_MAX_HEIGHT + 16
      ? Math.max(8, rect.top - PANEL_MAX_HEIGHT - 8)
      : rect.bottom + 6
    setMenuStyle({
      position: 'fixed',
      top,
      left: Math.max(8, Math.min(rect.left, window.innerWidth - PANEL_WIDTH - 8)),
      width: PANEL_WIDTH,
      visibility: 'visible',
      zIndex: 9999,
    })
  }, [isOpen])

  // 面板滚动到底部自动加载更多(底部哨兵进入可视区域即触发,与原账号栏一致)
  useEffect(() => {
    if (!isOpen) return
    const root = listRef.current
    const sentinel = sentinelRef.current
    if (!root || !sentinel || !accountHasMore || loadingAccounts) return
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) onLoadMore()
      },
      { root, rootMargin: '0px 0px 80px 0px' },
    )
    observer.observe(sentinel)
    return () => observer.disconnect()
  }, [isOpen, accountHasMore, loadingAccounts, onLoadMore])

  // 搜索:前端过滤已加载账号(接口无 keyword 参数,见 spec §3.3)
  const filtered = accounts.filter((acc) => {
    const kw = keyword.trim().toLowerCase()
    if (!kw) return true
    return (
      acc.display_name.toLowerCase().includes(kw) ||
      acc.remark.toLowerCase().includes(kw) ||
      acc.account_id.toLowerCase().includes(kw)
    )
  })

  const activeAccount = accounts.find((a) => a.account_id === activeAccountId)

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        onClick={() => setIsOpen((v) => !v)}
        className={cn(
          'flex-shrink-0 flex items-center gap-1.5 h-8 pl-1.5 pr-2.5 rounded-full border text-xs font-medium transition-colors',
          activeAccount
            ? 'bg-blue-500 border-blue-500 text-white hover:bg-blue-600'
            : 'bg-white dark:bg-gray-800 border-gray-200 dark:border-gray-700 text-gray-400 hover:border-blue-300 dark:hover:border-blue-600',
        )}
        title="切换账号"
      >
        {activeAccount ? (
          <>
            <AccountAvatar acc={activeAccount} size={22} label={railLabel(activeAccount)} />
            <span className="max-w-[120px] truncate">{railLabel(activeAccount)}</span>
            <span className="w-1.5 h-1.5 rounded-full flex-shrink-0 bg-white" />
            {unreadCount > 0 && (
              <span className="flex-shrink-0 bg-red-500 text-white text-[10px] leading-[16px] rounded-full px-1.5 min-w-[16px] text-center">
                {unreadCount > 99 ? '99+' : unreadCount}
              </span>
            )}
          </>
        ) : (
          <span className="pl-1">选择账号</span>
        )}
        <ChevronDown className={cn('w-3.5 h-3.5 flex-shrink-0 transition-transform', isOpen && 'rotate-180')} />
      </button>

      {isOpen && createPortal(
        <div
          ref={menuRef}
          style={menuStyle}
          className="bg-white dark:bg-gray-800 rounded-xl border border-gray-200 dark:border-gray-700 shadow-lg flex flex-col overflow-hidden"
        >
          <div className="flex items-center gap-2 p-2.5 border-b border-gray-200 dark:border-gray-700">
            <div className="relative flex-1 min-w-0">
              <Search className="w-3.5 h-3.5 text-gray-400 absolute left-2.5 top-1/2 -translate-y-1/2" />
              <Input
                value={keyword}
                onChange={(e) => setKeyword(e.target.value)}
                placeholder="搜索账号"
                className="w-full pl-8 pr-2 text-xs border-gray-200 dark:border-gray-700 dark:bg-gray-900 dark:text-gray-200 placeholder-gray-400 outline-none focus:border-blue-300 dark:focus:border-blue-600"
              />
            </div>
            <button
              onClick={onRefresh}
              className="p-1.5 hover:bg-gray-100 dark:hover:bg-gray-700 rounded"
              title="刷新账号"
            >
              <RefreshCw className={cn('w-4 h-4 text-gray-500', loadingAccounts && 'animate-spin')} />
            </button>
          </div>

          <div ref={listRef} className="overflow-y-auto p-1.5 space-y-0.5" style={{ maxHeight: PANEL_MAX_HEIGHT - PANEL_HEADER_HEIGHT }}>
            {loadingAccounts && accounts.length === 0 ? (
              <div className="flex justify-center py-8">
                <Loader2 className="w-5 h-5 animate-spin text-blue-500" />
              </div>
            ) : filtered.length === 0 ? (
              <p className="text-center text-sm text-gray-400 py-8">
                {accounts.length === 0 ? '暂无可用账号' : '未找到匹配账号'}
              </p>
            ) : (
              <>
                {filtered.map((acc) => {
                  const selected = acc.account_id === activeAccountId
                  return (
                    <div
                      key={acc.account_id}
                      onClick={() => {
                        onSelect(acc)
                        // 已连接:选中后立即收起;未连接:保持面板打开,行内转圈展示连接进度,成功后变绿可继续连其它账号
                        if (acc.connected) setIsOpen(false)
                      }}
                      className={cn(
                        'group flex items-center gap-2 px-2 py-1.5 rounded-lg text-xs cursor-pointer transition-colors',
                        selected ? 'bg-blue-50 dark:bg-blue-900/30' : 'hover:bg-gray-100 dark:hover:bg-gray-700/50',
                      )}
                      title={`${railLabel(acc)}(${statusMeta(acc).text},点击切换${acc.connected ? '' : ',未连接将自动连接'})`}
                    >
                      <AccountAvatar acc={acc} size={22} label={railLabel(acc)} />
                      <span
                        className={cn(
                          'flex-1 min-w-0 truncate font-medium',
                          selected ? 'text-blue-600 dark:text-blue-300' : 'text-gray-600 dark:text-gray-300',
                        )}
                      >
                        {railLabel(acc)}
                      </span>
                      {connectingIds.includes(acc.account_id) ? (
                        <Loader2 className="w-3.5 h-3.5 flex-shrink-0 animate-spin text-gray-400" />
                      ) : (
                        <span className={cn('w-1.5 h-1.5 rounded-full flex-shrink-0', statusMeta(acc).dot)} />
                      )}
                      {acc.connected && (
                        <button
                          onClick={(e) => { e.stopPropagation(); onDisconnect(acc.account_id) }}
                          className="flex-shrink-0 p-1 rounded text-red-400 hover:text-red-600 hover:bg-red-50 dark:hover:bg-red-900/30 opacity-0 group-hover:opacity-100 transition-opacity"
                          title="断开"
                        >
                          <LogOut className="w-3.5 h-3.5" />
                        </button>
                      )}
                    </div>
                  )
                })}
                {accountHasMore && (
                  <div ref={sentinelRef} className="flex items-center justify-center py-2">
                    {loadingAccounts && <Loader2 className="w-4 h-4 animate-spin text-gray-400" />}
                  </div>
                )}
              </>
            )}
          </div>
        </div>,
        document.body,
      )}
    </>
  )
}
