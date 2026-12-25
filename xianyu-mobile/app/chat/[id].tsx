import { useState, useEffect, useCallback, useRef } from 'react';
import {
  View,
  Text,
  StyleSheet,
  FlatList,
  TextInput,
  Pressable,
  KeyboardAvoidingView,
  Platform,
  Image,
  Modal,
  TouchableOpacity,
  Alert,
  ActivityIndicator,
  Dimensions,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { useColorScheme } from 'react-native';
import * as ImagePicker from 'expo-image-picker';
import {
  Image as ImageIcon,
  MessageSquareText,
  Plus,
  ShoppingBag,
  Trash2,
  X,
  ChevronLeft,
  MoreHorizontal,
  Send,
  Check,
} from 'lucide-react-native';
import { OrdersPanel } from '@/components/OrdersPanel';
import { CouponCodeSendModal } from '@/components/group-buy-codes/CouponCodeSendModal';
import { ChatMoreMenu } from '@/components/chat/ChatMoreMenu';
import { RemarkModal } from '@/components/chat/RemarkModal';
import type { CustomerOrder } from '@/api/wrappers/orders';
import { Loading, Button, Input } from '@/components/ui';
import { colors, spacing, typography, radius } from '@/lib/theme';
import { cleanPrice } from '@/lib/format';
import { getBuyerRemark, saveBuyerRemark } from '@/lib/chatRemarks';
import { wsManager } from '@/lib/ws';
import {
  getMessages,
  sendMessage,
  sendImageMessage,
  recallMessage,
  getQuickPhrases,
  createQuickPhrase,
  updateQuickPhrase,
  deleteQuickPhrase,
  type ChatMessage,
  type QuickPhrase,
} from '@/api/wrappers/chat';

/** 消息撤回时间窗口（2 分钟） */
const RECALL_WINDOW_MS = 2 * 60 * 1000;

/** 屏幕宽度：图片预览横向翻页时每页宽度 */
const WINDOW_WIDTH = Dimensions.get('window').width;

/** 阿里 CDN 图片取缩略图，避免聊天页加载商品原图 */
function withThumbnail(rawUrl: string, size = 160): string {
  let url = rawUrl;
  if (url.startsWith('//')) url = `https:${url}`;
  if (!url || !/alicdn\.com/i.test(url)) return url;
  if (/_\d+x\d+(?:q\d+)?\.(?:jpg|jpeg|png|webp)$/i.test(url)) return url;
  const [base, query] = url.split('?');
  if (!/\.(?:jpg|jpeg|png|webp)$/i.test(base)) return url;
  return `${base}_${size}x${size}.jpg${query ? `?${query}` : ''}`;
}

export default function ChatDetailScreen() {
  const scheme = useColorScheme();
  const dark = scheme === 'dark';
  const c = colors[dark ? 'dark' : 'light'];
  const router = useRouter();
  const { id, account_id, name, buyer_id, item_id, item_title, item_image, item_price } =
    useLocalSearchParams<{
      id: string;
      account_id: string;
      name: string;
      buyer_id: string;
      item_id: string;
      item_title: string;
      item_image: string;
      item_price: string;
    }>();

  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [inputText, setInputText] = useState('');
  const [loading, setLoading] = useState(true);
  const [sending, setSending] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  // 多图预览：整会话图片列表 + 定位下标；previewCur 用于「当前/总数」计数
  const [preview, setPreview] = useState<{ images: string[]; index: number } | null>(null);
  const [previewCur, setPreviewCur] = useState(0);
  /** 点击聊天图片：收集当前会话全部图片，定位到所点那张 */
  const openImagePreview = useCallback(
    (firstUrl: string) => {
      const images = messages
        .filter((m) => m.type === 'image' && m.images.length > 0)
        .flatMap((m) => m.images);
      const idx = images.indexOf(firstUrl);
      const index = idx >= 0 ? idx : 0;
      setPreviewCur(index);
      setPreview({ images: idx >= 0 ? images : [firstUrl], index });
    },
    [messages],
  );
  const [showOrders, setShowOrders] = useState(false);
  // 发码发券弹窗：关闭时保留上一笔订单，避免关闭动画期间内容闪空
  const [couponSendVisible, setCouponSendVisible] = useState(false);
  const [couponSendOrder, setCouponSendOrder] = useState<CustomerOrder | null>(null);
  // 订单刷新令牌：发码发券成功后通知订单条刷新（订单可能已自动确认发货）
  const [ordersRefreshKey, setOrdersRefreshKey] = useState(0);
  // 买家备注（本地保存）：有值时优先展示在聊天头部与会话消息头像
  const [remark, setRemark] = useState('');
  const [remarkVisible, setRemarkVisible] = useState(false);
  const [remarkSaving, setRemarkSaving] = useState(false);
  // 输入栏「+」展开的操作面板 / 头部「更多」菜单
  const [showActions, setShowActions] = useState(false);
  const [showMore, setShowMore] = useState(false);

  // 快捷短语
  const [phrases, setPhrases] = useState<QuickPhrase[]>([]);
  const [phrasesLoading, setPhrasesLoading] = useState(false);
  const [showPhrases, setShowPhrases] = useState(false);
  const [phraseModalVisible, setPhraseModalVisible] = useState(false);
  const [editingPhrase, setEditingPhrase] = useState<QuickPhrase | null>(null);
  const [phraseTitle, setPhraseTitle] = useState('');
  const [phraseContent, setPhraseContent] = useState('');
  const [savingPhrase, setSavingPhrase] = useState(false);

  // 消息撤回操作菜单
  const [recallTarget, setRecallTarget] = useState<ChatMessage | null>(null);
  const [recalling, setRecalling] = useState(false);

  const listRef = useRef<FlatList>(null);
  // 头部插入历史消息时保持阅读位置（onContentSizeChange 不滚到底部）
  const prependingRef = useRef(false);
  // 记录上一次内容高度，用于头部插入后按高度差修正滚动位置
  const contentHeightRef = useRef(0);
  // 记录滚动位置用于判断是否在向上滑（避免首屏自动触发历史加载）
  const lastScrollYRef = useRef(0);
  const cursorRef = useRef<number | null>(null);
  const hasMoreRef = useRef(true);
  // 头部插入历史消息的并发锁（同步 ref，state 异步更新拦不住快速二次触发）
  const loadingMoreRef = useRef(false);

  const loadMessages = useCallback(
    async (append: boolean) => {
      if (!account_id || !id) return;
      if (append && !hasMoreRef.current) return;
      // 头部插入防抖：用同步 ref 拦截并发，避免在 cursor 更新前重复触发导致同一页历史被预插两遍
      if (append && loadingMoreRef.current) return;

      try {
        if (!append) setLoading(true);
        else {
          setLoadingMore(true);
          loadingMoreRef.current = true;
          // 标记本次是头部插入历史消息，onContentSizeChange 时保持阅读位置不滚底
          prependingRef.current = true;
        }

        const resp = await getMessages(
          account_id,
          id,
          append ? cursorRef.current : null,
        );

        if (append) {
          setMessages((prev) => [...resp.messages, ...prev]);
        } else {
          // 不在聊天页期间可能已收到对方的已读回执，进入时按缓存时间补算已读
          const readTs = wsManager.getLastReadReceipt(account_id, id);
          setMessages(
            readTs
              ? resp.messages.map((m) => {
                  const msgTime = m.time < 1e12 ? m.time * 1000 : m.time;
                  return m.isSelf && !m.read && msgTime <= readTs ? { ...m, read: true } : m;
                })
              : resp.messages,
          );
        }
        cursorRef.current = resp.nextCursor;
        hasMoreRef.current = resp.hasMore;
      } catch (e) {
        console.error('加载消息失败', e);
        prependingRef.current = false; // 出错时复位，避免卡死
      } finally {
        // 复位 loadingMore 同步锁
        loadingMoreRef.current = false;
        setLoading(false);
        setLoadingMore(false);
        // prependingRef 仅在"头部插入且响应为空"时在此复位（onContentSizeChange 不会触发）；
        // 非空时交由 onContentSizeChange 复位以保持阅读位置；加 400ms 兜底定时器防卡死
        if (append) {
          setTimeout(() => { prependingRef.current = false; }, 400);
        }
      }
    },
    [account_id, id],
  );

  useEffect(() => {
    loadMessages(false);
  }, [loadMessages]);

  // 设置当前活跃会话（用于 WS 消息时判断是否计未读）
  useEffect(() => {
    wsManager.setActiveCid(id);
    return () => wsManager.setActiveCid(null);
  }, [id]);

  // 订阅 WebSocket 实时消息
  useEffect(() => {
    if (!account_id || !id) return;
    const unsub = wsManager.onMessage((accountId, cid, message) => {
      if (accountId !== account_id || cid !== id) return;
      // 去重：自己发的消息可能已通过乐观更新添加
      setMessages((prev) => {
        if (prev.some((m) => m.messageId === message.messageId)) return prev;
        return [...prev, message];
      });
    });
    return unsub;
  }, [account_id, id]);

  // 订阅已读回执：对方读取后把自己发出的消息标记为已读
  useEffect(() => {
    if (!account_id || !id) return;
    const unsub = wsManager.onRead((accountId, cid, receipt) => {
      if (accountId !== account_id || cid !== id || !receipt.read) return;
      // 回执语义是「该会话未读数已清零」，因此此前自己发出的消息全部已读；
      // 不能只按 messageIds 匹配，乐观发送的消息在本地没有真实 messageId。
      setMessages((prev) =>
        prev.map((m) => (m.isSelf && !m.failed && !m.read ? { ...m, read: true } : m)),
      );
    });
    return unsub;
  }, [account_id, id]);

  // 加载快捷短语
  const loadPhrases = useCallback(async () => {
    setPhrasesLoading(true);
    try {
      const list = await getQuickPhrases();
      setPhrases(list);
    } catch (e) {
      console.error('加载快捷短语失败', e);
    } finally {
      setPhrasesLoading(false);
    }
  }, []);

  useEffect(() => {
    loadPhrases();
  }, [loadPhrases]);

  // 加载本地备注（按 账号 + 买家 隔离）
  useEffect(() => {
    let cancelled = false;
    if (!account_id || !buyer_id) {
      setRemark('');
      return;
    }
    getBuyerRemark(account_id, buyer_id)
      .then((value) => {
        if (!cancelled) setRemark(value);
      })
      .catch(() => {
        // 读取失败按无备注处理
      });
    return () => {
      cancelled = true;
    };
  }, [account_id, buyer_id]);

  const displayName = remark || name || '聊天';

  /** 保存买家备注（留空为清除） */
  async function handleSaveRemark(text: string) {
    if (!account_id || !buyer_id || remarkSaving) return;
    setRemarkSaving(true);
    try {
      await saveBuyerRemark(account_id, buyer_id, text);
      setRemark(text.trim());
      setRemarkVisible(false);
    } catch (e) {
      Alert.alert('保存失败', (e as Error).message || '设置备注失败');
    } finally {
      setRemarkSaving(false);
    }
  }

  /** 标记某条乐观消息为发送失败 */
  function markFailed(messageId: string, reason: string) {
    setMessages((prev) =>
      prev.map((m) =>
        m.messageId === messageId ? { ...m, failed: true, failReason: reason } : m,
      ),
    );
  }

  /** 打开发码发券弹窗（订单维度） */
  const handleOpenSendCodes = useCallback((order: CustomerOrder) => {
    setCouponSendOrder(order);
    setCouponSendVisible(true);
  }, []);

  /** 发码发券成功后：把二维码图片即时追加到聊天记录，并刷新订单状态 */
  const handleCodesSent = useCallback(
    (images: { imageUrl: string; messageId: string }[]) => {
      setOrdersRefreshKey((v) => v + 1);
      if (images.length === 0) return;
      const baseTime = Date.now();
      setMessages((prev) => {
        const seen = new Set(prev.map((m) => m.messageId));
        const next = [...prev];
        images.forEach((image, index) => {
          const messageId = image.messageId || `local-coupon-${baseTime}-${index}`;
          if (seen.has(messageId)) return;
          seen.add(messageId);
          next.push({
            messageId,
            senderId: 'self',
            senderName: '我',
            isSelf: true,
            type: 'image',
            text: '',
            images: [image.imageUrl],
            time: baseTime + index,
          });
        });
        return next;
      });
    },
    [],
  );

  async function handleSend() {
    if (!inputText.trim() || !account_id || !id || !buyer_id || sending) return;
    const text = inputText.trim();
    setInputText('');
    setSending(true);

    const optimisticMsg: ChatMessage = {
      messageId: `local-${Date.now()}`,
      senderId: 'self',
      senderName: '我',
      isSelf: true,
      type: 'text',
      text,
      images: [],
      time: Date.now(),
    };
    setMessages((prev) => [...prev, optimisticMsg]);

    try {
      const res = await sendMessage(account_id, id, buyer_id, text);
      if (!res.success) markFailed(optimisticMsg.messageId, res.message || '发送失败');
    } catch (e) {
      markFailed(optimisticMsg.messageId, (e as Error).message);
    } finally {
      setSending(false);
    }
  }

  /** 发送一条文本内容（用于快捷短语） */
  async function handleSendPhrase(content: string) {
    const text = content.trim();
    if (!text || !account_id || !id || !buyer_id || sending) return;
    setSending(true);

    const optimisticMsg: ChatMessage = {
      messageId: `local-${Date.now()}`,
      senderId: 'self',
      senderName: '我',
      isSelf: true,
      type: 'text',
      text,
      images: [],
      time: Date.now(),
    };
    setMessages((prev) => [...prev, optimisticMsg]);

    try {
      const res = await sendMessage(account_id, id, buyer_id, text);
      if (!res.success) markFailed(optimisticMsg.messageId, res.message || '发送失败');
    } catch (e) {
      markFailed(optimisticMsg.messageId, (e as Error).message);
    } finally {
      setSending(false);
    }
  }

  /** 选择并发送图片 */
  async function handleImagePick() {
    if (!account_id || !id || !buyer_id || sending) return;

    const result = await ImagePicker.launchImageLibraryAsync({
      mediaTypes: ['images'],
      allowsEditing: false,
      quality: 0.8,
    });
    if (result.canceled || !result.assets || result.assets.length === 0) return;

    const asset = result.assets[0];
    const uri = asset.uri;
    setSending(true);

    const optimisticMsg: ChatMessage = {
      messageId: `local-img-${Date.now()}`,
      senderId: 'self',
      senderName: '我',
      isSelf: true,
      type: 'image',
      text: '',
      images: [uri],
      time: Date.now(),
    };
    setMessages((prev) => [...prev, optimisticMsg]);

    try {
      await sendImageMessage(account_id, id, buyer_id, uri);
    } catch (e) {
      markFailed(optimisticMsg.messageId, (e as Error).message);
    } finally {
      setSending(false);
    }
  }

  /** 长按自己的消息：弹出撤回操作菜单 */
  function handleMessageLongPress(message: ChatMessage) {
    // 仅自己发送的、非系统、未失败的消息可撤回
    if (!message.isSelf || message.type === 'system' || message.failed) return;
    if (Date.now() - message.time >= RECALL_WINDOW_MS) {
      Alert.alert('提示', '该消息已超过 2 分钟，无法撤回');
      return;
    }
    setRecallTarget(message);
  }

  /** 执行撤回 */
  async function handleRecall() {
    const target = recallTarget;
    if (!target || !account_id || recalling) return;
    setRecalling(true);
    try {
      await recallMessage(account_id, target.messageId, target.time);
      setMessages((prev) =>
        prev.map((m) =>
          m.messageId === target.messageId
            ? { ...m, type: 'system', text: '你撤回了一条消息', images: [] }
            : m,
        ),
      );
      setRecallTarget(null);
    } catch (e) {
      Alert.alert('撤回失败', (e as Error).message);
    } finally {
      setRecalling(false);
    }
  }

  /** 打开快捷短语编辑/新建弹窗 */
  function openPhraseEditor(phrase?: QuickPhrase) {
    setEditingPhrase(phrase ?? null);
    setPhraseTitle(phrase?.title ?? '');
    setPhraseContent(phrase?.content ?? '');
    setPhraseModalVisible(true);
  }

  /** 长按快捷短语：编辑/删除菜单 */
  function handlePhraseLongPress(phrase: QuickPhrase) {
    Alert.alert(phrase.title, undefined, [
      { text: '编辑', onPress: () => openPhraseEditor(phrase) },
      {
        text: '删除',
        style: 'destructive',
        onPress: () => handleDeletePhrase(phrase),
      },
      { text: '取消', style: 'cancel' },
    ]);
  }

  /** 保存（新建或更新）快捷短语 */
  async function savePhrase() {
    const title = phraseTitle.trim();
    const content = phraseContent.trim();
    if (!title || !content || savingPhrase) return;
    setSavingPhrase(true);
    try {
      if (editingPhrase) {
        await updateQuickPhrase(editingPhrase.id, title, content);
      } else {
        await createQuickPhrase(title, content);
      }
      setPhraseModalVisible(false);
      await loadPhrases();
    } catch (e) {
      Alert.alert('保存失败', (e as Error).message);
    } finally {
      setSavingPhrase(false);
    }
  }

  /** 删除快捷短语 */
  async function handleDeletePhrase(phrase: QuickPhrase) {
    Alert.alert('删除快捷短语', `确定删除"${phrase.title}"吗？`, [
      { text: '取消', style: 'cancel' },
      {
        text: '删除',
        style: 'destructive',
        onPress: async () => {
          try {
            await deleteQuickPhrase(phrase.id);
            await loadPhrases();
          } catch (e) {
            Alert.alert('删除失败', (e as Error).message);
          }
        },
      },
    ]);
  }

  function formatTime(ts: number): string {
    if (!ts) return '';
    const d = new Date(ts);
    return `${d.getHours().toString().padStart(2, '0')}:${d
      .getMinutes()
      .toString()
      .padStart(2, '0')}`;
  }

  // 消息项渲染：按 5 分钟间隔插入时间分隔，买卖双方头像分列
  const renderMessage = useCallback(
    ({ item, index }: { item: ChatMessage; index: number }) => {
      if (item.type === 'system') {
        return (
          <Text style={[styles.systemMsg, { color: c.textMuted }]}>{item.text}</Text>
        );
      }

      const prev = index > 0 ? messages[index - 1] : null;
      const showTime = !prev || item.time - prev.time > 5 * 60 * 1000;
      const selfBubbleBg = c.primary;
      const selfTextColor = '#FFF';
      const otherBubbleBg = dark ? '#1F2937' : '#F2F3F5';

      return (
        <View>
          {showTime && item.time ? (
            <Text style={[styles.timeDivider, { color: c.textMuted }]}>
              {formatTime(item.time)}
            </Text>
          ) : null}
          <Pressable
            onLongPress={() => handleMessageLongPress(item)}
            delayLongPress={400}
            style={[styles.msgRow, item.isSelf ? styles.msgRowSelf : styles.msgRowOther]}
          >
            {!item.isSelf && (
              <View style={[styles.msgAvatar, { backgroundColor: c.primary }]}>
                <Text style={styles.msgAvatarText}>{(displayName || '?').charAt(0)}</Text>
              </View>
            )}

            <View style={[styles.bubbleCol, item.isSelf && styles.bubbleColSelf]}>
              <View style={[styles.bubbleLine, item.isSelf && styles.bubbleLineSelf]}>
                {/* 已读状态：主题色圆圈 + 对勾，未读为空心圆 */}
                {item.isSelf && !item.failed ? (
                  <View
                    style={[
                      styles.readDot,
                      { borderColor: item.read ? c.primary : c.border },
                    ]}
                  >
                    {item.read ? (
                      <Check size={9} color={c.primary} strokeWidth={4} />
                    ) : null}
                  </View>
                ) : null}
                <View
                  style={[
                    styles.msgBubble,
                    {
                      backgroundColor: item.isSelf ? selfBubbleBg : otherBubbleBg,
                      borderColor: 'transparent',
                    },
                    item.type === 'image' && styles.msgBubbleImage,
                  ]}
                >
                  {item.type === 'text' && (
                    <Text
                      style={[styles.msgText, { color: item.isSelf ? selfTextColor : c.text }]}
                    >
                      {item.text}
                    </Text>
                  )}
                  {item.type === 'image' && item.images.length > 0 && (
                    <TouchableOpacity
                      onPress={() => item.images[0] && openImagePreview(item.images[0])}
                    >
                      <Image
                        source={{ uri: item.images[0] }}
                        style={styles.msgImage}
                        resizeMode="cover"
                      />
                    </TouchableOpacity>
                  )}
                  {item.failed && (
                    <Text style={[styles.msgFailed, { color: c.error }]}>
                      ⚠ {item.failReason || '发送失败'}
                    </Text>
                  )}
                </View>
              </View>
            </View>

            {item.isSelf && (
              <View style={[styles.msgAvatar, styles.msgAvatarSelf, { backgroundColor: c.primary }]}>
                <Text style={styles.msgAvatarText}>我</Text>
              </View>
            )}
          </Pressable>
        </View>
      );
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [messages, displayName, c.primary, c.text, c.textMuted, c.error, dark],
  );

  if (loading) {
    return (
      <SafeAreaView style={[styles.container, { backgroundColor: c.background }]}>
        <Loading label="加载消息..." />
      </SafeAreaView>
    );
  }

  return (
    <SafeAreaView style={[styles.container, { backgroundColor: c.background }]} edges={['top', 'bottom']}>
      <KeyboardAvoidingView
        style={styles.container}
        behavior={Platform.OS === 'ios' ? 'padding' : undefined}
        keyboardVerticalOffset={90}
      >
        {/* 聊天头部：返回 + 买家名 + 更多操作 */}
        <View style={[styles.chatHeader, { backgroundColor: c.surface, borderBottomColor: c.border }]}>
          <Pressable
            onPress={() => router.back()}
            style={[styles.headerIconBtn, { backgroundColor: c.background }]}
            accessibilityLabel="返回"
          >
            <ChevronLeft size={24} color={c.text} />
          </Pressable>
          <Text style={[styles.chatHeaderName, { color: c.text }]} numberOfLines={1}>
            {displayName}
          </Text>
          <Pressable
            onPress={() => setShowMore(true)}
            style={[styles.headerIconBtn, { backgroundColor: c.background }]}
            accessibilityLabel="更多操作"
          >
            <MoreHorizontal size={22} color={c.text} />
          </Pressable>
        </View>

        {/* 客户订单：展示在聊天头部（用户名）下方，默认只展示最近一笔，可点击「查看更多」展开 */}
        {account_id && buyer_id ? (
          <OrdersPanel
            accountId={account_id}
            buyerId={buyer_id}
            chatId={id}
            itemId={item_id}
            collapsible
            onSendCodes={handleOpenSendCodes}
            refreshToken={ordersRefreshKey}
          />
        ) : null}

        {/* 商品信息条 */}
        {item_title || item_image ? (
          <View style={[styles.productBar, { backgroundColor: c.surface, borderBottomColor: c.border }]}>
            {item_image ? (
              <Image
                source={{ uri: withThumbnail(item_image) }}
                style={styles.productImage}
                resizeMode="cover"
              />
            ) : null}
            <View style={styles.productInfo}>
              <Text style={[styles.productTitle, { color: c.text }]} numberOfLines={2}>
                {item_title || '商品'}
              </Text>
              <View style={styles.productPriceRow}>
                <Text style={styles.productPrice}>¥{cleanPrice(item_price) || '--'}</Text>
                <Text style={[styles.productSub, { color: c.textMuted }]}>含运费 0.00 元</Text>
              </View>
            </View>
          </View>
        ) : null}

        <FlatList
          ref={listRef}
          data={messages}
          keyExtractor={(item) => item.messageId}
          renderItem={renderMessage}
          // 聊天消息频繁追加，保留稍大的渲染窗口保证滚动流畅
          windowSize={11}
          contentContainerStyle={styles.msgList}
          scrollEventThrottle={16}
          // 上滑到顶部附近自动加载更早的消息
          onScroll={({ nativeEvent }) => {
            const y = nativeEvent.contentOffset.y;
            const scrollingUp = y < lastScrollYRef.current;
            lastScrollYRef.current = y;
            if (
              scrollingUp &&
              y <= 24 &&
              messages.length > 0 &&
              !loading &&
              hasMoreRef.current &&
              !loadingMoreRef.current
            ) {
              loadMessages(true);
            }
          }}
          ListEmptyComponent={
            <View style={styles.empty}>
              <Text style={[styles.emptyText, { color: c.textMuted }]}>
                暂无消息，发送第一条消息吧
              </Text>
            </View>
          }
          onContentSizeChange={(_w, h) => {
            const prevHeight = contentHeightRef.current;
            contentHeightRef.current = h;
            if (prependingRef.current) {
              // 历史消息头部插入完成，按高度差偏移，保持当前可见消息不动
              prependingRef.current = false;
              const delta = h - prevHeight;
              if (delta > 0) {
                listRef.current?.scrollToOffset({ offset: delta, animated: false });
              }
              return;
            }
            listRef.current?.scrollToEnd({ animated: true });
          }}
        />

        {/* 快捷短语面板 */}
        {showPhrases && (
          <View
            style={[styles.phrasePanel, { backgroundColor: c.surface, borderTopColor: c.border }]}
          >
            {phrasesLoading && phrases.length === 0 ? (
              <Text style={[styles.phraseEmpty, { color: c.textMuted }]}>加载中...</Text>
            ) : phrases.length === 0 ? (
              <Pressable
                style={[styles.phraseAddFirst, { borderColor: c.border }]}
                onPress={() => openPhraseEditor()}
              >
                <Plus size={16} color={c.primary} />
                <Text style={[styles.phraseAddFirstText, { color: c.primary }]}>
                  添加快捷短语
                </Text>
              </Pressable>
            ) : (
              <FlatList
                horizontal
                style={styles.phraseScroll}
                data={phrases}
                keyExtractor={(p) => String(p.id)}
                showsHorizontalScrollIndicator={false}
                contentContainerStyle={styles.phraseList}
                ListFooterComponent={
                  <Pressable
                    style={[styles.phraseAddChip, { borderColor: c.border }]}
                    onPress={() => openPhraseEditor()}
                  >
                    <Plus size={16} color={c.textSecondary} />
                  </Pressable>
                }
                renderItem={({ item: p }) => (
                  <TouchableOpacity
                    style={[styles.phraseChip, { backgroundColor: c.background, borderColor: c.border }]}
                    onPress={() => handleSendPhrase(p.content)}
                    onLongPress={() => handlePhraseLongPress(p)}
                    delayLongPress={400}
                  >
                    <Text style={[styles.phraseChipTitle, { color: c.text }]} numberOfLines={1}>
                      {p.title}
                    </Text>
                    <Text style={[styles.phraseChipContent, { color: c.textMuted }]} numberOfLines={1}>
                      {p.content}
                    </Text>
                  </TouchableOpacity>
                )}
              />
            )}
          </View>
        )}

        {/* 「+」展开的操作面板 */}
        {showActions && (
          <View style={[styles.actionPanel, { backgroundColor: c.surface, borderTopColor: c.border }]}>
            <Pressable
              style={styles.actionItem}
              onPress={() => {
                setShowActions(false);
                handleImagePick();
              }}
              disabled={sending}
            >
              <View style={[styles.actionIcon, { backgroundColor: c.background }]}>
                <ImageIcon size={22} color={c.text} />
              </View>
              <Text style={[styles.actionLabel, { color: c.textSecondary }]}>图片</Text>
            </Pressable>
            <Pressable
              style={styles.actionItem}
              onPress={() => {
                setShowActions(false);
                setShowPhrases((v) => !v);
              }}
            >
              <View style={[styles.actionIcon, { backgroundColor: c.background }]}>
                <MessageSquareText size={22} color={c.text} />
              </View>
              <Text style={[styles.actionLabel, { color: c.textSecondary }]}>快捷短语</Text>
            </Pressable>
            <Pressable
              style={styles.actionItem}
              onPress={() => {
                setShowActions(false);
                setShowOrders(true);
              }}
            >
              <View style={[styles.actionIcon, { backgroundColor: c.background }]}>
                <ShoppingBag size={22} color={c.text} />
              </View>
              <Text style={[styles.actionLabel, { color: c.textSecondary }]}>客户订单</Text>
            </Pressable>
          </View>
        )}

        <View style={[styles.inputBar, { backgroundColor: c.surface, borderTopColor: c.border }]}>
          <TextInput
            value={inputText}
            onChangeText={setInputText}
            placeholder="想跟TA说点什么..."
            placeholderTextColor={c.textMuted}
            style={[styles.input, { color: c.text, backgroundColor: c.background }]}
            multiline
            maxLength={500}
            editable={!sending}
            onFocus={() => setShowActions(false)}
          />
          {inputText.trim() ? (
            <Pressable
              onPress={handleSend}
              disabled={sending}
              style={[styles.sendCircle, { backgroundColor: c.primary }]}
            >
              {sending ? (
                <ActivityIndicator color="#FFF" size="small" />
              ) : (
                <Send size={17} color="#FFF" />
              )}
            </Pressable>
          ) : (
            <Pressable
              onPress={() => setShowActions((v) => !v)}
              style={[
                styles.plusBtn,
                {
                  borderColor: c.border,
                  backgroundColor: showActions ? c.primaryLight : 'transparent',
                },
              ]}
              accessibilityLabel="更多发送方式"
            >
              <Plus size={22} color={showActions ? c.primary : c.text} />
            </Pressable>
          )}
        </View>
      </KeyboardAvoidingView>

      {/* 头部更多操作：四个圆形快捷操作 */}
      <ChatMoreMenu
        visible={showMore}
        onClose={() => setShowMore(false)}
        accountId={account_id}
        cid={id}
        buyerId={buyer_id}
        buyerName={displayName}
        onSetRemark={() => setRemarkVisible(true)}
      />

      {/* 设置备注弹窗 */}
      <RemarkModal
        visible={remarkVisible}
        value={remark}
        saving={remarkSaving}
        onClose={() => setRemarkVisible(false)}
        onSave={handleSaveRemark}
      />

      {/* 图片预览：多图时左右滑动切换，点任意图片关闭 */}
      <Modal visible={preview !== null} transparent onRequestClose={() => setPreview(null)}>
        <View style={styles.previewOverlay}>
          {preview && preview.images.length > 0 && (
            <FlatList
              data={preview.images}
              horizontal
              pagingEnabled
              showsHorizontalScrollIndicator={false}
              initialScrollIndex={preview.index}
              getItemLayout={(_, index) => ({ length: WINDOW_WIDTH, offset: WINDOW_WIDTH * index, index })}
              keyExtractor={(url, i) => `${url}-${i}`}
              onMomentumScrollEnd={(e) =>
                setPreviewCur(Math.round(e.nativeEvent.contentOffset.x / WINDOW_WIDTH))
              }
              renderItem={({ item }) => (
                <Pressable style={{ width: WINDOW_WIDTH, flex: 1 }} onPress={() => setPreview(null)}>
                  <Image source={{ uri: item }} style={styles.previewImage} resizeMode="contain" />
                </Pressable>
              )}
            />
          )}
          <TouchableOpacity style={styles.previewClose} onPress={() => setPreview(null)}>
            <Text style={styles.previewCloseText}>✕</Text>
          </TouchableOpacity>
          {preview && preview.images.length > 1 && (
            <View style={styles.previewCounter}>
              <Text style={styles.previewCounterText}>
                {previewCur + 1}/{preview.images.length}
              </Text>
            </View>
          )}
        </View>
      </Modal>

      {/* 客户订单面板 */}
      <Modal visible={showOrders} animationType="slide" onRequestClose={() => setShowOrders(false)}>
        <View style={[styles.ordersModal, { backgroundColor: c.background }]}>
          <View style={[styles.ordersHeader, { backgroundColor: c.surface, borderBottomColor: c.border }]}>
            <Text style={[styles.ordersTitle, { color: c.text }]}>客户订单</Text>
            <Pressable onPress={() => setShowOrders(false)} style={styles.ordersClose}>
              <X size={24} color={c.text} />
            </Pressable>
          </View>
          {account_id && buyer_id ? (
            <OrdersPanel
              accountId={account_id}
              buyerId={buyer_id}
              chatId={id}
              itemId={item_id}
              onSendCodes={handleOpenSendCodes}
              refreshToken={ordersRefreshKey}
            />
          ) : (
            <View style={styles.empty}><Text style={{ color: c.textMuted }}>无订单信息</Text></View>
          )}
        </View>
      </Modal>

      {/* 发码发券弹窗 */}
      <CouponCodeSendModal
        visible={couponSendVisible}
        accountId={account_id || ''}
        cid={id || ''}
        toUserId={couponSendOrder?.buyer_id || buyer_id || ''}
        itemId={couponSendOrder?.item_id || item_id || ''}
        itemTitle={couponSendOrder?.item_title || item_title || ''}
        orderNo={couponSendOrder?.order_no}
        orderSpecName={couponSendOrder?.spec_name}
        orderSpecValue={couponSendOrder?.spec_value}
        orderAmount={couponSendOrder?.amount}
        orderQuantity={couponSendOrder?.quantity}
        onClose={() => setCouponSendVisible(false)}
        onSent={handleCodesSent}
      />

      {/* 消息撤回操作菜单 */}
      <Modal
        visible={recallTarget !== null}
        transparent
        animationType="slide"
        onRequestClose={() => (recalling ? undefined : setRecallTarget(null))}
      >
        <Pressable style={styles.sheetOverlay} onPress={() => (recalling ? undefined : setRecallTarget(null))}>
          <Pressable style={[styles.sheet, { backgroundColor: c.surface }]} onPress={() => {}}>
            <View style={[styles.sheetHandle, { backgroundColor: c.border }]} />
            <Pressable
              style={[styles.sheetItem, styles.sheetItemBorder, { borderColor: c.border }]}
              onPress={handleRecall}
              disabled={recalling}
            >
              {recalling ? (
                <ActivityIndicator color={c.error} />
              ) : (
                <Text style={[styles.sheetItemText, { color: c.error }]}>撤回</Text>
              )}
            </Pressable>
            <Pressable
              style={styles.sheetItem}
              onPress={() => setRecallTarget(null)}
              disabled={recalling}
            >
              <Text style={[styles.sheetItemText, { color: c.text }]}>取消</Text>
            </Pressable>
          </Pressable>
        </Pressable>
      </Modal>

      {/* 快捷短语编辑/新建弹窗 */}
      <Modal
        visible={phraseModalVisible}
        transparent
        animationType="slide"
        onRequestClose={() => setPhraseModalVisible(false)}
      >
        <Pressable style={styles.sheetOverlay} onPress={() => setPhraseModalVisible(false)}>
          <Pressable
            style={[styles.sheet, styles.phraseEditorSheet, { backgroundColor: c.surface }]}
            onPress={() => {}}
          >
            <View style={styles.phraseEditorHeader}>
              <Text style={[styles.phraseEditorTitle, { color: c.text }]}>
                {editingPhrase ? '编辑短语' : '新建短语'}
              </Text>
              <Pressable onPress={() => setPhraseModalVisible(false)} disabled={savingPhrase}>
                <X size={20} color={c.text} />
              </Pressable>
            </View>

            <Text style={[styles.fieldLabel, { color: c.textSecondary }]}>标题</Text>
            <Input
              value={phraseTitle}
              onChangeText={setPhraseTitle}
              placeholder="短语标题（如：包邮）"
              maxLength={20}
              editable={!savingPhrase}
            />

            <Text style={[styles.fieldLabel, { color: c.textSecondary }]}>内容</Text>
            <Input
              value={phraseContent}
              onChangeText={setPhraseContent}
              placeholder="短语内容（如：亲，这款包邮哦~）"
              multiline
              maxLength={200}
              editable={!savingPhrase}
              style={styles.phraseContentInput}
            />

            <View style={styles.phraseEditorActions}>
              {editingPhrase && (
                <Pressable
                  style={[styles.editorDangerBtn, { borderColor: c.error }]}
                  onPress={() => {
                    const target = editingPhrase;
                    setPhraseModalVisible(false);
                    if (target) handleDeletePhrase(target);
                  }}
                  disabled={savingPhrase}
                >
                  <Trash2 size={16} color={c.error} />
                  <Text style={[styles.editorDangerText, { color: c.error }]}>删除</Text>
                </Pressable>
              )}
              <View style={{ flex: 1 }} />
              <Button
                label="取消"
                variant="ghost"
                onPress={() => setPhraseModalVisible(false)}
                disabled={savingPhrase}
              />
              <Button
                label={savingPhrase ? '保存中...' : '保存'}
                onPress={savePhrase}
                disabled={savingPhrase || !phraseTitle.trim() || !phraseContent.trim()}
              />
            </View>
          </Pressable>
        </Pressable>
      </Modal>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1 },
  chatHeader: { flexDirection: 'row', alignItems: 'center', paddingHorizontal: spacing.sm, paddingVertical: 6, borderBottomWidth: 1 },
  headerIconBtn: {
    width: 36,
    height: 36,
    borderRadius: 18,
    alignItems: 'center',
    justifyContent: 'center',
  },
  chatHeaderName: { ...typography.heading, flex: 1, textAlign: 'center' },
  // 商品信息条
  productBar: { flexDirection: 'row', alignItems: 'center', gap: spacing.md, paddingHorizontal: spacing.lg, paddingVertical: 10, borderBottomWidth: 1 },
  productImage: { width: 48, height: 48, borderRadius: radius.sm },
  productInfo: { flex: 1, gap: 3 },
  productTitle: { fontSize: 13, fontWeight: '500', lineHeight: 18 },
  productPriceRow: { flexDirection: 'row', alignItems: 'baseline', gap: spacing.sm },
  productPrice: { fontSize: 15, fontWeight: '700', color: '#FF4D4F' },
  productSub: { fontSize: 11 },
  msgList: { padding: spacing.md, paddingBottom: spacing.lg },
  timeDivider: { ...typography.small, textAlign: 'center', marginVertical: spacing.md },
  msgRow: { flexDirection: 'row', gap: spacing.sm, maxWidth: '100%', marginBottom: spacing.md },
  msgRowSelf: { justifyContent: 'flex-end' },
  msgRowOther: { justifyContent: 'flex-start' },
  msgAvatar: {
    width: 32,
    height: 32,
    borderRadius: 16,
    alignItems: 'center',
    justifyContent: 'center',
  },
  msgAvatarSelf: { alignSelf: 'flex-start' },
  msgAvatarText: { color: '#FFF', fontSize: 13, fontWeight: '600' },
  bubbleCol: { flexShrink: 1, maxWidth: '72%', minWidth: 0, alignItems: 'flex-start' },
  bubbleColSelf: { alignItems: 'flex-end' },
  bubbleLine: { flexDirection: 'row', alignItems: 'flex-end', maxWidth: '100%', minWidth: 0 },
  bubbleLineSelf: { justifyContent: 'flex-end' },
  msgBubble: {
    flexShrink: 1,
    minWidth: 0,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    borderRadius: 14,
  },
  msgBubbleImage: { padding: 0, backgroundColor: 'transparent' },
  msgText: {
    ...typography.body,
    lineHeight: 21,
    // Web 端长链接/无空格文本强制断行，避免气泡超出屏幕
    ...(Platform.OS === 'web'
      ? ({ wordBreak: 'break-word', overflowWrap: 'anywhere' } as any)
      : {}),
  },
  msgImage: { width: 180, height: 180, borderRadius: 12 },
  systemMsg: { ...typography.small, textAlign: 'center', marginVertical: spacing.sm },
  readDot: {
    width: 16,
    height: 16,
    borderRadius: 8,
    borderWidth: 2,
    alignItems: 'center',
    justifyContent: 'center',
    marginRight: 6,
    marginBottom: 2,
  },
  msgFailed: { ...typography.small, marginTop: spacing.xs },
  // 「+」展开的操作面板
  actionPanel: {
    flexDirection: 'row',
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.md,
    gap: spacing.xl,
    borderTopWidth: 1,
  },
  actionItem: { alignItems: 'center', gap: 6 },
  actionIcon: {
    width: 48,
    height: 48,
    borderRadius: radius.lg,
    alignItems: 'center',
    justifyContent: 'center',
  },
  actionLabel: { fontSize: 11 },
  // 快捷短语面板
  phrasePanel: {
    paddingVertical: spacing.sm,
    borderTopWidth: 1,
  },
  // 横向列表必须给显式高度：默认 flexGrow:1 会撑满整屏；仅 flexGrow:0 时安卓初始测量会把文字压扁
  phraseScroll: { flexGrow: 0, minHeight: 64 },
  phraseList: { paddingHorizontal: spacing.md, gap: spacing.sm, alignItems: 'center' },
  phraseEmpty: { ...typography.body, textAlign: 'center', paddingVertical: spacing.md },
  phraseAddFirst: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: spacing.xs,
    marginHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    borderRadius: radius.md,
    borderWidth: 1,
    borderStyle: 'dashed',
  },
  phraseAddFirstText: { ...typography.body, fontWeight: '600' },
  phraseChip: {
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    borderRadius: radius.lg,
    borderWidth: 1,
    minWidth: 88,
    maxWidth: 160,
  },
  phraseChipTitle: { ...typography.caption, fontWeight: '600', marginBottom: 2 },
  phraseChipContent: { ...typography.small },
  phraseAddChip: {
    width: 40,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: radius.lg,
    borderWidth: 1,
    borderStyle: 'dashed',
  },
  // 输入栏
  inputBar: {
    flexDirection: 'row',
    paddingHorizontal: spacing.md,
    paddingVertical: 8,
    gap: spacing.sm,
    borderTopWidth: 1,
    alignItems: 'center',
  },
  input: {
    ...typography.body,
    flex: 1,
    minHeight: 38,
    maxHeight: 100,
    borderRadius: 19,
    paddingHorizontal: spacing.md,
    paddingVertical: 9,
  },
  plusBtn: {
    width: 38,
    height: 38,
    borderRadius: 19,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  sendCircle: {
    width: 38,
    height: 38,
    borderRadius: 19,
    alignItems: 'center',
    justifyContent: 'center',
  },
  empty: { alignItems: 'center', justifyContent: 'center', paddingVertical: 60 },
  emptyText: { ...typography.body },
  // 图片预览（横向翻页，每页占满整屏）
  previewOverlay: {
    flex: 1,
    backgroundColor: 'rgba(0,0,0,0.9)',
  },
  previewClose: { position: 'absolute', top: 50, right: 20, zIndex: 1 },
  previewCloseText: { color: '#FFF', fontSize: 28 },
  previewImage: { width: '100%', height: '100%' },
  previewCounter: {
    position: 'absolute',
    bottom: 40,
    alignSelf: 'center',
    backgroundColor: 'rgba(0,0,0,0.5)',
    borderRadius: 12,
    paddingHorizontal: 10,
    paddingVertical: 3,
  },
  previewCounterText: { color: '#FFF', fontSize: 13 },
  // 操作菜单（底部弹窗）
  sheetOverlay: {
    flex: 1,
    justifyContent: 'flex-end',
    backgroundColor: 'rgba(0,0,0,0.4)',
  },
  sheet: {
    borderTopLeftRadius: radius.xl,
    borderTopRightRadius: radius.xl,
    paddingBottom: spacing.xl,
  },
  sheetHandle: {
    width: 36,
    height: 4,
    borderRadius: 2,
    alignSelf: 'center',
    marginTop: spacing.sm,
    marginBottom: spacing.xs,
  },
  sheetItem: {
    paddingVertical: spacing.lg,
    alignItems: 'center',
  },
  sheetItemBorder: {
    borderTopWidth: 0,
    borderBottomWidth: 1,
  },
  sheetItemText: { ...typography.body, fontWeight: '600' },
  // 快捷短语编辑弹窗
  phraseEditorSheet: {
    padding: spacing.lg,
    maxHeight: '80%',
  },
  phraseEditorHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: spacing.md,
  },
  phraseEditorTitle: { ...typography.heading },
  fieldLabel: {
    ...typography.small,
    marginTop: spacing.sm,
    marginBottom: spacing.xs,
  },
  phraseContentInput: {
    minHeight: 72,
    maxHeight: 120,
    textAlignVertical: 'top',
  },
  phraseEditorActions: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    marginTop: spacing.lg,
  },
  editorDangerBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    borderRadius: radius.md,
    borderWidth: 1,
  },
  editorDangerText: { ...typography.body, fontWeight: '600' },
  ordersModal: { flex: 1, marginTop: 50 },
  ordersHeader: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: spacing.lg, paddingVertical: spacing.md, borderBottomWidth: 1 },
  ordersTitle: { ...typography.title },
  ordersClose: { padding: spacing.sm },
});
