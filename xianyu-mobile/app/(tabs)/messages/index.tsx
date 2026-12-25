import { useState, useEffect, useCallback, useRef } from 'react';
import {
  View,
  Text,
  StyleSheet,
  FlatList,
  Pressable,
  RefreshControl,
  TextInput,
  Image,
  Alert,
  Modal,
  ActivityIndicator,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useRouter, useFocusEffect } from 'expo-router';
import { useColorScheme } from 'react-native';
import { EmptyState, Loading, SwipeableRow } from '@/components/ui';
import {
  MessageCircle,
  UserX,
  Search,
  CheckCheck,
  RefreshCw,
  ChevronDown,
  Check,
  X,
} from 'lucide-react-native';
import { colors, spacing, typography, radius } from '@/lib/theme';
import { getStatusMeta, toneColors } from '@/lib/orderStatus';
import { useConfigStore } from '@/stores/config';
import { useAuthStore } from '@/stores/auth';
import { getServerUrl, getToken } from '@/lib/config';
import { getAllBuyerRemarks, buyerRemarkKey } from '@/lib/chatRemarks';
import { wsManager } from '@/lib/ws';
import { useChatAccountStore, readStoredChatAccountId } from '@/stores/chatAccount';
import {
  getChatAccounts,
  getConversations,
  connectAccount,
  cleanAllUnread,
  queryUserInfos,
  getConversationOrderStatuses,
  type ChatAccount,
  type Conversation,
  type ChatMessage,
  type UserInfoResult,
} from '@/api/wrappers/chat';

/** 阿里 CDN 图片按尺寸取缩略图，避免列表加载原图 */
function withThumbnail(rawUrl: string, size = 160): string {
  let url = rawUrl;
  if (url.startsWith('//')) url = `https:${url}`;
  if (!url || !/alicdn\.com/i.test(url)) return url;
  if (/_\d+x\d+(?:q\d+)?\.(?:jpg|jpeg|png|webp)$/i.test(url)) return url;
  const [base, query] = url.split('?');
  if (!/\.(?:jpg|jpeg|png|webp)$/i.test(base)) return url;
    return `${base}_${size}x${size}.jpg${query ? `?${query}` : ''}`;
}

const toTimestampMs = (timestamp: number) => (timestamp < 1_000_000_000_000 ? timestamp * 1000 : timestamp);

/**
 * 会话列表唯一的排序规则：按最后一条消息的时间倒序，时间相同保持原有先后。
 * 平台按会话 modifyTime 返回（已读、清未读都会刷新），与界面展示的消息时间并不一致，
 * 所以任何拿到或改动会话列表的地方都要用它重排，否则旧消息会排在新消息上面。
 */
const sortConversations = (list: Conversation[]) =>
  [...list].sort((a, b) => toTimestampMs(b.lastMessageTime) - toTimestampMs(a.lastMessageTime));

/** 列表头部至少要保证这么多条不受后续分页影响（约一屏） */
const SETTLE_COUNT = 20;
/** 一次加载中为保证列表顺序最多自动追加的分页数 */
const MAX_AUTO_PAGES = 4;

/**
 * 按最后消息时间重排后的列表头部是否已确定。
 * 后续各页会话的最后消息时间都不会晚于已加载部分的排序边界（sortBound），
 * 所以第 N 条的消息时间一旦不早于边界，前面就不会再被后续分页改动。
 */
const headSettled = (list: Conversation[], hasMore: boolean, sortBound: number | null) => {
  if (!hasMore || sortBound == null) return true;
  const anchor = list[SETTLE_COUNT - 1];
  return !!anchor && toTimestampMs(anchor.lastMessageTime) >= sortBound;
};

export default function MessagesScreen() {
  const scheme = useColorScheme();
  const dark = scheme === 'dark';
  const c = colors[dark ? 'dark' : 'light'];
  const router = useRouter();
  const serverUrl = useConfigStore((s) => s.serverUrl);
  const token = useAuthStore((s) => s.token);

  const [accounts, setAccounts] = useState<ChatAccount[]>([]);
  const [selectedAccount, setSelectedAccount] = useState<ChatAccount | null>(null);
  const [conversations, setConversations] = useState<Conversation[]>([]);
  // WS 回调里判断"是否为新会话"需要最新列表，state 闭包拿不到
  const conversationsRef = useRef<Conversation[]>([]);
  useEffect(() => {
    conversationsRef.current = conversations;
  }, [conversations]);
  const [searchQuery, setSearchQuery] = useState('');
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [wsConnected, setWsConnected] = useState(false);
  // 账号切换弹层
  const [accountPickerVisible, setAccountPickerVisible] = useState(false);
  // 正在连接中的账号：用于弹层/工具条上的加载动画，并避免重复点击
  const [connectingAccountId, setConnectingAccountId] = useState<string | null>(null);
  const cursorRef = useRef<number | null>(null);
  const hasMoreRef = useRef(true);
  /** 已加载各页的平台排序边界（会话 modifyTime 的最小值），无法确定时为 null */
  const sortBoundRef = useRef<number | null>(null);
  // 会话请求序号：切账号并发时丢弃过期响应
  const convSeqRef = useRef(0);

  // 会话增强信息：最近一单状态、买家头像/昵称
  const [orderStatuses, setOrderStatuses] = useState<Record<string, string>>({});
  const [userInfos, setUserInfos] = useState<Record<string, UserInfoResult>>({});
  // 本地买家备注映射：key = 账号ID:买家ID，展示时优先于闲鱼昵称
  const [remarks, setRemarks] = useState<Record<string, string>>({});
  const [clearingUnread, setClearingUnread] = useState(false);
  const userInfoRef = useRef<Record<string, UserInfoResult>>({});
  // 已发起过头像查询的用户，避免后端昵称为空时每次会话刷新都重复请求
  const avatarTriedRef = useRef<Set<string>>(new Set());
  const orderStatusRef = useRef<{ key: string; at: number }>({ key: '', at: 0 });

  const loadAccounts = useCallback(async () => {
    try {
      const [list, storedAccountId] = await Promise.all([
        getChatAccounts(),
        readStoredChatAccountId(),
      ]);
      setAccounts(list);
      setSelectedAccount((prev) => {
        if (prev) return prev; // 已有选中账号，不覆盖
        if (list.length === 0) return null;
        // 优先恢复上次选择的账号，账号已不存在时回退到第一个
        return list.find((acc) => acc.account_id === storedAccountId) ?? list[0];
      });
    } catch (e) {
      console.error('加载账号失败', e);
    }
  }, []);

  const loadRemarks = useCallback(async () => {
    const map = await getAllBuyerRemarks();
    setRemarks(map);
  }, []);

  const loadConversations = useCallback(
    // 首次加载/刷新会把列表头部补稳定；滚动加载只追加一页
    async (append: boolean, autoPages = append ? 0 : MAX_AUTO_PAGES) => {
      if (!selectedAccount) return;
      if (append && !hasMoreRef.current) return;
      // 请求序号：快速切账号 A→B 时丢弃 A 的过期响应，避免 A 的会话显示在 B 名下
      const seq = ++convSeqRef.current;
      const targetAccountId = selectedAccount.account_id;

      try {
        if (!append) setRefreshing(true);
        else setLoadingMore(true);

        const resp = await getConversations(
          targetAccountId,
          append ? cursorRef.current : null,
        );
        if (convSeqRef.current !== seq) return; // 已切到别的账号，丢弃本次响应

        /** 追加：已有的会话保留实时推送更新的摘要，只补上这一页里新的会话 */
        const mergePage = (prev: Conversation[]) => {
          const known = new Set(prev.map((conv) => conv.cid));
          return sortConversations([...prev, ...resp.conversations.filter((conv) => !known.has(conv.cid))]);
        };
        const list = append ? mergePage(conversationsRef.current) : sortConversations(resp.conversations);
        setConversations(append ? mergePage : list);
        // 已加载范围的平台排序边界取最小值；任一段无法确定（null）时整体也无法确定
        const pageBound = resp.sortBound ?? null;
        sortBoundRef.current = !append ? pageBound
          : sortBoundRef.current == null || pageBound == null ? null
          : Math.min(sortBoundRef.current, pageBound);
        cursorRef.current = resp.nextCursor;
        hasMoreRef.current = resp.hasMore;
        // 被已读等操作顶上来的旧会话沉下去后，更新的会话可能还在后面的分页里：
        // 头部未稳定时自动追加一页，保证最上面的就是最新消息的会话
        if (autoPages > 0 && !headSettled(list, resp.hasMore, sortBoundRef.current)) {
          await loadConversations(true, autoPages - 1);
        }
      } catch (e) {
        if (convSeqRef.current === seq) console.error('加载会话失败', e);
      } finally {
        if (convSeqRef.current === seq) {
          setLoading(false);
          setRefreshing(false);
          setLoadingMore(false);
        }
      }
    },
    [selectedAccount],
  );

  // 会话列表订单状态：展示每个会话最近一单，无订单则不展示
  useEffect(() => {
    if (!selectedAccount || conversations.length === 0) {
      setOrderStatuses({});
      return;
    }
    const accountId = selectedAccount.account_id;
    const key = `${accountId}|${conversations.map((cv) => cv.cid).join(',')}`;
    const now = Date.now();
    // 同一批会话 5 秒内不重复请求，避免 WS 高频消息造成状态反复拉取
    if (orderStatusRef.current.key === key && now - orderStatusRef.current.at < 5000) return;
    orderStatusRef.current = { key, at: now };
    let cancelled = false;
    getConversationOrderStatuses(
      accountId,
      conversations.slice(0, 300).map((cv) => ({
        cid: cv.cid,
        // 后端字段为 snake_case，用于「买家 + 商品」兜底匹配
        buyer_id: cv.otherUserId,
        item_id: cv.itemId,
      })),
    )
      .then((map) => {
        if (!cancelled) setOrderStatuses(map);
      })
      .catch(() => {
        // 订单状态拉取失败不影响会话列表
      });
    return () => {
      cancelled = true;
    };
  }, [selectedAccount, conversations]);

  // 买家头像：后端逐个调用 mtop，按每批 3 个补齐并缓存
  useEffect(() => {
    if (!selectedAccount) return;
    const queries: { userId: string; cid: string }[] = [];
    const seen = new Set<string>();
    for (const conv of conversations) {
      if (!conv.cid || !conv.otherUserId || conv.otherUserAvatar) continue;
      if (seen.has(conv.otherUserId) || avatarTriedRef.current.has(conv.otherUserId)) continue;
      const cached = userInfoRef.current[conv.otherUserId];
      if (cached?.avatar && cached?.nick) continue;
      seen.add(conv.otherUserId);
      queries.push({ userId: conv.otherUserId, cid: conv.cid });
    }
    if (queries.length === 0) return;
    const accountId = selectedAccount.account_id;
    let cancelled = false;
    (async () => {
      for (let i = 0; i < queries.length; i += 3) {
        if (cancelled) break;
        const batch = queries.slice(i, i + 3);
        try {
          const infos = await queryUserInfos(accountId, batch);
          // 无论是否返回信息都标记已尝试；请求异常则不标记，下次会话刷新时重试
          batch.forEach((q) => avatarTriedRef.current.add(q.userId));
          if (cancelled || Object.keys(infos).length === 0) continue;
          userInfoRef.current = { ...userInfoRef.current, ...infos };
          setUserInfos(userInfoRef.current);
        } catch {
          // 单批失败不影响后续批次
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [selectedAccount, conversations]);

  // 配置并连接 WebSocket
  useEffect(() => {
    if (!serverUrl || !token) return;
    const url = serverUrl;
    wsManager.configure(url, token);
  }, [serverUrl, token]);

  // 选中账号同步到全局：其他页面（如「我发布的」）默认按该账号筛选
  const setChatAccount = useChatAccountStore((s) => s.setAccount);
  useEffect(() => {
    if (!selectedAccount) return;
    setChatAccount(
      selectedAccount.account_id,
      selectedAccount.remark || selectedAccount.display_name || selectedAccount.account_id,
    );
  }, [selectedAccount, setChatAccount]);

  // 选中账号时连接 WS
  useEffect(() => {
    if (!selectedAccount || !serverUrl || !token) return;    setWsConnected(false);
    wsManager.connect(selectedAccount.account_id);

    const unsub = wsManager.onStatusChange((accountId, connected) => {
      if (accountId === selectedAccount.account_id) {
        setWsConnected(connected);
      }
    });
    return () => {
      unsub();
      wsManager.disconnect(selectedAccount.account_id);
    };
  }, [selectedAccount, serverUrl, token]);

  // 监听 WS 新消息 → 更新会话列表
  useEffect(() => {
    if (!selectedAccount) return;
    const accountId = selectedAccount.account_id;
    let enrichTimer: ReturnType<typeof setTimeout> | null = null;

    /** 新会话由 WS 首条消息带回，缺少商品信息：重新拉取列表补齐 */
    const enrichConversation = async (cid: string, attempt = 0) => {
      try {
        const resp = await getConversations(accountId, null);
        const target = resp.conversations.find((conv) => conv.cid === cid);
        if (target) {
          setConversations((prev) => sortConversations(prev.map((conv) =>
            conv.cid === cid ? { ...target, unreadCount: conv.unreadCount } : conv,
          )));
          return;
        }
      } catch {
        // 落到下方重试逻辑
      }
      // 后端可能还没落库，最多再补两次
      if (attempt < 2) {
        enrichTimer = setTimeout(() => void enrichConversation(cid, attempt + 1), 1500);
      }
    };

    const unsub = wsManager.onMessage((wsAccountId, cid, message) => {
      if (wsAccountId !== accountId) return;
      const isNewConversation = !conversationsRef.current.some((conv) => conv.cid === cid);

      setConversations((prev) => {
        const idx = prev.findIndex((conv) => conv.cid === cid);
        const summary =
          message.type === 'image' ? '[图片]' :
          message.type === 'card' ? '[卡片]' :
          message.text;
        // 推送没带时间时按到达时间处理
        const time = message.time || Date.now();
        // 断线补推、乱序到达的旧消息不改变会话的最后一条消息，也不能把会话顶到最前
        if (idx >= 0 && toTimestampMs(time) < toTimestampMs(prev[idx].lastMessageTime)) return prev;
        if (idx < 0) {
          // 新会话：在消息列表中不存在，创建一条最小化会话条目
          const newConv: Conversation = {
            cid,
            rawCid: cid,
            otherUserId: message.senderId || '',
            otherUserName: message.senderName || message.senderId || '未知用户',
            otherUserAvatar: '',
            itemTitle: '',
            lastMessageSummary: summary,
            lastMessageTime: time,
            unreadCount: cid === wsManager.getActiveCid() ? 0 : 1,
          };
          return sortConversations([newConv, ...prev]);
        }

        const updated: Conversation = {
          ...prev[idx],
          lastMessageSummary: summary,
          lastMessageTime: time,
          unreadCount: cid === wsManager.getActiveCid() ? 0 : prev[idx].unreadCount + 1,
        };
        // 位置由最后一条消息的时间决定，而不是一律置顶
        return sortConversations(prev.map((conv, i) => (i === idx ? updated : conv)));
      });

      if (isNewConversation) {
        if (enrichTimer) clearTimeout(enrichTimer);
        enrichTimer = setTimeout(() => void enrichConversation(cid), 800);
      }
    });
    return () => {
      unsub();
      if (enrichTimer) clearTimeout(enrichTimer);
    };
  }, [selectedAccount]);

  // 切回消息 tab 时重新加载账号列表（用户可能在账号管理添加了新账号）
  useFocusEffect(useCallback(() => { loadAccounts(); void loadRemarks(); }, [loadAccounts, loadRemarks]));

  useEffect(() => {
    if (selectedAccount) {
      setLoading(true);
      cursorRef.current = null;
      hasMoreRef.current = true;
      loadConversations(false);
    } else {
      // 无聊天账号时收口 loading，否则新用户卡在"加载会话..."转圈、空态引导不可达
      setLoading(false);
    }
  }, [selectedAccount, loadConversations]);

  /** 连接成功后同步本地账号列表的在线状态 */
  const markConnected = useCallback((accountId: string) => {
    setAccounts((prev) =>
      prev.map((item) => (item.account_id === accountId ? { ...item, connected: true } : item)),
    );
    setSelectedAccount((prev) =>
      prev && prev.account_id === accountId ? { ...prev, connected: true } : prev,
    );
  }, []);

  // 启动/记住的账号未连接时自动连接一次，避免首次进入必须手动切账号
  const autoConnectRef = useRef<string | null>(null);
  useEffect(() => {
    if (!selectedAccount || selectedAccount.connected) return;
    const accountId = selectedAccount.account_id;
    if (autoConnectRef.current === accountId) return;
    autoConnectRef.current = accountId;
    setConnectingAccountId(accountId);
    connectAccount(accountId)
      .then(() => markConnected(accountId))
      .catch((e) => {
        console.error('自动连接账号失败', e);
        // 失败后允许下次进入重试
        autoConnectRef.current = null;
      })
      .finally(() => setConnectingAccountId(null));
  }, [selectedAccount, markConnected]);

  async function handleSelectAccount(acc: ChatAccount) {
    if (connectingAccountId) return;
    let nextAccount = acc;
    if (!acc.connected) {
      setConnectingAccountId(acc.account_id);
      autoConnectRef.current = acc.account_id;
      try {
        await connectAccount(acc.account_id);
        nextAccount = { ...acc, connected: true };
        markConnected(acc.account_id);
      } catch (e) {
        console.error('连接失败', e);
        autoConnectRef.current = null;
        Alert.alert('连接失败', '账号连接失败，请稍后重试');
        return;
      } finally {
        setConnectingAccountId(null);
      }
    }
    // 先断开旧账号 WS
    if (selectedAccount) {
      wsManager.disconnect(selectedAccount.account_id);
    }
    setSelectedAccount(nextAccount);
  }

  function handleOpenConversation(conv: Conversation) {
    // 清除该会话未读
    setConversations((prev) =>
      prev.map((c) => (c.cid === conv.cid ? { ...c, unreadCount: 0 } : c)),
    );
    wsManager.setActiveCid(conv.cid);

    router.push({
      pathname: '/chat/[id]',
      params: {
        id: conv.cid,
        account_id: selectedAccount?.account_id ?? '',
        name:
          conv.otherUserName ||
          userInfos[conv.otherUserId]?.nick ||
          conv.otherUserId,
        buyer_id: conv.otherUserId,
        // 客户订单按 买家+商品 兜底匹配 / 发码发券绑定商品
        item_id: conv.itemId ?? '',
        // 聊天页顶部商品信息
        item_title: conv.itemTitle ?? '',
        item_image: conv.itemImage ?? '',
        item_price: conv.itemPrice ?? '',
      },
    });
  }

  const totalUnread = conversations.reduce((sum, cv) => sum + (cv.unreadCount || 0), 0);

  async function handleCleanUnread() {
    if (!selectedAccount || clearingUnread) return;
    setClearingUnread(true);
    try {
      await cleanAllUnread(selectedAccount.account_id);
      setConversations((prev) => prev.map((cv) => ({ ...cv, unreadCount: 0 })));
      Alert.alert('已清除', '已清除该账号在闲鱼的全部未读');
    } catch (e) {
      Alert.alert('清除未读失败', (e as Error).message);
    } finally {
      setClearingUnread(false);
    }
  }

  function formatTime(ts: number): string {
    if (!ts) return '';
    const d = new Date(ts);
    const now = new Date();
    const diff = now.getTime() - d.getTime();
    if (diff < 60000) return '刚刚';
    if (diff < 3600000) return `${Math.floor(diff / 60000)}分钟前`;
    if (d.toDateString() === now.toDateString()) {
      return `${d.getHours().toString().padStart(2, '0')}:${d
        .getMinutes()
        .toString()
        .padStart(2, '0')}`;
    }
    return `${d.getMonth() + 1}/${d.getDate()}`;
  }

  // 会话项渲染（useCallback 稳定引用，避免 WS 高频消息导致全列表重渲染）
  const renderConversation = useCallback(
    ({ item }: { item: Conversation }) => {
      const unread = item.unreadCount > 0;
      const info = userInfos[item.otherUserId];
      const remark = selectedAccount
        ? remarks[buyerRemarkKey(selectedAccount.account_id, item.otherUserId)]
        : '';
      const name = remark || item.otherUserName || info?.nick || item.otherUserId || '未知用户';
      const avatar = item.otherUserAvatar || info?.avatar || '';
      const status = orderStatuses[item.cid];
      const orderMeta = status ? getStatusMeta(status) : null;
      const tc = orderMeta ? toneColors(orderMeta.tone, dark) : null;
      return (
        <SwipeableRow
          onPress={() => handleOpenConversation(item)}
          actions={[
            { label: '标记已读', bg: c.info, onPress: () => setConversations((prev) => prev.map((cv) => (cv.cid === item.cid ? { ...cv, unreadCount: 0 } : cv))) },
            { label: '删除', bg: c.error, onPress: () => setConversations((prev) => prev.filter((cv) => cv.cid !== item.cid)) },
          ]}
        >
          <View
            style={[
              styles.convItem,
              { backgroundColor: c.surface, borderBottomColor: c.borderLight },
            ]}
          >
            {avatar ? (
              <Image source={{ uri: avatar }} style={styles.convAvatar} />
            ) : (
              <View style={[styles.convAvatar, styles.avatarFallback, { backgroundColor: c.primary }]}>
                <Text style={styles.convAvatarText}>{name.charAt(0)}</Text>
              </View>
            )}
            <View style={styles.convContent}>
              <View style={styles.convHeader}>
                <View style={styles.convNameRow}>
                  <Text
                    style={[styles.convName, { color: c.text }, unread && { fontWeight: '700' }]}
                    numberOfLines={1}
                  >
                    {name}
                  </Text>
                  {orderMeta && tc ? (
                    <View style={[styles.statusPill, { backgroundColor: tc.bg }]}>
                      <Text style={[styles.statusText, { color: tc.fg }]}>{orderMeta.label}</Text>
                    </View>
                  ) : null}
                </View>
              </View>
              <View style={styles.convFooter}>
                <Text
                  style={[styles.convPreview, { color: unread ? c.text : c.textSecondary }]}
                  numberOfLines={1}
                >
                  {/* 最后一条消息是卡片时补上商品名，便于识别 */}
                  {item.lastMessageSummary === '[卡片]' && item.itemTitle
                    ? `[${item.itemTitle}]`
                    : item.lastMessageSummary || '暂无消息'}
                </Text>
                {unread && (
                  <View style={[styles.unreadBadge, { backgroundColor: c.error }]}>
                    <Text style={styles.unreadText}>
                      {item.unreadCount > 99 ? '99+' : item.unreadCount}
                    </Text>
                  </View>
                )}
              </View>
              <Text style={[styles.convTime, { color: unread ? c.primary : c.textMuted }]}>
                {formatTime(item.lastMessageTime)}
              </Text>
            </View>
            {item.itemImage ? (
              <Image
                source={{ uri: withThumbnail(item.itemImage) }}
                style={[styles.itemImage, { backgroundColor: c.surfaceAlt }]}
              />
            ) : null}
          </View>
        </SwipeableRow>
      );
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [selectedAccount?.account_id, orderStatuses, userInfos, remarks, dark, c.primary, c.primaryLight, c.surface, c.surfaceAlt, c.borderLight, c.text, c.textMuted, c.textSecondary, c.error, c.info],
  );

  if (loading) {
    return (
      <SafeAreaView style={[styles.container, { backgroundColor: c.background }]}>
        <Loading label="加载会话..." />
      </SafeAreaView>
    );
  }

  return (
    <SafeAreaView style={[styles.container, { backgroundColor: c.background }]}>
      {/* 工具条：账号切换按钮 + 搜索 + 已读 + 刷新 */}
      <View style={styles.toolbar}>
        <Pressable
          onPress={() => setAccountPickerVisible(true)}
          accessibilityRole="button"
          accessibilityLabel="切换账号"
          style={({ pressed }) => [
            styles.accountBtn,
            { backgroundColor: c.surface, borderColor: c.border, opacity: pressed ? 0.7 : 1 },
          ]}
        >
          {connectingAccountId ? (
            <ActivityIndicator size="small" color={c.primary} />
          ) : (
            <View
              style={[
                styles.accountDot,
                { backgroundColor: wsConnected ? c.success : c.textMuted },
              ]}
            />
          )}
          <Text style={[styles.accountBtnText, { color: c.text }]} numberOfLines={1}>
            {connectingAccountId
              ? '连接中...'
              : selectedAccount
                ? selectedAccount.remark || selectedAccount.display_name || selectedAccount.account_id
                : '选择账号'}
          </Text>
          <ChevronDown size={14} stroke={c.textMuted} />
        </Pressable>

        <View style={[styles.searchBox, { backgroundColor: c.surface, borderColor: c.border }]}>
          <Search size={16} stroke={c.textMuted} />
          <TextInput
            value={searchQuery}
            onChangeText={setSearchQuery}
            placeholder="搜索会话 / 买家"
            placeholderTextColor={c.textMuted}
            style={[styles.searchInput, { color: c.text }]}
          />
          {searchQuery ? (
            <Pressable onPress={() => setSearchQuery('')} hitSlop={10} accessibilityLabel="清空搜索">
              <X size={14} stroke={c.textMuted} />
            </Pressable>
          ) : null}
        </View>

        <Pressable
          onPress={handleCleanUnread}
          disabled={clearingUnread || totalUnread === 0}
          accessibilityLabel="清除全部未读"
          style={({ pressed }) => [
            styles.iconBtn,
            {
              backgroundColor: c.surface,
              borderColor: c.border,
              opacity: clearingUnread || totalUnread === 0 ? 0.4 : pressed ? 0.7 : 1,
            },
          ]}
        >
          <CheckCheck size={17} stroke={c.textSecondary} />
        </Pressable>

        <Pressable
          onPress={() => loadConversations(false)}
          accessibilityLabel="刷新会话"
          style={({ pressed }) => [
            styles.iconBtn,
            { backgroundColor: c.surface, borderColor: c.border, opacity: pressed ? 0.7 : 1 },
          ]}
        >
          <RefreshCw size={16} stroke={c.textSecondary} />
        </Pressable>
      </View>

      {/* 账号切换弹层 */}
      <Modal
        visible={accountPickerVisible}
        transparent
        animationType="fade"
        onRequestClose={() => setAccountPickerVisible(false)}
      >
        <Pressable style={styles.pickerOverlay} onPress={() => setAccountPickerVisible(false)}>
          <Pressable style={[styles.pickerCard, { backgroundColor: c.surface }]} onPress={() => {}}>
            <Text style={[styles.pickerTitle, { color: c.textMuted }]}>选择账号</Text>
            {accounts.map((acc) => {
              const active = selectedAccount?.account_id === acc.account_id;
              return (
                <Pressable
                  key={acc.account_id}
                  disabled={!!connectingAccountId}
                  onPress={() => {
                    setAccountPickerVisible(false);
                    handleSelectAccount(acc);
                  }}
                  style={({ pressed }) => [
                    styles.pickerRow,
                    active && { backgroundColor: c.primary + '14' },
                    pressed && { opacity: 0.7 },
                  ]}
                >
                  {connectingAccountId === acc.account_id ? (
                    <ActivityIndicator size="small" color={c.primary} />
                  ) : (
                    <View
                      style={[
                        styles.accountDot,
                        { backgroundColor: acc.connected ? c.success : c.textMuted },
                      ]}
                    />
                  )}
                  <Text style={[styles.pickerName, { color: c.text }]} numberOfLines={1}>
                    {acc.remark || acc.display_name || acc.account_id}
                  </Text>
                  {connectingAccountId === acc.account_id ? (
                    <Text style={[styles.pickerConnecting, { color: c.primary }]}>连接中</Text>
                  ) : active ? (
                    <Check size={16} stroke={c.primary} />
                  ) : null}
                </Pressable>
              );
            })}
            {accounts.length === 0 ? (
              <Text style={[styles.pickerEmpty, { color: c.textMuted }]}>暂无可用账号</Text>
            ) : null}
          </Pressable>
        </Pressable>
      </Modal>

      <FlatList
        data={searchQuery.trim()
          ? conversations.filter((c) => {
              const keyword = searchQuery.trim();
              const remark = selectedAccount
                ? remarks[buyerRemarkKey(selectedAccount.account_id, c.otherUserId)]
                : '';
              return (
                (remark || c.otherUserName || c.otherUserId || '').includes(keyword) ||
                (c.lastMessageSummary || '').includes(keyword)
              );
            })
          : conversations}
        keyExtractor={(item) => item.cid}
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={() => loadConversations(false)} />}
        onEndReached={() => loadConversations(true)}
        onEndReachedThreshold={0.3}
        renderItem={renderConversation}
        ListEmptyComponent={
          accounts.length === 0 ? (
            <EmptyState
              icon={UserX}
              title="没有可用账号"
              message="请先在「我的」页面添加并连接闲鱼账号"
            />
          ) : (
            <EmptyState
              icon={MessageCircle}
              title="暂无会话"
              message="收到新消息后会显示在这里"
            />
          )
        }
        ListFooterComponent={
          loadingMore ? (
            <Text style={[styles.loadingMore, { color: c.textMuted }]}>加载中...</Text>
          ) : null
        }
        contentContainerStyle={conversations.length === 0 ? styles.emptyList : styles.convList}
      />
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1 },
  // 顶部工具条：账号切换 + 搜索 + 已读 + 刷新，单行布局
  toolbar: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    paddingHorizontal: spacing.lg,
    paddingTop: spacing.sm,
    paddingBottom: spacing.sm,
  },
  accountBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    height: 38,
    maxWidth: 132,
    paddingHorizontal: 10,
    borderRadius: radius.full,
    borderWidth: 1,
  },
  accountBtnText: { fontSize: 13, fontWeight: '600', flexShrink: 1 },
  accountDot: { width: 6, height: 6, borderRadius: 3 },
  iconBtn: {
    width: 38,
    height: 38,
    borderRadius: radius.full,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  // 搜索框（胶囊，和按钮同一行）
  searchBox: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    height: 38,
    paddingHorizontal: 10,
    borderRadius: radius.full,
    borderWidth: 1,
  },
  searchInput: { flex: 1, fontSize: 13, paddingVertical: 0 },
  // 账号切换弹层
  pickerOverlay: {
    flex: 1,
    justifyContent: 'center',
    alignItems: 'center',
    backgroundColor: 'rgba(15,23,42,0.45)',
    padding: spacing.xxxl,
  },
  pickerCard: {
    width: '100%',
    maxWidth: 320,
    borderRadius: 20,
    padding: spacing.sm,
    gap: 2,
    overflow: 'hidden',
  },
  pickerTitle: {
    fontSize: 12,
    fontWeight: '600',
    letterSpacing: 0.3,
    paddingHorizontal: spacing.md,
    paddingTop: spacing.sm,
    paddingBottom: spacing.xs,
  },
  pickerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    paddingHorizontal: spacing.md,
    paddingVertical: 12,
    borderRadius: 12,
  },
  pickerName: { flex: 1, fontSize: 15 },
  pickerConnecting: { fontSize: 12, fontWeight: '600' },
  pickerEmpty: { ...typography.caption, textAlign: 'center', paddingVertical: spacing.lg },
  // 会话行
  convItem: {
    flexDirection: 'row',
    paddingHorizontal: spacing.lg,
    paddingVertical: 12,
    alignItems: 'center',
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  convAvatar: {
    width: 48,
    height: 48,
    borderRadius: 24,
    marginRight: spacing.md,
  },
  avatarFallback: { alignItems: 'center', justifyContent: 'center' },
  convAvatarText: { color: '#FFF', fontSize: 19, fontWeight: '600' },
  convContent: { flex: 1, gap: 3 },
  convHeader: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm },
  convNameRow: { flex: 1, flexDirection: 'row', alignItems: 'center', gap: 6, minWidth: 0 },
  convName: { fontSize: 15, fontWeight: '600', flexShrink: 1 },
  statusPill: { paddingHorizontal: 5, paddingVertical: 1, borderRadius: radius.sm },
  statusText: { fontSize: 10, fontWeight: '600' },
  convTime: { fontSize: 11, marginTop: 1 },
  convFooter: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm },
  convPreview: { fontSize: 13, flex: 1, lineHeight: 18 },
  itemImage: { width: 50, height: 50, borderRadius: radius.md, marginLeft: spacing.md },
  unreadBadge: {
    minWidth: 18,
    height: 18,
    borderRadius: 9,
    paddingHorizontal: 5,
    alignItems: 'center',
    justifyContent: 'center',
  },
  unreadText: { color: '#FFF', fontSize: 10, fontWeight: '600' },
  empty: { alignItems: 'center', justifyContent: 'center', paddingVertical: 28 },
  emptyText: { ...typography.body },
  emptyList: { flex: 1, justifyContent: 'center' },
  // 底部留白避让 tab 栏，避免最后一条会话被遮挡
  convList: { paddingBottom: 96 },
  loadingMore: { textAlign: 'center', padding: spacing.md },
});
