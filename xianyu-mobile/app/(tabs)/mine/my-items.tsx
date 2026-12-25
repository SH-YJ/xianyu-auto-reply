import { useCallback, useEffect, useRef, useState } from 'react';
import {
  View,
  Text,
  StyleSheet,
  FlatList,
  ScrollView,
  Image,
  Pressable,
  RefreshControl,
  Alert,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useRouter } from 'expo-router';
import { useColorScheme } from 'react-native';
import { Badge, EmptyState, FilterTabs, Loading, FormModal, Button, Input } from '@/components/ui';
import { PackageOpen, AlertCircle } from 'lucide-react-native';
import { colors, spacing, typography } from '@/lib/theme';
import { cleanPrice } from '@/lib/format';
import { useChatAccountStore } from '@/stores/chatAccount';
import { updateItemPrice } from '@/api/wrappers/item-edit';
import { getXianyuItems, type XianyuItem, type XianyuSku } from '@/api/wrappers/items';

const PAGE_SIZE = 20;

type StatusTab = 'on_sale' | 'off_shelf';

const TABS: { key: StatusTab; label: string }[] = [
  { key: 'on_sale', label: '在卖' },
  { key: 'off_shelf', label: '已下架' },
];

/** 我发布的：按在卖 / 已下架筛选展示已发布商品 */
export default function MyItemsScreen() {
  const scheme = useColorScheme();
  const c = colors[scheme === 'dark' ? 'dark' : 'light'];
  const router = useRouter();
  // 默认跟随消息页选中的账号
  const accountId = useChatAccountStore((s) => s.accountId);
  const accountName = useChatAccountStore((s) => s.accountName);

  const [tab, setTab] = useState<StatusTab>('on_sale');
  const [items, setItems] = useState<XianyuItem[]>([]);
  const [total, setTotal] = useState(0);
  const [initialLoading, setInitialLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);

  // 调价弹窗：单规格填价格+库存，多规格逐条 SKU 填写
  const [priceItem, setPriceItem] = useState<XianyuItem | null>(null);
  const [priceSaving, setPriceSaving] = useState(false);
  const [singlePrice, setSinglePrice] = useState('');
  const [singleQuantity, setSingleQuantity] = useState('');
  const [priceSkus, setPriceSkus] = useState<XianyuSku[]>([]);
  // 调价校验/提交错误直接展示在弹层内，避免系统弹框被弹层遮挡
  const [priceError, setPriceError] = useState<string | null>(null);

  // 切换 tab 时丢弃旧请求，避免列表串数据
  const seqRef = useRef(0);
  const pageRef = useRef(2);
  const hasMoreRef = useRef(false);
  const fetchingMoreRef = useRef(false);

  const fetchFirstPage = useCallback(
    async (mode: 'initial' | 'refresh' = 'initial') => {
      const seq = ++seqRef.current;
      if (mode === 'initial') setInitialLoading(true);
      else setRefreshing(true);
      try {
        const resp = await getXianyuItems(1, PAGE_SIZE, accountId ?? undefined, tab);
        if (seq !== seqRef.current) return;
        setItems(resp.items);
        setTotal(resp.total);
        pageRef.current = 2;
        hasMoreRef.current = resp.total_pages > 1;
      } catch (e) {
        Alert.alert('加载失败', (e as Error).message);
      } finally {
        if (seq === seqRef.current) {
          setInitialLoading(false);
          setRefreshing(false);
        }
      }
    },
    [tab, accountId],
  );

  useEffect(() => {
    fetchFirstPage('initial');
  }, [fetchFirstPage]);

  const loadMore = useCallback(async () => {
    if (!hasMoreRef.current || fetchingMoreRef.current) return;
    fetchingMoreRef.current = true;
    setLoadingMore(true);
    const seq = seqRef.current;
    const page = pageRef.current;
    try {
      const resp = await getXianyuItems(page, PAGE_SIZE, accountId ?? undefined, tab);
      if (seq !== seqRef.current) return;
      setItems((prev) => {
        const ids = new Set(prev.map((i) => i.item_id));
        return [...prev, ...resp.items.filter((i) => !ids.has(i.item_id))];
      });
      pageRef.current = page + 1;
      hasMoreRef.current = page < resp.total_pages;
    } catch (e) {
      Alert.alert('加载更多失败', (e as Error).message);
    } finally {
      fetchingMoreRef.current = false;
      setLoadingMore(false);
    }
  }, [tab, accountId]);

  const openEdit = useCallback(
    (item: XianyuItem) => {
      router.push({
        pathname: '/(tabs)/mine/item-edit',
        params: {
          cookieId: item.cookie_id,
          itemId: item.item_id,
          costPrice: item.cost_price || '0.00',
        },
      });
    },
    [router],
  );

  /** 打开调价弹窗，预填当前价格与库存 */
  const openPrice = useCallback((item: XianyuItem) => {
    setPriceError(null);
    if (item.sku_list.length > 0) {
      setPriceSkus(item.sku_list);
    } else {
      setPriceSkus([]);
      setSinglePrice(cleanPrice(item.price).replace(/[^\d.]/g, ''));
      setSingleQuantity(item.quantity != null ? String(item.quantity) : '');
    }
    setPriceItem(item);
  }, []);

  function updateSkuField(index: number, patch: Partial<Pick<XianyuSku, 'price' | 'quantity'>>) {
    setPriceSkus((prev) => prev.map((sku, i) => (i === index ? { ...sku, ...patch } : sku)));
  }

  /** 提交调价：多规格按 sku 提交，单规格提交价格+库存 */
  async function submitPrice() {
    if (!priceItem || priceSaving) return;
    const multi = priceSkus.length > 0;

    if (multi) {
      for (const sku of priceSkus) {
        const priceNum = Number(sku.price);
        const stockNum = Number(sku.quantity);
        if (!sku.price.trim() || Number.isNaN(priceNum) || priceNum <= 0) {
          setPriceError(`规格「${sku.label}」价格需大于 0`);
          return;
        }
        if (!sku.quantity.trim() || Number.isNaN(stockNum) || stockNum < 0 || !Number.isInteger(stockNum)) {
          setPriceError(`规格「${sku.label}」库存需为整数`);
          return;
        }
      }
    } else {
      const priceNum = Number(singlePrice);
      const stockNum = Number(singleQuantity);
      if (!singlePrice.trim() || Number.isNaN(priceNum) || priceNum <= 0) {
        setPriceError('价格需大于 0');
        return;
      }
      if (!singleQuantity.trim() || Number.isNaN(stockNum) || stockNum < 0 || !Number.isInteger(stockNum)) {
        setPriceError('库存需为整数');
        return;
      }
    }

    setPriceError(null);
    setPriceSaving(true);
    try {
      const result = await updateItemPrice(
        priceItem.cookie_id,
        priceItem.item_id,
        multi
          ? {
              skus: priceSkus.map((sku) => ({
                sku_id: sku.sku_id,
                price: Number(sku.price),
                quantity: Number(sku.quantity),
              })),
            }
          : {
              price: Number(singlePrice),
              quantity: Number(singleQuantity),
            },
      );
      if (!result.success) throw new Error(result.message || '调价失败');
      setPriceItem(null);
      // 弹层关闭后再弹成功提示，避免提示被弹层压住
      setTimeout(() => Alert.alert('调价成功', result.message || '商品价格已更新'), 80);
      fetchFirstPage('refresh');
    } catch (e) {
      setPriceError((e as Error).message || '调价失败');
    } finally {
      setPriceSaving(false);
    }
  }

  if (initialLoading && items.length === 0) {
    return (
      <SafeAreaView style={[styles.container, { backgroundColor: c.background }]} edges={['left', 'right', 'bottom']}>
        <Loading label="加载商品..." />
      </SafeAreaView>
    );
  }

  return (
    <SafeAreaView style={[styles.container, { backgroundColor: c.background }]} edges={['left', 'right', 'bottom']}>
      <FilterTabs
        tabs={TABS}
        active={tab}
        onChange={(k) => setTab(k as StatusTab)}
      />

      <FlatList
        data={items}
        keyExtractor={(item) => `${item.cookie_id}-${item.item_id}`}
        contentContainerStyle={styles.list}
        refreshControl={
          <RefreshControl
            refreshing={refreshing}
            onRefresh={() => fetchFirstPage('refresh')}
            tintColor={c.primary}
          />
        }
        onEndReached={loadMore}
        onEndReachedThreshold={0.3}
        showsVerticalScrollIndicator={false}
        ListHeaderComponent={
          total > 0 ? (
            <Text style={[styles.countHint, { color: c.textMuted }]}>
              {accountName ? `${accountName} · ` : ''}共 {total} 件商品
            </Text>
          ) : null
        }
        ListEmptyComponent={
          <EmptyState
            icon={PackageOpen}
            title={tab === 'on_sale' ? '暂无在卖商品' : '暂无已下架商品'}
            message={tab === 'on_sale' ? '账号同步到商品后会显示在这里' : '下架或售出的商品会显示在这里'}
          />
        }
        ListFooterComponent={
          loadingMore ? (
            <Text style={[styles.loadingMore, { color: c.textMuted }]}>加载中...</Text>
          ) : null
        }
        renderItem={({ item }) => {
          const offline = item.status_raw === 'off_shelf';
          const statusLabel = item.status || (offline ? '已下架' : '在卖');
          return (
            <View style={[styles.card, { backgroundColor: c.surface }]}>
              <View style={styles.cardTop}>
                {item.image ? (
                  <Image
                    source={{ uri: item.image }}
                    style={[styles.thumb, { backgroundColor: c.surfaceAlt }]}
                    resizeMode="cover"
                  />
                ) : (
                  <View style={[styles.thumb, styles.thumbEmpty, { backgroundColor: c.surfaceAlt }]}>
                    <PackageOpen size={24} stroke={c.textMuted} />
                  </View>
                )}

                <View style={styles.info}>
                  <Text style={[styles.title, { color: c.text }]} numberOfLines={2}>
                    {item.title || '未命名商品'}
                  </Text>
                  <View style={styles.metaRow}>
                    <Badge label={statusLabel} variant={offline ? 'gray' : 'success'} />
                    {item.quantity ? (
                      <Text style={[styles.metaText, { color: c.textMuted }]}>
                        库存 {item.quantity}
                      </Text>
                    ) : null}
                  </View>
                  <Text style={[styles.price, { color: c.error }]}>
                    ¥{cleanPrice(item.price) || '0.00'}
                  </Text>
                </View>
              </View>

              <View style={styles.actions}>
                <Pressable
                  onPress={() => openPrice(item)}
                  style={({ pressed }) => [
                    styles.actionBtn,
                    { borderColor: c.border, opacity: pressed ? 0.6 : 1 },
                  ]}
                >
                  <Text style={[styles.actionText, { color: c.textSecondary }]}>调价</Text>
                </Pressable>
                <Pressable
                  onPress={() => openEdit(item)}
                  style={({ pressed }) => [
                    styles.actionBtn,
                    { borderColor: c.border, opacity: pressed ? 0.6 : 1 },
                  ]}
                >
                  <Text style={[styles.actionText, { color: c.textSecondary }]}>编辑</Text>
                </Pressable>
                <Pressable
                  // 诊断接口暂未接入
                  onPress={() => {}}
                  style={({ pressed }) => [
                    styles.actionBtn,
                    { borderColor: c.border, opacity: pressed ? 0.6 : 1 },
                  ]}
                >
                  <Text style={[styles.actionText, { color: c.textSecondary }]}>诊断</Text>
                </Pressable>
              </View>
            </View>
          );
        }}
      />

      <FormModal
        visible={Boolean(priceItem)}
        onClose={() => {
          if (!priceSaving) setPriceItem(null);
        }}
        title="调价"
      >
        <Text style={[styles.modalSub, { color: c.textMuted }]} numberOfLines={1}>
          {priceItem?.title || '未命名商品'}
        </Text>

        <ScrollView style={styles.modalBody} keyboardShouldPersistTaps="handled">
          {priceSkus.length > 0 ? (
            <>
              <Text style={[styles.modalHint, { color: c.textMuted }]}>
                共 {priceSkus.length} 个规格，逐个调整价格与库存
              </Text>
              {priceSkus.map((sku, idx) => (
                <View key={sku.sku_id || idx} style={[styles.skuRow, { borderColor: c.borderLight }]}>
                  <Text style={[styles.skuLabel, { color: c.text }]} numberOfLines={1}>
                    {sku.label}
                  </Text>
                  <View style={styles.skuInputs}>
                    <View style={styles.skuField}>
                      <Text style={[styles.modalHint, { color: c.textMuted }]}>价格</Text>
                      <Input
                        value={sku.price}
                        onChangeText={(v) => {
                          updateSkuField(idx, { price: v });
                          setPriceError(null);
                        }}
                        keyboardType="decimal-pad"
                        placeholder="0.00"
                      />
                    </View>
                    <View style={styles.skuField}>
                      <Text style={[styles.modalHint, { color: c.textMuted }]}>库存</Text>
                      <Input
                        value={sku.quantity}
                        onChangeText={(v) => {
                          updateSkuField(idx, { quantity: v });
                          setPriceError(null);
                        }}
                        keyboardType="number-pad"
                        placeholder="0"
                      />
                    </View>
                  </View>
                </View>
              ))}
            </>
          ) : (
            <>
              <View style={styles.skuField}>
                <Text style={[styles.modalHint, { color: c.textMuted }]}>价格</Text>
                <Input
                  value={singlePrice}
                  onChangeText={(v) => {
                    setSinglePrice(v);
                    setPriceError(null);
                  }}
                  keyboardType="decimal-pad"
                  placeholder="0.00"
                />
              </View>
              <View style={[styles.skuField, { marginTop: spacing.md }]}>
                <Text style={[styles.modalHint, { color: c.textMuted }]}>库存</Text>
                <Input
                  value={singleQuantity}
                  onChangeText={(v) => {
                    setSingleQuantity(v);
                    setPriceError(null);
                  }}
                  keyboardType="number-pad"
                  placeholder="0"
                />
              </View>
            </>
          )}
        </ScrollView>

        {priceError ? (
          <View style={[styles.errorBanner, { backgroundColor: c.error + '14' }]}>
            <AlertCircle size={15} stroke={c.error} />
            <Text style={[styles.errorBannerText, { color: c.error }]}>{priceError}</Text>
          </View>
        ) : null}

        <View style={styles.modalActions}>
          <Button
            label="取消"
            variant="secondary"
            style={styles.modalBtn}
            disabled={priceSaving}
            onPress={() => setPriceItem(null)}
          />
          <Button
            label="保存"
            style={styles.modalBtn}
            loading={priceSaving}
            onPress={submitPrice}
          />
        </View>
      </FormModal>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1 },
  list: { padding: spacing.lg, gap: spacing.md, paddingBottom: spacing.xxxl },
  countHint: { ...typography.small, marginBottom: -2, marginLeft: spacing.xs },
  card: {
    borderRadius: 16,
    padding: spacing.md,
    gap: spacing.md,
  },
  cardTop: { flexDirection: 'row', gap: spacing.md },
  thumb: { width: 88, height: 88, borderRadius: 12 },
  thumbEmpty: { alignItems: 'center', justifyContent: 'center' },
  info: { flex: 1, gap: 6, justifyContent: 'space-between' },
  title: { fontSize: 14, fontWeight: '600', lineHeight: 20 },
  metaRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm },
  metaText: { fontSize: 12 },
  price: { fontSize: 18, fontWeight: '700', letterSpacing: -0.2 },
  actions: { flexDirection: 'row', justifyContent: 'flex-end', gap: spacing.sm },
  actionBtn: {
    height: 32,
    paddingHorizontal: spacing.lg,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
    justifyContent: 'center',
  },
  actionText: { fontSize: 12, fontWeight: '600' },
  loadingMore: { ...typography.small, textAlign: 'center', paddingVertical: spacing.md },
  // 调价弹窗
  modalSub: { ...typography.small },
  modalBody: { maxHeight: 320 },
  modalHint: { fontSize: 12 },
  skuRow: {
    gap: spacing.xs,
    paddingVertical: spacing.sm,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  skuLabel: { fontSize: 13, fontWeight: '600' },
  skuInputs: { flexDirection: 'row', gap: spacing.sm },
  skuField: { flex: 1, gap: 4 },
  modalActions: { flexDirection: 'row', gap: spacing.sm },
  modalBtn: { flex: 1 },
  errorBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
    paddingVertical: spacing.sm,
    paddingHorizontal: spacing.md,
    borderRadius: 10,
  },
  errorBannerText: { flex: 1, fontSize: 12, lineHeight: 17 },
});
