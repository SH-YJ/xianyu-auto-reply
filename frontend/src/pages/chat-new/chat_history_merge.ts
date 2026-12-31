/** 聊天历史合并：消息 ID 优先，只有无 ID 的本地发送占位允许按内容对齐。 */
import type { ChatMessage, Conversation } from '@/api/chat/chatNew'

export const toTimestampMs = (timestamp: number) =>
  timestamp < 1_000_000_000_000 ? timestamp * 1000 : timestamp

/** failed=false 是本地发送结果的标记；服务端历史消息没有该字段。 */
const isLocalPlaceholder = (message: ChatMessage) =>
  !message.messageId && message.isSelf && message.failed === false

const matchesPlaceholder = (message: ChatMessage, placeholder: ChatMessage) =>
  message.isSelf && message.type === placeholder.type &&
  message.text === placeholder.text &&
  message.images.length === placeholder.images.length &&
  message.images.every((url, index) => url === placeholder.images[index]) &&
  Math.abs(toTimestampMs(message.time) - toTimestampMs(placeholder.time)) < 5000

/** 合并两组消息，优先保留 latest 中同 ID 的记录，保留不同 ID 的真实消息。 */
export function mergeMessages(latest: ChatMessage[], existing: ChatMessage[]): ChatMessage[] {
  const identified = new Map<string, ChatMessage>()
  const unidentified = new Set<ChatMessage>()
  for (const message of [...latest, ...existing]) {
    if (message.messageId) {
      const stored = identified.get(message.messageId)
      if (!stored) {
        identified.set(message.messageId, message)
      } else if (!stored.cardView && message.cardView) {
        // 交易卡片视角标注保留：cardView 来自 bizTag.taskName 尾部（senderUserId
        // 不可靠），且只有实时推送路径的报文带 bizTag，HTTP 历史接口的 extension
        // 可能拿不到（cardView 为 null/undefined）。同 ID 消息「先到先得」时，
        // 若先到的版本（如历史覆盖）丢了 cardView 而后到的版本（实时推送）有值，
        // 只回补 cardView 字段，其余字段仍按原优先级，避免合并后卡片归属翻回左对齐。
        // 类型上 cardView 仅可能为 'seller' | 'buyer' | null | undefined，
        // 这两个判空条件恰好筛出「无值」与「有值」两种状态。
        identified.set(message.messageId, { ...stored, cardView: message.cardView })
      }
    } else {
      unidentified.add(message)
    }
  }
  const merged = [...identified.values()]
  const matchedIds = new Set<string>()
  for (const message of unidentified) {
    const match = isLocalPlaceholder(message) && merged.find((candidate) =>
      candidate.messageId && !matchedIds.has(candidate.messageId) &&
      matchesPlaceholder(candidate, message),
    )
    if (match) {
      // 一条服务端消息只能替换一个本地占位，不能吞掉连续发送的相同内容。
      matchedIds.add(match.messageId)
    } else {
      merged.push(message)
    }
  }
  return merged.sort((a, b) => toTimestampMs(a.time) - toTimestampMs(b.time))
}

/** 实时推送和发送结果使用同一套去重规则，回填占位消息的真实 ID。 */
export const appendMsg = (messages: ChatMessage[], message: ChatMessage) =>
  mergeMessages([message], messages)

/**
 * 会话列表唯一的排序规则：按最后一条消息的时间倒序，时间相同保持原有先后。
 * 平台按会话 modifyTime 返回（已读、清未读都会刷新），与界面展示的消息时间并不一致，
 * 所以任何拿到或改动会话列表的地方都要用它重排，否则旧消息会排在新消息上面。
 */
export const sortConversations = (list: Conversation[]) =>
  [...list].sort((a, b) => toTimestampMs(b.lastMessageTime) - toTimestampMs(a.lastMessageTime))

/**
 * 合并两段已加载范围的平台排序边界，取最小值。
 * null 表示其中一段无法确定，合并后整体也无法确定；undefined 表示这一段还没有加载过任何页。
 */
export const mergeSortBounds = (a?: number | null, b?: number | null): number | null => {
  if (a === undefined) return b ?? null
  if (b === undefined) return a
  return a === null || b === null ? null : Math.min(a, b)
}

/** 按会话 ID 合并，并保留 HTTP 请求期间收到的更新实时摘要。 */
export function mergeConversations(latest: Conversation[], existing: Conversation[]): Conversation[] {
  const merged = new Map(existing.map((conversation) => [conversation.cid, conversation]))
  for (const conversation of latest) {
    const previous = merged.get(conversation.cid)
    merged.set(conversation.cid, previous &&
      toTimestampMs(previous.lastMessageTime) > toTimestampMs(conversation.lastMessageTime)
      ? { ...conversation, lastMessageTime: previous.lastMessageTime,
        lastMessageSummary: previous.lastMessageSummary, unreadCount: previous.unreadCount }
      : conversation)
  }
  return sortConversations([...merged.values()])
}
