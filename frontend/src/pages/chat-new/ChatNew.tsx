/**
 * 在线聊天 主页面
 *
 * 三栏布局：左侧账号列表 | 中间即时通讯面板（会话列表 + 聊天区） | 右侧工作台
 * 支持多账号切换，基于WebSocket API获取数据
 */
import { useEffect, useState, useRef, useCallback } from 'react'
import { Tag } from '@/components/common/display/Tag'
import type { ReactNode } from 'react'
import { Loader2, MessageCircle, RefreshCw, User, X, Send, AlertCircle, Ban, ImagePlus, ImageOff, MapPin, Package, Check, CheckCheck, PanelRightClose, PanelRightOpen, ArrowUpCircle, FileDown } from 'lucide-react'
import { useUIStore } from '@/store/uiStore'
import {
  getChatAccounts,
  getConnectedChatAccountIds,
  connectAccount,
  disconnectAccount,
  getConversations,
  getMessages,
  getItemStats,
  checkItemRelistable,
  getBuyerInfo,
  sendTextMessage,
  sendImageMessage,
  queryUserInfos,
  getAccountProfile,
  getCustomerOrders,
  getConversationOrderStatuses,
  cleanAllUnread,
  getQuickPhrases,
  createQuickPhrase,
  updateQuickPhrase,
  deleteQuickPhrase,
  recallMessage,
  getOfficialBlacklistStatus,
  changeOfficialBlacklist,
  AccountNotConnectedError,
  ImFlowControlError,
  type ChatAccount,
  type Conversation,
  type BuyerInfo,
  type ChatMessage,
  type CustomerOrder,
  type ItemStats,
  type QuickPhrase,
} from '@/api/chat/chatNew'
import { cancelOrder, fetchXianyuOrders, getOrderDetail, manualDelivery, noLogisticsDelivery, remindConfirm, adjustOrderPrice, getRefundRecord, agreeRefund, type OrderDetail, type RefundRecord } from '@/api/orders/orders'
import { relistItemNow } from '@/api/items/items'
import { getApiErrorMessage } from '@/utils/apiError'
import { usePermission } from '@/hooks/usePermission'
import { useChatNewWs } from './useChatNewWs'
import { appendMsg, mergeConversations, mergeMessages, mergeSortBounds, sortConversations,
  toTimestampMs } from './chat_history_merge'
import { ChatHistoryRecovery, conversationHeadSettled, MAX_AUTO_CONVERSATION_PAGES,
  recoverConversations, recoverMessages,
  type ConversationCache, type MessageCache } from './chat_history_recovery'
import { ConfirmModal } from '@/components/common/feedback/ConfirmModal'
import { ImagePreviewModal } from '@/components/common/feedback/ImagePreviewModal'
import { CustomerOrdersPanel } from './CustomerOrdersPanel'
import { AdjustPriceModal } from './AdjustPriceModal'
import { AlipayVerifyModal } from './AlipayVerifyModal'
import { BuyerInfoPanel } from './BuyerInfoPanel'
import { CouponCodeSendModal } from './CouponCodeSendModal'
import { ExportChatModal } from './ExportChatModal'
import { QuickPhrasesPanel } from './QuickPhrasesPanel'
import { getOrderStatusMeta, SHIPPABLE_STATUSES } from './orderStatus'
import { OrderDetailModal } from './OrderDetailModal'
import { AccountSwitcher, AccountListItem } from './AccountSwitcher'

/**
 * 阿里 CDN 图片取缩略图：在原图地址后追加 `_160x160.jpg` 后缀。
 * 原图动辄 1300px，直接缩到 50px 展示会发虚；按 3 倍尺寸取图更清晰，也更省流量。
 */
function withThumbnail(url: string, size = 160): string {
  if (!url || !/alicdn\.com/i.test(url)) return url
  if (/_\d+x\d+(?:q\d+)?\.(?:jpg|jpeg|png|webp)$/i.test(url)) return url
  const [base, query] = url.split('?')
  if (!/\.(?:jpg|jpeg|png|webp)$/i.test(base)) return url
  return `${base}_${size}x${size}.jpg${query ? `?${query}` : ''}`
}

/** 聊天图片：加载中显示占位骨架与转圈，加载失败显示提示，加载完成后再展示真实图片 */
function ChatImage({ url, onPreview }: { url: string; onPreview: (url: string) => void }) {
  const [state, setState] = useState<'loading' | 'loaded' | 'error'>('loading')
  return (
    <div className="relative">
      {state === 'loading' && (
        <div className="flex h-40 w-40 items-center justify-center rounded bg-gray-100 dark:bg-gray-600">
          <Loader2 className="w-5 h-5 animate-spin text-gray-400" />
        </div>
      )}
      {state === 'error' ? (
        <div className="flex h-32 w-40 flex-col items-center justify-center gap-1 rounded bg-gray-100 text-xs text-gray-400 dark:bg-gray-600">
          <ImageOff className="w-5 h-5" />
          图片加载失败
        </div>
      ) : (
        <img
          src={url}
          className={`${state === 'loaded' ? '' : 'hidden'} max-h-48 max-w-full cursor-pointer rounded object-contain transition-opacity hover:opacity-80`}
          alt="图片消息"
          onLoad={() => setState('loaded')}
          onError={() => setState('error')}
          onClick={() => onPreview(url)}
        />
      )}
    </div>
  )
}

/** 聊天头部商品信息卡：首图 + 商品名称 + 曝光/浏览/想要 + 价格，点击跳转闲鱼商品详情；右侧可挂操作按钮（如重新上架） */
function ChatItemBanner({
  itemId,
  title,
  image,
  price,
  stats,
  statsLoading,
  action,
}: {
  itemId?: string
  title: string
  image?: string
  price?: string
  stats?: ItemStats | null
  statsLoading?: boolean
  /** 卡片右侧的操作区（不传时布局与原来完全一致） */
  action?: ReactNode
}) {
  // 平台价格可能带货币符号，统一去掉后再展示
  const displayPrice = (price || '').replace(/^[¥￥]\s*/, '').trim()
  const href = itemId
    ? `https://www.goofish.com/item?id=${encodeURIComponent(itemId)}`
    : ''
  // 按曝光/浏览/想要的顺序拼接统计文案（竖线分隔），取不到的字段跳过
  const statsParts = stats
    ? [
        stats.exposure !== undefined ? `曝光: ${stats.exposure}` : '',
        stats.views !== undefined ? `浏览: ${stats.views}` : '',
        stats.wants !== undefined ? `想要: ${stats.wants}` : '',
      ].filter(Boolean)
    : []
  const body = (
    <>
      <div className="w-[50px] h-[50px] rounded-md overflow-hidden flex-shrink-0 bg-gray-100 dark:bg-gray-700 flex items-center justify-center">
        {image ? (
          <img src={withThumbnail(image)} alt="" className="w-full h-full object-cover" />
        ) : (
          <Package className="w-5 h-5 text-gray-400" />
        )}
      </div>
      <div className="min-w-0 flex-1">
        <p className="text-xs font-medium leading-[18px] text-[#1F1F1F] dark:text-gray-100 truncate">{title}</p>
        {statsParts.length > 0 ? (
          // 统计行：12px/#999/行高18px，与闲鱼 PC 原生 itemData 样式一致
          <p className="mt-0.5 text-xs leading-[18px] text-[#999999] dark:text-gray-400 flex items-center truncate">
            {statsParts.map((part, i) => (
              <span key={part} className="flex items-center flex-shrink-0">
                {i > 0 && <span className="mx-1.5 h-3 w-px flex-shrink-0 bg-[#999999]/40 dark:bg-gray-600" />}
                {part}
              </span>
            ))}
          </p>
        ) : statsLoading ? (
          // 加载占位：宽度约等于一行统计文案，避免加载完成后内容突然跳出
          <p className="mt-0.5 flex items-center">
            <span className="h-3 w-44 rounded bg-gray-200 animate-pulse dark:bg-gray-700" />
          </p>
        ) : null}
        {displayPrice && (
          <p className="mt-0.5 text-[17px] font-semibold leading-tight text-red-500">¥{displayPrice}</p>
        )}
      </div>
    </>
  )
  return (
    <div className="px-4 py-2.5 border-b border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 flex-shrink-0 flex items-end gap-2">
      {href ? (
        <a
          href={href}
          target="_blank"
          rel="noopener noreferrer"
          title="在闲鱼查看商品详情"
          className="flex min-w-0 flex-1 items-center gap-3 no-underline"
        >
          {body}
        </a>
      ) : (
        <div className="flex min-w-0 flex-1 items-center gap-3">{body}</div>
      )}
      {action}
    </div>
  )
}

/** 视为「已成交」的订单状态：会话里出现后核对商品是否已被平台下架（待付款不算） */
const SOLD_ORDER_STATUSES = ['pending_ship', 'pending', 'paid', 'shipped', 'completed']

/** 会话列表中的订单状态徽标（无订单时不渲染） */
function ConvOrderStatusBadge({ status }: { status?: string }) {
  if (!status) return null
  const meta = getOrderStatusMeta(status)
  return (
    <span className={`flex-shrink-0 text-[10px] leading-4 px-1.5 rounded ${meta.className}`}>
      {meta.label}
    </span>
  )
}

/** 检查昵称是否为纯数字（如用户ID），纯数字视为无效昵称 */
const isPureDigits = (name: string) => /^\d+$/.test(name)

// 系统通知文本（如「我已付款，请添加自提信息」）会被平台当作昵称返回，展示前需要过滤
const SYSTEM_NICK_KEYWORDS = [
  '我已付款', '我已拍下', '买家已拍下', '买家已付款', '我已交货', '已交货',
  '请添加', '请验收', '请确认', '确认收货', '交易成功', '等待买家', '等待卖家',
  '待付款', '待发货', '已发货', '自提信息', '评价',
]

/** 昵称是否可用：非空、非纯数字、非系统通知文本 */
const isValidNick = (name?: string) => {
  const value = (name || '').trim()
  if (!value || isPureDigits(value)) return false
  return !SYSTEM_NICK_KEYWORDS.some((keyword) => value.includes(keyword))
}

const canRecallMessage = (message: ChatMessage) =>
  message.isSelf &&
  !!message.messageId &&
  message.type !== 'system' &&
  message.type !== 'recall' &&
  Date.now() - toTimestampMs(message.time) >= 0 &&
  Date.now() - toTimestampMs(message.time) <= 120_000

/**
 * 已读回执本地缓存
 *
 * 平台的历史消息接口无法告知「买家是否已读」，已读状态只能来自实时回执，
 * 因此把收到的回执按账号+会话缓存在 localStorage，刷新/切换会话后仍保留。
 */
const readReceiptKey = (accountId: string, cid: string) => `chat_read_receipts:${accountId}:${cid}`

const loadReadReceipts = (accountId: string, cid: string): Set<string> => {
  try {
    const raw = localStorage.getItem(readReceiptKey(accountId, cid))
    const ids = raw ? JSON.parse(raw) : []
    return new Set<string>(Array.isArray(ids) ? ids : [])
  } catch {
    return new Set<string>()
  }
}

const saveReadReceipts = (accountId: string, cid: string, messageIds: string[]) => {
  try {
    const ids = loadReadReceipts(accountId, cid)
    messageIds.forEach((id) => ids.add(id))
    localStorage.setItem(readReceiptKey(accountId, cid), JSON.stringify(Array.from(ids).slice(-1000)))
  } catch {
    // localStorage 不可用时忽略，仅影响刷新后的状态保留
  }
}

const applyReadReceipts = (msgs: ChatMessage[], ids: Set<string>): ChatMessage[] =>
  ids.size === 0 ? msgs : msgs.map((m) => (ids.has(m.messageId) ? { ...m, read: true } : m))

export function ChatNew() {
  const addToast = useUIStore((s) => s.addToast)

  // 账号相关（分页加载）
  const [accounts, setAccounts] = useState<ChatAccount[]>([])
  const [activeAccountId, setActiveAccountId] = useState('')
  const [loadingAccounts, setLoadingAccounts] = useState(false)
  // 连接中的账号集合：支持同时连多个账号，各自的加载动画互不抢占
  const [connectingIds, setConnectingIds] = useState<string[]>([])
  const connectingIdsRef = useRef(new Set<string>())
  const [accountPage, setAccountPage] = useState(1)
  const [accountHasMore, setAccountHasMore] = useState(false)
  const accountListRef = useRef<HTMLDivElement>(null)
  const accountSentinelRef = useRef<HTMLDivElement>(null)

  // 会话相关
  const [conversations, setConversations] = useState<Conversation[]>([])
  const [loadingConvs, setLoadingConvs] = useState(false)
  const [clearingUnread, setClearingUnread] = useState(false)
  const [activeCid, setActiveCid] = useState('')
  const [convHasMore, setConvHasMore] = useState(false)
  const [convCursor, setConvCursor] = useState<number | null>(null)
  const convListRef = useRef<HTMLDivElement>(null)
  const convSentinelRef = useRef<HTMLDivElement>(null)

  // 消息相关
  const [messages, setMessages] = useState<ChatMessage[]>([])
  const [loadingMsgs, setLoadingMsgs] = useState(false)
  const [msgHasMore, setMsgHasMore] = useState(false)
  const [msgCursor, setMsgCursor] = useState<number | null>(null)
  // 消息加载失败提示（如账号未连接）：仅在消息区行内提示，且失败期间不重复触发加载
  const [msgLoadError, setMsgLoadError] = useState('')
  const msgErrorToastRef = useRef<Record<string, number>>({})
  const msgContainerRef = useRef<HTMLDivElement>(null)

  // 图片预览：携带整个会话的图片列表与点击位置，支持多图左右切换
  const [previewState, setPreviewState] = useState<{ images: string[]; index: number } | null>(null)
  /** 点击某张聊天图片：收集当前会话全部图片，定位到所点那张 */
  const openChatPreview = useCallback((url: string) => {
    const images = messages.flatMap((m) => (m.type === 'image' ? m.images : []))
    const idx = images.indexOf(url)
    setPreviewState({ images: idx >= 0 ? images : [url], index: Math.max(idx, 0) })
  }, [messages])

  // 用户信息缓存（otherUserId -> {avatar, nick}）
  const userInfoCacheRef = useRef<Record<string, { avatar: string; nick: string }>>({})

  // 发送消息
  const [inputText, setInputText] = useState('')
  const [sending, setSending] = useState(false)
  // 发送图片：隐藏的文件选择框引用
  const imageInputRef = useRef<HTMLInputElement>(null)
  // 聊天输入框引用：快捷短语填入后聚焦并把光标放到末尾
  const messageInputRef = useRef<HTMLTextAreaElement>(null)
  const [pendingImage, setPendingImage] = useState<{ file: File; previewUrl: string } | null>(null)
  const pendingImageRef = useRef<{ file: File; previewUrl: string } | null>(null)

  // 当前客户订单与快捷短语
  const [customerOrders, setCustomerOrders] = useState<CustomerOrder[]>([])
  const [couponSendOrder, setCouponSendOrder] = useState<CustomerOrder | null>(null)
  // 会话列表：每个会话最近一单的订单状态（cid -> status）
  const [convOrderStatus, setConvOrderStatus] = useState<Record<string, string>>({})
  // 订单操作/定时刷新后触发会话订单状态重新拉取
  const [orderStatusRefreshToken, setOrderStatusRefreshToken] = useState(0)
  const [loadingOrders, setLoadingOrders] = useState(false)
  const [deliveringOrderNo, setDeliveringOrderNo] = useState('')
  const [confirmingOrderNo, setConfirmingOrderNo] = useState('')
  const [cancellingOrderNo, setCancellingOrderNo] = useState('')
  const [orderDetail, setOrderDetail] = useState<OrderDetail | null>(null)
  const [loadingOrderDetail, setLoadingOrderDetail] = useState(false)
  const [blacklisting, setBlacklisting] = useState(false)
  const [isOfficiallyBlocked, setIsOfficiallyBlocked] = useState(false)
  // 购买前聊天记录导出弹窗
  const [exportModalOpen, setExportModalOpen] = useState(false)
  const [recallingMessageId, setRecallingMessageId] = useState('')
  const [confirmDialog, setConfirmDialog] = useState<{
    title: string
    message: string
    confirmText: string
    type: 'warning' | 'danger' | 'info'
  } | null>(null)
  const confirmResolverRef = useRef<((confirmed: boolean) => void) | null>(null)
  const [quickPhrases, setQuickPhrases] = useState<QuickPhrase[]>([])
  const [editingPhraseId, setEditingPhraseId] = useState<number | null>(null)
  const [phraseTitle, setPhraseTitle] = useState('')
  const [phraseContent, setPhraseContent] = useState('')
  const [savingPhrase, setSavingPhrase] = useState(false)

  // 页面需要实时订阅的账号列表（手动连接成功后加入，刷新后自动恢复已连接账号）
  const [wsAccountIds, setWsAccountIds] = useState<string[]>([])

  // 手机端 Tab 切换（桌面端 md+ 仍为四栏并排，本 state 不影响桌面布局）
  type MobileTab = 'accounts' | 'convs' | 'chat' | 'tools'
  const [mobileTab, setMobileTab] = useState<MobileTab>('accounts')

  // 桌面端右侧工作区（客户订单 + 快捷短语）折叠状态，刷新后保持
  const [toolsCollapsed, setToolsCollapsed] = useState(() => {
    try {
      return localStorage.getItem('xy_chat_tools_collapsed') === '1'
    } catch {
      return false
    }
  })
  useEffect(() => {
    try {
      localStorage.setItem('xy_chat_tools_collapsed', toolsCollapsed ? '1' : '0')
    } catch {
      // localStorage 不可用时忽略，仅影响刷新后的折叠状态保留
    }
  }, [toolsCollapsed])

  const requestConfirm = useCallback((options: {
    title?: string
    message: string
    confirmText?: string
    type?: 'warning' | 'danger' | 'info'
  }) => new Promise<boolean>((resolve) => {
    confirmResolverRef.current?.(false)
    confirmResolverRef.current = resolve
    setConfirmDialog({
      title: options.title || '确认操作',
      message: options.message,
      confirmText: options.confirmText || '确定',
      type: options.type || 'warning',
    })
  }), [])

  const closeConfirm = (confirmed: boolean) => {
    confirmResolverRef.current?.(confirmed)
    confirmResolverRef.current = null
    setConfirmDialog(null)
  }

  // 用 ref 保存当前选中的账号和会话，供 WebSocket 回调使用（避免闭包问题）
  const activeAccountIdRef = useRef(activeAccountId)
  useEffect(() => { activeAccountIdRef.current = activeAccountId }, [activeAccountId])
  const activeCidRef = useRef(activeCid)
  useEffect(() => { activeCidRef.current = activeCid }, [activeCid])
  const reloadOrdersRef = useRef<() => void>(() => {})
  const convCursorRef = useRef<number | null>(null)
  useEffect(() => { convCursorRef.current = convCursor }, [convCursor])
  const msgCursorRef = useRef<number | null>(null)
  useEffect(() => { msgCursorRef.current = msgCursor }, [msgCursor])
  const messagesRef = useRef<ChatMessage[]>([])
  useEffect(() => { messagesRef.current = messages }, [messages])
  const conversationsRef = useRef<Conversation[]>([])
  useEffect(() => { conversationsRef.current = conversations }, [conversations])
  const historyPageRef = useRef({ convHasMore, msgHasMore })
  useEffect(() => { historyPageRef.current = { convHasMore, msgHasMore } }, [convHasMore, msgHasMore])
  const convRequestIdRef = useRef<Record<string, number>>({})
  const msgRequestIdRef = useRef(0)

  /** 同步更新账号 ref，避免账号切换后旧请求把数据写入新账号窗口 */
  const selectAccount = useCallback((accountId: string) => {
    activeAccountIdRef.current = accountId
    setActiveAccountId(accountId)
  }, [])

  /** 同步更新会话 ref，避免会话切换后旧请求把消息写入新会话窗口 */
  const selectCid = useCallback((cid: string) => {
    activeCidRef.current = cid
    setActiveCid(cid)
  }, [])

  // ==================== 按账号缓存：切换账号时保留数据 ====================
  /** 每个账号的会话列表缓存 */
  const convsCacheRef = useRef<Record<string, ConversationCache>>({})
  /** 每个账号每个会话的消息缓存 */
  const msgsCacheRef = useRef<Record<string, Record<string, MessageCache>>>({})
  const recoveryRef = useRef(new ChatHistoryRecovery())
  /** 记住每个账号上次选中的会话 */
  const activeConvPerAccountRef = useRef<Record<string, string>>({})

  /** 冻结断线前范围；重复断线和后续实时推送不能提前推进补偿边界。 */
  const prepareAccountRecovery = useCallback((accountId: string, disconnected = false) => {
    let conversationCache = convsCacheRef.current[accountId]
    const messageCaches = { ...msgsCacheRef.current[accountId] }
    if (accountId === activeAccountIdRef.current) {
      conversationCache = { convs: conversationsRef.current,
        hasMore: historyPageRef.current.convHasMore, cursor: convCursorRef.current }
      if (activeCidRef.current) {
        messageCaches[activeCidRef.current] = { msgs: messagesRef.current,
          hasMore: historyPageRef.current.msgHasMore, cursor: msgCursorRef.current }
      }
    }
    recoveryRef.current.prepare(accountId, conversationCache, messageCaches, disconnected)
  }, [])

  /**
   * 同步当前会话列表到缓存
   * 注意：切换账号时 activeAccountId 已变但 conversations 还是旧账号的，
   * 必须跳过这次同步，否则会把旧数据写到新账号的缓存中
   */
  const convSyncAccountRef = useRef('')
  useEffect(() => {
    if (activeAccountId !== convSyncAccountRef.current) {
      convSyncAccountRef.current = activeAccountId
      return // activeAccountId 刚切换，conversations 还是旧的，跳过
    }
    if (activeAccountId && conversations.length > 0) {
      convsCacheRef.current[activeAccountId] = { convs: conversations, hasMore: convHasMore, cursor: convCursor }
    }
  }, [conversations, convHasMore, convCursor, activeAccountId])
  /** 同步当前消息列表到缓存（同理，切换账号或会话时跳过） */
  const msgSyncKeyRef = useRef('')
  useEffect(() => {
    const key = `${activeAccountId}:${activeCid}`
    if (key !== msgSyncKeyRef.current) {
      msgSyncKeyRef.current = key
      return
    }
    if (activeAccountId && activeCid && messages.length > 0) {
      if (!msgsCacheRef.current[activeAccountId]) msgsCacheRef.current[activeAccountId] = {}
      msgsCacheRef.current[activeAccountId][activeCid] = { msgs: messages, hasMore: msgHasMore, cursor: msgCursor }
    }
  }, [messages, msgHasMore, msgCursor, activeAccountId, activeCid])
  /** 记住每个账号的当前会话（同理跳过） */
  const cidSyncAccountRef = useRef('')
  useEffect(() => {
    if (activeAccountId !== cidSyncAccountRef.current) {
      cidSyncAccountRef.current = activeAccountId
      return
    }
    if (activeAccountId) activeConvPerAccountRef.current[activeAccountId] = activeCid
  }, [activeCid, activeAccountId])

  // ==================== 会话元数据补拉 ====================
  /**
   * WebSocket 推送只带消息内容，不带商品信息。
   * 新会话或缓存中缺少商品名时，按会话 ID 从会话列表补拉一次元数据，避免进入会话后看不到咨询的商品。
   */
  const convMetaFetchRef = useRef<Record<string, number>>({})
  const refreshConversationMeta = useCallback(async (accountId: string, cid: string) => {
    if (!accountId || !cid) return
    const key = `${accountId}:${cid}`
    const now = Date.now()
    if (now - (convMetaFetchRef.current[key] ?? 0) < 5000) return
    convMetaFetchRef.current[key] = now
    try {
      const page = await getConversations(accountId)
      const meta = page.conversations.find((c) => c.cid === cid)
      if (!meta) {
        // 平台尚未把该会话排进列表（消息刚到），允许稍后重试
        delete convMetaFetchRef.current[key]
        return
      }
      if (!meta.itemTitle && !meta.itemId) return
      const patch = (list: Conversation[]) => list.map((c) => (c.cid === cid
        ? {
            ...c,
            itemTitle: c.itemTitle || meta.itemTitle,
            itemId: c.itemId || meta.itemId,
            itemImage: c.itemImage || meta.itemImage,
            itemPrice: c.itemPrice || meta.itemPrice,
            role: meta.role || c.role,
          }
        : c))
      const cache = convsCacheRef.current[accountId]
      if (cache) cache.convs = patch(cache.convs)
      if (accountId === activeAccountIdRef.current) {
        const next = patch(conversationsRef.current)
        conversationsRef.current = next
        setConversations(next)
      }
    } catch {
      delete convMetaFetchRef.current[key]
    }
  }, [])

  // ==================== WebSocket 实时推送（多账号） ====================
  /** 更新会话列表的通用逻辑（可作用于 state 数组或缓存数组） */
  const updateConvList = (convs: Conversation[], cid: string, summary: string, msg: ChatMessage, isViewing: boolean): Conversation[] => {
    // 未读数语义 = 「对方发来的、我还没看过的消息数」。
    // 自己发出的消息（AI 自动回复 / 卖家在手机 App 回复）后端也会回推（isSelf=true，
    // 用于前端追加消息和回填占位消息 ID），但不能计入未读；
    // 平台系统通知（type=system）与撤回提示（type=recall）不是买家消息，不计入未读。
    const shouldCountUnread = !msg.isSelf && msg.type !== 'system' && msg.type !== 'recall'
    // 推送没带时间时按到达时间处理
    const time = msg.time || Date.now()
    const current = convs.find((c) => c.cid === cid)
    // 断线补推、乱序到达的旧消息不改变会话的最后一条消息，也不能把会话顶到最前
    if (current && toTimestampMs(time) < toTimestampMs(current.lastMessageTime)) return convs
    if (current) {
      const updated = convs.map((c) => {
        if (c.cid !== cid) return c
        // 正在浏览该会话时任何消息都视为已读；否则只有对方消息才累加未读
        return { ...c, lastMessageSummary: summary, lastMessageTime: time, unreadCount: isViewing ? 0 : shouldCountUnread ? c.unreadCount + 1 : c.unreadCount }
      })
      // 位置由最后一条消息的时间决定，而不是一律置顶
      return sortConversations(updated)
    }
    // 新会话
    const newConv: Conversation = {
      cid, rawCid: cid,
      otherUserId: msg.isSelf ? '' : msg.senderId,
      otherUserName: msg.isSelf ? '' : (isValidNick(msg.senderName) ? msg.senderName : ''),
      otherUserAvatar: '', itemTitle: '',
      lastMessageSummary: summary, lastMessageTime: time,
      unreadCount: isViewing || !shouldCountUnread ? 0 : 1,
    }
    return sortConversations([newConv, ...convs])
  }

  const handleWsNewMessage = useCallback((accountId: string, cid: string, msg: ChatMessage) => {
    const summary =
      msg.type === 'image'
        ? '[图片]'
        : msg.type === 'location'
        ? `[位置] ${msg.text || ''}`.trim()
        : (msg.text || '').slice(0, 50)
    const isActiveAccount = accountId === activeAccountIdRef.current
    const isViewingConv = isActiveAccount && cid === activeCidRef.current
    // 实时推送建立的新会话没有商品信息，延迟补拉一次会话元数据
    const convExists = (convsCacheRef.current[accountId]?.convs ?? conversationsRef.current)
      .some((c) => c.cid === cid)
    if (isActiveAccount && !convExists) {
      window.setTimeout(() => { void refreshConversationMeta(accountId, cid) }, 1500)
    }
    const conversationCache = convsCacheRef.current[accountId]
    if (conversationCache) {
      conversationCache.convs = updateConvList(conversationCache.convs, cid, summary, msg, isViewingConv)
    }
    let messageCache = msgsCacheRef.current[accountId]?.[cid]
    if (!messageCache && isViewingConv) {
      msgsCacheRef.current[accountId] ??= {}
      messageCache = { msgs: messagesRef.current,
        hasMore: historyPageRef.current.msgHasMore, cursor: msgCursorRef.current }
      msgsCacheRef.current[accountId][cid] = messageCache
    }
    // 当前账号的非当前会话也更新缓存；补偿边界保存在独立对象中。
    if (messageCache) messageCache.msgs = appendMsg(messageCache.msgs, msg)
    if (isActiveAccount) {
      const nextConversations = conversationCache?.convs ??
        updateConvList(conversationsRef.current, cid, summary, msg, isViewingConv)
      conversationsRef.current = nextConversations
      setConversations(nextConversations)
      if (isViewingConv && messageCache) {
        messagesRef.current = messageCache.msgs
        setMessages(messageCache.msgs)
        window.setTimeout(() => reloadOrdersRef.current(), 900)
      }
    }
  }, [refreshConversationMeta])

  // WebSocket 断连时刷新账号状态，保留订阅以等待 IM 临时离线后恢复
  // （节流：最多每 5 秒刷一次，避免网络抖动时请求风暴）
  const lastDisconnectRefreshRef = useRef(0)
  /** 每个账号最近一次会话加载因「账号未连接」失败的时间：观察器触发前做冷却，防止死循环刷屏 */
  const convLoadFailAtRef = useRef<Record<string, number>>({})
  const handleWsDisconnect = useCallback((accountId: string) => {
    prepareAccountRecovery(accountId, true)
    const now = Date.now()
    if (now - lastDisconnectRefreshRef.current < 5000) return
    lastDisconnectRefreshRef.current = now
    getChatAccounts(1)
      .then((res) => {
        setAccounts(res.data)
        setAccountPage(1)
        setAccountHasMore(res.hasMore)
      })
      .catch((error: Error) => addToast({ message: error.message, type: 'error' }))
  }, [addToast, prepareAccountRecovery])

  /**
   * 后端确认账号 IM 未连接（业务码 40091）时同步前端状态：绿点变灰、
   * 观察器停止自动重试。仅本地标记，不弹额外 toast（请求失败已有提示），
   * 用户点击账号或会话时仍会按「未连接自动连接」逻辑重连。
   */
  const markAccountOffline = useCallback((accountId: string) => {
    setAccounts((prev) => {
      const target = prev.find((account) => account.account_id === accountId)
      // 已是离线状态则不产生新的 state，避免触发无关重渲染
      if (!target || !target.connected) return prev
      return prev.map((account) => (
        account.account_id === accountId ? { ...account, connected: false } : account
      ))
    })
    // 会话缓存还标着 hasMore，观察器会在加载结束后重建；记录失败时间做冷却
    convLoadFailAtRef.current[accountId] = Date.now()
  }, [])

  // WebSocket 首次连接或重连成功后，补偿会话缓存，并刷新当前窗口
  const reloadCurrentChatRef = useRef<(accountId: string) => void>(() => {})
  const handleWsConnected = useCallback((accountId: string, isReconnect: boolean) => {
    setAccounts((prev) => prev.map((account) => (
      account.account_id === accountId ? { ...account, connected: true } : account
    )))
    // 重新连上后清除消息加载错误，恢复滚动加载
    if (accountId === activeAccountIdRef.current) setMsgLoadError('')
    // 首次建连只补当前窗口，避免页面刷新时对全部在线账号并发拉取；
    // 断线重连仍需补偿所有账号，确保断线期间的新会话不会丢失。
    if (isReconnect || accountId === activeAccountIdRef.current) {
      prepareAccountRecovery(accountId)
      void reloadCurrentChatRef.current(accountId)
    }
  }, [prepareAccountRecovery])

  // 买家已读回执：把自己发送的消息标记为已读，并同步到会话缓存
  const handleWsMessageRead = useCallback((accountId: string, cid: string, messageIds: string[], read: boolean) => {
    const idSet = new Set(messageIds)
    saveReadReceipts(accountId, cid, messageIds)
    const cache = msgsCacheRef.current[accountId]?.[cid]
    if (cache) {
      cache.msgs = cache.msgs.map((m) => (idSet.has(m.messageId) ? { ...m, read } : m))
    }
    if (accountId === activeAccountIdRef.current && cid === activeCidRef.current) {
      setMessages((prev) => prev.map((m) => (idSet.has(m.messageId) ? { ...m, read } : m)))
    }
  }, [])

  // 为当前页面需要实时接收消息的账号建立独立 WebSocket
  useChatNewWs({
    accountIds: wsAccountIds,
    onNewMessage: handleWsNewMessage,
    onMessageRead: handleWsMessageRead,
    onConnected: handleWsConnected,
    onDisconnect: handleWsDisconnect,
  })

  // ==================== 加载账号列表（分页） ====================
  const loadAccounts = useCallback(async (page = 1) => {
    setLoadingAccounts(true)
    try {
      const res = await getChatAccounts(page)
      if (page === 1) {
        setAccounts(res.data)
      } else {
        setAccounts((prev) => [...prev, ...res.data])
      }
      setAccountPage(page)
      setAccountHasMore(res.data.length > 0 && res.hasMore)
    } catch (e: any) {
      addToast({ message: e.message || '获取账号列表失败', type: 'error' })
    } finally {
      setLoadingAccounts(false)
    }
  }, [addToast])

  /** 加载更多账号 */
  const loadMoreAccounts = useCallback(() => {
    if (!loadingAccounts && accountHasMore) {
      loadAccounts(accountPage + 1)
    }
  }, [loadingAccounts, accountHasMore, accountPage, loadAccounts])

  // 账号列表滚动到底部自动加载（底部哨兵进入可视区域即触发）
  useEffect(() => {
    const root = accountListRef.current
    const sentinel = accountSentinelRef.current
    if (!root || !sentinel || !accountHasMore || loadingAccounts) return
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) loadMoreAccounts()
      },
      { root, rootMargin: '0px 0px 80px 0px' },
    )
    observer.observe(sentinel)
    return () => observer.disconnect()
  }, [accountHasMore, loadingAccounts, loadMoreAccounts, accounts.length])

  useEffect(() => {
    loadAccounts()
  }, []) // eslint-disable-line react-hooks/exhaustive-deps

  // 页面刷新后，自动恢复所有已连接账号的实时消息订阅
  useEffect(() => {
    let cancelled = false
    getConnectedChatAccountIds()
      .then((accountIds) => {
        if (cancelled || accountIds.length === 0) return
        setWsAccountIds((prev) => {
          const next = [...prev]
          for (const accountId of accountIds) {
            if (!next.includes(accountId)) next.push(accountId)
          }
          return next.length === prev.length ? prev : next
        })
      })
      .catch((e: any) => {
        if (!cancelled) {
          addToast({ message: e.message || '获取已连接账号失败', type: 'error' })
        }
      })
    return () => {
      cancelled = true
    }
  }, [addToast])

  // ==================== 连接/断开 ====================
  /** 连接中请求的共享 Promise：同一账号重复触发时复用进行中的请求，不同账号可并行连接 */
  const connectingTasksRef = useRef<Record<string, Promise<boolean>>>({})

  const handleConnect = async (accountId: string): Promise<boolean> => {
    const pending = connectingTasksRef.current[accountId]
    if (pending) return pending
    const task = (async () => {
      connectingIdsRef.current.add(accountId)
      setConnectingIds((prev) => [...prev, accountId])
      try {
        const res = await connectAccount(accountId)
        if (res.success) {
          addToast({ message: '连接成功', type: 'success' })
          await loadAccounts()
          selectAccount(accountId)
          setWsAccountIds((prev) => prev.includes(accountId) ? prev : [...prev, accountId])
          // 手机端：连接成功后自动切到"会话"Tab（桌面端不受影响）
          setMobileTab('convs')
          return true
        }
        addToast({ message: res.message || '连接失败', type: 'error' })
        return false
      } catch (e: any) {
        addToast({ message: e.message || '连接失败', type: 'error' })
        return false
      } finally {
        connectingIdsRef.current.delete(accountId)
        setConnectingIds((prev) => prev.filter((id) => id !== accountId))
        delete connectingTasksRef.current[accountId]
      }
    })()
    connectingTasksRef.current[accountId] = task
    return task
  }

  const handleDisconnect = async (accountId: string) => {
    prepareAccountRecovery(accountId, true)
    try {
      await disconnectAccount(accountId)
      addToast({ message: '已断开连接', type: 'success' })
      setWsAccountIds((prev) => prev.filter((id) => id !== accountId))
      if (activeAccountId === accountId) {
        selectAccount('')
        setConversations([])
        selectCid('')
        setMessages([])
        // 手机端：当前账号被断开后回到"账号"Tab
        setMobileTab('accounts')
      }
      await loadAccounts()
    } catch (e: any) {
      addToast({ message: e.message || '断开失败', type: 'error' })
    }
  }

  /** 点击账号卡片：已连接则选中，未连接则自动连接 */
  const handleSelectAccount = async (acc: ChatAccount) => {
    if (acc.connected) {
      selectAccount(acc.account_id)
      // 选中已连接账号时也建立 WebSocket（页面刷新后首次选中时触发）
      setWsAccountIds((prev) => prev.includes(acc.account_id) ? prev : [...prev, acc.account_id])
      // 手机端：选中已连接账号后切到"会话"Tab
      setMobileTab('convs')
    } else {
      await handleConnect(acc.account_id)
    }
  }

  // ==================== 加载会话列表 ====================
  /** 每个账号本次加载还允许自动追加的分页数：把按消息时间排序后的列表头部补稳定 */
  const settleBudgetRef = useRef<Record<string, number>>({})

  const loadConversations = useCallback(async (accountId: string, append = false, merge = false, auto = false) => {
    if (!accountId) return
    const requestId = (convRequestIdRef.current[accountId] ?? 0) + 1
    convRequestIdRef.current[accountId] = requestId
    const generation = recoveryRef.current.generation(accountId)
    const isCurrent = () => requestId === convRequestIdRef.current[accountId] &&
      generation === recoveryRef.current.generation(accountId)
    const isActive = () => accountId === activeAccountIdRef.current
    if (isActive()) setLoadingConvs(true)
    if (!append) settleBudgetRef.current[accountId] = MAX_AUTO_CONVERSATION_PAGES
    const existing = convsCacheRef.current[accountId] ?? { convs: [], hasMore: false, cursor: null }
    let boundary = recoveryRef.current.conversations.get(accountId)
    const compensating = merge || (append && !!boundary)
    if (compensating) boundary ??= recoveryRef.current.ensureConversations(accountId, existing)

    // 补偿会连续拉多页，排序边界取其中最小值
    let pageSortBound: number | null | undefined
    const fetchPage = async (cursor?: number) => {
      const page = await getConversations(accountId, cursor)
      pageSortBound = mergeSortBounds(pageSortBound, page.sortBound)
      return { items: page.conversations, hasMore: page.hasMore, nextCursor: page.nextCursor }
    }
    const request = compensating && boundary
      ? recoverConversations(fetchPage, boundary, isCurrent)
      : fetchPage(append ? existing.cursor ?? undefined : undefined).then((page) => ({
        items: page.items, hasMore: page.hasMore, cursor: page.nextCursor, complete: true,
      }))
    await request.then((result) => {
      if (!result || !isCurrent()) return
      // 加载成功后解除该账号的失败冷却，观察器恢复正常自动加载
      delete convLoadFailAtRef.current[accountId]
      const latest = result.items.map((conversation) => {
        const info = userInfoCacheRef.current[conversation.otherUserId]
        if (!info) return conversation
        return { ...conversation,
          otherUserAvatar: conversation.otherUserAvatar || info.avatar,
          otherUserName: isValidNick(conversation.otherUserName)
            ? conversation.otherUserName
            : (isValidNick(info.nick) ? info.nick : '') }
      })
      const cached = convsCacheRef.current[accountId]
      const keeping = append || compensating
      const next: ConversationCache = {
        convs: keeping ? mergeConversations(latest, cached?.convs ?? []) : sortConversations(latest),
        hasMore: latest.length > 0 && result.hasMore, cursor: result.cursor,
        sortBound: keeping ? mergeSortBounds(cached?.sortBound, pageSortBound) : pageSortBound,
      }
      convsCacheRef.current[accountId] = next
      if (result.complete) recoveryRef.current.conversations.delete(accountId)
      else if (boundary) boundary.nextCursor = result.cursor
      if (isActive()) {
        conversationsRef.current = next.convs
        convCursorRef.current = next.cursor
        setConversations(next.convs)
        setConvHasMore(next.hasMore)
        setConvCursor(next.cursor)
        // 被已读等操作顶上来的旧会话沉下去后，更新的会话可能还在后面的分页里：
        // 头部未稳定时自动追加一页，保证最上面的就是最新消息的会话
        if ((settleBudgetRef.current[accountId] ?? 0) > 0 && !conversationHeadSettled(next)) {
          settleBudgetRef.current[accountId] -= 1
          void loadConversations(accountId, true, false, true)
        }
      }
      if (!result.complete) {
        addToast({ message: `账号 ${accountId} 会话较多，继续向下滚动可继续补齐`, type: 'warning' })
      }
      if (!append && isActive() && latest[0]?.cid) {
        getAccountProfile(accountId, latest[0].cid).then((profile) => {
          if (profile.nick) setAccounts((prev) => prev.map((account) => (
            account.account_id === accountId ? { ...account, display_name: profile.nick } : account
          )))
        }).catch((error: Error) => addToast({ message: error.message, type: 'error' }))
      }
    }).catch((error: Error) => {
      if (!isCurrent()) return
      // 后端确认 IM 未连接：同步账号状态为离线，观察器靠冷却避免反复触发
      if (error instanceof AccountNotConnectedError) markAccountOffline(accountId)
      // IM 流控（请求过于频繁）：同样进入失败冷却，避免观察器重建后立刻再次触发加载、
      // 把闲鱼网关的流控窗口越拉越长
      if (error instanceof ImFlowControlError) convLoadFailAtRef.current[accountId] = Date.now()
      // 自动补页失败不打扰用户，滚动到底部或刷新时会重新拉取
      if (isCurrent() && !auto) addToast({ message: error.message, type: 'error' })
    }).finally(() => {
      if (requestId === convRequestIdRef.current[accountId] && isActive()) setLoadingConvs(false)
    })
  }, [addToast, markAccountOffline])

  // 会话列表滚动到底部自动加载（底部哨兵进入可视区域即触发）
  // 「账号未连接」失败后进入冷却期，回调内检查后跳过触发：
  // 观察器每次加载结束都会销毁重建，重建后的初始报告会立即再触发加载，
  // 不做冷却会形成「失败→重建→再失败」的死循环刷屏。
  const CONV_LOAD_FAIL_COOLDOWN_MS = 30000
  useEffect(() => {
    const root = convListRef.current
    const sentinel = convSentinelRef.current
    if (!root || !sentinel || !activeAccountId || !convHasMore || loadingConvs) return
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          const failedAt = convLoadFailAtRef.current[activeAccountId] ?? 0
          if (Date.now() - failedAt < CONV_LOAD_FAIL_COOLDOWN_MS) return
          void loadConversations(activeAccountId, true)
        }
      },
      { root, rootMargin: '0px 0px 120px 0px' },
    )
    observer.observe(sentinel)
    return () => observer.disconnect()
  }, [activeAccountId, convHasMore, loadingConvs, loadConversations, conversations.length])

  // 用 ref 保持 accounts 最新引用，避免 effect 闭包取到旧值
  const accountsRef = useRef(accounts)
  useEffect(() => { accountsRef.current = accounts }, [accounts])

  // ==================== 加载用户信息（头像+昵称） ====================
  // 找出缺少头像或昵称的会话，构建 [{userId, cid}] 查询列表
  const missingInfoConvs = conversations.filter(
    (c) => {
      if (!c.otherUserId || !c.cid) return false
      // 昵称有效（非空且非纯数字）且头像存在时无需查询
      const hasValidName = isValidNick(c.otherUserName)
      if (c.otherUserAvatar && hasValidName) return false
      // 缓存中已有完整信息则跳过
      const cached = userInfoCacheRef.current[c.otherUserId]
      if (cached && cached.avatar && cached.nick) return false
      return true
    },
  )
  // 以 userId 去重后构建依赖 key
  const missingInfoKey = [...new Set(missingInfoConvs.map((c) => c.otherUserId))].sort().join(',')

  useEffect(() => {
    if (!activeAccountId || !missingInfoKey) return

    // 以 userId 去重后构建查询参数
    const seen = new Set<string>()
    const queries: { userId: string; cid: string }[] = []
    for (const c of missingInfoConvs) {
      if (!seen.has(c.otherUserId)) {
        seen.add(c.otherUserId)
        queries.push({ userId: c.otherUserId, cid: c.cid })
      }
    }
    if (queries.length === 0) return

    // 分批查询（每批3个），每批完成立即更新UI
    const BATCH_SIZE = 3
    let cancelled = false

    const applyInfos = (infos: Record<string, { avatar: string; nick: string }>) => {
      for (const [uid, info] of Object.entries(infos)) {
        // 同时缓存 avatar 和 nick
        const prev = userInfoCacheRef.current[uid] || { avatar: '', nick: '' }
        userInfoCacheRef.current[uid] = {
          avatar: info.avatar || prev.avatar,
          nick: info.nick || prev.nick,
        }
      }
      setConversations((prev) =>
        prev.map((c) => {
          const info = infos[c.otherUserId]
          if (!info) return c
          const updates: Partial<Conversation> = {}
          if (info.avatar && !c.otherUserAvatar) updates.otherUserAvatar = info.avatar
          // 昵称为空或纯数字时用 API 返回的昵称覆盖
          if (info.nick && isValidNick(info.nick) && !isValidNick(c.otherUserName)) updates.otherUserName = info.nick
          return Object.keys(updates).length > 0 ? { ...c, ...updates } : c
        }),
      )
    }

    ;(async () => {
      for (let i = 0; i < queries.length; i += BATCH_SIZE) {
        if (cancelled) break
        const batch = queries.slice(i, i + BATCH_SIZE)
        try {
          const infos = await queryUserInfos(activeAccountId, batch)
          if (!cancelled && infos && Object.keys(infos).length > 0) {
            applyInfos(infos)
          }
        } catch {
          // 单批失败不影响后续批次
        }
      }
    })()

    return () => { cancelled = true }
  }, [activeAccountId, missingInfoKey]) // eslint-disable-line react-hooks/exhaustive-deps

  // ==================== 加载聊天记录 ====================
  /** 同一会话 10 秒内只弹一次加载错误，避免滚动加载失败时 toast 刷屏 */
  const toastMessageError = useCallback((cid: string, message: string) => {
    const now = Date.now()
    if (now - (msgErrorToastRef.current[cid] ?? 0) < 10000) return
    msgErrorToastRef.current[cid] = now
    addToast({ message, type: 'error' })
  }, [addToast])

  const catchUpActiveConversation = useCallback(async (accountId: string, cid: string) => {
    if (accountId !== activeAccountIdRef.current || cid !== activeCidRef.current) return
    const requestId = ++msgRequestIdRef.current
    const generation = recoveryRef.current.generation(accountId)
    const isCurrent = () => requestId === msgRequestIdRef.current &&
      generation === recoveryRef.current.generation(accountId) &&
      accountId === activeAccountIdRef.current && cid === activeCidRef.current
    const cached = msgsCacheRef.current[accountId]?.[cid] ?? {
      msgs: messagesRef.current, hasMore: historyPageRef.current.msgHasMore, cursor: msgCursorRef.current,
    }
    const boundary = recoveryRef.current.ensureMessage(accountId, cid, cached)
    setLoadingMsgs(true)
    await recoverMessages(async (cursor, limit) => {
      const page = await getMessages(accountId, cid, cursor, limit)
      return { items: page.messages, hasMore: page.hasMore, nextCursor: page.nextCursor }
    }, boundary, isCurrent).then((result) => {
      if (!result || !isCurrent()) return
      const current = msgsCacheRef.current[accountId]?.[cid]?.msgs ?? messagesRef.current
      const next: MessageCache = { msgs: applyReadReceipts(mergeMessages(result.items, current), loadReadReceipts(accountId, cid)),
        hasMore: result.hasMore, cursor: result.cursor }
      msgsCacheRef.current[accountId] ??= {}
      msgsCacheRef.current[accountId][cid] = next
      if (result.complete) recoveryRef.current.messages.get(accountId)?.delete(cid)
      else boundary.nextCursor = result.cursor
      messagesRef.current = next.msgs
      msgCursorRef.current = next.cursor
      setMessages(next.msgs)
      setMsgHasMore(next.hasMore)
      setMsgCursor(next.cursor)
      setMsgLoadError('')
      if (!result.complete) {
        addToast({ message: '断线期间消息较多，继续向上滚动可继续补齐', type: 'warning' })
      }
    }).catch((error: Error) => {
      if (!isCurrent()) return
      if (error instanceof AccountNotConnectedError) markAccountOffline(accountId)
      setMsgLoadError(error.message || '获取聊天记录失败')
      toastMessageError(cid, error.message || '获取聊天记录失败')
    }).finally(() => {
      if (requestId === msgRequestIdRef.current) setLoadingMsgs(false)
    })
  }, [addToast, markAccountOffline, toastMessageError])

  const loadMessages = useCallback(async (accountId: string, cid: string, append = false) => {
    if (!accountId || !cid) return
    if (recoveryRef.current.message(accountId, cid)) {
      await catchUpActiveConversation(accountId, cid)
      return
    }
    const requestId = ++msgRequestIdRef.current
    const generation = recoveryRef.current.generation(accountId)
    const isCurrent = () => requestId === msgRequestIdRef.current &&
      generation === recoveryRef.current.generation(accountId) &&
      accountId === activeAccountIdRef.current && cid === activeCidRef.current
    setLoadingMsgs(true)
    await getMessages(accountId, cid, append ? msgCursorRef.current ?? undefined : undefined)
      .then((result) => {
        if (!isCurrent()) return
        const current = msgsCacheRef.current[accountId]?.[cid]?.msgs ?? messagesRef.current
        const next = { msgs: applyReadReceipts(mergeMessages(result.messages, current), loadReadReceipts(accountId, cid)),
          hasMore: result.messages.length > 0 && result.hasMore, cursor: result.nextCursor }
        msgsCacheRef.current[accountId] ??= {}
        msgsCacheRef.current[accountId][cid] = next
        messagesRef.current = next.msgs
        msgCursorRef.current = next.cursor
        setMessages(next.msgs)
        setMsgHasMore(next.hasMore)
        setMsgCursor(next.cursor)
        setMsgLoadError('')
      }).catch((error: Error) => {
        if (!isCurrent()) return
        // 账号掉线等错误只做行内提示 + 单次 toast，避免滚动时反复弹窗
        if (error instanceof AccountNotConnectedError) markAccountOffline(accountId)
        setMsgLoadError(error.message || '获取聊天记录失败')
        toastMessageError(cid, error.message || '获取聊天记录失败')
      }).finally(() => {
        if (requestId === msgRequestIdRef.current) setLoadingMsgs(false)
      })
  }, [addToast, catchUpActiveConversation, markAccountOffline, toastMessageError])

  // 消息不足一屏时无法滚动到顶部，自动补齐更早的消息（加载失败后暂停重试）
  useEffect(() => {
    const el = msgContainerRef.current
    if (!el || !activeCid || !msgHasMore || loadingMsgs || msgLoadError) return
    if (el.scrollHeight <= el.clientHeight + 16) {
      void loadMessages(activeAccountId, activeCid, true)
    }
  }, [activeAccountId, activeCid, messages.length, msgHasMore, loadingMsgs, msgLoadError, loadMessages])

  // 切换账号/会话时清除上一次的加载错误
  useEffect(() => { setMsgLoadError('') }, [activeAccountId, activeCid])

  // 边界已在断线时冻结，等待会话补偿期间收到的实时消息不会推进消息补偿终点。
  const reloadCurrentChat = useCallback(async (accountId: string) => {
    await loadConversations(accountId, false, true)
    if (accountId !== activeAccountIdRef.current) return
    const cid = activeCidRef.current
    if (cid) await catchUpActiveConversation(accountId, cid)
  }, [catchUpActiveConversation, loadConversations])

  useEffect(() => {
    reloadCurrentChatRef.current = reloadCurrentChat
  }, [reloadCurrentChat])

  /** 账号和会话切换共用恢复入口，后台缓存待补偿时立即拉取缺失消息。 */
  const restoreConversation = useCallback((accountId: string, cid: string, load = true) => {
    msgRequestIdRef.current += 1
    const cached = msgsCacheRef.current[accountId]?.[cid]
    const restored = cached ?? { msgs: [], hasMore: false, cursor: null }
    messagesRef.current = restored.msgs
    msgCursorRef.current = restored.cursor
    setMessages(restored.msgs)
    setMsgHasMore(restored.hasMore)
    setMsgCursor(restored.cursor)
    setLoadingMsgs(false)
    if (load && cid && (!cached || recoveryRef.current.message(accountId, cid))) {
      void loadMessages(accountId, cid)
    }
  }, [loadMessages])

  // 选中账号时恢复缓存；离线期间产生的缺口通过同一补偿入口补齐。
  useEffect(() => {
    const accountId = activeAccountId
    const account = accountsRef.current.find((item) => item.account_id === accountId)
    if (!accountId || !account?.connected) {
      setConversations([])
      selectCid('')
      restoreConversation(accountId, '')
      return
    }
    const cached = convsCacheRef.current[accountId]
    conversationsRef.current = cached?.convs ?? []
    convCursorRef.current = cached?.cursor ?? null
    setConversations(cached?.convs ?? [])
    setConvHasMore(cached?.hasMore ?? false)
    setConvCursor(cached?.cursor ?? null)
    if (!cached || recoveryRef.current.conversations.has(accountId)) {
      void loadConversations(accountId, false, !!cached)
    } else if (!conversationHeadSettled(cached)) {
      // 后台补偿只拉了第一页：切回该账号时把列表头部补稳定
      settleBudgetRef.current[accountId] = MAX_AUTO_CONVERSATION_PAGES
      void loadConversations(accountId, true, false, true)
    }
    const cid = activeConvPerAccountRef.current[accountId] || ''
    selectCid(cid)
    restoreConversation(accountId, cid)
  }, [activeAccountId]) // eslint-disable-line react-hooks/exhaustive-deps

  /** 点击会话：已连接直接加载；连接已断开时先自动尝试重连，成功后再加载该会话 */
  const handleSelectConversation = async (cid: string) => {
    selectCid(cid)
    setMobileTab('chat')
    setConversations((prev) => prev.map((conversation) =>
      conversation.cid === cid ? { ...conversation, unreadCount: 0 } : conversation,
    ))
    const accountId = activeAccountId
    const account = accountsRef.current.find((item) => item.account_id === accountId)
    if (accountId && account && !account.connected) {
      // 先展示本地缓存，避免重连期间还停留在上一个会话的消息
      restoreConversation(accountId, cid, false)
      const connected = await handleConnect(accountId)
      // 重连期间用户可能已切换账号/会话，仅在仍停留在原账号与会话时继续加载
      if (!connected || activeAccountIdRef.current !== accountId || activeCidRef.current !== cid) return
      setMobileTab('chat')
      restoreConversation(accountId, cid)
      return
    }
    restoreConversation(accountId, cid)
  }

  const activeConversation = conversations.find((c) => c.cid === activeCid)

  // 当前会话商品的效果统计（曝光/浏览/想要），按账号+商品缓存避免反复调平台接口
  const [itemStats, setItemStats] = useState<ItemStats | null>(null)
  const [itemStatsLoading, setItemStatsLoading] = useState(false)
  const itemStatsCacheRef = useRef<Record<string, ItemStats | null>>({})
  const activeItemId = activeConversation?.itemId
  // 买家会话（咨询的是别人的商品）：商品统计是卖家侧数据，无需加载
  const isActiveBuyerConv = activeConversation?.role === 'buyer'
  useEffect(() => {
    setItemStats(null)
    if (!activeAccountId || !activeItemId || isActiveBuyerConv) {
      setItemStatsLoading(false)
      return
    }
    const cacheKey = `${activeAccountId}:${activeItemId}`
    // 缓存只用于即时展示（stale-while-revalidate）：每次进入会话都重新请求最新数据
    if (cacheKey in itemStatsCacheRef.current) {
      setItemStats(itemStatsCacheRef.current[cacheKey])
      setItemStatsLoading(false)
    } else {
      setItemStatsLoading(true)
    }
    let cancelled = false
    getItemStats(activeAccountId, activeItemId)
      .then((stats) => {
        if (cancelled) return
        itemStatsCacheRef.current[cacheKey] = stats
        // 缓存上限：超出后整体清空，避免长期占用内存
        if (Object.keys(itemStatsCacheRef.current).length > 200) itemStatsCacheRef.current = {}
        setItemStats(stats)
        setItemStatsLoading(false)
      })
      .catch(() => { if (!cancelled) setItemStatsLoading(false) })
    return () => { cancelled = true }
  }, [activeAccountId, activeItemId, isActiveBuyerConv])

  // ==================== 会话商品「上架」 ====================
  // 商品已下架（库存 1 件或无库存的商品成交后会被平台自动下架）时，头部商品卡展示「上架」按钮。
  // 重新上架接口属于商品管理，无该权限的账号不展示按钮。
  const canRelistItem = usePermission().has('items')
  const [relisting, setRelisting] = useState(false)
  const activeItemRelistable = activeConversation?.relistable === true
  const activeItemHasSoldOrder = customerOrders.some(
    (order) => SOLD_ORDER_STATUSES.includes(order.status) && (!order.item_id || order.item_id === activeItemId),
  )

  // 成交后本地商品状态要等商品同步任务（默认 20 分钟一轮）才翻成已下架：会话里出现成交订单
  // 而商品还不可上架时让后端核对一次（后端只在近 60 分钟有成交时才调平台接口）。
  // 平台下架可能比付款晚几秒，仍在售时 30 秒后再核对一次；同一商品 60 秒内不重复核对。
  const shelfCheckRef = useRef<{ key: string; at: number }>({ key: '', at: 0 })
  useEffect(() => {
    if (!activeAccountId || !activeItemId || isActiveBuyerConv || activeItemRelistable || !activeItemHasSoldOrder) return
    const key = `${activeAccountId}:${activeItemId}`
    const now = Date.now()
    if (shelfCheckRef.current.key === key && now - shelfCheckRef.current.at < 60000) return
    shelfCheckRef.current = { key, at: now }
    const itemId = activeItemId
    const markRelistable = (relistable: boolean) => {
      if (!relistable) return false
      setConversations((prev) => prev.map((c) => (c.itemId === itemId ? { ...c, relistable: true } : c)))
      return true
    }
    let retryTimer: number | undefined
    checkItemRelistable(activeAccountId, itemId)
      .then((relistable) => {
        if (markRelistable(relistable)) return
        retryTimer = window.setTimeout(() => {
          void checkItemRelistable(activeAccountId, itemId).then(markRelistable).catch(() => {})
        }, 30000)
      })
      .catch(() => { /* 核对失败按本地状态展示，不打扰聊天 */ })
    return () => { window.clearTimeout(retryTimer) }
  }, [activeAccountId, activeItemId, isActiveBuyerConv, activeItemRelistable, activeItemHasSoldOrder])

  /** 头部商品卡「上架」：与商品管理页「立即上架」同一接口，成功后按钮立即消失 */
  const handleRelistItem = async () => {
    if (!activeAccountId || !activeItemId || relisting) return
    setRelisting(true)
    try {
      const response = await relistItemNow(activeAccountId, activeItemId)
      if (!response.success) {
        addToast({ type: 'error', message: response.message || '上架失败' })
        return
      }
      addToast({ type: 'success', message: response.message || '商品已重新上架' })
      setConversations((prev) =>
        prev.map((c) => (c.itemId === activeItemId ? { ...c, relistable: false } : c)),
      )
    } catch (error) {
      addToast({ type: 'error', message: getApiErrorMessage(error, '上架失败，请重试') })
    } finally {
      setRelisting(false)
    }
  }

  // 当前会话的买家信息（资料 + 本店消费），按账号+会话缓存；买家会话跳过（都是卖家侧数据）
  const [buyerInfo, setBuyerInfo] = useState<BuyerInfo | null>(null)
  const [buyerInfoLoading, setBuyerInfoLoading] = useState(false)
  const buyerInfoCacheRef = useRef<Record<string, BuyerInfo | null>>({})
  useEffect(() => {
    setBuyerInfo(null)
    if (!activeAccountId || !activeCid || isActiveBuyerConv) {
      setBuyerInfoLoading(false)
      return
    }
    const cacheKey = `${activeAccountId}:${activeCid}`
    // 缓存只用于即时展示（stale-while-revalidate）：每次进入会话都重新请求最新数据
    if (cacheKey in buyerInfoCacheRef.current) {
      setBuyerInfo(buyerInfoCacheRef.current[cacheKey])
      setBuyerInfoLoading(false)
    } else {
      setBuyerInfoLoading(true)
    }
    let cancelled = false
    getBuyerInfo(activeAccountId, activeCid)
      .then((info) => {
        if (cancelled) return
        buyerInfoCacheRef.current[cacheKey] = info
        // 缓存上限：超出后整体清空，避免长期占用内存
        if (Object.keys(buyerInfoCacheRef.current).length > 200) buyerInfoCacheRef.current = {}
        setBuyerInfo(info)
        setBuyerInfoLoading(false)
      })
      .catch(() => { if (!cancelled) setBuyerInfoLoading(false) })
    return () => { cancelled = true }
  }, [activeAccountId, activeCid, isActiveBuyerConv])

  // 进入会话时如果缺少商品名（例如实时推送新建的会话），补拉一次会话元数据
  useEffect(() => {
    if (!activeAccountId || !activeCid) return
    const conv = conversations.find((c) => c.cid === activeCid)
    if (!conv || conv.itemTitle) return
    void refreshConversationMeta(activeAccountId, activeCid)
  }, [activeAccountId, activeCid, conversations, refreshConversationMeta])

  // 会话列表订单状态：每个会话展示最近一单的状态，无订单的会话不展示
  const orderStatusFetchRef = useRef<{ key: string; at: number }>({ key: '', at: 0 })
  useEffect(() => {
    if (!activeAccountId || conversations.length === 0) {
      setConvOrderStatus({})
      return
    }
    const now = Date.now()
    const key = `${activeAccountId}|${conversations.map((c) => c.cid).join(',')}|${orderStatusRefreshToken}`
    // 同一批会话 5 秒内不重复请求；有新消息/新会话时再刷新状态
    if (orderStatusFetchRef.current.key === key && now - orderStatusFetchRef.current.at < 5000) return
    orderStatusFetchRef.current = { key, at: now }
    let cancelled = false
    // 买家会话（咨询别人的商品）不会产生本账号的订单，不参与订单状态查询
    const queries = conversations
      .filter((c) => c.cid && c.role !== 'buyer')
      .slice(0, 300)
      .map((c) => ({ cid: c.cid, buyerId: c.otherUserId, itemId: c.itemId }))
    getConversationOrderStatuses(activeAccountId, queries)
      .then((map) => { if (!cancelled) setConvOrderStatus(map) })
      .catch(() => { /* 状态展示失败不影响会话列表 */ })
    return () => { cancelled = true }
  }, [activeAccountId, conversations, orderStatusRefreshToken])

  useEffect(() => {
    let cancelled = false
    setIsOfficiallyBlocked(false)
    // 黑名单是卖家对买家的操作，买家会话无需查询
    if (!activeAccountId || !activeCid || isActiveBuyerConv) return
    getOfficialBlacklistStatus(activeAccountId, activeCid)
      .then((blocked) => { if (!cancelled) setIsOfficiallyBlocked(blocked) })
      .catch(() => { if (!cancelled) setIsOfficiallyBlocked(false) })
    return () => { cancelled = true }
  }, [activeAccountId, activeCid, isActiveBuyerConv])

  // 客户订单请求序号与在途标记：避免旧响应覆盖新会话订单，并让 15 秒轮询跳过在途请求
  const customerOrdersRequestSeqRef = useRef(0)
  const customerOrdersInFlightRef = useRef(false)
  const loadCustomerOrders = useCallback(async (silent = false) => {
    // 15 秒轮询：上一轮请求尚未返回时跳过本轮
    if (silent && customerOrdersInFlightRef.current) return
    const seq = ++customerOrdersRequestSeqRef.current
    // 买家会话（咨询别人的商品）没有本账号的客户订单，直接清空跳过加载
    if (isActiveBuyerConv) {
      customerOrdersInFlightRef.current = false
      setCustomerOrders([])
      return
    }
    if (!activeAccountId || !activeConversation?.otherUserId) {
      customerOrdersInFlightRef.current = false
      setCustomerOrders([])
      return
    }
    const requestAccountId = activeAccountId
    const requestCid = activeCid
    if (!silent) setLoadingOrders(true)
    customerOrdersInFlightRef.current = true
    try {
      const data = await getCustomerOrders(
        requestAccountId,
        activeConversation.otherUserId,
        requestCid,
        activeConversation.itemId,
      )
      // 过期响应或已切换账号/会话：不更新状态
      if (
        seq !== customerOrdersRequestSeqRef.current
        || activeAccountIdRef.current !== requestAccountId
        || activeCidRef.current !== requestCid
      ) {
        return
      }
      setCustomerOrders(data)
      setOrderStatusRefreshToken((v) => v + 1)
    } catch (e: any) {
      if (
        seq !== customerOrdersRequestSeqRef.current
        || activeAccountIdRef.current !== requestAccountId
        || activeCidRef.current !== requestCid
      ) {
        return
      }
      addToast({ message: e.message || '获取客户订单失败', type: 'error' })
    } finally {
      if (seq === customerOrdersRequestSeqRef.current) {
        customerOrdersInFlightRef.current = false
        if (!silent) setLoadingOrders(false)
      }
    }
  }, [activeAccountId, activeCid, activeConversation?.otherUserId, isActiveBuyerConv, addToast])

  useEffect(() => {
    loadCustomerOrders()
  }, [loadCustomerOrders])

  useEffect(() => {
    reloadOrdersRef.current = () => { void loadCustomerOrders(true) }
  }, [loadCustomerOrders])

  useEffect(() => {
    if (!activeCid) return
    const timer = window.setInterval(() => { void loadCustomerOrders(true) }, 15000)
    return () => window.clearInterval(timer)
  }, [activeCid, loadCustomerOrders])

  const loadQuickPhrases = useCallback(async () => {
    try {
      setQuickPhrases(await getQuickPhrases())
    } catch (e: any) {
      addToast({ message: e.message || '获取快捷短语失败', type: 'error' })
    }
  }, [addToast])

  useEffect(() => {
    loadQuickPhrases()
  }, [loadQuickPhrases])

  const resetPhraseForm = () => {
    setEditingPhraseId(null)
    setPhraseTitle('')
    setPhraseContent('')
  }

  const handleSavePhrase = async (): Promise<boolean> => {
    if (!phraseTitle.trim() || !phraseContent.trim() || savingPhrase) return false
    setSavingPhrase(true)
    try {
      const payload = { title: phraseTitle.trim(), content: phraseContent.trim(), sort_order: 0 }
      if (editingPhraseId) {
        await updateQuickPhrase(editingPhraseId, payload)
      } else {
        await createQuickPhrase(payload)
      }
      resetPhraseForm()
      await loadQuickPhrases()
      addToast({ message: editingPhraseId ? '快捷短语已更新' : '快捷短语已添加', type: 'success' })
      return true
    } catch (e: any) {
      addToast({ message: e.message || '保存快捷短语失败', type: 'error' })
      return false
    } finally {
      setSavingPhrase(false)
    }
  }

  /** 快捷短语点击：填入聊天输入框（已有内容则换行追加），并聚焦到末尾 */
  const handleInsertQuickPhrase = (content: string) => {
    setInputText((prev) => (prev.trim() ? `${prev.replace(/\s+$/, '')}\n${content}` : content))
    // 手机端在「工具」Tab 操作时切回聊天页，确保能看到填入的内容
    setMobileTab('chat')
    requestAnimationFrame(() => {
      const el = messageInputRef.current
      if (!el) return
      el.focus()
      const end = el.value.length
      el.setSelectionRange(end, end)
    })
  }

  const handleDeletePhrase = async (id: number) => {
    if (!(await requestConfirm({ message: '确认删除这条快捷短语吗？', confirmText: '删除', type: 'danger' }))) return
    try {
      await deleteQuickPhrase(id)
      if (editingPhraseId === id) resetPhraseForm()
      await loadQuickPhrases()
    } catch (e: any) {
      addToast({ message: e.message || '删除快捷短语失败', type: 'error' })
    }
  }

  /** 发码发券成功后，把二维码图片即时追加到聊天记录，并刷新订单状态（可能已自动确认发货） */
  const handleCouponCodesSent = (images: { imageUrl: string; messageId: string }[]) => {
    // 后端发券成功会同步确认发货，这里静默刷新订单列表以更新状态
    void loadCustomerOrders(true)
    if (images.length === 0) return
    const baseTime = Date.now()
    setMessages((prev) => images.reduce((acc, image, index) => appendMsg(acc, {
      messageId: image.messageId || '',
      senderId: activeAccountId,
      senderName: '',
      isSelf: true,
      type: 'image',
      text: '',
      images: [image.imageUrl],
      time: baseTime + index,
    }), prev))
    setConversations((prev) => sortConversations(prev.map((c) =>
      c.cid === activeCid
        ? { ...c, lastMessageSummary: '[图片]', lastMessageTime: baseTime + images.length - 1 }
        : c,
    )))
  }

  const handleSyncOrders = async () => {
    if (!activeAccountId || loadingOrders) return
    setLoadingOrders(true)
    try {
      const res = await fetchXianyuOrders(activeAccountId)
      addToast({ message: res.message || '订单同步完成', type: res.success ? 'success' : 'error' })
      await loadCustomerOrders()
    } catch (e: any) {
      addToast({ message: e.message || '同步订单失败', type: 'error' })
    } finally {
      setLoadingOrders(false)
    }
  }

  const handleDeliverOrder = async (orderNo: string) => {
    if (!(await requestConfirm({ message: `确认立即发货订单 ${orderNo} 吗？`, confirmText: '发货' }))) return
    setDeliveringOrderNo(orderNo)
    try {
      const res = await manualDelivery(orderNo)
      addToast({ message: res.message || (res.success ? '发货成功' : '发货失败'), type: res.success ? 'success' : 'error' })
      await loadCustomerOrders()
    } catch (e: any) {
      addToast({ message: e.message || '发货失败', type: 'error' })
    } finally {
      setDeliveringOrderNo('')
    }
  }


  // 消息变化时自动滚动到底部
  const handleNoLogisticsDelivery = async (orderNo: string) => {
    if (!(await requestConfirm({ message: `确认将订单 ${orderNo} 标记为无物流发货吗？`, confirmText: '无物流发货' }))) return
    setConfirmingOrderNo(orderNo)
    try {
      const res = await noLogisticsDelivery(orderNo)
      addToast({ message: res.message || (res.success ? '无物流发货成功' : '无物流发货失败'), type: res.success ? 'success' : 'error' })
      await loadCustomerOrders(true)
    } catch (e: any) {
      addToast({ message: e.message || '无物流发货失败', type: 'error' })
    } finally {
      setConfirmingOrderNo('')
    }
  }

  const handleCancelOrder = async (orderNo: string) => {
    if (!(await requestConfirm({ message: `确认取消客户订单 ${orderNo} 吗？取消后无法恢复。`, confirmText: '取消订单', type: 'danger' }))) return
    setCancellingOrderNo(orderNo)
    try {
      const res = await cancelOrder(orderNo)
      addToast({ message: res.message || (res.success ? '订单已取消' : '取消订单失败'), type: res.success ? 'success' : 'error' })
      await loadCustomerOrders(true)
    } catch (e: any) {
      addToast({ message: e.message || '取消订单失败', type: 'error' })
    } finally {
      setCancellingOrderNo('')
    }
  }

  // 提醒收货：客户订单卡片按钮（仅已发货订单可点，平台同一订单每天仅支持一次）
  const [remindingOrderNo, setRemindingOrderNo] = useState('')
  const handleRemindConfirmOrder = async (orderNo: string) => {
    setRemindingOrderNo(orderNo)
    try {
      const res = await remindConfirm(orderNo)
      addToast({ message: res.message || (res.success ? '已提醒买家确认收货' : '提醒收货失败'), type: res.success ? 'success' : 'error' })
    } catch (e: any) {
      addToast({ message: e.message || '提醒收货失败', type: 'error' })
    } finally {
      setRemindingOrderNo('')
    }
  }

  // 订单改价：仅待付款订单，弹窗输入新价格（元），后端换算成分调平台接口
  const [adjustPriceOrder, setAdjustPriceOrder] = useState<CustomerOrder | null>(null)
  const [adjustingPrice, setAdjustingPrice] = useState(false)
  const handleAdjustPrice = async (newPrice: string) => {
    if (!adjustPriceOrder) return
    setAdjustingPrice(true)
    try {
      const res = await adjustOrderPrice(adjustPriceOrder.order_no, newPrice)
      addToast({ message: res.message || (res.success ? '改价成功' : '改价失败'), type: res.success ? 'success' : 'error' })
      if (res.success) {
        setAdjustPriceOrder(null)
        await loadCustomerOrders(true)
      }
    } catch (e: any) {
      addToast({ message: e.message || '改价失败', type: 'error' })
    } finally {
      setAdjustingPrice(false)
    }
  }

  // 退款信息：退款中订单的退款记录（理由/类型/状态），按订单号缓存，订单列表刷新时重拉
  const [refundInfoMap, setRefundInfoMap] = useState<Record<string, RefundRecord | undefined>>({})
  const refundingOrders = customerOrders.filter((o) => o.status === 'refunding')
  useEffect(() => {
    const targets = refundingOrders.map((o) => o.order_no)
    if (targets.length === 0) {
      setRefundInfoMap({})
      return
    }
    let cancelled = false
    Promise.all(targets.map(async (orderNo) => {
      try {
        const res = await getRefundRecord(orderNo)
        const refunds = res.data?.refunds || []
        // 可同意的优先展示，否则取最新一条
        const target = refunds.find((r) => r.status.includes('WAIT')) || refunds[0]
        return [orderNo, target] as const
      } catch {
        return [orderNo, undefined] as const
      }
    })).then((entries) => {
      if (cancelled) return
      setRefundInfoMap(Object.fromEntries(entries))
    })
    return () => { cancelled = true }
  }, [refundingOrders.map((o) => o.order_no).join(',')])
  // 同意退款：点按钮直接调同意接口 → 平台返回核身未通过时弹出支付宝验证弹窗，
  // 用户输完支付密码后点「已验证，继续退款」用同一 token 重试
  const [agreeingRefundNo, setAgreeingRefundNo] = useState('')
  const handleAgreeRefund = async (order: CustomerOrder, verifiedToken?: string) => {
    const info = refundInfoMap[order.order_no]
    if (!info?.refundId) {
      addToast({ message: '未获取到退款单信息', type: 'error' })
      return
    }
    setAgreeingRefundNo(order.order_no)
    try {
      const res = await agreeRefund(order.order_no, info.refundId, verifiedToken)
      if (res.success) {
        addToast({ message: '已同意退款，等待平台退款到账', type: 'success' })
        setRefundVerifyModal(null)
        // 本地订单状态要等定时同步才变，先立即重拉该订单的退款记录：
        // 状态已变为退款成功，卡片上的「同意退款」按钮马上消失，不用等下一轮同步
        await new Promise((resolve) => setTimeout(resolve, 800))
        try {
          const rec = await getRefundRecord(order.order_no)
          const refunds = rec.data?.refunds || []
          const latest = refunds.find((r) => r.refundId === info.refundId) || refunds[0]
          setRefundInfoMap((prev) => ({ ...prev, [order.order_no]: latest }))
        } catch { /* 拉取失败无碍，等下一轮列表刷新纠正 */ }
        await loadCustomerOrders(true)
      } else if (res.data?.authToken && res.data?.verifyUrl) {
        // 核身未通过：弹窗内嵌支付宝验证页，完成支付密码后用同一 token 重试
        setRefundVerifyModal({ authToken: res.data.authToken, verifyUrl: res.data.verifyUrl, order })
      } else {
        addToast({ message: res.message || '同意退款失败', type: 'error' })
      }
    } catch (e: any) {
      addToast({ message: e.message || '同意退款失败', type: 'error' })
    } finally {
      setAgreeingRefundNo('')
    }
  }
  // 核身弹窗状态：核身未通过时记录 token/验证页/来源订单，用同一 token 重试
  const [refundVerifyModal, setRefundVerifyModal] = useState<{
    authToken: string; verifyUrl: string; order: CustomerOrder
  } | null>(null)

  const handleViewOrderDetail = async (orderNo: string) => {
    setLoadingOrderDetail(true)
    try {
      const res = await getOrderDetail(orderNo, true)
      setOrderDetail(res.data)
      await loadCustomerOrders(true)
    } catch (e: any) {
      addToast({ message: e.message || '获取订单详情失败', type: 'error' })
    } finally {
      setLoadingOrderDetail(false)
    }
  }

  const handleBlacklistCustomer = async () => {
    if (!activeConversation || !activeAccountId || blacklisting) return
    const action = isOfficiallyBlocked ? 'remove' : 'add'
    const label = isOfficiallyBlocked ? '解除黑名单' : '加入黑名单'
    if (!(await requestConfirm({
      title: `确认${label}`,
      message: `确认在闲鱼官方${label}客户 ${activeConversation.otherUserName || activeConversation.otherUserId} 吗？`,
      confirmText: label,
      type: isOfficiallyBlocked ? 'warning' : 'danger',
    }))) return
    setBlacklisting(true)
    try {
      const res = await changeOfficialBlacklist(
        activeAccountId,
        activeConversation.cid,
        action,
        activeConversation.otherUserName || undefined,
      )
      if (!res.success) throw new Error(res.message || '黑名单操作失败')
      setIsOfficiallyBlocked(action === 'add')
      addToast({ message: res.message || `${label}成功`, type: 'success' })
    } catch (e: any) {
      addToast({ message: e.message || '加入黑名单失败', type: 'error' })
    } finally {
      setBlacklisting(false)
    }
  }

  const handleRecallMessage = async (msg: ChatMessage) => {
    if (!activeAccountId || !msg.messageId || recallingMessageId) return
    if (!canRecallMessage(msg)) {
      addToast({ message: '消息发送超过两分钟，无法撤回', type: 'error' })
      return
    }
    if (!(await requestConfirm({
      title: '撤回消息',
      message: '确认撤回这条消息吗？撤回仅支持发送后两分钟内操作。',
      confirmText: '撤回',
      type: 'danger',
    }))) return
    setRecallingMessageId(msg.messageId)
    try {
      const res = await recallMessage(activeAccountId, msg.messageId, msg.time)
      if (!res.success) throw new Error(res.message || '撤回失败')
      setMessages((prev) => prev.map((item) => item.messageId === msg.messageId
        ? { ...item, type: 'recall' as const, text: '你撤回了一条消息', images: [] }
        : item))
      addToast({ message: res.message || '消息已撤回', type: 'success' })
    } catch (e: any) {
      addToast({ message: e.message || '撤回失败', type: 'error' })
    } finally {
      setRecallingMessageId('')
    }
  }

  const prevLastMsgKeyRef = useRef('')
  useEffect(() => {
    if (!msgContainerRef.current) return
    const container = msgContainerRef.current
    // 只看最后一条消息是否变化：加载更早历史是往前插入，不应把视图拉回底部
    const last = messages[messages.length - 1]
    const lastKey = last ? last.messageId || `${last.time}-${last.text}` : ''
    if (lastKey && lastKey !== prevLastMsgKeyRef.current) {
      container.scrollTop = container.scrollHeight
    }
    prevLastMsgKeyRef.current = lastKey
  }, [messages])

  // ==================== 发送消息 ====================
  const sendMessageText = async (rawText: string, clearInput = false) => {
    if (!rawText.trim() || !activeAccountId || !activeCid || sending) return

    // 获取当前会话的对方用户ID
    const conv = conversations.find((c) => c.cid === activeCid)
    if (!conv) {
      addToast({ message: '未找到当前会话信息', type: 'error' })
      return
    }

    const text = rawText.trim()
    setSending(true)
    try {
      const res = await sendTextMessage(activeAccountId, activeCid, conv.otherUserId, text)
      // 无论成功失败，都把这条消息展示在聊天记录中；
      // 失败时标记 failed + failReason，气泡前显示红色感叹号，点击查看原因
      const sentMsg: ChatMessage = {
        messageId: res.data?.messageId || '',
        senderId: activeAccountId,
        senderName: '',
        isSelf: true,
        type: 'text',
        text,
        images: [],
        time: Date.now(),
        failed: !res.success,
        failReason: res.success ? undefined : (res.message || '发送失败'),
      }
      if (clearInput) setInputText('')
      setMessages((prev) => appendMsg(prev, sentMsg))
      if (res.success) {
        // 成功才更新会话列表摘要；刚发出消息的会话按时间排到最前
        setConversations((prev) => sortConversations(prev.map((c) =>
          c.cid === activeCid
            ? { ...c, lastMessageSummary: text.slice(0, 50), lastMessageTime: sentMsg.time }
            : c,
        )))
      } else {
        addToast({ message: res.message || '发送失败', type: 'error' })
      }
    } catch (e: any) {
      // 网络等异常：同样以失败态展示该条消息
      const failReason = e?.message || '发送失败'
      const sentMsg: ChatMessage = {
        messageId: '',
        senderId: activeAccountId,
        senderName: '',
        isSelf: true,
        type: 'text',
        text,
        images: [],
        time: Date.now(),
        failed: true,
        failReason,
      }
      if (clearInput) setInputText('')
      setMessages((prev) => appendMsg(prev, sentMsg))
      addToast({ message: failReason, type: 'error' })
    } finally {
      setSending(false)
    }
  }

  // ==================== 发送图片 ====================
  const clearPendingImage = useCallback(() => {
    setPendingImage((prev) => {
      if (prev) URL.revokeObjectURL(prev.previewUrl)
      return null
    })
  }, [])

  useEffect(() => {
    pendingImageRef.current = pendingImage
  }, [pendingImage])

  useEffect(() => () => {
    if (pendingImageRef.current) URL.revokeObjectURL(pendingImageRef.current.previewUrl)
  }, [])

  useEffect(() => {
    clearPendingImage()
  }, [activeAccountId, activeCid, clearPendingImage])

  const getClipboardImageFileName = (type: string) => {
    const extMap: Record<string, string> = {
      'image/jpeg': 'jpg',
      'image/png': 'png',
      'image/webp': 'webp',
      'image/gif': 'gif',
    }
    return `clipboard-${Date.now()}.${extMap[type] || 'png'}`
  }

  const handlePickImage = () => {
    if (sending) return
    imageInputRef.current?.click()
  }

  const validateImageFile = (file: File) => {
    if (!file.type.startsWith('image/')) {
      addToast({ message: '请选择图片文件', type: 'error' })
      return false
    }
    if (file.size > 10 * 1024 * 1024) {
      addToast({ message: '图片大小不能超过10MB', type: 'error' })
      return false
    }
    return true
  }

  const sendImageFile = async (file: File) => {
    if (!file || !activeAccountId || !activeCid || sending) return false

    if (!validateImageFile(file)) return false

    const conv = conversations.find((c) => c.cid === activeCid)
    if (!conv) {
      addToast({ message: '未找到当前会话信息', type: 'error' })
      return false
    }

    setSending(true)
    try {
      const res = await sendImageMessage(activeAccountId, activeCid, conv.otherUserId, file)
      // 成功用CDN地址；失败则用本地预览地址，保证用户都能看到所发图片
      const displayUrl = res.success && res.data?.imageUrl ? res.data.imageUrl : URL.createObjectURL(file)
      // 无论成功失败，都把这条图片消息展示在聊天记录中
      const sentMsg: ChatMessage = {
        messageId: res.data?.messageId || '',
        senderId: activeAccountId,
        senderName: '',
        isSelf: true,
        type: 'image',
        text: '',
        images: [displayUrl],
        time: Date.now(),
        failed: !res.success,
        failReason: res.success ? undefined : (res.message || '发送失败'),
      }
      setMessages((prev) => appendMsg(prev, sentMsg))
      if (res.success) {
        setConversations((prev) => sortConversations(prev.map((c) =>
          c.cid === activeCid
            ? { ...c, lastMessageSummary: '[图片]', lastMessageTime: sentMsg.time }
            : c,
        )))
      } else {
        addToast({ message: res.message || '发送失败', type: 'error' })
      }
      return res.success
    } catch (e: any) {
      const failReason = e?.message || '发送失败'
      const displayUrl = URL.createObjectURL(file)
      const sentMsg: ChatMessage = {
        messageId: '',
        senderId: activeAccountId,
        senderName: '',
        isSelf: true,
        type: 'image',
        text: '',
        images: [displayUrl],
        time: Date.now(),
        failed: true,
        failReason,
      }
      setMessages((prev) => appendMsg(prev, sentMsg))
      addToast({ message: failReason, type: 'error' })
      return false
    } finally {
      setSending(false)
    }
  }

  const handleImageSelected = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0]
    // 选完即清空 value，保证同一张图片可重复选择触发 onChange
    e.target.value = ''
    if (!file) return
    await sendImageFile(file)
  }

  const handlePasteImage = async (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const items = Array.from(e.clipboardData?.items || [])
    const imageItem = items.find((item) => item.kind === 'file' && item.type.startsWith('image/'))
    if (!imageItem) return

    e.preventDefault()
    const blob = imageItem.getAsFile()
    if (!blob) {
      addToast({ message: '读取剪贴板图片失败', type: 'error' })
      return
    }

    const file = new File([blob], getClipboardImageFileName(blob.type), {
      type: blob.type || 'image/png',
      lastModified: Date.now(),
    })
    if (!validateImageFile(file)) return

    setPendingImage((prev) => {
      if (prev) URL.revokeObjectURL(prev.previewUrl)
      return { file, previewUrl: URL.createObjectURL(file) }
    })
  }

  const handleSendMessage = async () => {
    if (pendingImage) {
      const file = pendingImage.file
      clearPendingImage()
      await sendImageFile(file)
      return
    }
    sendMessageText(inputText, true)
  }

  // ==================== 时间格式化 ====================
  const formatTime = (ts: number) => {
    if (!ts) return ''
    const d = new Date(ts)
    const now = new Date()
    const isToday =
      d.getFullYear() === now.getFullYear() &&
      d.getMonth() === now.getMonth() &&
      d.getDate() === now.getDate()
    if (isToday) {
      return d.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })
    }
    const time = d.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })
    // 跨年消息带上年份，避免 2025/01/17 这类记录只显示 01/17 造成误解
    if (d.getFullYear() !== now.getFullYear()) {
      return d.toLocaleDateString('zh-CN', { year: 'numeric', month: '2-digit', day: '2-digit' }) + ' ' + time
    }
    return d.toLocaleDateString('zh-CN', { month: '2-digit', day: '2-digit' }) + ' ' + time
  }

  // ==================== 渲染 ====================
  // 手机端各 Tab 对应未读 / 状态提示
  const totalUnread = conversations.reduce((sum, c) => sum + (c.unreadCount || 0), 0)

  /** 清除闲鱼侧全部未读，并同步清空本地会话未读红点 */
  const handleCleanUnread = async () => {
    if (!activeAccountId || clearingUnread || totalUnread === 0) return
    setClearingUnread(true)
    try {
      await cleanAllUnread(activeAccountId)
      setConversations((prev) => prev.map((c) => ({ ...c, unreadCount: 0 })))
      addToast({ message: '已清除全部未读', type: 'success' })
    } catch (e) {
      addToast({ message: e instanceof Error ? e.message : '清除未读失败', type: 'error' })
    } finally {
      setClearingUnread(false)
    }
  }
  const activeAccount = accounts.find((a) => a.account_id === activeAccountId)
  const tabItems: Array<{ key: MobileTab; label: string; badge?: number; disabled?: boolean }> = [
    { key: 'accounts', label: '账号' },
    { key: 'convs', label: '会话', badge: totalUnread, disabled: !activeAccountId },
    { key: 'chat', label: '聊天', disabled: !activeCid },
    { key: 'tools', label: '工作区', disabled: !activeCid },
  ]

  return (
    <div className="flex flex-col h-full min-h-0 overflow-hidden">
      {/* 手机端顶部 Tab 切换栏（桌面端隐藏） */}
      <div className="md:hidden mb-2 flex bg-white dark:bg-gray-800 rounded-lg shadow-sm border border-gray-200 dark:border-gray-700 overflow-hidden">
        {tabItems.map((item) => {
          const active = mobileTab === item.key
          return (
            <button
              key={item.key}
              type="button"
              disabled={item.disabled}
              onClick={() => setMobileTab(item.key)}
              className={`flex-1 py-2 text-xs font-medium transition-colors relative ${
                active
                  ? 'bg-blue-50 dark:bg-blue-900/30 text-blue-600 dark:text-blue-300'
                  : 'text-gray-600 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-700/40'
              } disabled:opacity-40 disabled:cursor-not-allowed`}
            >
              {item.label}
              {item.badge && item.badge > 0 ? (
                <span className="absolute top-1 right-1/2 translate-x-6 bg-red-500 text-white text-[10px] rounded-full px-1 min-w-[16px] text-center">
                  {item.badge > 99 ? '99+' : item.badge}
                </span>
              ) : null}
            </button>
          )
        })}
      </div>

      <div className="flex flex-1 min-h-0 flex-col md:flex-row gap-3">
      {/* 左侧：账号列表 */}
      <div className={`${mobileTab === 'accounts' ? 'flex' : 'hidden'} md:hidden w-full flex-shrink-0 bg-white dark:bg-gray-800 rounded-lg shadow-sm border border-gray-200 dark:border-gray-700 flex-col min-h-0`}>
        <div className="p-3 border-b border-gray-200 dark:border-gray-700 flex items-center justify-between">
          <span className="font-medium text-sm text-gray-700 dark:text-gray-300">账号列表</span>
          <button
            onClick={() => loadAccounts()}
            className="p-1 hover:bg-gray-100 dark:hover:bg-gray-700 rounded"
            title="刷新"
          >
            <RefreshCw className={`w-4 h-4 text-gray-500 ${loadingAccounts ? 'animate-spin' : ''}`} />
          </button>
        </div>
        <div
          ref={accountListRef}
          className="flex-1 overflow-y-auto p-2 space-y-1"
        >
          {loadingAccounts && accounts.length === 0 ? (
            <div className="flex justify-center py-8">
              <Loader2 className="w-5 h-5 animate-spin text-blue-500" />
            </div>
          ) : accounts.length === 0 ? (
            <p className="text-center text-sm text-gray-400 py-8">暂无可用账号</p>
          ) : (
            <>
              {accounts.map((acc) => (
                <AccountListItem
                  key={acc.account_id}
                  acc={acc}
                  isActive={activeAccountId === acc.account_id}
                  connectingIds={connectingIds}
                  onSelect={handleSelectAccount}
                  onConnect={handleConnect}
                  onDisconnect={handleDisconnect}
                />
              ))}
              {accountHasMore && (
                <div ref={accountSentinelRef} className="flex items-center justify-center py-2">
                  {loadingAccounts && <Loader2 className="w-4 h-4 animate-spin text-gray-400" />}
                </div>
              )}
            </>
          )}
        </div>
      </div>

      {/* 中间：即时通讯面板（会话列表 + 聊天区合并为同一个卡片） */}
      <div className={`${mobileTab === 'convs' || mobileTab === 'chat' ? 'flex' : 'hidden'} md:flex flex-1 min-w-0 min-h-0 bg-white dark:bg-gray-800 rounded-xl shadow-sm border border-gray-200 dark:border-gray-700 overflow-hidden`}>
        {/* 会话列表 */}
        <div className={`${mobileTab === 'convs' ? 'flex' : 'hidden'} md:flex w-full md:w-[290px] flex-shrink-0 flex-col min-h-0 md:border-r md:border-gray-200 md:dark:border-gray-700`}>
          <div className="h-12 px-3.5 border-b border-gray-200 dark:border-gray-700 flex items-center justify-between flex-shrink-0">
            <div className="flex items-center gap-2 min-w-0">
              <span className="md:hidden font-semibold text-sm text-gray-800 dark:text-gray-200">
                消息
              </span>
              {totalUnread > 0 && (
                <span className="md:hidden bg-red-500 text-white text-[10px] leading-[18px] rounded-full px-1.5 min-w-[18px] text-center">
                  {totalUnread > 99 ? '99+' : totalUnread}
                </span>
              )}
              <div className="hidden md:flex min-w-0">
                <AccountSwitcher
                  accounts={accounts}
                  activeAccountId={activeAccountId}
                  loadingAccounts={loadingAccounts}
                  accountHasMore={accountHasMore}
                  connectingIds={connectingIds}
                  unreadCount={totalUnread}
                  onSelect={handleSelectAccount}
                  onDisconnect={handleDisconnect}
                  onRefresh={() => loadAccounts()}
                  onLoadMore={loadMoreAccounts}
                />
              </div>
            </div>
            {activeAccountId && (
              <div className="flex items-center gap-0.5">
                <button
                  onClick={handleCleanUnread}
                  disabled={clearingUnread || totalUnread === 0}
                  className="p-1.5 hover:bg-gray-100 dark:hover:bg-gray-700 rounded-md disabled:opacity-40 disabled:cursor-not-allowed"
                  title="清除全部未读"
                >
                  {clearingUnread ? (
                    <Loader2 className="w-4 h-4 animate-spin text-gray-400" />
                  ) : (
                    <CheckCheck className="w-4 h-4 text-gray-500" />
                  )}
                </button>
                <button
                  onClick={() => {
                    // 用户手动刷新不受失败冷却限制；非当前账号的冷却记录一并清掉过期项
                    delete convLoadFailAtRef.current[activeAccountId]
                    setConvCursor(null); loadConversations(activeAccountId)
                  }}
                  className="p-1.5 hover:bg-gray-100 dark:hover:bg-gray-700 rounded-md"
                  title="刷新会话"
                >
                  <RefreshCw className={`w-4 h-4 text-gray-500 ${loadingConvs ? 'animate-spin' : ''}`} />
                </button>
              </div>
            )}
          </div>
        <div
          ref={convListRef}
          className="flex-1 overflow-y-auto"
        >
          {!activeAccountId ? (
            <p className="text-center text-sm text-gray-400 py-12">请先选择账号</p>
          ) : loadingConvs && conversations.length === 0 ? (
            <div className="flex justify-center py-12">
              <Loader2 className="w-5 h-5 animate-spin text-blue-500" />
            </div>
          ) : conversations.length === 0 ? (
            <p className="text-center text-sm text-gray-400 py-12">
              {accounts.find((a) => a.account_id === activeAccountId)?.connected
                ? '暂无会话'
                : '请先连接账号'}
            </p>
          ) : (
            <>
              {conversations.map((conv, idx) => (
                <div
                  key={conv.cid || `conv-${idx}`}
                  className={`px-3 py-3 cursor-pointer border-b border-gray-100 dark:border-gray-700/40 transition-colors ${
                    activeCid === conv.cid
                      ? 'bg-blue-50 dark:bg-blue-900/20'
                      : 'hover:bg-gray-50 dark:hover:bg-gray-700/30'
                  }`}
                  onClick={() => handleSelectConversation(conv.cid)}
                >
                  <div className="flex items-center gap-2.5">
                    {conv.otherUserAvatar ? (
                      <img
                        src={conv.otherUserAvatar}
                        className="w-10 h-10 rounded-full flex-shrink-0 object-cover"
                        alt=""
                      />
                    ) : (
                      <div className="w-10 h-10 rounded-full bg-gray-200 dark:bg-gray-600 flex items-center justify-center flex-shrink-0">
                        <User className="w-5 h-5 text-gray-400" />
                      </div>
                    )}
                    <div className="flex-1 min-w-0">
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex items-center gap-1.5 min-w-0">
                          <span className="text-sm font-medium text-gray-800 dark:text-gray-200 truncate">
                            {isValidNick(conv.otherUserName) ? conv.otherUserName : conv.otherUserId || '未知用户'}
                          </span>
                          <ConvOrderStatusBadge status={convOrderStatus[conv.cid]} />
                        </div>
                      </div>
                      <div className="mt-1 flex items-center justify-between gap-2">
                        <span className="text-xs text-gray-400 dark:text-gray-500 truncate">
                          {conv.lastMessageSummary || '暂无消息'}
                        </span>
                        {conv.unreadCount > 0 && (
                          <span className="flex-shrink-0 bg-red-500 text-white text-[10px] leading-[16px] rounded-full px-1.5 min-w-[16px] text-center">
                            {conv.unreadCount > 99 ? '99+' : conv.unreadCount}
                          </span>
                        )}
                      </div>
                      <div className="mt-0.5 text-[11px] text-gray-400">
                        {formatTime(conv.lastMessageTime)}
                      </div>
                    </div>
                    {conv.itemImage && (
                      <img
                        src={withThumbnail(conv.itemImage)}
                        className="w-[50px] h-[50px] rounded-md flex-shrink-0 object-cover bg-gray-100 dark:bg-gray-700"
                        alt=""
                        loading="lazy"
                        decoding="async"
                      />
                    )}
                  </div>
                </div>
              ))}
              {convHasMore && (
                <div ref={convSentinelRef} className="flex items-center justify-center py-2">
                  {loadingConvs && <Loader2 className="w-4 h-4 animate-spin text-gray-400" />}
                </div>
              )}
            </>
          )}
        </div>
        </div>

        {/* 聊天区 */}
        <div className={`${mobileTab === 'chat' ? 'flex' : 'hidden'} md:flex flex-1 min-w-0 min-h-0 flex-col bg-gray-50 dark:bg-gray-900/40`}>
          {/* 聊天头部：买家信息 + 现有操作 */}
          <div className="h-[60px] px-4 border-b border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 flex items-center justify-between gap-2 flex-shrink-0">
            <div className="flex items-center gap-2.5 min-w-0">
              {activeCid ? (
                activeConversation?.otherUserAvatar ? (
                  <img
                    src={activeConversation.otherUserAvatar}
                    className="w-8 h-8 rounded-full flex-shrink-0 object-cover"
                    alt=""
                  />
                ) : (
                  <div className="w-8 h-8 rounded-full bg-gray-200 dark:bg-gray-600 flex items-center justify-center flex-shrink-0">
                    <User className="w-4 h-4 text-gray-400" />
                  </div>
                )
              ) : (
                <MessageCircle className="w-4 h-4 text-gray-500 flex-shrink-0" />
              )}
              <div className="min-w-0">
                <div className="flex items-center gap-1.5 min-w-0">
                  <span className="font-medium text-sm text-gray-800 dark:text-gray-200 truncate">
                    {activeCid
                      ? (activeConversation && isValidNick(activeConversation.otherUserName)
                        ? activeConversation.otherUserName
                        : activeConversation?.otherUserId || '聊天记录')
                      : '聊天'}
                  </span>
                  {activeCid && (
                    <span className="inline-flex items-center gap-1 flex-shrink-0 text-[11px] text-gray-400">
                      <span className={`w-1.5 h-1.5 rounded-full ${activeAccount?.connected ? 'bg-green-500' : 'bg-gray-300'}`} />
                      {activeAccount?.connected ? '在线接待' : '账号未连接'}
                    </span>
                  )}
                </div>
                {!activeCid ? (
                  <div className="text-[11px] text-gray-400 truncate">选择左侧会话开始聊天</div>
                ) : (activeConversation?.otherUserId || isOfficiallyBlocked) ? (
                  <div className="text-[11px] text-gray-400 truncate">
                    {[
                      activeConversation?.otherUserId ? `闲鱼号 ${activeConversation.otherUserId}` : '',
                      isOfficiallyBlocked ? '已拉黑' : '',
                    ].filter(Boolean).join(' · ')}
                  </div>
                ) : null}
              </div>
            </div>
            <div className="flex flex-shrink-0 items-center gap-1.5">
              {activeCid && (
                <button onClick={() => setExportModalOpen(true)} disabled={!activeConversation?.itemId} className="flex-shrink-0 inline-flex items-center gap-1 px-2 py-1 text-xs rounded border border-blue-200 text-blue-600 hover:bg-blue-50 disabled:opacity-40 dark:border-blue-900/50 dark:text-blue-400 dark:hover:bg-blue-900/20" title={activeConversation?.itemId ? '导出该商品指定时间段的购买前聊天记录（Excel）' : '当前会话无商品信息，无法导出'}>
                  <FileDown className="w-3.5 h-3.5" />
                  导出记录
                </button>
              )}
              {activeCid && (
                <button onClick={handleBlacklistCustomer} disabled={blacklisting} className="flex-shrink-0 inline-flex items-center gap-1 px-2 py-1 text-xs rounded border border-red-200 text-red-500 hover:bg-red-50 disabled:opacity-40" title={isOfficiallyBlocked ? '解除闲鱼官方黑名单' : '加入闲鱼官方黑名单'}>
                  {blacklisting ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Ban className="w-3.5 h-3.5" />}
                  {isOfficiallyBlocked ? '解除黑名单' : '加入黑名单'}
                </button>
              )}
              <button
                onClick={() => setToolsCollapsed((collapsed) => !collapsed)}
                className="hidden md:inline-flex items-center justify-center rounded-md p-1.5 text-gray-400 hover:bg-gray-100 hover:text-gray-600 dark:hover:bg-gray-700 dark:hover:text-gray-200"
                title={toolsCollapsed ? '展开右侧工作区' : '收起右侧工作区'}
                aria-label={toolsCollapsed ? '展开右侧工作区' : '收起右侧工作区'}
              >
                {toolsCollapsed ? <PanelRightOpen className="w-4 h-4" /> : <PanelRightClose className="w-4 h-4" />}
              </button>
            </div>
          </div>
          {/* 商品信息卡：首图 + 商品名称 + 曝光/浏览/想要 + 价格，点击跳转闲鱼商品详情；商品已下架且可上架时右侧展示「上架」 */}
          {activeCid && activeConversation?.itemTitle && (
            <ChatItemBanner
              itemId={activeConversation.itemId}
              title={activeConversation.itemTitle}
              image={activeConversation.itemImage}
              price={activeConversation.itemPrice}
              stats={itemStats}
              statsLoading={itemStatsLoading}
              action={
                activeItemRelistable && canRelistItem ? (
                  <button
                    type="button"
                    onClick={handleRelistItem}
                    disabled={relisting}
                    title="商品已下架，点击重新上架（商品ID和链接保持不变）"
                    className="flex-shrink-0 inline-flex items-center gap-1 px-2 py-1 mb-0.5 text-xs rounded border border-blue-200 text-blue-600 hover:bg-blue-50 disabled:opacity-40 dark:border-blue-900/50 dark:text-blue-400 dark:hover:bg-blue-900/20"
                  >
                    {relisting ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <ArrowUpCircle className="w-3.5 h-3.5" />}
                    上架商品
                  </button>
                ) : undefined
              }
            />
          )}
          {/* 消息区域 */}
          <div
            ref={msgContainerRef}
            className="flex-1 overflow-y-auto px-4 py-4 space-y-3"
            onScroll={(e) => {
              // 滚动到顶部附近自动加载更早的消息（加载失败时暂停，避免重复报错）
              const el = e.currentTarget
              if (el.scrollTop < 40 && msgHasMore && !loadingMsgs && !msgLoadError && activeCid) {
                void loadMessages(activeAccountId, activeCid, true)
              }
            }}
          >
          {!activeCid ? (
            <p className="text-center text-sm text-gray-400 py-12">请选择一个会话查看聊天记录</p>
          ) : loadingMsgs && messages.length === 0 ? (
            <div className="flex justify-center py-12">
              <Loader2 className="w-5 h-5 animate-spin text-blue-500" />
            </div>
          ) : (
            <>
              {/* 加载更早消息的提示（滚动到顶部自动触发）；加载失败时显示行内提示并暂停重试 */}
              {msgLoadError ? (
                <div className="flex justify-center py-1">
                  <Tag color="amber" >
                    {msgLoadError}
                  </Tag>
                </div>
              ) : loadingMsgs && messages.length > 0 ? (
                <div className="flex justify-center py-1">
                  <Loader2 className="w-3.5 h-3.5 animate-spin text-gray-400" />
                </div>
              ) : msgHasMore ? (
                <p className="text-center text-[11px] text-gray-400 py-1">
                  滚动到顶部加载更早的消息
                </p>
              ) : null}
              {messages.map((msg, idx) => (
                msg.type === 'system' && msg.card ? (
                  // 订单/交易类系统通知（dxCard 卡片）：白底通知卡，结构为
                  // 标题 / 分隔线 / 说明 / 右下动作词，固定宽度统一观感；
                  // 「修改价格」「去发货」映射为真实按钮（按匹配订单状态联动启用/置灰），
                  // 其余动作词（查看评价/去处理/查看详情等）保持纯展示 Tag
                  // 归属：以解析后的 senderId 与当前账号比对（isSelf）为准——
                  // 用户实测确认该比对「分得很清楚」；bizTag.taskName 视角标注
                  // 与 App 实际展示对不上，仅作为调试信息保留在原生信息面板
                  (() => {
                    const cardIsSelf = msg.isSelf
                    // 卡片订单与客户订单列表按平台订单号匹配（两者同为平台订单号）；
                    // 历史旧卡片无 orderId / 提取失败时 matchedOrder 为空，按钮置灰
                    const matchedOrder = msg.card.orderId
                      ? customerOrders.find((o) => o.order_no === msg.card!.orderId)
                      : undefined
                    const isAdjustPriceAction = msg.card.buttonText === '修改价格'
                    const isDeliverAction = msg.card.buttonText === '去发货'
                    // 「去处理」出现在买家发起退款的卡片（如「我发起了退款申请·等待你处理」），
                    // 映射为系统现有「同意退款」流程（与订单面板的同意退款按钮同一入口，
                    // 核身未通过时会自动弹支付宝验证弹窗）
                    const isRefundAction = msg.card.buttonText === '去处理'
                    const isMappedAction = isAdjustPriceAction || isDeliverAction || isRefundAction
                    // 改价仅待付款可点（后端 adjust-price 强校验同口径）
                    const adjustPriceEnabled = isAdjustPriceAction
                      && !!matchedOrder
                      && ['pending_payment', '待付款'].includes(matchedOrder.status)
                      && !adjustingPrice
                    // 发货仅待发货状态可点；无物流发货中/已发卡发货中禁用（与订单面板 anyActionRunning 口径一致）
                    const deliverEnabled = isDeliverAction
                      && !!matchedOrder
                      && SHIPPABLE_STATUSES.includes(matchedOrder.status)
                      && deliveringOrderNo !== matchedOrder.order_no
                      && confirmingOrderNo !== matchedOrder.order_no
                    // 同意退款：订单须处于退款中且有 待卖家处理(WAIT) 的退款单；
                    // 退款单信息由 refundInfoMap 提供（refunding 订单自动拉取）
                    const refundInfo = matchedOrder ? refundInfoMap[matchedOrder.order_no] : undefined
                    const refundEnabled = isRefundAction
                      && !!matchedOrder
                      && matchedOrder.status === 'refunding'
                      && !!refundInfo?.refundId
                      && refundInfo.status.includes('WAIT')
                      && agreeingRefundNo !== matchedOrder.order_no
                    // 「修改价格/去发货/去处理」恒渲染为按钮（可点/置灰），其余动作词保持纯展示 Tag
                    const actionDisabled = isAdjustPriceAction
                      ? !adjustPriceEnabled
                      : isDeliverAction ? !deliverEnabled : !refundEnabled
                    const actionLoading = (isAdjustPriceAction && adjustingPrice
                        && !!matchedOrder && matchedOrder.order_no === adjustPriceOrder?.order_no)
                      || (isDeliverAction
                        && !!matchedOrder
                        && (deliveringOrderNo === matchedOrder.order_no || confirmingOrderNo === matchedOrder.order_no))
                      || (isRefundAction && !!matchedOrder && agreeingRefundNo === matchedOrder.order_no)
                    // 禁用原因提示：无订单（含旧卡片无 orderId）/ 状态不符 / 无待处理退款单
                    const actionTitle = (() => {
                      if (isAdjustPriceAction) {
                        if (!matchedOrder) return '未找到对应订单'
                        return ['pending_payment', '待付款'].includes(matchedOrder.status)
                          ? '修改订单价格（自提订单会自动适配）'
                          : '仅待付款订单可以改价'
                      }
                      if (isDeliverAction) {
                        if (!matchedOrder) return '未找到对应订单'
                        return SHIPPABLE_STATUSES.includes(matchedOrder.status)
                          ? '在闲鱼确认发货（不发送卡券）'
                          : '订单已发货或已结束，无需重复发货'
                      }
                      if (isRefundAction) {
                        if (!matchedOrder) return '未找到对应订单'
                        if (matchedOrder.status !== 'refunding') return '订单不在退款流程中'
                        if (!refundInfo?.refundId) return '退款信息获取中，请稍后'
                        if (!refundInfo.status.includes('WAIT')) return '该退款已处理，无需操作'
                        return '同意后将立即原路退款给买家'
                      }
                      return undefined
                    })()
                    return (
                  <div key={msg.messageId || idx} className={`flex ${cardIsSelf ? 'justify-end' : 'justify-start'}`}>
                    <div className="w-[280px] max-w-full">
                      {/* 用户名行：与普通消息一致的小字灰色名称+时间；归属自己时
                          显示当前账号昵称，否则优先消息自带有效昵称，再用会话对方昵称兜底 */}
                      <div className={`text-xs text-gray-400 mb-1 ${cardIsSelf ? 'text-right' : 'text-left'}`}>
                        {cardIsSelf
                          ? (activeAccount?.display_name || '系统通知')
                          : isValidNick(msg.senderName)
                          ? msg.senderName
                          : (isValidNick(activeConversation?.otherUserName)
                            ? activeConversation!.otherUserName
                            : '系统通知')}
                        <span className="ml-2">{formatTime(msg.time)}</span>
                      </div>
                      {/* 白底通知卡 */}
                      <div className="rounded-xl bg-white dark:bg-gray-800 border border-gray-200 dark:border-gray-600 shadow-sm overflow-hidden">
                        <div className="px-3 py-2.5">
                          <p className="text-sm font-medium text-gray-800 dark:text-gray-100 break-words">{msg.card.title}</p>
                        </div>
                        {(msg.card.desc || msg.card.buttonText) && (
                          <>
                            <div className="border-t border-gray-100 dark:border-gray-700" />
                            <div className="px-3 py-2.5">
                              {msg.card.desc && (
                                <p className="text-xs text-gray-500 dark:text-gray-400 break-words">{msg.card.desc}</p>
                              )}
                              {msg.card.buttonText && (
                                <div className="flex justify-end mt-2">
                                  {/* 修改价格/去发货/去处理：真实按钮（椭圆大按钮 + hover 按钮感），
                                      点击走与订单面板一致的改价/无物流发货/同意退款流程；
                                      状态不符或匹配不到订单时置灰（title 说明原因）；
                                      其余动作词 fleamarket:// 网页端无法跳转，保持纯展示 */}
                                  {isMappedAction ? (
                                    <button
                                      type="button"
                                      disabled={actionDisabled}
                                      title={actionTitle}
                                      onClick={() => {
                                        if (actionDisabled || !matchedOrder) return
                                        if (isAdjustPriceAction) {
                                          setAdjustPriceOrder(matchedOrder)
                                        } else if (isDeliverAction) {
                                          void handleNoLogisticsDelivery(matchedOrder.order_no)
                                        } else {
                                          void handleAgreeRefund(matchedOrder)
                                        }
                                      }}
                                      className={`inline-flex items-center gap-1 rounded-full px-3.5 py-1 text-xs font-medium transition-colors ${
                                        isRefundAction
                                          ? actionDisabled
                                            ? 'bg-red-100 text-red-400 cursor-not-allowed dark:bg-red-900/30 dark:text-red-500'
                                            : 'bg-red-500 text-white cursor-pointer hover:bg-red-600'
                                          : actionDisabled
                                          ? 'bg-blue-100 text-blue-700 opacity-50 cursor-not-allowed dark:bg-blue-900/30 dark:text-blue-400'
                                          : 'bg-blue-100 text-blue-700 cursor-pointer hover:bg-blue-200 dark:bg-blue-900/30 dark:text-blue-400 dark:hover:bg-blue-900/50'
                                      }`}
                                    >
                                      {actionLoading && <Loader2 className="h-3 w-3 animate-spin" />}
                                      {msg.card.buttonText}
                                    </button>
                                  ) : (
                                    <Tag color="blue">{msg.card.buttonText}</Tag>
                                  )}
                                </div>
                              )}
                            </div>
                          </>
                        )}
                      </div>
                    </div>
                  </div>
                    )
                  })()
                ) : msg.type === 'recall' || msg.type === 'system' ? (
                  // 撤回提示与系统通知：居中浅灰圆角方形胶囊（system 文案去掉包裹的方括号）。
                  // 距上一条消息间隔超过 5 分钟（或会话首条）时在胶囊上方显示时间
                  (() => {
                    const prev = messages[idx - 1]
                    const showTime = !prev ||
                      toTimestampMs(msg.time) - toTimestampMs(prev.time) > 5 * 60 * 1000
                    return (
                      <div key={msg.messageId || idx} className="flex flex-col items-center">
                        {showTime && (
                          <span className="text-xs text-gray-400 mb-1">{formatTime(msg.time)}</span>
                        )}
                        <span className="max-w-[80%] rounded-lg bg-gray-100 dark:bg-gray-800 px-3 py-1.5 text-center text-xs text-gray-500 dark:text-gray-400 break-words">
                          {msg.type === 'system' ? msg.text.replace(/^\[|\]$/g, '') : msg.text}
                        </span>
                      </div>
                    )
                  })()
                ) : (
                <div
                  key={msg.messageId || idx}
                  className={`flex ${msg.isSelf ? 'justify-end' : 'justify-start'}`}
                >
                  <div className={`max-w-[70%] ${msg.isSelf ? 'order-1' : ''}`}>
                    {/* 发送者名称 */}
                    <div
                      className={`text-xs text-gray-400 mb-1 ${
                        msg.isSelf ? 'text-right' : 'text-left'
                      }`}
                    >
                      {msg.senderName}
                      <span className="ml-2">{formatTime(msg.time)}</span>
                    </div>
                    {/* 消息气泡（失败的本地消息在气泡前显示红色感叹号，点击查看原因） */}
                    <div className={`flex items-end gap-1.5 ${msg.isSelf ? 'flex-row-reverse' : ''}`}>
                      <div
                        className={`min-w-[48px] px-3 py-2 text-sm leading-relaxed break-words shadow-sm ${
                          msg.type === 'text' && msg.text.length <= 6 && !msg.text.includes('\n') ? 'text-center' : ''
                        } ${
                          msg.isSelf
                            ? 'bg-blue-500 text-white rounded-2xl rounded-tr-md'
                            : 'bg-white dark:bg-gray-700 text-gray-800 dark:text-gray-200 border border-gray-200 dark:border-gray-600 rounded-2xl rounded-tl-md'
                        }`}
                      >
                        {msg.type === 'image' && msg.images.length > 0 ? (
                          <div className="space-y-1">
                            {msg.images.map((url, i) => (
                              <ChatImage key={i} url={url} onPreview={openChatPreview} />
                            ))}
                          </div>
                        ) : msg.type === 'location' ? (
                          <a
                            href={
                              msg.location?.longitude && msg.location?.latitude
                                ? `https://uri.amap.com/marker?position=${msg.location.longitude},${msg.location.latitude}&name=${encodeURIComponent(msg.location?.name || '位置')}`
                                : `https://uri.amap.com/search?keyword=${encodeURIComponent(msg.location?.name || msg.location?.address || msg.text || '位置')}`
                            }
                            target="_blank"
                            rel="noopener noreferrer"
                            className="flex items-start gap-2 hover:opacity-80 transition-opacity"
                            title="在高德地图中查看"
                          >
                            <MapPin className="w-4 h-4 flex-shrink-0 mt-0.5" />
                            <span className="flex flex-col">
                              <span className="font-medium">
                                {msg.location?.name || msg.text || '[地理位置]'}
                              </span>
                              {msg.location?.address && (
                                <span className="text-xs opacity-80">
                                  {msg.location.address}
                                </span>
                              )}
                            </span>
                          </a>
                        ) : (
                          <span className="whitespace-pre-wrap">{msg.text}</span>
                        )}
                      </div>
                      {msg.isSelf && msg.failed && (
                        <button
                          type="button"
                          title="发送失败，点击查看原因"
                          onClick={() =>
                            addToast({ message: msg.failReason || '发送失败', type: 'error' })
                          }
                          className="flex-shrink-0 text-red-500 hover:text-red-600 transition-colors"
                        >
                          <AlertCircle className="w-4 h-4" />
                        </button>
                      )}
                      {/* 已读/未读标记（仅自己发送的消息，紧贴气泡左下侧） */}
                      {msg.isSelf && !msg.failed && (
                        <span className="flex-shrink-0">
                          {msg.read ? (
                            <span
                              title="已读"
                              className="flex items-center justify-center w-4 h-4 rounded-full border-2 border-emerald-500 text-emerald-500"
                            >
                              <Check className="w-2.5 h-2.5" strokeWidth={4} />
                            </span>
                          ) : (
                            <span
                              title="未读"
                              className="block w-4 h-4 rounded-full border-2 border-gray-400 dark:border-gray-400"
                            />
                          )}
                        </span>
                      )}
                    </div>
                    {/* 撤回按钮容器常驻挂载，超时/撤回后平滑收起，避免高度突变导致界面上下跳动 */}
                    {msg.isSelf && !!msg.messageId && (
                      <div
                        className={`text-right overflow-hidden transition-all duration-200 ease-out ${
                          canRecallMessage(msg) ? 'mt-1 max-h-8 opacity-100' : 'mt-0 max-h-0 opacity-0'
                        }`}
                      >
                        <button
                          onClick={() => handleRecallMessage(msg)}
                          disabled={!!recallingMessageId}
                          className="text-xs text-gray-400 hover:text-red-500 disabled:opacity-40"
                        >
                          {recallingMessageId === msg.messageId ? '撤回中...' : '撤回'}
                        </button>
                      </div>
                    )}
                  </div>
                </div>
                )
              ))}
            </>
          )}
        </div>
        {/* 底部输入工具栏 */}
        {activeCid && (
          <div className="flex-shrink-0 border-t border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800">
            <input
              ref={imageInputRef}
              type="file"
              accept="image/*"
              className="hidden"
              onChange={handleImageSelected}
            />
            {pendingImage && (
              <div className="mx-3 mt-2 inline-flex items-start gap-2 rounded-lg border border-gray-200 dark:border-gray-600 bg-gray-50 dark:bg-gray-700/50 p-2">
                <img
                  src={pendingImage.previewUrl}
                  className="h-20 w-20 rounded object-contain bg-white dark:bg-gray-800 cursor-pointer"
                  alt="待发送图片"
                  onClick={() => setPreviewState({ images: [pendingImage.previewUrl], index: 0 })}
                />
                <div className="min-w-0 max-w-44">
                  <div className="truncate text-xs text-gray-600 dark:text-gray-300">{pendingImage.file.name}</div>
                  <div className="mt-1 text-xs text-gray-400">点击发送按钮后发送图片</div>
                </div>
                <button
                  type="button"
                  onClick={clearPendingImage}
                  disabled={sending}
                  title="移除待发送图片"
                  className="rounded p-1 text-gray-400 hover:bg-gray-200 hover:text-gray-600 dark:hover:bg-gray-600 dark:hover:text-gray-200 disabled:opacity-50"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
            )}
            <div className="flex flex-col px-3 pt-2 pb-2">
              {/* 工具栏 */}
              <div className="flex items-center gap-1">
                <button
                  type="button"
                  onClick={handlePickImage}
                  disabled={sending}
                  title="发送图片"
                  className="flex items-center justify-center w-7 h-7 rounded text-gray-500 hover:bg-gray-100 hover:text-gray-700 dark:text-gray-300 dark:hover:bg-gray-700 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
                >
                  <ImagePlus className="w-[18px] h-[18px]" />
                </button>
              </div>
              {/* 无边框输入区 */}
              <textarea
                ref={messageInputRef}
                value={inputText}
                onChange={(e) => setInputText(e.target.value)}
                onPaste={handlePasteImage}
                onKeyDown={(e) => {
                  // Enter 发送；Shift+Enter / Ctrl+Enter 在输入框内换行
                  // 中文输入法选词阶段的回车（compositionend 前）不触发发送
                  const isComposing = e.nativeEvent.isComposing || (e as any).keyCode === 229
                  if (e.key === 'Enter' && !e.shiftKey && !e.ctrlKey && !e.metaKey && !isComposing) {
                    e.preventDefault()
                    handleSendMessage()
                  }
                }}
                placeholder="请输入消息，按Enter键发送或点击发送按钮发送"
                rows={3}
                className="mt-1 w-full min-h-[64px] max-h-32 flex-1 resize-none overflow-y-auto whitespace-pre-wrap bg-transparent px-0 py-1 text-sm leading-6 text-gray-800 placeholder-gray-400 focus:outline-none disabled:opacity-50 dark:text-gray-200 dark:placeholder-gray-500"
              />
              {/* 发送按钮 */}
              <div className="flex justify-end">
                <button
                  onClick={handleSendMessage}
                  disabled={sending || (!inputText.trim() && !pendingImage)}
                  className="flex h-9 items-center gap-1 px-4 text-sm font-medium text-white bg-blue-500 rounded-lg hover:bg-blue-600 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
                >
                  {sending ? (
                    <Loader2 className="w-4 h-4 animate-spin" />
                  ) : (
                    <Send className="w-4 h-4" />
                  )}
                  发送
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
      </div>
      {/* 图片预览弹窗 */}
      {/* 右侧工作区：客户订单 + 快捷短语（桌面端可折叠） */}
      <div className={`${mobileTab === 'tools' ? 'flex' : 'hidden'} ${toolsCollapsed ? 'md:hidden' : 'md:flex'} w-full flex-1 md:w-80 md:flex-none flex-shrink-0 min-h-0 flex-col gap-3 overflow-y-auto`}>
        {/* 买家会话（咨询别人的商品）没有卖家侧的买家资料，面板整体隐藏 */}
        {!isActiveBuyerConv && <BuyerInfoPanel activeCid={activeCid} info={buyerInfo} loading={buyerInfoLoading} />}
        {/* 买家会话不会产生本账号的订单，客户订单面板也整体隐藏 */}
        {!isActiveBuyerConv && <CustomerOrdersPanel
          activeCid={activeCid}
          orders={customerOrders}
          loading={loadingOrders}
          deliveringOrderNo={deliveringOrderNo}
          confirmingOrderNo={confirmingOrderNo}
          cancellingOrderNo={cancellingOrderNo}
          remindingOrderNo={remindingOrderNo}
          onRemind={handleRemindConfirmOrder}
          onAdjustPrice={setAdjustPriceOrder}
          refundInfos={refundInfoMap}
          agreeingRefundNo={agreeingRefundNo}
          onAgreeRefund={handleAgreeRefund}
          loadingOrderDetail={loadingOrderDetail}
          onSync={handleSyncOrders}
          onViewDetail={handleViewOrderDetail}
          onCancel={handleCancelOrder}
          onNoLogistics={handleNoLogisticsDelivery}
          onDeliver={handleDeliverOrder}
          onSendCouponCodes={(order) => setCouponSendOrder(order)}
        />}
        <QuickPhrasesPanel
          phrases={quickPhrases}
          activeCid={activeCid}
          sending={sending}
          editingPhraseId={editingPhraseId}
          phraseTitle={phraseTitle}
          phraseContent={phraseContent}
          savingPhrase={savingPhrase}
          onInsert={handleInsertQuickPhrase}
          onSend={(content) => sendMessageText(content)}
          onEdit={(phrase) => { setEditingPhraseId(phrase.id); setPhraseTitle(phrase.title); setPhraseContent(phrase.content) }}
          onDelete={handleDeletePhrase}
          onReset={resetPhraseForm}
          onTitleChange={setPhraseTitle}
          onContentChange={setPhraseContent}
          onSave={handleSavePhrase}
        />
      </div>
      </div>
      <OrderDetailModal
        order={orderDetail}
        fallbackBuyerNick={isValidNick(activeConversation?.otherUserName) ? activeConversation?.otherUserName : undefined}
        onClose={() => setOrderDetail(null)}
      />
      {couponSendOrder && activeCid && (
        <CouponCodeSendModal
          accountId={activeAccountId}
          cid={activeCid}
          toUserId={couponSendOrder.buyer_id || activeConversation?.otherUserId || ''}
          itemId={couponSendOrder.item_id}
          itemTitle={couponSendOrder.item_title}
          orderNo={couponSendOrder.order_no}
          orderSpecName={couponSendOrder.spec_name}
          orderSpecValue={couponSendOrder.spec_value}
          orderAmount={couponSendOrder.amount}
          orderQuantity={couponSendOrder.quantity}
          onClose={() => setCouponSendOrder(null)}
          onSent={handleCouponCodesSent}
        />
      )}
      <AdjustPriceModal
        open={!!adjustPriceOrder}
        orderNo={adjustPriceOrder?.order_no || ''}
        itemTitle={adjustPriceOrder?.item_title}
        currentAmount={adjustPriceOrder?.amount}
        submitting={adjustingPrice}
        onClose={() => setAdjustPriceOrder(null)}
        onSubmit={handleAdjustPrice}
      />
      <AlipayVerifyModal
        open={!!refundVerifyModal}
        verifyUrl={refundVerifyModal?.verifyUrl || ''}
        retrying={!!refundVerifyModal && agreeingRefundNo === refundVerifyModal.order.order_no}
        onClose={() => setRefundVerifyModal(null)}
        onVerified={() => { if (refundVerifyModal) void handleAgreeRefund(refundVerifyModal.order, refundVerifyModal.authToken) }}
      />
      <ExportChatModal
        open={exportModalOpen}
        onClose={() => setExportModalOpen(false)}
        accountId={activeAccountId}
        defaultItemId={activeConversation?.itemId || ''}
        defaultItemTitle={activeConversation?.itemTitle || ''}
      />
      {previewState && (
        <ImagePreviewModal
          images={previewState.images}
          initialIndex={previewState.index}
          onClose={() => setPreviewState(null)}
        />
      )}
      <ConfirmModal
        isOpen={!!confirmDialog}
        title={confirmDialog?.title}
        message={confirmDialog?.message || ''}
        confirmText={confirmDialog?.confirmText}
        type={confirmDialog?.type}
        onConfirm={() => closeConfirm(true)}
        onCancel={() => closeConfirm(false)}
      />
    </div>
  )
}

export default ChatNew
