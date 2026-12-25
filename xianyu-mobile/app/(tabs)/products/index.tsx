import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  View,
  Text,
  StyleSheet,
  FlatList,
  Pressable,
  RefreshControl,
  ActivityIndicator,
  Alert,
  ScrollView,
  TextInput,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useColorScheme } from 'react-native';
import { QrCode, Plus, Trash2, Search, Copy, FileCheck, Eye } from 'lucide-react-native';
import * as Clipboard from 'expo-clipboard';
import { Badge, Button, EmptyState, FormModal, Loading, SwipeableRow } from '@/components/ui';
import {
  GroupBuyCodeImportModal,
  type GroupBuyCodeImportPreset,
} from '@/components/group-buy-codes/GroupBuyCodeImportModal';
import { GroupBuyCodePreviewModal } from '@/components/group-buy-codes/GroupBuyCodePreviewModal';
import { groupBuyPlatformLabel } from '@/lib/groupBuyPlatform';
import { STATUS_BAR_COLORS, STATUS_META, STATUS_ORDER } from '@/lib/groupBuyCodeStatus';
import { colors, spacing, typography, radius } from '@/lib/theme';
import { useAccountsStore } from '@/stores/accounts';
import { getXianyuItems } from '@/api/wrappers/items';
import { usePagedList } from '@/hooks/usePagedList';
import {
  getGroupBuyCodes,
  getGroupBuyCodeSummary,
  deleteGroupBuyCode,
  batchDeleteGroupBuyCodes,
  reviewRefundCode,
  getRefundRecord,
  type GroupBuyCode,
  type GroupBuyCodeStatus,
  type GroupBuyCodeSummaryRow,
} from '@/api/wrappers/group-buy-codes';

type ViewTab = 'summary' | 'list';

// 状态徽章 / 汇总状态条配色 / 状态条顺序见 @/lib/groupBuyCodeStatus（与券码图片预览弹窗共用）

/** 规格筛选的特殊值：不区分规格 */
const SPEC_NONE = '__none__';

interface SummarySpec {
  key: string;
  specName: string;
  specValue: string;
  specLabel: string;
  counts: Record<GroupBuyCodeStatus, number>;
  total: number;
}

interface SummaryGroup {
  key: string;
  accountId: string;
  itemId: string;
  title: string;
  itemTitle: string;
  specs: SummarySpec[];
}

interface CodeFilters {
  accountId: string;
  itemId: string;
  status: string;
  search: string;
  spec: string;
}

const EMPTY_FILTERS: CodeFilters = { accountId: '', itemId: '', status: '', search: '', spec: '' };

/** "2026-01-01T12:34:56" -> "2026-01-01 12:34" */
function formatTime(value?: string | null): string {
  if (!value) return '';
  return value.replace('T', ' ').slice(0, 16);
}

function specLabelOf(name: string, value: string): string {
  return name || value ? `${name}:${value}` : '不区分规格';
}

/** 规格筛选 value → 后端查询参数（''=不过滤，SPEC_NONE=只取无规格券码，`名:值`=成对精确匹配） */
function parseSpecFilter(value: string): { spec_name?: string; spec_value?: string; unspec_only?: boolean } {
  if (!value) return {};
  if (value === SPEC_NONE) return { unspec_only: true };
  const idx = value.indexOf(':');
  if (idx <= 0 || idx === value.length - 1) return {};
  return { spec_name: value.slice(0, idx), spec_value: value.slice(idx + 1) };
}

/** 券码是否可删除（已作废可删除；已核销 / 退款待审核不可删除） */
function canDelete(code: GroupBuyCode) {
  return code.status !== 'delivered' && code.status !== 'refund_pending';
}

export default function GroupBuyCodeScreen() {
  const scheme = useColorScheme();
  const c = colors[scheme === 'dark' ? 'dark' : 'light'];
  const accounts = useAccountsStore((s) => s.options);
  const loadAccounts = useAccountsStore((s) => s.load);

  const [viewTab, setViewTab] = useState<ViewTab>('summary');

  // ---- 汇总 ----
  const [summaryRows, setSummaryRows] = useState<GroupBuyCodeSummaryRow[]>([]);
  const [summaryLoading, setSummaryLoading] = useState(true);
  const [summaryError, setSummaryError] = useState(false);
  const [summaryRefreshing, setSummaryRefreshing] = useState(false);
  const summarySeq = useRef(0);

  // ---- 明细 ----
  const [filters, setFilters] = useState<CodeFilters>(EMPTY_FILTERS);
  const [selectMode, setSelectMode] = useState(false);
  const [selectedIds, setSelectedIds] = useState<Set<number>>(new Set());
  const [deleting, setDeleting] = useState(false);

  // ---- 筛选弹层 ----
  const [filterOpen, setFilterOpen] = useState(false);
  const [draft, setDraft] = useState<CodeFilters>(EMPTY_FILTERS);
  const [itemOptions, setItemOptions] = useState<{ item_id: string; title: string }[]>([]);
  const [itemsLoading, setItemsLoading] = useState(false);

  // ---- 弹窗 ----
  const [importOpen, setImportOpen] = useState(false);
  const [importPreset, setImportPreset] = useState<GroupBuyCodeImportPreset | undefined>(undefined);
  // 券码图片预览：关闭时只收起弹窗，保留 target 供关闭动画期间继续渲染
  const [previewVisible, setPreviewVisible] = useState(false);
  const [previewTarget, setPreviewTarget] = useState<GroupBuyCode | null>(null);
  const [reviewTarget, setReviewTarget] = useState<GroupBuyCode | null>(null);
  const [reviewReason, setReviewReason] = useState<{ loading: boolean; text: string; statusDesc: string }>({ loading: false, text: '', statusDesc: '' });
  const [reviewing, setReviewing] = useState(false);

  const accountLabel = useCallback(
    (id: string) => {
      const account = accounts.find((a) => a.id === id);
      return account?.remark ? `${id} (${account.remark})` : id;
    },
    [accounts],
  );

  const loadSummary = useCallback(async () => {
    const seq = ++summarySeq.current;
    try {
      setSummaryError(false);
      const rows = await getGroupBuyCodeSummary();
      if (seq !== summarySeq.current) return;
      setSummaryRows(rows);
    } catch {
      if (seq === summarySeq.current) setSummaryError(true);
    } finally {
      if (seq === summarySeq.current) setSummaryLoading(false);
    }
  }, []);

  // 筛选条件经 ref 读取：fetchPage 身份保持稳定，筛选变化不会触发 usePagedList 重建
  const filtersRef = useRef(filters);
  useEffect(() => { filtersRef.current = filters; }, [filters]);

  const {
    items: codes,
    total,
    loading: codesLoading,
    refreshing,
    loadingMore,
    hasMore,
    refresh: refreshCodes,
    loadMore,
  } = usePagedList<GroupBuyCode>({
    mode: 'page',
    pageSize: 50,
    auto: false,
    fetchPage: async ({ page = 1, limit = 50 }) => {
      const f = filtersRef.current;
      const result = await getGroupBuyCodes({
        page,
        page_size: limit,
        account_id: f.accountId || undefined,
        item_id: f.itemId || undefined,
        status: f.status || undefined,
        search: f.search || undefined,
        ...parseSpecFilter(f.spec),
      });
      // usePagedList 约定返回 items，列表接口返回的是 list
      return { items: result.list, total: result.total };
    },
    onError: (e) => Alert.alert('加载失败', e.message),
  });

  useEffect(() => {
    void loadAccounts();
    void loadSummary();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 明细视图首次进入时拉取第一页（auto=false）
  const listLoadedRef = useRef(false);
  useEffect(() => {
    if (viewTab !== 'list' || listLoadedRef.current) return;
    listLoadedRef.current = true;
    void refreshCodes();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [viewTab]);

  // 汇总数据透视：按 账号+商品 分组，组内按规格聚合各状态数量（口径同 Web 端 summaryGroups）
  const summaryGroups = useMemo(() => {
    const map = new Map<string, SummaryGroup>();
    const keyword = filters.search.trim().toLowerCase();
    for (const row of summaryRows) {
      if (filters.accountId && row.account_id !== filters.accountId) continue;
      if (filters.itemId && row.item_id !== filters.itemId) continue;
      if (filters.status && row.status !== filters.status) continue;
      if (keyword && !`${row.item_title || ''} ${row.item_id}`.toLowerCase().includes(keyword)) continue;
      const groupKey = `${row.account_id}|${row.item_id}`;
      let group = map.get(groupKey);
      if (!group) {
        group = {
          key: groupKey,
          accountId: row.account_id,
          itemId: row.item_id,
          title: row.item_title || '未命名商品',
          itemTitle: row.item_title,
          specs: [],
        };
        map.set(groupKey, group);
      }
      const specKey = `${row.spec_name}|${row.spec_value}`;
      let spec = group.specs.find((s) => s.key === specKey);
      if (!spec) {
        spec = {
          key: specKey,
          specName: row.spec_name,
          specValue: row.spec_value,
          specLabel: specLabelOf(row.spec_name, row.spec_value),
          counts: { available: 0, sending: 0, delivered: 0, refund_pending: 0, voided: 0, exported: 0 },
          total: 0,
        };
        group.specs.push(spec);
      }
      if (row.status in spec.counts) spec.counts[row.status] += row.count;
      spec.total += row.count;
    }
    return Array.from(map.values());
  }, [summaryRows, filters]);

  // 筛选弹层：选择账号后加载该账号的在售商品
  useEffect(() => {
    if (!filterOpen || !draft.accountId) {
      setItemOptions([]);
      return;
    }
    let cancelled = false;
    setItemsLoading(true);
    getXianyuItems(1, 100, draft.accountId, 'on_sale')
      .then((page) => {
        if (!cancelled) setItemOptions(page.items.map((item) => ({ item_id: item.item_id, title: item.title })));
      })
      .catch(() => { if (!cancelled) setItemOptions([]); })
      .finally(() => { if (!cancelled) setItemsLoading(false); });
    return () => { cancelled = true; };
  }, [filterOpen, draft.accountId]);

  // 规格筛选选项：从汇总数据里取当前账号+商品的规格组合
  const specOptions = useMemo(() => {
    if (!draft.accountId || !draft.itemId) return [];
    const seen = new Set<string>();
    const options: string[] = [];
    for (const row of summaryRows) {
      if (row.account_id !== draft.accountId || row.item_id !== draft.itemId) continue;
      const key = `${row.spec_name}:${row.spec_value}`;
      if (key === ':' || seen.has(key)) continue;
      seen.add(key);
      options.push(key);
    }
    return options;
  }, [summaryRows, draft.accountId, draft.itemId]);

  const hasFilter = !!(filters.accountId || filters.itemId || filters.status || filters.search || filters.spec);

  async function applyFilters(next: CodeFilters) {
    setFilters(next);
    filtersRef.current = next;
    setViewTab('list');
    setSelectMode(false);
    setSelectedIds(new Set());
    // 同步更新 ref 后立即刷新，refresh 内部读的是 ref，能拿到新条件
    listLoadedRef.current = true;
    await refreshCodes();
  }

  function openFilter() {
    setDraft(filters);
    setFilterOpen(true);
  }

  // 汇总页点商品标题 → 带账号+商品跳明细；点规格行 → 再带上规格
  function jumpToDetail(accountId: string, itemId: string, spec = '') {
    void applyFilters({ accountId, itemId, status: '', search: '', spec });
  }

  async function handleRefresh() {
    if (viewTab === 'summary') {
      setSummaryRefreshing(true);
      await loadSummary();
      setSummaryRefreshing(false);
      return;
    }
    await refreshCodes();
    void loadSummary();
  }

  function toggleSelect(id: number) {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  // 当前页可勾选的券码（与 Web 端口径一致：已核销 / 退款待审核 不参与批量删除（已作废可删））
  const selectableIds = useMemo(() => codes.filter(canDelete).map((code) => code.id), [codes]);
  const allSelected = selectableIds.length > 0 && selectableIds.every((id) => selectedIds.has(id));

  function toggleSelectAll() {
    setSelectedIds(allSelected ? new Set() : new Set(selectableIds));
  }

  function handleDelete(code: GroupBuyCode) {
    Alert.alert('删除券码', `确定要删除券码「${code.code}」吗？此操作不可恢复。`, [
      { text: '取消', style: 'cancel' },
      {
        text: '删除',
        style: 'destructive',
        onPress: async () => {
          try {
            await deleteGroupBuyCode(code.id);
            await refreshCodes();
            void loadSummary();
          } catch (e) {
            Alert.alert('删除失败', (e as Error).message);
          }
        },
      },
    ]);
  }

  function handleBatchDelete() {
    if (deleting || selectedIds.size === 0) return;
    Alert.alert('批量删除确认', `确定要删除选中的 ${selectedIds.size} 个券码吗？已核销/退款待审核的券码会自动跳过，删除后无法恢复。`, [
      { text: '取消', style: 'cancel' },
      {
        text: '删除',
        style: 'destructive',
        onPress: async () => {
          setDeleting(true);
          try {
            const result = await batchDeleteGroupBuyCodes(Array.from(selectedIds));
            setSelectedIds(new Set());
            setSelectMode(false);
            Alert.alert('操作完成', `已删除 ${result.deleted} 个券码${result.skipped > 0 ? `，跳过 ${result.skipped} 个` : ''}`);
            await refreshCodes();
            void loadSummary();
          } catch (e) {
            Alert.alert('批量删除失败', (e as Error).message);
          } finally {
            setDeleting(false);
          }
        },
      },
    ]);
  }

  async function handleCopy(code: GroupBuyCode) {
    try {
      await Clipboard.setStringAsync(code.code);
      Alert.alert('提示', '券码已复制');
    } catch {
      Alert.alert('提示', '复制失败');
    }
  }

  // 审核弹窗打开时拉取该订单的退款理由（供审核决策参考）
  function openReview(code: GroupBuyCode) {
    setReviewTarget(code);
    setReviewReason({ loading: !!code.order_no, text: '', statusDesc: '' });
    if (!code.order_no) return;
    getRefundRecord(code.order_no)
      .then((refunds) => {
        const latest = refunds[refunds.length - 1];
        setReviewReason({ loading: false, text: latest?.reasonText || '', statusDesc: latest?.statusDesc || '' });
      })
      .catch(() => setReviewReason({ loading: false, text: '', statusDesc: '' }));
  }

  async function handleReview(action: 'approve' | 'void') {
    if (!reviewTarget || reviewing) return;
    setReviewing(true);
    try {
      const message = await reviewRefundCode(reviewTarget.id, action);
      setReviewTarget(null);
      Alert.alert('提示', message || '操作完成');
      await refreshCodes();
      void loadSummary();
    } catch (e) {
      Alert.alert('审核操作失败', (e as Error).message);
    } finally {
      setReviewing(false);
    }
  }

  // 已生效筛选条件的摘要文案
  const filterSummary = useMemo(() => {
    const parts: string[] = [];
    if (filters.accountId) parts.push(accountLabel(filters.accountId));
    if (filters.itemId) {
      const item = itemOptions.find((i) => i.item_id === filters.itemId);
      parts.push(item?.title || summaryRows.find((r) => r.item_id === filters.itemId)?.item_title || filters.itemId);
    }
    if (filters.status) parts.push(STATUS_META[filters.status as GroupBuyCodeStatus]?.label || filters.status);
    if (filters.spec) parts.push(filters.spec === SPEC_NONE ? '不区分规格' : filters.spec);
    if (filters.search) parts.push(`“${filters.search}”`);
    return parts.join(' · ');
  }, [filters, itemOptions, summaryRows, accountLabel]);

  const showImport = (preset?: GroupBuyCodeImportPreset) => {
    setImportPreset(preset);
    setImportOpen(true);
  };

  const afterImport = () => {
    listLoadedRef.current = true;
    void loadSummary();
    void refreshCodes();
  };

  // ---------- 渲染：汇总 ----------
  const renderSummaryGroup = ({ item: group }: { item: SummaryGroup }) => {
    const groupAvailable = group.specs.reduce((sum, s) => sum + s.counts.available, 0);
    return (
      <View style={[styles.groupCard, { backgroundColor: c.surface, borderColor: c.borderLight }]}>
        <Pressable onPress={() => jumpToDetail(group.accountId, group.itemId)} style={styles.groupHead}>
          <View style={styles.groupHeadText}>
            <Text style={[styles.groupTitle, { color: c.text }]} numberOfLines={2}>{group.title}</Text>
            <Text style={[styles.groupSub, { color: c.textMuted }]} numberOfLines={1}>{accountLabel(group.accountId)} · {group.itemId}</Text>
          </View>
          <Text style={[styles.groupAvailable, { color: c.textSecondary }]}>待使用 {groupAvailable}</Text>
        </Pressable>
        <View style={styles.specList}>
          {group.specs.map((spec) => {
            // 行尾状态文案：待使用 / 发放中 / 已核销 恒显示，退款待审核 / 作废 / 已导出 仅在 >0 时显示（同 Web 端）
            const statusText = STATUS_ORDER
              .filter((s) => s === 'available' || s === 'sending' || s === 'delivered' || spec.counts[s] > 0)
              .map((s) => `${STATUS_META[s].label} ${spec.counts[s]}`)
              .join(' · ');
            return (
              <View key={spec.key} style={styles.specRow}>
                <View style={styles.specLine}>
                  <Pressable
                    onPress={() => jumpToDetail(group.accountId, group.itemId, spec.key === '|' ? SPEC_NONE : spec.key.replace('|', ':'))}
                    style={styles.specMain}
                  >
                    <Text style={[styles.specChip, { backgroundColor: spec.key === '|' ? c.surfaceAlt : c.primaryLight, color: spec.key === '|' ? c.textSecondary : c.primary }]}>
                      {spec.specLabel}
                    </Text>
                    {/* 各状态按张数占比分段着色；minWidth 保证占比很小的状态也看得见 */}
                    <View style={[styles.statusBar, { backgroundColor: c.surfaceAlt }]}>
                      {STATUS_ORDER.map((s) => spec.counts[s] > 0 ? (
                        <View key={s} style={[styles.statusSegment, { backgroundColor: STATUS_BAR_COLORS[s], flexGrow: spec.counts[s] }]} />
                      ) : null)}
                    </View>
                  </Pressable>
                  <Pressable
                    onPress={() => showImport({ accountId: group.accountId, itemId: group.itemId, itemTitle: group.itemTitle, specName: spec.specName, specValue: spec.specValue })}
                    hitSlop={6}
                    style={styles.quickImport}
                  >
                    <Plus size={13} color={c.primary} />
                    <Text style={[styles.quickImportText, { color: c.primary }]}>快速导入</Text>
                  </Pressable>
                </View>
                <Pressable
                  onPress={() => jumpToDetail(group.accountId, group.itemId, spec.key === '|' ? SPEC_NONE : spec.key.replace('|', ':'))}
                  style={styles.specStatusRow}
                >
                  <Text style={[styles.specStatusText, { color: c.textSecondary }]}>{statusText}</Text>
                </Pressable>
              </View>
            );
          })}
        </View>
      </View>
    );
  };

  // ---------- 渲染：明细行 ----------
  const renderCode = ({ item: code }: { item: GroupBuyCode }) => {
    const meta = STATUS_META[code.status] || STATUS_META.available;
    const checked = selectedIds.has(code.id);
    const actions = canDelete(code) && !selectMode ? [{ label: '删除', bg: c.error, onPress: () => handleDelete(code) }] : [];
    const row = (
      <Pressable
        onPress={selectMode && canDelete(code) ? () => toggleSelect(code.id) : selectMode ? undefined : () => handleCopy(code)}
        style={[styles.codeRow, { backgroundColor: checked ? c.primaryLight : c.surface }, checked && styles.codeRowSelected]}
      >
        {selectMode ? (
          <View style={[styles.checkbox, { borderColor: checked ? c.primary : c.textMuted, backgroundColor: checked ? c.primary : 'transparent' }]}>
            {checked ? <Text style={styles.checkmark}>✓</Text> : null}
          </View>
        ) : null}
        <View style={styles.codeMain}>
          <View style={styles.codeTopRow}>
            <Text style={[styles.codeText, { color: c.text }]} numberOfLines={1}>{code.code}</Text>
            <Badge label={meta.label} variant={meta.variant} />
          </View>
          <Text style={[styles.codeItem, { color: c.textSecondary }]} numberOfLines={1}>
            {code.item_title || '未命名商品'}{code.spec_name || code.spec_value ? ` · ${code.spec_name}:${code.spec_value}` : ''}{code.platform ? ` · ${groupBuyPlatformLabel(code.platform)}` : ''}
          </Text>
          <Text style={[styles.codeMeta, { color: c.textMuted }]} numberOfLines={1}>
            {accountLabel(code.account_id)}{code.order_no ? ` · 订单 ${code.order_no}` : ''}{code.delivered_at ? ` · ${formatTime(code.delivered_at)}` : ''}
          </Text>
          {code.qr_content && code.qr_content !== code.code ? (
            <Text style={[styles.codeMeta, { color: c.textMuted }]} numberOfLines={1}>二维码：{code.qr_content}</Text>
          ) : null}
          {code.remark ? <Text style={[styles.codeMeta, { color: c.textMuted }]} numberOfLines={1}>备注：{code.remark}</Text> : null}
        </View>
        {!selectMode ? (
          <View style={styles.codeActions}>
            <Pressable onPress={() => { setPreviewTarget(code); setPreviewVisible(true); }} hitSlop={8} style={styles.iconBtn}>
              <Eye size={17} color={c.textSecondary} />
            </Pressable>
            <Pressable onPress={() => handleCopy(code)} hitSlop={8} style={styles.iconBtn}>
              <Copy size={17} color={c.textSecondary} />
            </Pressable>
            {code.status === 'refund_pending' ? (
              <Pressable onPress={() => openReview(code)} hitSlop={8} style={styles.iconBtn}>
                <FileCheck size={17} color={c.warning} />
              </Pressable>
            ) : canDelete(code) ? (
              <Pressable onPress={() => handleDelete(code)} hitSlop={8} style={styles.iconBtn}>
                <Trash2 size={17} color={c.error} />
              </Pressable>
            ) : null}
          </View>
        ) : null}
      </Pressable>
    );

    if (selectMode) return row;

    // 圆角裁切交给最外层容器（swipeWrap）：卡片自身若带圆角，四角空隙会露出后面的删除按钮层
    return (
      <View style={styles.swipeWrap}>
        <SwipeableRow actions={actions}>
          {row}
        </SwipeableRow>
      </View>
    );
  };

  return (
    <SafeAreaView style={[styles.container, { backgroundColor: c.background }]} edges={['top']}>
      {/* 顶部：标题 + 操作 */}
      <View style={styles.header}>
        <View style={styles.headerText}>
          <Text style={[styles.headerTitle, { color: c.text }]}>团购券码</Text>
          <Text style={[styles.headerSub, { color: c.textSecondary }]} numberOfLines={1}>
            {viewTab === 'summary' ? '按账号 + 商品汇总各状态券码数量' : `共 ${total} 个券码`}
          </Text>
        </View>
        <View style={styles.headerActions}>
          {viewTab === 'list' && selectMode && selectedIds.size > 0 ? (
            <Pressable onPress={handleBatchDelete} disabled={deleting} hitSlop={8} style={styles.iconBtn}>
              {deleting ? <ActivityIndicator color={c.error} /> : <Trash2 size={20} color={c.error} />}
            </Pressable>
          ) : null}
          <Pressable onPress={() => showImport()} hitSlop={8} style={styles.iconBtn}>
            <Plus size={24} color={c.primary} />
          </Pressable>
        </View>
      </View>

      {/* 视图切换 + 明细的筛选 / 多选入口 */}
      <View style={styles.toolbar}>
        <View style={[styles.segment, { backgroundColor: c.surfaceAlt }]}>
          {(['summary', 'list'] as ViewTab[]).map((key) => {
            const on = viewTab === key;
            return (
              <Pressable
                key={key}
                onPress={() => { setViewTab(key); setSelectMode(false); setSelectedIds(new Set()); }}
                style={[styles.segmentItem, on && { backgroundColor: c.surface }]}
              >
                <Text style={[styles.segmentLabel, { color: on ? c.text : c.textSecondary }, on && styles.segmentLabelActive]}>
                  {key === 'summary' ? '按商品汇总' : '明细'}
                </Text>
              </Pressable>
            );
          })}
        </View>
        {viewTab === 'list' ? (
          <View style={styles.toolbarRight}>
            <Pressable onPress={() => { setSelectMode(!selectMode); setSelectedIds(new Set()); }} hitSlop={8} style={styles.textBtn}>
              <Text style={[styles.textBtnLabel, { color: c.primary }]}>{selectMode ? '取消多选' : '多选'}</Text>
            </Pressable>
            <Pressable onPress={openFilter} style={[styles.filterBtn, { backgroundColor: c.surface, borderColor: c.borderLight }]}>
              <Search size={14} color={hasFilter ? c.primary : c.textSecondary} />
              <Text style={[styles.filterBtnText, { color: hasFilter ? c.primary : c.textSecondary }]} numberOfLines={1}>
                {hasFilter ? filterSummary : '筛选'}
              </Text>
            </Pressable>
          </View>
        ) : null}
      </View>

      {/* 已生效筛选条件的提示条 + 清除 */}
      {viewTab === 'list' && hasFilter ? (
        <View style={styles.activeFilterBar}>
          <Text style={[styles.activeFilterText, { color: c.textSecondary }]} numberOfLines={1}>{filterSummary}</Text>
          <Pressable onPress={() => void applyFilters(EMPTY_FILTERS)} hitSlop={8}>
            <Text style={[styles.activeFilterClear, { color: c.primary }]}>清除筛选</Text>
          </Pressable>
        </View>
      ) : null}

      {/* 多选模式下的全选行 */}
      {viewTab === 'list' && selectMode && selectableIds.length > 0 ? (
        <Pressable onPress={toggleSelectAll} style={styles.selectAllBar}>
          <View style={[styles.checkbox, { borderColor: allSelected ? c.primary : c.textMuted, backgroundColor: allSelected ? c.primary : 'transparent' }]}>
            {allSelected ? <Text style={styles.checkmark}>✓</Text> : null}
          </View>
          <Text style={[styles.selectAllText, { color: c.textSecondary }]}>全选（本页可删除的券码）</Text>
          <Text style={[styles.selectAllCount, { color: c.primary }]}>已选 {selectedIds.size}</Text>
        </Pressable>
      ) : null}

      {viewTab === 'summary' ? (
        <FlatList
          data={summaryGroups}
          keyExtractor={(item) => item.key}
          refreshControl={<RefreshControl refreshing={summaryRefreshing} onRefresh={handleRefresh} />}
          renderItem={renderSummaryGroup}
          ListEmptyComponent={
            summaryLoading ? <Loading label="加载券码汇总..." /> : summaryError ? (
              <EmptyState icon={QrCode} title="加载失败" error onRetry={() => void loadSummary()} />
            ) : (
              <EmptyState
                icon={QrCode}
                title={summaryRows.length > 0 ? '没有符合筛选条件的商品' : '暂无券码数据'}
                message={summaryRows.length > 0 ? undefined : '点击右上角「+」导入券码'}
                actionLabel={summaryRows.length > 0 ? undefined : '导入券码'}
                onAction={summaryRows.length > 0 ? undefined : () => showImport()}
              />
            )
          }
          contentContainerStyle={styles.list}
        />
      ) : (
        <FlatList
          data={codes}
          keyExtractor={(item) => String(item.id)}
          refreshControl={<RefreshControl refreshing={refreshing} onRefresh={handleRefresh} />}
          onEndReached={loadMore}
          onEndReachedThreshold={0.3}
          ListFooterComponent={loadingMore ? <Text style={[styles.loadingMore, { color: c.textMuted }]}>加载中...</Text> : null}
          renderItem={renderCode}
          ListEmptyComponent={
            codesLoading ? <Loading label="加载券码..." /> : (
              <EmptyState
                icon={QrCode}
                title={hasFilter ? '没有匹配的券码' : '暂无券码数据'}
                message={hasFilter ? '调整筛选条件后重试' : '点击右上角「+」导入券码'}
                actionLabel={hasFilter ? '清除筛选' : '导入券码'}
                onAction={hasFilter ? () => void applyFilters(EMPTY_FILTERS) : () => showImport()}
              />
            )
          }
          contentContainerStyle={styles.list}
        />
      )}

      {/* 筛选弹层：表单区可滚动，底部按钮固定，小屏上不会被截断 */}
      <FormModal visible={filterOpen} onClose={() => setFilterOpen(false)} title="筛选券码">
        <ScrollView style={styles.sheetScroll} keyboardShouldPersistTaps="handled" contentContainerStyle={styles.sheetBody}>
        <Text style={[styles.label, { color: c.textSecondary }]}>账号</Text>
        <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.chips}>
          <Chip label="全部账号" on={draft.accountId === ''} onPress={() => setDraft((d) => ({ ...d, accountId: '', itemId: '', spec: '' }))} fg={c.text} bg={c.surfaceAlt} border={c.border} activeFg="#FFFFFF" activeBg={c.primary} />
          {accounts.map((a) => (
            <Chip
              key={a.id}
              label={a.remark || a.id}
              on={draft.accountId === a.id}
              onPress={() => setDraft((d) => ({ ...d, accountId: a.id, itemId: '', spec: '' }))}
              fg={c.text} bg={c.surfaceAlt} border={c.border} activeFg="#FFFFFF" activeBg={c.primary}
            />
          ))}
        </ScrollView>

        <Text style={[styles.label, { color: c.textSecondary }]}>商品</Text>
        {!draft.accountId ? (
          <Text style={[styles.hint, { color: c.textMuted }]}>先选择账号</Text>
        ) : itemsLoading ? (
          <ActivityIndicator color={c.primary} style={styles.loader} />
        ) : itemOptions.length === 0 ? (
          <Text style={[styles.hint, { color: c.textMuted }]}>该账号暂无在售商品</Text>
        ) : (
          <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.chips}>
            <Chip label="全部商品" on={draft.itemId === ''} onPress={() => setDraft((d) => ({ ...d, itemId: '', spec: '' }))} fg={c.text} bg={c.surfaceAlt} border={c.border} activeFg="#FFFFFF" activeBg={c.primary} />
            {itemOptions.map((item) => (
              <Chip
                key={item.item_id}
                label={item.title || item.item_id}
                on={draft.itemId === item.item_id}
                onPress={() => setDraft((d) => ({ ...d, itemId: item.item_id, spec: '' }))}
                fg={c.text} bg={c.surfaceAlt} border={c.border} activeFg="#FFFFFF" activeBg={c.primary}
              />
            ))}
          </ScrollView>
        )}

        {draft.accountId && draft.itemId && specOptions.length > 0 ? (
          <>
            <Text style={[styles.label, { color: c.textSecondary }]}>规格</Text>
            <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.chips}>
              <Chip label="全部规格" on={draft.spec === ''} onPress={() => setDraft((d) => ({ ...d, spec: '' }))} fg={c.text} bg={c.surfaceAlt} border={c.border} activeFg="#FFFFFF" activeBg={c.primary} />
              <Chip label="不区分规格" on={draft.spec === SPEC_NONE} onPress={() => setDraft((d) => ({ ...d, spec: SPEC_NONE }))} fg={c.text} bg={c.surfaceAlt} border={c.border} activeFg="#FFFFFF" activeBg={c.primary} />
              {specOptions.map((spec) => (
                <Chip key={spec} label={spec} on={draft.spec === spec} onPress={() => setDraft((d) => ({ ...d, spec }))} fg={c.text} bg={c.surfaceAlt} border={c.border} activeFg="#FFFFFF" activeBg={c.primary} />
              ))}
            </ScrollView>
          </>
        ) : null}

        <Text style={[styles.label, { color: c.textSecondary }]}>状态</Text>
        <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.chips}>
          <Chip label="全部状态" on={draft.status === ''} onPress={() => setDraft((d) => ({ ...d, status: '' }))} fg={c.text} bg={c.surfaceAlt} border={c.border} activeFg="#FFFFFF" activeBg={c.primary} />
          {(Object.keys(STATUS_META) as GroupBuyCodeStatus[]).map((status) => (
            <Chip key={status} label={STATUS_META[status].label} on={draft.status === status} onPress={() => setDraft((d) => ({ ...d, status }))} fg={c.text} bg={c.surfaceAlt} border={c.border} activeFg="#FFFFFF" activeBg={c.primary} />
          ))}
        </ScrollView>

        <Text style={[styles.label, { color: c.textSecondary }]}>搜索券码 / 商品 / 备注</Text>
        <SearchInput value={draft.search} onChange={(text) => setDraft((d) => ({ ...d, search: text }))} placeholder="输入关键字" fg={c.text} bg={c.surfaceAlt} placeholderFg={c.textMuted} borderFocus={c.primary} />
        </ScrollView>

        <View style={styles.modalActions}>
          <Button label="重置" variant="secondary" onPress={() => setDraft(EMPTY_FILTERS)} style={styles.modalBtn} />
          <Button label="查询" onPress={() => void applyFilters(draft)} style={styles.modalBtn} />
        </View>
      </FormModal>

      {/* 退款券码审核弹窗：一个弹窗内完成 通过 / 作废 */}
      <FormModal visible={!!reviewTarget} onClose={() => { if (!reviewing) setReviewTarget(null); }} title="退款券码审核">
        {reviewTarget ? (
          <View>
            <Text style={[styles.reviewCode, { color: c.text }]}>{reviewTarget.code}</Text>
            <Text style={[styles.reviewDesc, { color: c.textSecondary }]}>
              已核销绑定订单 #{reviewTarget.order_no || '-'}，买家申请退款。请选择审核结果：
            </Text>
            {reviewReason.loading ? (
              <Text style={[styles.hint, { color: c.textMuted }]}>退款理由获取中...</Text>
            ) : reviewReason.text ? (
              <View style={[styles.reasonBox, { backgroundColor: c.surfaceAlt }]}>
                <Text style={[styles.reasonText, { color: c.textSecondary }]}>
                  退款理由：{reviewReason.text}
                  {reviewReason.statusDesc ? `（${reviewReason.statusDesc}）` : ''}
                </Text>
              </View>
            ) : null}
            <View style={styles.modalActions}>
              <Button label="作废" variant="danger" onPress={() => void handleReview('void')} disabled={reviewing} style={styles.modalBtn} />
              <Button label="通过" onPress={() => void handleReview('approve')} loading={reviewing} style={styles.modalBtn} />
            </View>
          </View>
        ) : null}
      </FormModal>

      <GroupBuyCodeImportModal
        visible={importOpen}
        preset={importPreset}
        onClose={() => setImportOpen(false)}
        onImported={afterImport}
      />
      <GroupBuyCodePreviewModal
        visible={previewVisible}
        code={previewTarget}
        onClose={() => setPreviewVisible(false)}
        onExported={() => { void refreshCodes(); void loadSummary(); }}
      />
    </SafeAreaView>
  );
}

/** 筛选弹层里的胶囊选项 */
function Chip({ label, on, onPress, fg, bg, border, activeFg, activeBg }: {
  label: string;
  on: boolean;
  onPress: () => void;
  fg: string;
  bg: string;
  border: string;
  activeFg: string;
  activeBg: string;
}) {
  return (
    <Pressable onPress={onPress} style={[styles.chip, { backgroundColor: on ? activeBg : bg, borderColor: on ? activeBg : border }]}>
      <Text style={[styles.chipText, { color: on ? activeFg : fg }]} numberOfLines={1}>{label}</Text>
    </Pressable>
  );
}

/** 筛选弹层里的搜索框（主题色由父级传入，保持纯函数） */
function SearchInput({ value, onChange, placeholder, fg, bg, placeholderFg, borderFocus }: {
  value: string;
  onChange: (text: string) => void;
  placeholder: string;
  fg: string;
  bg: string;
  placeholderFg: string;
  borderFocus: string;
}) {
  const [focused, setFocused] = useState(false);
  return (
    <TextInput
      value={value}
      onChangeText={onChange}
      placeholder={placeholder}
      placeholderTextColor={placeholderFg}
      onFocus={() => setFocused(true)}
      onBlur={() => setFocused(false)}
      style={[styles.searchInput, { color: fg, backgroundColor: bg, borderColor: focused ? borderFocus : 'transparent' }]}
    />
  );
}

const styles = StyleSheet.create({
  container: { flex: 1 },
  header: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: spacing.lg, paddingTop: spacing.sm, paddingBottom: spacing.xs },
  headerText: { flex: 1, marginRight: spacing.sm },
  headerTitle: { ...typography.largeTitle },
  headerSub: { ...typography.caption, marginTop: 2 },
  headerActions: { flexDirection: 'row', alignItems: 'center', gap: spacing.xs },
  iconBtn: { padding: spacing.sm, borderRadius: radius.full },
  toolbar: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: spacing.lg, paddingVertical: spacing.sm },
  segment: { flexDirection: 'row', padding: 3, borderRadius: radius.md, gap: 2 },
  segmentItem: { paddingHorizontal: spacing.md, paddingVertical: spacing.sm, borderRadius: radius.md - 2 },
  segmentLabel: { ...typography.caption, fontWeight: '600' as const },
  segmentLabelActive: { color: undefined },
  toolbarRight: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm },
  textBtn: { paddingVertical: spacing.sm, paddingHorizontal: spacing.xs },
  textBtnLabel: { ...typography.caption, fontWeight: '600' as const },
  filterBtn: { flexDirection: 'row', alignItems: 'center', gap: 4, paddingHorizontal: spacing.md, paddingVertical: 6, borderRadius: radius.full, borderWidth: StyleSheet.hairlineWidth, maxWidth: 180 },
  filterBtnText: { ...typography.small, fontWeight: '600' as const },
  activeFilterBar: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: spacing.lg, paddingBottom: spacing.xs },
  activeFilterText: { ...typography.small, flex: 1, marginRight: spacing.sm },
  activeFilterClear: { ...typography.small, fontWeight: '600' as const },
  selectAllBar: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm, paddingHorizontal: spacing.lg, paddingVertical: spacing.sm },
  selectAllText: { ...typography.small, flex: 1 },
  selectAllCount: { ...typography.small, fontWeight: '600' as const },
  list: { padding: spacing.lg, gap: spacing.md, paddingBottom: 120 },
  loadingMore: { textAlign: 'center', padding: spacing.md },
  // 汇总卡片
  groupCard: { borderRadius: radius.xl, padding: spacing.lg, borderWidth: StyleSheet.hairlineWidth, gap: spacing.sm },
  groupHead: { flexDirection: 'row', alignItems: 'flex-start', justifyContent: 'space-between', gap: spacing.sm },
  groupHeadText: { flex: 1, marginRight: spacing.sm },
  groupTitle: { ...typography.caption, fontWeight: '600' as const },
  groupSub: { ...typography.small, marginTop: 2 },
  groupAvailable: { ...typography.caption, fontWeight: '600' as const },
  specList: { gap: spacing.xs },
  specRow: { gap: 2 },
  specLine: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm },
  specMain: { flex: 1, flexDirection: 'row', alignItems: 'center', gap: spacing.sm },
  specChip: { ...typography.small, paddingHorizontal: spacing.sm, paddingVertical: 2, borderRadius: radius.sm, maxWidth: 110 },
  statusBar: { flex: 1, height: 6, borderRadius: 3, flexDirection: 'row', overflow: 'hidden', gap: 1 },
  statusSegment: { minWidth: 3 },
  quickImport: { flexDirection: 'row', alignItems: 'center', gap: 2, flexShrink: 0 },
  quickImportText: { ...typography.small, fontWeight: '600' as const },
  specStatusRow: { paddingLeft: 2 },
  specStatusText: { ...typography.small },
  // 明细卡片
  swipeWrap: { borderRadius: radius.xl, overflow: 'hidden' },
  codeRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm, padding: spacing.md, borderWidth: StyleSheet.hairlineWidth, borderColor: 'transparent' },
  codeRowSelected: { borderWidth: 1 },
  codeMain: { flex: 1, gap: 2 },
  codeTopRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm },
  codeText: { ...typography.caption, fontWeight: '600' as const, flex: 1 },
  codeItem: { ...typography.small },
  codeMeta: { ...typography.small },
  codeActions: { flexDirection: 'row', alignItems: 'center', gap: spacing.xs },
  checkbox: { width: 20, height: 20, borderRadius: radius.full, borderWidth: 1.5, alignItems: 'center', justifyContent: 'center' },
  checkmark: { color: '#FFFFFF', fontSize: 12, fontWeight: '700' as const, lineHeight: 14 },
  // 弹层（滚动区必须限定高度：FormModal 的 maxHeight 只裁切不约束子元素，不限高时底部按钮会被挤出屏幕）
  sheetScroll: { maxHeight: 420 },
  sheetBody: { gap: spacing.md },
  label: { ...typography.caption, fontWeight: '600' as const, marginBottom: -spacing.xs },
  hint: { ...typography.small },
  loader: { paddingVertical: spacing.md },
  chips: { gap: spacing.sm, paddingVertical: spacing.xs },
  chip: { paddingHorizontal: spacing.md, paddingVertical: spacing.sm, borderRadius: radius.full, borderWidth: 1, maxWidth: 180 },
  chipText: { ...typography.caption },
  searchInput: { fontSize: 15, minHeight: 44, borderRadius: radius.md, paddingHorizontal: spacing.md, borderWidth: 1.5 },
  modalActions: { flexDirection: 'row', gap: spacing.sm },
  modalBtn: { flex: 1 },
  reviewCode: { ...typography.body, fontWeight: '600' as const, textAlign: 'center' },
  reviewDesc: { ...typography.caption, textAlign: 'center', marginTop: spacing.xs },
  reasonBox: { borderRadius: radius.md, padding: spacing.md, marginTop: spacing.sm },
  reasonText: { ...typography.small },
});
