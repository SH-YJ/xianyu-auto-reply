/**
 * 在线聊天(新) API接口
 *
 * 提供账号连接管理、会话列表、聊天记录等接口，
 * 以及 WebSocket 实时消息推送连接
 */
import { del, get, post, put } from '@/utils/request'

const PREFIX = '/api/v1/chat-new'

/**
 * 后端业务码：IM 未连接（见 backend chat_new/_shared.py 的 API_CODE_ACCOUNT_NOT_CONNECTED）。
 * 收到此码说明后端已确认该账号 IM 断开，前端据此把账号标记为离线，避免盲目重试刷屏。
 */
export const API_CODE_ACCOUNT_NOT_CONNECTED = 40091

/** 后端业务码：IM 网关流控（闲鱼 400600001 映射为 40092）。前端据此进入冷却，避免自动加载反复触发 */
export const API_CODE_IM_FLOW_CONTROL = 40092

/** 账号 IM 未连接专用错误，供调用方 instanceof 识别后同步账号状态 */
export class AccountNotConnectedError extends Error {}

/** IM 流控专用错误，供调用方 instanceof 识别后进入失败冷却 */
export class ImFlowControlError extends Error {}

/** 从统一响应体构造错误：未连接/流控业务码抛专用错误，其余按原文案抛普通错误 */
function throwBusinessError(message: string | undefined, fallback: string, code?: number): never {
  if (code === API_CODE_ACCOUNT_NOT_CONNECTED) throw new AccountNotConnectedError(message || fallback)
  if (code === API_CODE_IM_FLOW_CONTROL) throw new ImFlowControlError(message || fallback)
  throw new Error(message || fallback)
}


// ==================== 类型定义 ====================

/** 可用账号 */
export interface ChatAccount {
  account_id: string
  display_name: string
  remark: string
  connected: boolean
  status: string
  /** 所属用户（管理员查看时返回） */
  owner?: string
}

export interface CustomerOrder {
  order_no: string
  item_id: string
  item_title: string
  buyer_id: string
  /** 买家所购规格（多规格订单返回，如 档位/双人超值） */
  spec_name?: string
  spec_value?: string
  quantity: number
  amount: string
  status: string
  delivery_method: string
  delivery_fail_reason: string
  card_only_delivered: boolean
  placed_at: string
  /** 已提醒收货时间（有值表示平台今日已提醒，按钮禁用） */
  remind_confirm_at?: string
}

export interface QuickPhrase {
  id: number
  title: string
  content: string
  sort_order: number
}

/** 会话 */
export interface Conversation {
  cid: string
  rawCid: string
  otherUserId: string
  otherUserName: string
  otherUserAvatar: string
  itemTitle: string
  /** 会话对应的商品ID，用于精确匹配客户订单 */
  itemId?: string
  /** 咨询商品首图（本地商品库读取，取不到为空） */
  itemImage?: string
  /** 咨询商品价格（本地商品库读取，取不到为空） */
  itemPrice?: string
  /** 会话商品能否重新上架（已下架/已售出）：为 true 时聊天头部商品卡展示「上架」按钮 */
  relistable?: boolean
  /** 本账号在会话中的角色：seller=对方咨询我的商品，buyer=我在咨询对方的商品（买家会话跳过订单/统计等卖家侧数据加载） */
  role?: 'seller' | 'buyer'
  lastMessageSummary: string
  lastMessageTime: number
  unreadCount: number
  /** 平台侧会话修改时间：已读、清未读等操作都会刷新，仅用于排查，不参与列表排序 */
  modifyTime?: number
}

/** 商品效果统计（曝光/浏览/想要，取不到的字段缺省） */
export interface ItemStats {
  exposure?: number
  views?: number
  wants?: number
}

/** 买家资料（user）与在本店消费数据（stats，payOrderCount=0 表示新客） */
export interface BuyerInfo {
  user: {
    nick?: string
    avatar?: string
    province?: string
    levelName?: string
    lastVisitTime?: string
    /** 好评率（如 "100"，展示为 好评率100%） */
    goodRatio?: string
  }
  stats: {
    payOrderCount?: number
    payAmount?: string
    payAvgAmount?: string
  }
}

/** 地理位置消息内容 */
export interface ChatLocation {
  name?: string
  address?: string
  latitude?: number
  longitude?: number
}

/** 订单/交易类系统通知卡片（闲鱼 dxCard，contentType=26） */
export interface ChatSystemCard {
  title: string
  desc?: string
  buttonText?: string
  targetUrl?: string
  /** 卡片关联的平台订单号（targetUrl 的 bizOrderId/id 参数，提取失败为空串），
   * 用于与客户订单列表 order_no 匹配，联动改价/发货按钮状态 */
  orderId?: string
}

/** 聊天消息 */
export interface ChatMessage {
  messageId: string
  senderId: string
  senderName: string
  isSelf: boolean
  /** recall=撤回提示（对方撤回后平台置空原消息内容，渲染为居中撤回提示） */
  type: 'text' | 'image' | 'system' | 'card' | 'location' | 'recall'
  text: string
  images: string[]
  /** 地理位置消息的详细信息（仅 type=location 时有值） */
  location?: ChatLocation | null
  /** 订单/交易卡片内容（仅 type=system 的交易通知有值，按闲鱼 App 卡片样式渲染） */
  card?: ChatSystemCard | null
  /** 交易卡片视角归属：senderUserId 不可靠，后端以 bizTag.taskName 尾部
   * 「_卖家」/「_买家」为准（seller=卡片给当前账号看，buyer=给对方看）；
   * 旧消息/历史路径拿不到 bizTag 时为 null/undefined，前端保持原有归属展示 */
  cardView?: 'seller' | 'buyer' | null
  /** 对方是否已读（仅自己发送的消息有意义，readStatus=2 时为 true） */
  read?: boolean
  time: number
  /** 发送是否失败（仅本地发送的消息可能为 true） */
  failed?: boolean
  /** 发送失败原因（如被安全拦截的明文文案），用于点击感叹号查看 */
  failReason?: string
}

// ==================== 接口方法 ====================

/** 账号列表分页响应 */
export interface ChatAccountsPage {
  data: ChatAccount[]
  total: number
  hasMore: boolean
}

/** 获取账号列表（分页） */
export const getChatAccounts = async (page = 1, pageSize = 20): Promise<ChatAccountsPage> => {
  const res = await get<{ success: boolean; data: ChatAccount[]; total: number; hasMore: boolean }>(
    `${PREFIX}/accounts?page=${page}&page_size=${pageSize}`,
  )
  return { data: res.data || [], total: res.total || 0, hasMore: res.hasMore ?? false }
}

/** 获取当前用户可访问且后端 IM 已连接的账号 ID，用于刷新后自动恢复实时消息订阅 */
export const getConnectedChatAccountIds = async (): Promise<string[]> => {
  const res = await get<{
    success: boolean
    message?: string
    data?: { account_ids: string[] }
  }>(`${PREFIX}/connected-accounts`)
  if (!res.success) throw new Error(res.message || '获取已连接账号失败')
  return res.data?.account_ids || []
}

/** 连接指定账号的IM */
export const connectAccount = (accountId: string) => {
  return post<{ success: boolean; message: string }>(`${PREFIX}/connect/${accountId}`)
}

/** 断开指定账号的IM */
export const disconnectAccount = (accountId: string) => {
  return post<{ success: boolean; message: string }>(`${PREFIX}/disconnect/${accountId}`)
}

/** 获取会话列表 */
export const getConversations = async (
  accountId: string,
  cursor?: number,
  limit: number = 20,
): Promise<{ conversations: Conversation[]; hasMore: boolean; nextCursor: number | null; sortBound: number | null }> => {
  const params = new URLSearchParams()
  if (cursor !== undefined && cursor !== null) params.append('cursor', String(cursor))
  params.append('limit', String(limit))

  const res = await get<{
    success: boolean
    message?: string
    code?: number
    data: {
      conversations: Conversation[]
      hasMore: boolean
      nextCursor: number | null
      /** 平台分页键（会话 modifyTime）在本页的最小值；后续分页会话的最后消息时间都不晚于它，无法确定时为 null */
      sortBound?: number | null
    }
  }>(`${PREFIX}/conversations/${accountId}?${params.toString()}`)
  if (!res.success) throwBusinessError(res.message, '获取会话列表失败', res.code)
  const data = res.data || { conversations: [], hasMore: false, nextCursor: null }
  // 后端 hasMore 可能返回数字 0/1，强制转为布尔值避免 React 渲染出 "0"
  data.hasMore = !!data.hasMore
  return { ...data, sortBound: data.sortBound ?? null }
}

/** 查询商品效果统计（曝光/浏览/想要），失败或无权限时返回 null */
export const getItemStats = async (accountId: string, itemId: string): Promise<ItemStats | null> => {
  const res = await get<{ success: boolean; message?: string; data?: ItemStats }>(
    `${PREFIX}/item-stats/${accountId}/${itemId}`,
  )
  if (!res.success) return null
  return res.data || null
}

/**
 * 核对会话商品能否重新上架（已下架/已售出）。
 * 后端优先用本地商品状态，仅近 60 分钟有成交订单且本地仍在售时才调一次平台接口。
 */
export const checkItemRelistable = async (accountId: string, itemId: string): Promise<boolean> => {
  const res = await get<{ success: boolean; message?: string; data?: { relistable?: boolean } }>(
    `${PREFIX}/item-shelf/${accountId}/${itemId}`,
  )
  if (!res.success) throw new Error(res.message || '核对商品在售状态失败')
  return !!res.data?.relistable
}

/** 查询会话买家的资料与本店消费数据，失败时返回 null */
export const getBuyerInfo = async (accountId: string, cid: string): Promise<BuyerInfo | null> => {
  const res = await get<{ success: boolean; message?: string; data?: BuyerInfo }>(
    `${PREFIX}/buyer-info/${accountId}/${cid}`,
  )
  if (!res.success) return null
  return res.data || null
}

/** 发送文本消息 */
export const sendTextMessage = async (
  accountId: string,
  cid: string,
  toUserId: string,
  text: string,
): Promise<{ success: boolean; message: string; data?: { messageId: string } }> => {
  return post<{ success: boolean; message: string; data?: { messageId: string } }>(`${PREFIX}/send-message/${accountId}`, {
    cid,
    toUserId,
    text,
  })
}

/** 发送图片消息（上传图片文件，后端转存闲鱼CDN后发送） */
export const sendImageMessage = async (
  accountId: string,
  cid: string,
  toUserId: string,
  file: File,
): Promise<{ success: boolean; message: string; data?: { messageId: string; imageUrl: string } }> => {
  const formData = new FormData()
  formData.append('cid', cid)
  formData.append('toUserId', toUserId)
  formData.append('image', file)
  return post<{ success: boolean; message: string; data?: { messageId: string; imageUrl: string } }>(
    `${PREFIX}/send-image/${accountId}`,
    formData,
  )
}

/** 用户信息查询结果 */
export interface UserInfoResult {
  avatar: string
  nick: string
}

/** 批量查询对方用户信息（头像+昵称，需要传会话ID用于调API） */
export const queryUserInfos = async (
  accountId: string,
  queries: { userId: string; cid: string }[],
): Promise<Record<string, UserInfoResult>> => {
  const res = await post<{ success: boolean; data: Record<string, UserInfoResult> }>(
    `${PREFIX}/avatars/${accountId}`,
    { queries },
  )
  return res.data || {}
}

export const recallMessage = (
  accountId: string,
  messageId: string,
  messageTime: number,
): Promise<{ success: boolean; message: string }> => {
  return post(`${PREFIX}/recall-message/${accountId}`, { messageId, messageTime })
}

/** 清除该账号下闲鱼聊天的全部未读 */
export const cleanAllUnread = async (accountId: string): Promise<void> => {
  const res = await post<{ success: boolean; message?: string }>(`${PREFIX}/unread/clean/${accountId}`)
  if (!res.success) throw new Error(res.message || '清除未读失败')
}

export const getOfficialBlacklistStatus = async (
  accountId: string,
  cid: string,
): Promise<boolean> => {
  const res = await get<{ success: boolean; message?: string; data?: { blocked: boolean } }>(
    `${PREFIX}/official-blacklist/${accountId}/${encodeURIComponent(cid)}`,
  )
  if (!res.success) throw new Error(res.message || '查询黑名单状态失败')
  return !!res.data?.blocked
}

export const changeOfficialBlacklist = async (
  accountId: string,
  cid: string,
  action: 'add' | 'remove',
  nick?: string,
): Promise<{ success: boolean; message: string; data?: { blocked: boolean } }> => {
  const query = nick ? `?nick=${encodeURIComponent(nick)}` : ''
  const res = await post<{ success: boolean; message: string; data?: { blocked: boolean } }>(
    `${PREFIX}/official-blacklist/${accountId}/${encodeURIComponent(cid)}/${action}${query}`,
  )
  if (!res.success) throw new Error(res.message || '操作失败')
  return res
}

export const getAccountProfile = async (
  accountId: string,
  cid: string,
): Promise<UserInfoResult> => {
  const res = await get<{ success: boolean; data: UserInfoResult }>(
    `${PREFIX}/account-profile/${accountId}?cid=${encodeURIComponent(cid)}`,
  )
  return res.data || { avatar: '', nick: '' }
}

/** 获取聊天记录 */
export const getMessages = async (
  accountId: string,
  cid: string,
  cursor?: number,
  limit: number = 20,
): Promise<{ messages: ChatMessage[]; hasMore: boolean; nextCursor: number | null }> => {
  const params = new URLSearchParams()
  if (cursor !== undefined && cursor !== null) params.append('cursor', String(cursor))
  params.append('limit', String(limit))

  const res = await get<{
    success: boolean
    message?: string
    code?: number
    data: { messages: ChatMessage[]; hasMore: boolean; nextCursor: number | null }
  }>(`${PREFIX}/messages/${accountId}/${cid}?${params.toString()}`)
  if (!res.success) throwBusinessError(res.message, '获取聊天记录失败', res.code)
  return res.data || { messages: [], hasMore: false, nextCursor: null }
}

export const getCustomerOrders = async (
  accountId: string,
  buyerId: string,
  chatId?: string,
  itemId?: string,
): Promise<CustomerOrder[]> => {
  const params = new URLSearchParams()
  if (chatId) params.append('chat_id', chatId)
  if (itemId) params.append('item_id', itemId)
  const res = await get<{ success: boolean; message?: string; data: CustomerOrder[] }>(
    `${PREFIX}/customer-orders/${accountId}/${buyerId}?${params.toString()}`,
  )
  if (!res.success) throw new Error(res.message || '获取客户订单失败')
  return res.data || []
}

/** 会话订单状态查询项 */
export interface ConversationOrderQuery {
  cid: string
  buyerId: string
  itemId?: string
}

/** 批量查询会话最近的订单状态（cid -> status，无订单的会话不返回） */
export const getConversationOrderStatuses = async (
  accountId: string,
  conversations: ConversationOrderQuery[],
): Promise<Record<string, string>> => {
  const res = await post<{ success: boolean; message?: string; data: Record<string, string> }>(
    `${PREFIX}/conversation-order-status/${accountId}`,
    { conversations: conversations.map((c) => ({ cid: c.cid, buyer_id: c.buyerId, item_id: c.itemId || '' })) },
  )
  return res.data || {}
}

export const getQuickPhrases = async (): Promise<QuickPhrase[]> => {
  const res = await get<{ success: boolean; data: QuickPhrase[] }>(`${PREFIX}/quick-phrases`)
  return res.data || []
}

export const createQuickPhrase = async (
  phrase: Omit<QuickPhrase, 'id'>,
): Promise<{ success: boolean; data: QuickPhrase; message: string }> => {
  const res = await post<{ success: boolean; data: QuickPhrase; message: string }>(`${PREFIX}/quick-phrases`, phrase)
  if (!res.success) throw new Error(res.message || '添加快捷短语失败')
  return res
}

export const updateQuickPhrase = async (
  id: number,
  phrase: Omit<QuickPhrase, 'id'>,
): Promise<{ success: boolean; data: QuickPhrase; message: string }> => {
  const res = await put<{ success: boolean; data: QuickPhrase; message: string }>(`${PREFIX}/quick-phrases/${id}`, phrase)
  if (!res.success) throw new Error(res.message || '更新快捷短语失败')
  return res
}

export const deleteQuickPhrase = async (id: number): Promise<{ success: boolean; message: string }> => {
  const res = await del<{ success: boolean; message: string }>(`${PREFIX}/quick-phrases/${id}`)
  if (!res.success) throw new Error(res.message || '删除快捷短语失败')
  return res
}

// ==================== 购买前聊天记录导出 ====================

/** 导出任务进度 */
export interface ChatExportStatus {
  taskId: string
  status: 'running' | 'completed' | 'failed'
  phase: string
  conversationsTotal: number
  conversationsDone: number
  messagesCollected: number
  pagesFetched: number
  message: string
  fileName: string
}

/** 启动购买前聊天记录导出任务（时间段按北京时间解析） */
export const startChatExport = async (
  accountId: string,
  itemId: string,
  startTime: string,
  endTime: string,
): Promise<{ success: boolean; message?: string; data?: { taskId: string } }> => {
  return post<{ success: boolean; message?: string; data: { taskId: string } }>(
    `${PREFIX}/export-pre-purchase/${accountId}`,
    { item_id: itemId, start_time: startTime, end_time: endTime },
  )
}

/** 查询导出任务进度（前端轮询） */
export const getChatExportStatus = async (
  accountId: string,
  taskId: string,
): Promise<ChatExportStatus | null> => {
  const res = await get<{ success: boolean; message?: string; data: ChatExportStatus }>(
    `${PREFIX}/export-pre-purchase/status/${accountId}/${taskId}`,
  )
  if (!res.success) throw new Error(res.message || '查询导出进度失败')
  return res.data
}

/**
 * 下载导出的 Excel 文件（fetch → Blob，避免 axios 拦截器处理二进制流）
 * 返回文件 Blob 与后端生成的展示文件名（Content-Disposition 解析，取不到时兜底）
 */
export const downloadChatExport = async (
  accountId: string,
  taskId: string,
): Promise<{ blob: Blob; fileName: string }> => {
  const token = localStorage.getItem('auth_token')
  const response = await fetch(
    `${PREFIX}/export-pre-purchase/download/${encodeURIComponent(accountId)}/${encodeURIComponent(taskId)}`,
    { headers: token ? { Authorization: `Bearer ${token}` } : undefined },
  )
  if (!response.ok) {
    // 业务错误体为 JSON（ApiResponse），解析出 message 提示
    let message = `下载失败（HTTP ${response.status}）`
    try {
      const body = await response.json()
      if (body?.message) message = body.message
    } catch {
      // 非 JSON 错误体，保留默认提示
    }
    throw new Error(message)
  }
  // 文件名按 RFC 5987 编码在 filename*=UTF-8''... 中
  let fileName = `购买前聊天记录_${taskId.slice(0, 8)}.xlsx`
  const disposition = response.headers.get('Content-Disposition') || ''
  const match = /filename\*=UTF-8''([^;]+)/i.exec(disposition)
  if (match?.[1]) {
    try {
      fileName = decodeURIComponent(match[1])
    } catch {
      // 编码异常时使用兜底名
    }
  }
  return { blob: await response.blob(), fileName }
}

// ==================== WebSocket 实时推送 ====================

/** WebSocket 推送消息（新消息事件 / 已读回执） */
export interface WsPushMessage {
  event: 'new_message' | 'message_read' | 'connected' | 'pong'
  cid?: string
  account_id?: string
  message?: ChatMessage
  /** 已读回执：被读消息 ID 列表 */
  messageIds?: string[]
  /** 已读回执：是否已读 */
  read?: boolean
}

/**
 * 获取在线聊天(新) WebSocket 基础地址
 *
 * 使用当前页面同源地址，通过代理转发到backend-web：
 * - 开发环境：Vite proxy (ws:true) 代理到 localhost:8089
 * - 生产环境：Nginx 反代到 backend-web:8089
 */
function getChatNewWsBaseUrl(): string {
  const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:'
  const host = window.location.host
  return `${protocol}//${host}`
}

/**
 * 创建在线聊天(新) WebSocket 连接
 *
 * 连接后会实时接收 IM 推送的新消息
 * 通过查询参数携带登录令牌进行鉴权（浏览器 WebSocket 无法设置请求头）
 */
export function createChatNewWebSocket(accountId: string): WebSocket {
  const wsBase = getChatNewWsBaseUrl()
  const token = localStorage.getItem('auth_token') || ''
  const url = `${wsBase}/api/v1/chat-new/ws/${encodeURIComponent(accountId)}?token=${encodeURIComponent(token)}`
  return new WebSocket(url)
}
