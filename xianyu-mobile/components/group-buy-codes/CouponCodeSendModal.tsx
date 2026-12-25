/**
 * 发码发券弹窗（订单维度，移动端）
 *
 * 对齐 Web 端 CouponCodeSendModal：自动匹配订单商品的可用券码，按订单规格排序分组
 * （匹配的在前、其他规格折叠），勾选多张后生成二维码图片发给买家，发送成功的券码
 * 立即标记核销并绑定该订单号。
 */
import { useEffect, useMemo, useState } from 'react';
import {
  View,
  Text,
  StyleSheet,
  ActivityIndicator,
  Pressable,
  ScrollView,
  Alert,
} from 'react-native';
import { useColorScheme } from 'react-native';
import { QrCode, ChevronDown, ChevronRight } from 'lucide-react-native';
import { Button, FormModal } from '@/components/ui';
import { colors, spacing, typography, radius } from '@/lib/theme';
import {
  getAvailableGroupBuyCodes,
  sendGroupBuyCodes,
  type GroupBuyCode,
} from '@/api/wrappers/group-buy-codes';

// 与后端单次发送上限保持一致
const MAX_SEND_COUNT = 20;

/** 订单金额：xy_orders.amount 是订单总额（单价×数量），统一展示两位小数 */
function formatOrderAmount(amount: string): string {
  const value = Number(amount);
  return Number.isFinite(value) ? value.toFixed(2) : amount;
}

interface SendResultSummary {
  successCount: number;
  failCount: number;
  details: { code: string; success: boolean; message: string }[];
}

interface Props {
  visible: boolean;
  accountId: string;
  cid: string;
  toUserId: string;
  itemId?: string;
  itemTitle?: string;
  /** 绑定的订单号：发送成功的券码会写入该订单号与买家ID */
  orderNo?: string;
  /** 订单规格：匹配规则与自动发货一致——有规格只匹配同规格券码，无规格只匹配无规格券码 */
  orderSpecName?: string;
  orderSpecValue?: string;
  /** 订单总额与购买数量：红色标注，提醒按数量发够券码，避免多数量订单漏发 */
  orderAmount?: string;
  orderQuantity?: number;
  onClose: () => void;
  /** 发送成功后回传图片信息，供聊天区即时展示 */
  onSent: (messages: { imageUrl: string; messageId: string }[]) => void;
}

export function CouponCodeSendModal({
  visible,
  accountId,
  cid,
  toUserId,
  itemId,
  itemTitle,
  orderNo,
  orderSpecName,
  orderSpecValue,
  orderAmount,
  orderQuantity,
  onClose,
  onSent,
}: Props) {
  const scheme = useColorScheme();
  const c = colors[scheme === 'dark' ? 'dark' : 'light'];

  const [loading, setLoading] = useState(false);
  const [codes, setCodes] = useState<GroupBuyCode[]>([]);
  const [selectedIds, setSelectedIds] = useState<Set<number>>(new Set());
  const [sending, setSending] = useState(false);
  const [sendResult, setSendResult] = useState<SendResultSummary | null>(null);
  const [showOtherCodes, setShowOtherCodes] = useState(false);

  // 每次打开重新加载可用券码并重置选择/结果
  useEffect(() => {
    if (!visible) return;
    let cancelled = false;
    setSelectedIds(new Set());
    setSendResult(null);
    setShowOtherCodes(false);
    setSending(false);

    if (!accountId || !itemId) {
      setCodes([]);
      setLoading(false);
      return;
    }

    setLoading(true);
    getAvailableGroupBuyCodes(accountId, itemId)
      .then((list) => {
        if (!cancelled) setCodes(list);
      })
      .catch((e) => {
        if (!cancelled) {
          setCodes([]);
          Alert.alert('加载失败', (e as Error).message || '加载可用券码失败');
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [visible, accountId, itemId]);

  // 规格匹配规则与自动发货一致：订单带规格只认同规格券码，无规格只认无规格券码
  const hasOrderSpec = !!(orderSpecName || orderSpecValue);
  const { matchedCodes, otherCodes } = useMemo(() => {
    const matches = (code: GroupBuyCode) => {
      if (hasOrderSpec) {
        return (
          (code.spec_name || '') === (orderSpecName || '') &&
          (code.spec_value || '') === (orderSpecValue || '')
        );
      }
      return !(code.spec_name || code.spec_value);
    };
    return {
      matchedCodes: codes.filter(matches),
      otherCodes: codes.filter((code) => !matches(code)),
    };
  }, [codes, hasOrderSpec, orderSpecName, orderSpecValue]);

  // 无任何匹配券码时自动展开，避免列表看起来是空的
  const otherExpanded = showOtherCodes || matchedCodes.length === 0;

  function toggleCode(id: number) {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) {
        next.delete(id);
      } else {
        if (next.size >= MAX_SEND_COUNT) {
          Alert.alert('提示', `单次最多发送 ${MAX_SEND_COUNT} 张券码`);
          return prev;
        }
        next.add(id);
      }
      return next;
    });
  }

  function handleSelectAll() {
    const allSelected =
      matchedCodes.length > 0 && matchedCodes.every((code) => selectedIds.has(code.id));
    if (allSelected) {
      setSelectedIds(new Set());
      return;
    }
    setSelectedIds(new Set(matchedCodes.slice(0, MAX_SEND_COUNT).map((code) => code.id)));
  }

  async function handleSend() {
    if (sending) return;
    if (selectedIds.size === 0) {
      Alert.alert('提示', '请至少选择一个券码');
      return;
    }
    if (!cid || !toUserId) {
      Alert.alert('提示', '当前会话缺少接收人信息，无法发送');
      return;
    }
    setSending(true);
    setSendResult(null);
    try {
      const res = await sendGroupBuyCodes({
        account_id: accountId,
        cid,
        to_user_id: toUserId,
        code_ids: Array.from(selectedIds),
        item_id: itemId,
        order_no: orderNo,
      });

      const results = res.data?.results || [];
      const sent = results
        .filter((item) => item.success && item.image_url)
        .map((item) => ({ imageUrl: item.image_url as string, messageId: item.message_id || '' }));
      if (sent.length > 0) onSent(sent);

      const summary: SendResultSummary = {
        successCount:
          res.data?.success_count ?? results.filter((item) => item.success).length,
        failCount: res.data?.fail_count ?? results.filter((item) => !item.success).length,
        details: results.map((item) => ({
          code: item.code,
          success: item.success,
          message: item.message,
        })),
      };
      setSendResult(summary);

      if (summary.failCount === 0) {
        onClose();
        Alert.alert('发送成功', res.message || '券码已发送并核销');
        return;
      }

      Alert.alert('发送完成', res.message || `成功 ${summary.successCount} 张，失败 ${summary.failCount} 张`);
      // 有失败：刷新可用列表（成功券码已核销消失），清空选择，保留弹窗便于重试
      try {
        const list = await getAvailableGroupBuyCodes(accountId, itemId || '');
        setCodes(list);
      } catch {
        // 列表刷新失败不影响本次发送结果；下次打开会重新加载
      }
      setSelectedIds(new Set());
    } catch (e) {
      Alert.alert('发送失败', (e as Error).message || '发送失败');
    } finally {
      setSending(false);
    }
  }

  const renderCodeRow = (code: GroupBuyCode) => {
    const checked = selectedIds.has(code.id);
    return (
      <Pressable
        key={code.id}
        onPress={() => toggleCode(code.id)}
        style={[
          styles.codeRow,
          { borderTopColor: c.border },
          checked && { backgroundColor: c.primaryLight },
        ]}
      >
        <View
          style={[
            styles.checkbox,
            {
              borderColor: checked ? c.primary : c.textMuted,
              backgroundColor: checked ? c.primary : 'transparent',
            },
          ]}
        >
          {checked ? <Text style={styles.checkmark}>✓</Text> : null}
        </View>
        <View style={styles.codeMain}>
          <View style={styles.codeLine}>
            <Text style={[styles.codeText, { color: c.text }]}>{code.code}</Text>
            {code.spec_name || code.spec_value ? (
              <Text style={[styles.specTag, { color: c.primary, backgroundColor: c.primaryLight }]}>
                {code.spec_name}:{code.spec_value}
              </Text>
            ) : null}
          </View>
          {code.remark ? (
            <Text style={[styles.codeRemark, { color: c.textMuted }]} numberOfLines={1}>
              备注：{code.remark}
            </Text>
          ) : null}
        </View>
      </Pressable>
    );
  };

  const matchedSelected =
    matchedCodes.length > 0 && matchedCodes.every((code) => selectedIds.has(code.id));

  return (
    <FormModal
      visible={visible}
      onClose={() => {
        if (!sending) onClose();
      }}
      title="发码发券"
      contentStyle={styles.sheet}
    >
      {/* 滚动区显式限高，底部按钮固定：券码多时不会把按钮挤出屏幕 */}
      <ScrollView
        style={styles.sheetScroll}
        contentContainerStyle={styles.sheetBody}
        nestedScrollEnabled
      >
        <View style={[styles.orderBox, { backgroundColor: c.surfaceAlt }]}>
          <Text style={[styles.orderTitle, { color: c.text }]} numberOfLines={2}>
            {itemTitle || '当前会话商品'}
          </Text>
          {(orderAmount || orderQuantity !== undefined) && (
            <View style={styles.orderAmountRow}>
              {orderAmount ? (
                <Text style={[styles.orderAmount, { color: c.error }]}>
                  订单金额 ¥{formatOrderAmount(orderAmount)}
                </Text>
              ) : null}
              {orderQuantity !== undefined ? (
                <Text style={[styles.orderAmount, { color: c.error }]}>
                  购买数量 {orderQuantity > 0 ? orderQuantity : 1}
                </Text>
              ) : null}
            </View>
          )}
          {itemId ? (
            <Text style={[styles.orderMeta, { color: c.textMuted }]} numberOfLines={1}>
              商品ID：{itemId}
            </Text>
          ) : null}
          {hasOrderSpec ? (
            <Text style={[styles.orderMeta, { color: c.textMuted }]} numberOfLines={1}>
              订单规格：{orderSpecName}:{orderSpecValue}
            </Text>
          ) : null}
          {orderNo ? (
            <Text style={[styles.orderMeta, { color: c.textMuted }]} numberOfLines={1}>
              订单号：{orderNo}
            </Text>
          ) : null}
        </View>

        {sendResult && sendResult.failCount > 0 ? (
          <View style={[styles.resultBox, { borderColor: c.border }]}>
            <View style={styles.resultSummary}>
              <Text style={[styles.resultOk, { color: c.success }]}>
                发送成功 {sendResult.successCount} 张
              </Text>
              <Text style={[styles.resultFail, { color: c.error }]}>
                失败 {sendResult.failCount} 张
              </Text>
            </View>
            {sendResult.details
              .filter((item) => !item.success)
              .map((item, index) => (
                <Text key={index} style={[styles.resultDetail, { color: c.error }]}>
                  {item.code}（{item.message || '发送失败'}）
                </Text>
              ))}
          </View>
        ) : null}

        {!itemId ? (
          <Text style={[styles.empty, { color: c.textMuted }]}>
            当前订单未识别到商品，无法匹配券码
          </Text>
        ) : loading ? (
          <ActivityIndicator color={c.primary} style={styles.loader} />
        ) : codes.length === 0 ? (
          <View style={styles.emptyBox}>
            <QrCode size={30} color={c.textMuted} />
            <Text style={[styles.empty, { color: c.textMuted }]}>该商品暂无可用的团购券码</Text>
          </View>
        ) : (
          <>
            {matchedCodes.length === 0 ? (
              <View
                style={[
                  styles.warnBox,
                  { backgroundColor: scheme === 'dark' ? '#3A2A00' : '#FFFBEB' },
                ]}
              >
                <Text style={[styles.warnText, { color: c.warning }]}>
                  {hasOrderSpec
                    ? `订单规格「${orderSpecName}:${orderSpecValue}」暂无匹配的可用券码，请展开其他规格人工核对`
                    : '订单无规格，暂无「不区分规格」的可用券码，请展开其他规格人工核对'}
                </Text>
              </View>
            ) : null}

            <View style={styles.listHead}>
              <Text style={[styles.listHeadText, { color: c.textSecondary }]}>
                {otherCodes.length > 0
                  ? `规格匹配 ${matchedCodes.length} 个`
                  : `可用券码 ${codes.length} 个`}
                ，已选 {selectedIds.size} 个
              </Text>
              <Pressable
                onPress={handleSelectAll}
                disabled={matchedCodes.length === 0}
                hitSlop={8}
              >
                <Text
                  style={[
                    styles.selectAll,
                    { color: matchedCodes.length > 0 ? c.primary : c.textMuted },
                  ]}
                >
                  {matchedSelected ? '取消全选' : '全选'}
                </Text>
              </Pressable>
            </View>

            <View style={[styles.codeList, { borderColor: c.border }]}>
              {matchedCodes.map(renderCodeRow)}
              {otherCodes.length > 0 ? (
                <>
                  <Pressable
                    onPress={() => setShowOtherCodes((v) => !v)}
                    style={[
                      styles.otherHeader,
                      { backgroundColor: c.surfaceAlt, borderTopColor: c.border },
                    ]}
                  >
                    {otherExpanded ? (
                      <ChevronDown size={14} color={c.warning} />
                    ) : (
                      <ChevronRight size={14} color={c.textSecondary} />
                    )}
                    <Text
                      style={[
                        styles.otherHeaderText,
                        { color: otherExpanded ? c.warning : c.textSecondary },
                      ]}
                    >
                      其他规格券码 {otherCodes.length} 个
                    </Text>
                  </Pressable>
                  {otherExpanded ? otherCodes.map(renderCodeRow) : null}
                </>
              ) : null}
            </View>

            <Text style={[styles.tip, { color: c.warning }]}>
              发送成功后券码将立即标记为已核销并绑定该订单，不可再次发送
            </Text>
          </>
        )}
      </ScrollView>

      <View style={styles.actions}>
        <Button
          label="取消"
          variant="secondary"
          onPress={onClose}
          disabled={sending}
          style={styles.actionBtn}
        />
        <Button
          label="发送并核销"
          onPress={handleSend}
          loading={sending}
          disabled={sending || !itemId || selectedIds.size === 0}
          style={styles.actionBtn}
        />
      </View>
    </FormModal>
  );
}

const styles = StyleSheet.create({
  sheet: { maxHeight: '92%' },
  sheetScroll: { maxHeight: 440 },
  sheetBody: { gap: spacing.md },
  orderBox: { borderRadius: radius.md, padding: spacing.md, gap: 4 },
  orderTitle: { ...typography.body, fontWeight: '600', fontSize: 14, lineHeight: 20 },
  orderAmountRow: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.md, marginTop: 2 },
  orderAmount: { ...typography.caption, fontWeight: '700' },
  orderMeta: { ...typography.small },
  resultBox: { borderRadius: radius.md, borderWidth: 1, padding: spacing.md, gap: spacing.xs },
  resultSummary: { flexDirection: 'row', alignItems: 'center', gap: spacing.md },
  resultOk: { ...typography.caption, fontWeight: '600' },
  resultFail: { ...typography.caption, fontWeight: '600' },
  resultDetail: { ...typography.small },
  emptyBox: { alignItems: 'center', gap: spacing.sm, paddingVertical: spacing.xl },
  empty: { ...typography.caption, textAlign: 'center', paddingVertical: spacing.lg },
  loader: { paddingVertical: spacing.xl },
  warnBox: { borderRadius: radius.md, paddingHorizontal: spacing.md, paddingVertical: spacing.sm },
  warnText: { ...typography.small, lineHeight: 18 },
  listHead: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  listHeadText: { ...typography.small },
  selectAll: { ...typography.small, fontWeight: '600' },
  codeList: {
    borderRadius: radius.md,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: 'hidden',
  },
  codeRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: spacing.sm,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  checkbox: {
    width: 20,
    height: 20,
    borderRadius: radius.full,
    borderWidth: 1.5,
    alignItems: 'center',
    justifyContent: 'center',
    marginTop: 1,
  },
  checkmark: { color: '#FFFFFF', fontSize: 12, fontWeight: '700', lineHeight: 14 },
  codeMain: { flex: 1, minWidth: 0, gap: 2 },
  codeLine: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: spacing.xs },
  codeText: { ...typography.caption, fontWeight: '500', fontFamily: 'monospace' },
  specTag: {
    ...typography.small,
    paddingHorizontal: spacing.xs,
    paddingVertical: 1,
    borderRadius: radius.sm,
    overflow: 'hidden',
  },
  codeRemark: { ...typography.small },
  otherHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  otherHeaderText: { ...typography.small, fontWeight: '600' },
  tip: { ...typography.small, lineHeight: 18 },
  actions: { flexDirection: 'row', gap: spacing.sm, marginTop: spacing.md },
  actionBtn: { flex: 1 },
});
