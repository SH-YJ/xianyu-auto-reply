import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  View,
  Text,
  StyleSheet,
  FlatList,
  Pressable,
  Modal,
  TouchableOpacity,
  ScrollView,
  RefreshControl,
  Alert,
  ActivityIndicator,
  type ViewStyle,
} from 'react-native';
import { useColorScheme } from 'react-native';
import { ChevronDown, ChevronUp, ShoppingBag } from 'lucide-react-native';
import { Button, Card, DetailRow, Loading } from '@/components/ui';
import { colors, spacing, typography, radius, type ThemeColors } from '@/lib/theme';
import { formatDateTime, getStatusMeta, toneColors } from '@/lib/orderStatus';
import {
  getCustomerOrders,
  getOrderDetail,
  cancelOrder,
  noLogisticsDelivery,
  manualDelivery,
  type CustomerOrder,
  type OrderDetail,
} from '@/api/wrappers/orders';

interface OrdersPanelProps {
  accountId: string;
  buyerId: string;
  /** 当前会话ID：与 Web 端一致，客户订单按会话精确匹配 */
  chatId?: string;
  /** 当前会话商品ID：订单无会话ID时按 买家+商品 兜底匹配 */
  itemId?: string;
  /**
   * 聊天页内嵌模式：默认只展示第一笔（最近一笔）订单，
   * 超过一笔时显示「查看更多」展开全部订单。
   */
  collapsible?: boolean;
  /** 发码发券：打开券码选择弹窗（由聊天页持有弹窗状态） */
  onSendCodes?: (order: CustomerOrder) => void;
  /** 外部刷新令牌：变化时重新加载订单（如发码成功后订单可能已自动确认发货） */
  refreshToken?: number;
}

// ============ 订单操作状态判定 ============

/** 处于「待发货」语义、可执行发货/取消操作的状态集合 */
const SHIPPABLE_STATUSES = ['pending_ship', 'pending', 'paid', '待发货'];

/** 可执行取消的状态集合（含待付款） */
const CANCELLABLE_STATUSES = [
  'pending_payment',
  'pending_ship',
  'pending',
  'paid',
  '待付款',
  '待发货',
];

function isShippable(status: string): boolean {
  return SHIPPABLE_STATUSES.includes(status);
}

function isCancellable(status: string): boolean {
  return CANCELLABLE_STATUSES.includes(status);
}

/**
 * 订单单价：xy_orders.amount 是订单总额（单价×数量），卡片按闲鱼样式展示「单价 ×数量」，
 * 与 Web 端 CustomerOrdersPanel 口径一致；数量非法按 1 件处理。
 */
function formatUnitPrice(amount: string, quantity: number): string {
  const qty = quantity > 0 ? quantity : 1;
  const total = Number(amount);
  if (!Number.isFinite(total)) return '';
  return (total / qty).toFixed(2);
}

// ============ 紧凑操作按钮（订单卡片 / 聊天内嵌共用） ============

type ActionTone = 'neutral' | 'primary' | 'danger' | 'warning';

function CompactActionButton({
  label,
  onPress,
  loading,
  disabled,
  tone = 'neutral',
  c,
}: {
  label: string;
  onPress: () => void;
  loading?: boolean;
  disabled?: boolean;
  tone?: ActionTone;
  c: ThemeColors;
}) {
  const palette =
    tone === 'danger'
      ? { border: c.error, fg: c.error, bg: c.surface }
      : tone === 'primary'
        ? { border: c.primary, fg: '#FFFFFF', bg: c.primary }
        : tone === 'warning'
          ? { border: c.warning, fg: c.warning, bg: c.surface }
          : { border: c.border, fg: c.textSecondary, bg: c.surface };

  return (
    <Pressable
      onPress={onPress}
      disabled={disabled || loading}
      style={({ pressed }) => [
        styles.compactBtn,
        { borderColor: palette.border, backgroundColor: palette.bg },
        disabled && styles.compactBtnDisabled,
        pressed && !disabled && !loading && { opacity: 0.75 },
      ]}
    >
      {loading ? (
        <ActivityIndicator size="small" color={palette.fg} />
      ) : (
        <Text style={[styles.compactBtnText, { color: palette.fg }]} numberOfLines={1}>
          {label}
        </Text>
      )}
    </Pressable>
  );
}

// ============ 组件 ============

type ActionType = 'cancel' | 'noLogistics' | 'manual';

export function OrdersPanel({
  accountId,
  buyerId,
  chatId,
  itemId,
  collapsible,
  onSendCodes,
  refreshToken,
}: OrdersPanelProps) {
  const scheme = useColorScheme();
  const dark = scheme === 'dark';
  const c: ThemeColors = colors[dark ? 'dark' : 'light'];

  const [orders, setOrders] = useState<CustomerOrder[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [loadError, setLoadError] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [actionOrderNo, setActionOrderNo] = useState<string | null>(null);
  const [actionType, setActionType] = useState<ActionType | null>(null);
  const [detailVisible, setDetailVisible] = useState(false);
  const [detail, setDetail] = useState<OrderDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);

  const anyActionRunning = actionOrderNo !== null;

  const load = useCallback(
    async (isRefresh: boolean) => {
      if (!accountId || !buyerId) return;
      try {
        if (isRefresh) setRefreshing(true);
        else setLoading(true);
        setLoadError(false);
        const list = await getCustomerOrders(accountId, buyerId, chatId, itemId);
        setOrders(list);
      } catch (e) {
        console.error('加载客户订单失败', e);
        if (collapsible) {
          // 聊天页内嵌展示时不弹系统弹框，避免进入聊天页就打断用户
          setLoadError(true);
        } else {
          Alert.alert('加载失败', (e as Error).message || '无法获取订单列表');
        }
      } finally {
        setLoading(false);
        setRefreshing(false);
      }
    },
    [accountId, buyerId, chatId, itemId, collapsible],
  );

  useEffect(() => {
    load(false);
  }, [load]);

  // 切换会话/商品时回到「只展示一笔」状态
  useEffect(() => {
    setExpanded(false);
  }, [accountId, buyerId, chatId, itemId]);

  // 外部要求刷新（发码发券成功后订单状态可能变化）
  const refreshTokenRef = useRef(refreshToken);
  useEffect(() => {
    if (refreshTokenRef.current === refreshToken) return;
    refreshTokenRef.current = refreshToken;
    void load(true);
  }, [refreshToken, load]);

  const openDetail = useCallback(async (orderNo: string) => {
    setDetailVisible(true);
    setDetail(null);
    setDetailLoading(true);
    try {
      const d = await getOrderDetail(orderNo);
      setDetail(d);
    } catch (e) {
      Alert.alert('获取详情失败', (e as Error).message);
      setDetailVisible(false);
    } finally {
      setDetailLoading(false);
    }
  }, []);

  const closeDetail = useCallback(() => setDetailVisible(false), []);

  const runAction = useCallback(
    (order: CustomerOrder, type: ActionType) => {
      if (anyActionRunning) return;
      const fn =
        type === 'cancel'
          ? cancelOrder
          : type === 'noLogistics'
            ? noLogisticsDelivery
            : manualDelivery;
      const verb =
        type === 'cancel'
          ? '取消该订单'
          : type === 'noLogistics'
            ? '执行无物流发货'
            : '执行发卡发货';
      Alert.alert('操作确认', `确定${verb}？`, [
        { text: '取消', style: 'cancel' },
        {
          text: '确定',
          style: 'default',
          onPress: async () => {
            setActionOrderNo(order.order_no);
            setActionType(type);
            try {
              await fn(order.order_no);
              Alert.alert('操作成功', `${verb}已完成`);
              await load(true);
            } catch (e) {
              Alert.alert('操作失败', (e as Error).message);
            } finally {
              setActionOrderNo(null);
              setActionType(null);
            }
          },
        },
      ]);
    },
    [anyActionRunning, load],
  );

  const isThisAction = (orderNo: string, type: ActionType) =>
    actionOrderNo === orderNo && actionType === type;

  const renderOrderCard = (item: CustomerOrder, compact: boolean) => {
    const meta = getStatusMeta(item.status);
    const tc = toneColors(meta.tone, dark);
    const shippable = isShippable(item.status);
    const cancellable = isCancellable(item.status);
    const unitPrice = formatUnitPrice(item.amount, item.quantity);

    return (
      <Card style={[styles.orderCard, compact && styles.orderCardCompact]}>
        {/* 点击商品信息区打开详情（独立 Pressable，避免与按钮嵌套） */}
        <Pressable
          onPress={() => openDetail(item.order_no)}
          disabled={detailLoading}
          style={({ pressed }) => [
            styles.cardTop,
            pressed && ({ opacity: 0.85 } as ViewStyle),
          ]}
        >
          <View style={styles.cardHeadRow}>
            <View
              style={[styles.tag, { backgroundColor: tc.bg, borderRadius: radius.sm }]}
            >
              <Text style={[styles.tagText, { color: tc.fg }]}>{meta.label}</Text>
            </View>
            <Text style={[styles.amount, { color: c.error }]}>
              ¥{unitPrice || item.amount || '--'}
            </Text>
            <Text style={[styles.qty, { color: c.textSecondary }]}>
              ×{item.quantity}
            </Text>
          </View>
          <Text
            style={[styles.title, { color: c.text }]}
            numberOfLines={compact ? 1 : 2}
          >
            {item.item_title || item.item_id}
          </Text>
          {(item.spec_name || item.spec_value) ? (
            <Text style={[styles.specText, { color: c.primary }]} numberOfLines={1}>
              规格：{item.spec_name}
              {item.spec_value ? '：' + item.spec_value : ''}
            </Text>
          ) : null}
          <View style={styles.metaRow}>
            {item.placed_at ? (
              <Text style={[styles.time, { color: c.textMuted }]}>
                {formatDateTime(item.placed_at)}
              </Text>
            ) : null}
            <Text style={[styles.orderNo, { color: c.textMuted }]} numberOfLines={1}>
              订单：{item.order_no}
            </Text>
          </View>
          {item.delivery_fail_reason ? (
            <Text style={[styles.failReason, { color: c.error }]} numberOfLines={2}>
              {item.delivery_fail_reason}
            </Text>
          ) : null}
        </Pressable>

        {/* 操作区：详情 / 取消 */}
        <View style={styles.actionsRow}>
          <CompactActionButton
            label="详情"
            onPress={() => openDetail(item.order_no)}
            disabled={detailLoading || anyActionRunning}
            c={c}
          />
          {cancellable && (
            <CompactActionButton
              label="取消订单"
              tone="danger"
              onPress={() => runAction(item, 'cancel')}
              loading={isThisAction(item.order_no, 'cancel')}
              disabled={anyActionRunning}
              c={c}
            />
          )}
        </View>

        {/* 发货操作：无物流 / 发卡 / 发码 */}
        {shippable && (
          <View style={styles.actionsRow}>
            <CompactActionButton
              label="无物流发货"
              tone="primary"
              onPress={() => runAction(item, 'noLogistics')}
              loading={isThisAction(item.order_no, 'noLogistics')}
              disabled={anyActionRunning}
              c={c}
            />
            <CompactActionButton
              label={item.card_only_delivered ? '卡券已发送' : '发卡发货'}
              onPress={() => runAction(item, 'manual')}
              loading={isThisAction(item.order_no, 'manual')}
              disabled={anyActionRunning || item.card_only_delivered}
              c={c}
            />
            <CompactActionButton
              label="发码"
              tone="warning"
              onPress={() => onSendCodes?.(item)}
              disabled={anyActionRunning || !onSendCodes}
              c={c}
            />
          </View>
        )}
      </Card>
    );
  };

  const renderItem = ({ item }: { item: CustomerOrder }) => {
    return <View>{renderOrderCard(item, false)}</View>;
  };

  const detailModal = (
    <Modal
      visible={detailVisible}
      transparent
      animationType="fade"
      onRequestClose={closeDetail}
    >
      <View style={styles.modalOverlay}>
        <View
          style={[
            styles.modalCard,
            { backgroundColor: c.surface, borderColor: c.border },
          ]}
        >
          <View style={[styles.modalHeader, { borderBottomColor: c.border }]}>
            <Text style={[styles.modalTitle, { color: c.text }]}>订单详情</Text>
            <TouchableOpacity onPress={closeDetail} style={styles.closeBtn}>
              <Text style={[styles.closeText, { color: c.textSecondary }]}>✕</Text>
            </TouchableOpacity>
          </View>

          {detailLoading ? (
            <View style={styles.modalLoading}>
              <Loading label="加载详情..." />
            </View>
          ) : detail ? (
            <ScrollView
              style={styles.modalBody}
              contentContainerStyle={styles.modalBodyContent}
            >
              <Text style={[styles.title, { color: c.text }]} numberOfLines={3}>
                {detail.item_title || detail.order_no}
              </Text>
              <View style={styles.detailGrid}>
                <DetailRow label="实收金额" value={`¥${detail.amount || '--'}`} c={c} />
                <DetailRow label="数量" value={String(detail.quantity)} c={c} />
                <DetailRow
                  label="规格"
                  value={
                    detail.spec_name
                      ? `${detail.spec_name}${
                          detail.spec_value ? '：' + detail.spec_value : ''
                        }`
                      : '无'
                  }
                  c={c}
                />
                <DetailRow
                  label="订单状态"
                  value={getStatusMeta(detail.status).label}
                  c={c}
                />
                <DetailRow
                  label="收货人"
                  value={detail.receiver_name || '未获取'}
                  c={c}
                />
                <DetailRow
                  label="联系电话"
                  value={detail.receiver_phone || '未获取'}
                  c={c}
                />
                <DetailRow
                  label="收货地址"
                  value={detail.receiver_address || '未获取'}
                  c={c}
                />
              </View>
            </ScrollView>
          ) : null}
        </View>
      </View>
    </Modal>
  );

  // ============ 聊天页内嵌模式：只展示最近一笔订单，可「查看更多」展开 ============
  if (collapsible) {
    const visibleOrders = expanded ? orders : orders.slice(0, 1);
    return (
      <View
        style={[
          styles.inlineContainer,
          { backgroundColor: c.surface, borderBottomColor: c.border },
        ]}
      >
        <View style={styles.inlineHeader}>
          <View style={styles.inlineHeaderLeft}>
            <ShoppingBag size={14} color={c.primary} />
            <Text style={[styles.inlineHeaderTitle, { color: c.text }]}>
              客户订单{orders.length > 0 ? `（${orders.length}）` : ''}
            </Text>
          </View>
          <Pressable
            onPress={() => load(true)}
            disabled={refreshing}
            hitSlop={8}
            style={({ pressed }) => [pressed && { opacity: 0.6 }]}
          >
            <Text style={[styles.inlineRefresh, { color: c.primary }]}>
              {refreshing ? '刷新中...' : '刷新'}
            </Text>
          </Pressable>
        </View>

        {loading && orders.length === 0 ? (
          <Text style={[styles.inlineHint, { color: c.textMuted }]}>加载订单...</Text>
        ) : loadError && orders.length === 0 ? (
          <Pressable onPress={() => load(true)} hitSlop={8}>
            <Text style={[styles.inlineHint, { color: c.error }]}>
              订单加载失败，点击重试
            </Text>
          </Pressable>
        ) : orders.length === 0 ? (
          <Text style={[styles.inlineHint, { color: c.textMuted }]}>暂无订单</Text>
        ) : (
          <ScrollView
            style={[styles.inlineScroll, expanded && styles.inlineScrollExpanded]}
            nestedScrollEnabled
            showsVerticalScrollIndicator={expanded}
          >
            {visibleOrders.map((order) => (
              <View key={order.order_no} style={styles.inlineOrder}>
                {renderOrderCard(order, true)}
              </View>
            ))}
          </ScrollView>
        )}

        {orders.length > 1 ? (
          <Pressable
            onPress={() => setExpanded((v) => !v)}
            hitSlop={6}
            style={({ pressed }) => [styles.moreBtn, pressed && { opacity: 0.6 }]}
          >
            <Text style={[styles.moreText, { color: c.primary }]}>
              {expanded ? '收起' : `查看更多（共 ${orders.length} 笔）`}
            </Text>
            {expanded ? (
              <ChevronUp size={14} color={c.primary} />
            ) : (
              <ChevronDown size={14} color={c.primary} />
            )}
          </Pressable>
        ) : null}

        {detailModal}
      </View>
    );
  }

  // ============ 弹窗模式（完整订单列表） ============
  if (loading) {
    return <Loading label="加载订单..." />;
  }

  return (
    <View style={[styles.container, { backgroundColor: c.background }]}>
      <View style={[styles.header, { borderBottomColor: c.border }]}>
        <Text style={[styles.headerTitle, { color: c.text }]}>
          客户订单{orders.length > 0 ? ` (${orders.length})` : ''}
        </Text>
        <Pressable
          onPress={() => load(true)}
          disabled={refreshing}
          style={({ pressed }) => [
            styles.refreshBtn,
            pressed && { opacity: 0.6 } as ViewStyle,
          ]}
        >
          <Text style={[styles.refreshText, { color: c.primary }]}>
            {refreshing ? '刷新中...' : '刷新'}
          </Text>
        </Pressable>
      </View>

      <FlatList
        data={orders}
        keyExtractor={(item) => item.order_no}
        renderItem={renderItem}
        contentContainerStyle={styles.list}
        refreshControl={
          <RefreshControl
            refreshing={refreshing}
            onRefresh={() => load(true)}
            colors={[c.primary]}
            tintColor={c.primary}
          />
        }
        ListEmptyComponent={
          <View style={styles.empty}>
            <Text style={[styles.emptyText, { color: c.textMuted }]}>暂无订单</Text>
          </View>
        }
      />

      {detailModal}
    </View>
  );
}

// ============ 样式 ============

const styles = StyleSheet.create({
  container: { flex: 1 },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.md,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  headerTitle: { ...typography.heading, fontSize: 15 },
  refreshBtn: { paddingHorizontal: spacing.sm, paddingVertical: spacing.xs },
  refreshText: { ...typography.caption, fontWeight: '600' },
  list: { padding: spacing.md, gap: spacing.md },
  empty: {
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 60,
  },
  emptyText: { ...typography.body },
  // ---- 聊天页内嵌订单条 ----
  inlineContainer: {
    paddingHorizontal: spacing.md,
    paddingTop: 4,
    paddingBottom: spacing.xs,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  inlineHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  inlineHeaderLeft: { flexDirection: 'row', alignItems: 'center', gap: spacing.xs },
  inlineHeaderTitle: { ...typography.caption, fontWeight: '600' },
  inlineRefresh: { ...typography.small, fontWeight: '600' },
  inlineHint: { ...typography.small, paddingVertical: spacing.xs },
  inlineScroll: { flexGrow: 0 },
  inlineScrollExpanded: { maxHeight: 280 },
  inlineOrder: { marginTop: spacing.xs },
  moreBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 2,
    paddingVertical: spacing.xs,
  },
  moreText: { ...typography.small, fontWeight: '600' },
  // ---- 订单卡片 ----
  orderCard: { padding: spacing.md, gap: 0 },
  orderCardCompact: { padding: spacing.sm, borderRadius: 12 },
  cardTop: { gap: 3 },
  cardHeadRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
  },
  title: { ...typography.body, fontSize: 14, lineHeight: 20, fontWeight: '600' },
  specText: { ...typography.small, fontWeight: '500' },
  metaRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing.sm,
  },
  amount: { ...typography.caption, fontWeight: '700' },
  qty: { ...typography.small },
  tag: {
    paddingHorizontal: spacing.sm,
    paddingVertical: 1,
    marginRight: 'auto',
  },
  tagText: { ...typography.small, fontWeight: '600' },
  time: { ...typography.small, flexShrink: 0 },
  orderNo: { ...typography.small, flex: 1, textAlign: 'right' },
  failReason: { ...typography.small, marginTop: 2 },
  actionsRow: {
    flexDirection: 'row',
    gap: 6,
    marginTop: 6,
  },
  compactBtn: {
    flex: 1,
    minHeight: 32,
    borderRadius: 8,
    borderWidth: 1,
    paddingHorizontal: spacing.xs,
    alignItems: 'center',
    justifyContent: 'center',
  },
  compactBtnDisabled: { opacity: 0.4 },
  compactBtnText: { fontSize: 12, fontWeight: '600' },
  // Modal
  modalOverlay: {
    flex: 1,
    backgroundColor: 'rgba(0,0,0,0.5)',
    alignItems: 'center',
    justifyContent: 'center',
    padding: spacing.lg,
  },
  modalCard: {
    width: '100%',
    maxWidth: 420,
    maxHeight: '80%',
    borderRadius: radius.lg,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: 'hidden',
  },
  modalHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.md,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  modalTitle: { ...typography.heading, fontSize: 16 },
  closeBtn: { padding: spacing.xs },
  closeText: { fontSize: 20 },
  modalLoading: { height: 220 },
  modalBody: {},
  modalBodyContent: { padding: spacing.lg, gap: spacing.sm },
  detailGrid: { gap: spacing.sm },
});
