import type { ChatMessage } from '@/api/wrappers/chat';
import { logger } from '@/lib/logger';
import { AppState, type AppStateStatus } from 'react-native';

const HEARTBEAT_INTERVAL = 20000;
const RECONNECT_BASE_DELAY = 3000;
const RECONNECT_MAX_DELAY = 30000;
const RECONNECT_MAX_RETRIES = 10;

type MessageListener = (accountId: string, cid: string, message: ChatMessage) => void;
type StatusListener = (accountId: string, connected: boolean) => void;

/** 买家已读回执：read=true 表示对方已读 */
export interface ReadReceipt {
  messageIds: string[];
  read: boolean;
  time: number;
}

type ReadListener = (accountId: string, cid: string, receipt: ReadReceipt) => void;

interface WsConnection {
  ws: WebSocket;
  heartbeatTimer: ReturnType<typeof setInterval> | null;
  reconnectTimer: ReturnType<typeof setTimeout> | null;
  closed: boolean;
  retryCount: number;
}

class WsManager {
  private connections = new Map<string, WsConnection>();
  private messageListeners = new Set<MessageListener>();
  private statusListeners = new Set<StatusListener>();
  private readListeners = new Set<ReadListener>();
  private serverUrl: string | null = null;
  private token: string | null = null;
  private activeCid: string | null = null;
  private appStateSub: { remove: () => void } | null = null;
  /** 各会话最近一次已读回执的时间戳（毫秒），用于离开聊天页期间收到的回执 */
  private readReceiptCache = new Map<string, number>();

  constructor() {
    // 前台恢复时重连所有掉线的账号（重试耗尽后 WS 不会自行恢复）
    this.appStateSub = AppState.addEventListener(
      'change',
      this.handleAppStateChange,
    );
  }

  private handleAppStateChange = (state: AppStateStatus) => {
    if (state !== 'active') return;
    for (const [accountId, conn] of this.connections) {
      const readyState = conn.ws.readyState;
      const dead =
        conn.closed === false &&
        (readyState === WebSocket.CLOSED || readyState === WebSocket.CLOSING);
      const stuckConnecting =
        conn.closed === false &&
        readyState === WebSocket.CONNECTING &&
        conn.retryCount > 0;
      if (dead || stuckConnecting) {
        logger.info('WS', `前台恢复，重连: accountId=${accountId}`);
        this.connections.delete(accountId);
        this.connect(accountId, 0);
      }
    }
  };

  configure(serverUrl: string, token: string) {
    this.serverUrl = serverUrl;
    this.token = token;
  }

  setActiveCid(cid: string | null) {
    this.activeCid = cid;
  }

  getActiveCid() {
    return this.activeCid;
  }

  /** 读取某个会话最后一次已读回执时间（毫秒），没有回执返回 null */
  getLastReadReceipt(accountId: string, cid: string): number | null {
    return this.readReceiptCache.get(`${accountId}:${cid}`) ?? null;
  }

  onMessage(listener: MessageListener): () => void {
    this.messageListeners.add(listener);
    return () => this.messageListeners.delete(listener);
  }

  onStatusChange(listener: StatusListener): () => void {
    this.statusListeners.add(listener);
    return () => this.statusListeners.delete(listener);
  }

  onRead(listener: ReadListener): () => void {
    this.readListeners.add(listener);
    return () => this.readListeners.delete(listener);
  }

  connect(accountId: string, initialRetryCount = 0) {
    if (!this.serverUrl || !this.token) return;
    // 已有连接且未关闭则跳过
    const existing = this.connections.get(accountId);
    if (existing && !existing.closed) return;
    // 清理可能残留的旧连接
    if (existing) this.connections.delete(accountId);

    const wsUrl = this.buildWsUrl(accountId);
    if (!wsUrl) {
      logger.warn('WS', `无法构建 WS URL (serverUrl或token未配置), accountId=${accountId}`);
      return;
    }

    logger.info('WS', `连接中: ${wsUrl.replace(/token=[^&]+/, 'token=***')}`);
    const connection: WsConnection = {
      ws: new WebSocket(wsUrl),
      heartbeatTimer: null,
      reconnectTimer: null,
      closed: false,
      retryCount: initialRetryCount,
    };

    connection.ws.onopen = () => {
      // 连接成功，重置重试计数
      connection.retryCount = 0;
      logger.info('WS', `已连接: accountId=${accountId}`);
      this.notifyStatus(accountId, true);
      connection.heartbeatTimer = setInterval(() => {
        if (connection.ws.readyState === WebSocket.OPEN) {
          connection.ws.send(JSON.stringify({ type: 'ping' }));
        }
      }, HEARTBEAT_INTERVAL);
    };

    connection.ws.onmessage = (event) => {
      try {
        const data = JSON.parse(event.data);
        // 后端事件字段为 event（旧版部分服务用 type），两者兼容
        const eventName = data.event || data.type;
        if (eventName === 'new_message' && data.cid && data.message) {
          logger.debug('WS', `新消息: accountId=${accountId} cid=${data.cid}`);
          this.messageListeners.forEach((fn) =>
            fn(accountId, data.cid, data.message as ChatMessage),
          );
        } else if (eventName === 'message_read' && data.cid) {
          const receipt: ReadReceipt = {
            messageIds: Array.isArray(data.messageIds) ? data.messageIds : [],
            read: data.read !== false,
            time: Number(data.time) || 0,
          };
          logger.info('WS', `已读回执: accountId=${accountId} cid=${data.cid} read=${receipt.read}`);
          if (receipt.read) {
            // 回执时间可能是秒级时间戳，统一成毫秒缓存，供进入聊天页时补算已读
            const rawTime = receipt.time > 0 ? receipt.time : Date.now();
            const milliTime = rawTime < 1e12 ? rawTime * 1000 : rawTime;
            this.readReceiptCache.set(`${accountId}:${data.cid}`, milliTime);
          }
          this.readListeners.forEach((fn) => fn(accountId, data.cid, receipt));
        }
      } catch (e) {
        logger.warn('WS', `消息解析失败: ${(e as Error).message}`);
      }
    };

    connection.ws.onclose = (event) => {
      logger.warn('WS', `连接关闭: accountId=${accountId} code=${event.code} reason=${event.reason || '无'}`);
      if (connection.heartbeatTimer) {
        clearInterval(connection.heartbeatTimer);
        connection.heartbeatTimer = null;
      }
      this.notifyStatus(accountId, false);

      if (connection.closed) return;
      if (event.code === 4401 || event.code === 4403) {
        logger.warn('WS', `认证失败(${event.code})，不再重连: accountId=${accountId}`);
        return;
      }

      // 指数退避：delay = base * 2^retry，上限 maxDelay
      const delay = Math.min(
        RECONNECT_BASE_DELAY * Math.pow(2, connection.retryCount),
        RECONNECT_MAX_DELAY,
      );
      connection.retryCount++;

      if (connection.retryCount > RECONNECT_MAX_RETRIES) {
        logger.error('WS', `达到最大重试次数(${RECONNECT_MAX_RETRIES})，停止重连: accountId=${accountId}`);
        return;
      }

      logger.info('WS', `${delay}ms 后重连 (第${connection.retryCount}次): accountId=${accountId}`);
      const nextRetryCount = connection.retryCount;
      connection.reconnectTimer = setTimeout(() => {
        this.connections.delete(accountId);
        this.connect(accountId, nextRetryCount);
      }, delay);
    };

    connection.ws.onerror = () => {
      // onclose will handle reconnection
    };

    this.connections.set(accountId, connection);
  }

  disconnect(accountId: string) {
    const conn = this.connections.get(accountId);
    if (!conn) return;
    conn.closed = true;
    if (conn.heartbeatTimer) clearInterval(conn.heartbeatTimer);
    if (conn.reconnectTimer) clearTimeout(conn.reconnectTimer);
    conn.ws.close();
    this.connections.delete(accountId);
    this.notifyStatus(accountId, false);
  }

  disconnectAll() {
    for (const id of this.connections.keys()) {
      this.disconnect(id);
    }
  }

  isConnected(accountId: string): boolean {
    const conn = this.connections.get(accountId);
    return conn?.ws.readyState === WebSocket.OPEN;
  }

  private buildWsUrl(accountId: string): string | null {
    if (!this.serverUrl || !this.token) return null;
    let url = this.serverUrl;
    if (url.startsWith('https://')) {
      url = `wss://${url.slice(8)}`;
    } else if (url.startsWith('http://')) {
      url = `ws://${url.slice(7)}`;
    } else if (!url.startsWith('ws://') && !url.startsWith('wss://')) {
      url = `ws://${url}`;
    }
    return `${url}/api/v1/chat-new/ws/${accountId}?token=${encodeURIComponent(this.token)}`;
  }

  private notifyStatus(accountId: string, connected: boolean) {
    this.statusListeners.forEach((fn) => fn(accountId, connected));
  }
}

export const wsManager = new WsManager();
