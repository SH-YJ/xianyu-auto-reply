import { useState, useRef, useEffect } from 'react';
import {
  View,
  Text,
  StyleSheet,
  FlatList,
  Pressable,
  TextInput,
  Image,
  Alert,
  ActivityIndicator,
  ScrollView,
  RefreshControl,
  useColorScheme,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import * as ImagePicker from 'expo-image-picker';
import {
  Plus,
  Search,
  RefreshCw,
  Trash2,
  X,
  Image as ImageIcon,
  Video,
  Sparkles,
} from 'lucide-react-native';
import { useConfigStore } from '@/stores/config';
import { usePagedList } from '@/hooks/usePagedList';
import { colors, spacing, typography } from '@/lib/theme';
import { FAB, FormModal, Button, Input, EmptyState, Loading, SwipeableRow } from '@/components/ui';
import { CategoryEditorModal, type CategorySelection } from '@/components/CategoryEditorModal';
import { uploadSellerImages } from '@/api/wrappers/item-edit';
import {
  getMaterials,
  createMaterial,
  updateMaterial,
  deleteMaterial,
  batchDeleteMaterials,
  formatMaterialPrice,
  type ProductMaterial,
} from '@/api/wrappers/materials';

const CONDITIONS = ['全新', '99新', '95新', '9成新', '8成新', '7成新以下'];
const MAX_IMAGES = 9;

/** 素材库：新建/编辑/删除/批量删除商品素材，对齐 Web 端 ProductMaterials */
export default function MaterialsScreen() {
  const scheme = useColorScheme();
  const c = colors[scheme === 'dark' ? 'dark' : 'light'];
  const serverUrl = useConfigStore((s) => s.serverUrl);

  const [searchInput, setSearchInput] = useState('');
  const [keyword, setKeyword] = useState('');
  const [selecting, setSelecting] = useState(false);
  const [selectedIds, setSelectedIds] = useState<number[]>([]);

  const list = usePagedList<ProductMaterial>({
    mode: 'page',
    pageSize: 20,
    dedupeBy: (item) => item.id,
    fetchPage: async ({ page = 1, limit = 20 }) => {
      const res = await getMaterials(page, limit, { title: keyword });
      return { items: res.list, total: res.total };
    },
    onError: (error) => Alert.alert('加载失败', error.message),
  });

  // 筛选条件变化后重新拉取第一页（首次挂载由 Hook 自己请求）
  const firstRender = useRef(true);
  useEffect(() => {
    if (firstRender.current) {
      firstRender.current = false;
      return;
    }
    void list.refresh();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [keyword]);

  /** 上传的 /static/... 相对地址补齐域名 */
  const resolveImage = (url: string) =>
    url.startsWith('/') && serverUrl ? `${serverUrl}${url}` : url;

  const applyFilter = (nextKeyword: string) => {
    setKeyword(nextKeyword);
    setSelecting(false);
    setSelectedIds([]);
  };

  const toggleSelect = (id: number) => {
    setSelectedIds((prev) => (prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id]));
  };

  const handleDelete = (material: ProductMaterial) => {
    Alert.alert('移出素材库', `确认将「${material.title}」移出素材库吗？`, [
      { text: '取消', style: 'cancel' },
      {
        text: '移出',
        style: 'destructive',
        onPress: async () => {
          try {
            await deleteMaterial(material.id);
            setSelectedIds((prev) => prev.filter((id) => id !== material.id));
            void list.refresh();
          } catch (error) {
            Alert.alert('删除失败', (error as Error).message);
          }
        },
      },
    ]);
  };

  const handleBatchDelete = () => {
    if (selectedIds.length === 0) return;
    Alert.alert('批量移出', `确认将选中的 ${selectedIds.length} 条素材移出素材库吗？`, [
      { text: '取消', style: 'cancel' },
      {
        text: '移出',
        style: 'destructive',
        onPress: async () => {
          try {
            await batchDeleteMaterials(selectedIds);
            setSelectedIds([]);
            setSelecting(false);
            void list.refresh();
          } catch (error) {
            Alert.alert('删除失败', (error as Error).message);
          }
        },
      },
    ]);
  };

  // ---------------- 新建 / 编辑 ----------------
  const [editorVisible, setEditorVisible] = useState(false);
  const [editTarget, setEditTarget] = useState<ProductMaterial | null>(null);
  const [form, setForm] = useState({
    title: '',
    description: '',
    price: '',
    priceMode: 'fixed' as 'fixed' | 'random',
    priceMin: '',
    priceMax: '',
    originalPrice: '',
    quantity: '1',
    condition: '全新',
  });
  // 平台类目：由文案推荐后确认，不再手动填写
  const [platformCategory, setPlatformCategory] = useState<{
    id: string | null;
    name: string | null;
    path: Record<string, unknown>[];
    attributes: CategorySelection['attributes'];
  }>({ id: null, name: null, path: [], attributes: [] });
  const [categoryModalVisible, setCategoryModalVisible] = useState(false);
  const [images, setImages] = useState<string[]>([]);
  const [uploading, setUploading] = useState(false);
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);

  const openEditor = (target: ProductMaterial | null) => {
    setEditTarget(target);
    setForm({
      title: target?.title ?? '',
      description: target?.description ?? '',
      price: target ? String(target.price ?? '') : '',
      priceMode: target?.price_mode === 'random' ? 'random' : 'fixed',
      priceMin: target?.price_min != null ? String(target.price_min) : '',
      priceMax: target?.price_max != null ? String(target.price_max) : '',
      originalPrice: target?.original_price != null ? String(target.original_price) : '',
      quantity: target ? String(target.quantity ?? 1) : '1',
      condition: target?.condition || '全新',
    });
    setPlatformCategory({
      id: (target?.platform_category_id as string | null) ?? null,
      name: (target?.platform_category_name as string | null) ?? target?.category ?? null,
      path: (target?.platform_category_path as Record<string, unknown>[] | undefined) ?? [],
      attributes: (target?.platform_attributes as CategorySelection['attributes'] | undefined) ?? [],
    });
    setImages(target?.images ?? []);
    setEditorVisible(true);
  };

  async function pickImages() {
    const remaining = MAX_IMAGES - images.length;
    if (remaining <= 0) {
      Alert.alert('提示', `最多上传 ${MAX_IMAGES} 张图片`);
      return;
    }
    const result = await ImagePicker.launchImageLibraryAsync({
      mediaTypes: ['images'],
      allowsMultipleSelection: true,
      selectionLimit: remaining,
      quality: 0.9,
    });
    if (result.canceled || !result.assets?.length) return;
    setUploading(true);
    try {
      const urls = await uploadSellerImages(
        result.assets.slice(0, remaining).map((asset, index) => ({
          uri: asset.uri,
          name: asset.fileName ?? `material-${Date.now()}-${index}.jpg`,
          type: asset.mimeType ?? 'image/jpeg',
          file: (asset as unknown as { file?: Blob }).file,
        })),
      );
      setImages((prev) => [...prev, ...urls].slice(0, MAX_IMAGES));
    } catch (error) {
      Alert.alert('上传失败', (error as Error).message);
    } finally {
      setUploading(false);
    }
  }

  const saveMaterial = async () => {
    if (savingRef.current) return;
    const title = form.title.trim();
    if (!title) return Alert.alert('提示', '请填写素材标题');
    if (images.length === 0) return Alert.alert('提示', '请至少上传一张图片');
    const price = Number(form.price);
    if (form.priceMode === 'fixed' && !(price > 0)) return Alert.alert('提示', '请填写正确的价格');
    if (form.priceMode === 'random') {
      const min = Number(form.priceMin);
      const max = Number(form.priceMax);
      if (!(min > 0) || !(max >= min)) return Alert.alert('提示', '随机价格区间不正确');
    }

    const payload = {
      title,
      description: form.description,
      price: form.priceMode === 'random' ? Number(form.priceMin) : price,
      price_mode: form.priceMode,
      price_min: form.priceMode === 'random' ? Number(form.priceMin) : null,
      price_max: form.priceMode === 'random' ? Number(form.priceMax) : null,
      original_price: form.originalPrice.trim() ? Number(form.originalPrice) : null,
      category: platformCategory.name,
      condition: form.condition,
      quantity: Number(form.quantity) || 1,
      images,
      platform_category_id: platformCategory.id,
      platform_category_name: platformCategory.name,
      platform_category_path: platformCategory.path,
      platform_attributes: platformCategory.attributes,
      videos: editTarget?.videos ?? [],
      specifications: editTarget?.specifications ?? [],
      sku_rows: editTarget?.sku_rows ?? [],
      delivery_method: editTarget?.delivery_method ?? 'express',
      shipping_method: editTarget?.shipping_method ?? 'free',
      support_pickup: editTarget?.support_pickup ?? false,
      postage: editTarget?.postage ?? 0,
      address: editTarget?.address ?? null,
      address_expected_text: editTarget?.address_expected_text ?? null,
      brand: editTarget?.brand ?? null,
      remark: editTarget?.remark ?? null,
    };

    savingRef.current = true;
    setSaving(true);
    try {
      if (editTarget) await updateMaterial(editTarget.id, payload);
      else await createMaterial(payload);
      setEditorVisible(false);
      setEditTarget(null);
      void list.refresh();
    } catch (error) {
      Alert.alert('保存失败', (error as Error).message);
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  };

  // ---------------- 渲染 ----------------
  const renderItem = ({ item }: { item: ProductMaterial }) => {
    const selected = selectedIds.includes(item.id);
    const cover = item.images?.[0] ? resolveImage(item.images[0]) : '';
    return (
      <SwipeableRow
        style={{ borderRadius: 16 }}
        // 多选模式下禁用左滑，避免与点选冲突
        actions={selecting ? [] : [{ label: '移出', bg: c.error, onPress: () => handleDelete(item) }]}
      >
        {/* 卡片整体可点：点击进入编辑，长按进入多选 */}
        <Pressable
          onPress={() => (selecting ? toggleSelect(item.id) : openEditor(item))}
          onLongPress={() => {
            setSelecting(true);
            setSelectedIds((prev) => (prev.includes(item.id) ? prev : [...prev, item.id]));
          }}
          style={({ pressed }) => [
            styles.card,
            {
              backgroundColor: c.surface,
              borderColor: selected ? c.primary : c.border,
              opacity: pressed ? 0.9 : 1,
            },
          ]}
        >
        {selecting ? (
          <View
            style={[
              styles.check,
              {
                borderColor: selected ? c.primary : c.border,
                backgroundColor: selected ? c.primary : c.surface,
              },
            ]}
          >
            {selected ? <Text style={styles.checkMark}>✓</Text> : null}
          </View>
        ) : null}

        {cover ? (
          <Image source={{ uri: cover }} style={styles.cover} />
        ) : (
          <View style={[styles.cover, styles.coverEmpty, { backgroundColor: c.surfaceAlt }]}>
            <ImageIcon size={22} color={c.textSecondary} />
          </View>
        )}

        <View style={styles.cardBody}>
          <Text style={[styles.title, { color: c.text }]} numberOfLines={2}>
            {item.title}
          </Text>
          <Text style={[styles.price, { color: c.primary }]}>{formatMaterialPrice(item)}</Text>
          <View style={styles.metaRow}>
            <Text style={[styles.metaPill, { backgroundColor: c.surfaceAlt, color: c.textSecondary }]}>
              {item.condition || '全新'}
            </Text>
            <View style={styles.mediaInfo}>
              <ImageIcon size={12} color={c.textSecondary} />
              <Text style={[styles.metaText, { color: c.textSecondary }]}>{item.images?.length ?? 0}</Text>
              <Video size={12} color={c.textSecondary} />
              <Text style={[styles.metaText, { color: c.textSecondary }]}>{item.videos?.length ?? 0}</Text>
            </View>
            {item.category ? (
              <Text style={[styles.metaText, styles.categoryText, { color: c.textSecondary }]} numberOfLines={1}>
                {item.category}
              </Text>
            ) : null}
          </View>
        </View>
        </Pressable>
      </SwipeableRow>
    );
  };

  return (
    <SafeAreaView style={[styles.container, { backgroundColor: c.background }]} edges={['top']}>
      {/* 顶部标题 */}
      <View style={styles.header}>
        <View>
          <Text style={[styles.headerTitle, { color: c.text }]}>素材库</Text>
          <Text style={[styles.headerSub, { color: c.textSecondary }]}>
            {keyword ? `筛选结果 ${list.total} 条` : `共 ${list.total} 条素材`}
          </Text>
        </View>
        {selecting ? (
          <Pressable
            onPress={() => {
              setSelecting(false);
              setSelectedIds([]);
            }}
            style={({ pressed }) => [styles.headerBtn, { backgroundColor: c.primary, opacity: pressed ? 0.85 : 1 }]}
          >
            <Text style={styles.headerBtnText}>完成</Text>
          </Pressable>
        ) : (
          <Pressable
            onPress={() => void list.refresh()}
            style={({ pressed }) => [
              styles.iconBtn,
              { backgroundColor: c.surface, borderColor: c.border, opacity: pressed ? 0.7 : 1 },
            ]}
          >
            <RefreshCw size={18} color={c.textSecondary} />
          </Pressable>
        )}
      </View>

      {/* 搜索 */}
      <View style={styles.toolbar}>
        <View style={[styles.searchBox, { backgroundColor: c.surface, borderColor: c.border }]}>
          <Search size={16} color={c.textSecondary} />
          <TextInput
            value={searchInput}
            onChangeText={setSearchInput}
            onSubmitEditing={() => applyFilter(searchInput)}
            placeholder="搜索素材标题"
            placeholderTextColor={c.textSecondary}
            returnKeyType="search"
            style={[styles.searchInput, { color: c.text }]}
          />
          {searchInput ? (
            <Pressable
              hitSlop={8}
              onPress={() => {
                setSearchInput('');
                applyFilter('');
              }}
            >
              <X size={15} color={c.textSecondary} />
            </Pressable>
          ) : null}
        </View>
      </View>

      {/* 批量操作栏 */}
      {selecting ? (
        <View style={[styles.batchBar, { backgroundColor: c.surface, borderColor: c.border }]}>
          <Text style={{ color: c.textSecondary }}>
            已选 <Text style={{ color: c.primary, fontWeight: '700' }}>{selectedIds.length}</Text> 条
          </Text>
          {selectedIds.length > 0 ? (
            <Pressable
              onPress={handleBatchDelete}
              style={({ pressed }) => [styles.batchDelete, { backgroundColor: c.error, opacity: pressed ? 0.85 : 1 }]}
            >
              <Trash2 size={14} color="#FFFFFF" />
              <Text style={styles.batchDeleteText}>移出素材库</Text>
            </Pressable>
          ) : null}
        </View>
      ) : null}

      {list.loading ? (
        <Loading />
      ) : (
        <FlatList
          data={list.items}
          keyExtractor={(item) => String(item.id)}
          renderItem={renderItem}
          contentContainerStyle={styles.listContent}
          ItemSeparatorComponent={() => <View style={{ height: 10 }} />}
          refreshControl={
            <RefreshControl refreshing={list.refreshing} onRefresh={() => void list.refresh()} tintColor={c.primary} />
          }
          onEndReached={() => void list.loadMore()}
          onEndReachedThreshold={0.3}
          ListEmptyComponent={
            <EmptyState
              icon={ImageIcon}
              title="暂无素材"
              message="点击右下角「新建」添加商品素材，可用于发布商品"
            />
          }
          ListFooterComponent={
            list.loadingMore ? <ActivityIndicator style={{ marginVertical: spacing.md }} color={c.primary} /> : null
          }
        />
      )}

      <FAB onPress={() => openEditor(null)} bottom={100} />

      {/* 新建 / 编辑弹层 */}
      <FormModal
        visible={editorVisible}
        onClose={() => setEditorVisible(false)}
        title={editTarget ? '编辑素材' : '新建素材'}
      >
        <ScrollView contentContainerStyle={styles.formBody} keyboardShouldPersistTaps="handled">
          <Text style={[styles.fieldLabel, { color: c.text }]}>素材图片</Text>
          <View style={styles.imageGrid}>
            {images.map((url, index) => (
              <View key={`${url}-${index}`} style={styles.imageCell}>
                <Image source={{ uri: resolveImage(url) }} style={styles.image} />
                <Pressable
                  hitSlop={6}
                  onPress={() => setImages((prev) => prev.filter((item) => item !== url))}
                  style={styles.imageRemove}
                >
                  <X size={12} color="#FFFFFF" />
                </Pressable>
              </View>
            ))}
            {images.length < MAX_IMAGES ? (
              <Pressable
                onPress={() => void pickImages()}
                style={[styles.imageAdd, { borderColor: c.border, backgroundColor: c.surfaceAlt }]}
              >
                {uploading ? (
                  <ActivityIndicator color={c.primary} />
                ) : (
                  <>
                    <Plus size={20} color={c.textSecondary} />
                    <Text style={{ color: c.textSecondary, fontSize: 11 }}>
                      {images.length}/{MAX_IMAGES}
                    </Text>
                  </>
                )}
              </Pressable>
            ) : null}
          </View>

          <Field label="标题（仅本系统展示）">
            <Input
              value={form.title}
              onChangeText={(v) => setForm({ ...form, title: v })}
              placeholder="商品标题"
            />
          </Field>
          <Field label="描述">
            <Input
              value={form.description}
              onChangeText={(v) => setForm({ ...form, description: v })}
              placeholder="第一行将作为闲鱼商品标题（最多30字），请先填写标题再换行"
              multiline
              style={styles.textarea}
            />
          </Field>

          <Text style={[styles.fieldLabel, { color: c.text }]}>价格模式</Text>
          <View style={styles.segmentRow}>
            {[
              { label: '固定价格', value: 'fixed' as const },
              { label: '随机区间', value: 'random' as const },
            ].map((item) => {
              const active = form.priceMode === item.value;
              return (
                <Pressable
                  key={item.value}
                  onPress={() => setForm({ ...form, priceMode: item.value })}
                  style={[
                    styles.segment,
                    { backgroundColor: active ? c.primary : c.surfaceAlt, borderColor: active ? c.primary : c.border },
                  ]}
                >
                  <Text style={{ color: active ? '#FFFFFF' : c.textSecondary, fontSize: 13, fontWeight: '500' }}>
                    {item.label}
                  </Text>
                </Pressable>
              );
            })}
          </View>

          {form.priceMode === 'fixed' ? (
            <View style={styles.row}>
              <View style={styles.rowItem}>
                <Field label="价格">
                  <Input
                    value={form.price}
                    onChangeText={(v) => setForm({ ...form, price: v })}
                    keyboardType="decimal-pad"
                    placeholder="0.00"
                  />
                </Field>
              </View>
              <View style={styles.rowItem}>
                <Field label="原价">
                  <Input
                    value={form.originalPrice}
                    onChangeText={(v) => setForm({ ...form, originalPrice: v })}
                    keyboardType="decimal-pad"
                    placeholder="选填"
                  />
                </Field>
              </View>
            </View>
          ) : (
            <View style={styles.row}>
              <View style={styles.rowItem}>
                <Field label="最低价">
                  <Input
                    value={form.priceMin}
                    onChangeText={(v) => setForm({ ...form, priceMin: v })}
                    keyboardType="decimal-pad"
                    placeholder="0.00"
                  />
                </Field>
              </View>
              <View style={styles.rowItem}>
                <Field label="最高价">
                  <Input
                    value={form.priceMax}
                    onChangeText={(v) => setForm({ ...form, priceMax: v })}
                    keyboardType="decimal-pad"
                    placeholder="0.00"
                  />
                </Field>
              </View>
            </View>
          )}

          <View style={styles.row}>
            <View style={styles.rowItem}>
              <Field label="库存">
                <Input
                  value={form.quantity}
                  onChangeText={(v) => setForm({ ...form, quantity: v })}
                  keyboardType="number-pad"
                />
              </Field>
            </View>
          </View>

          <Field label="类目">
            <Pressable
              onPress={() => setCategoryModalVisible(true)}
              style={[styles.categoryBox, { borderColor: c.border, backgroundColor: c.surfaceAlt }]}
            >
              <Text
                numberOfLines={1}
                style={{ flex: 1, color: platformCategory.name ? c.text : c.textMuted, fontSize: 14 }}
              >
                {platformCategory.name || '根据标题/描述自动识别'}
              </Text>
              <Sparkles size={15} color={c.primary} />
            </Pressable>
            <Text style={{ color: c.textMuted, fontSize: 11 }}>
              与发布商品一致，依据文案推荐平台类目与属性
            </Text>
          </Field>

          <Text style={[styles.fieldLabel, { color: c.text }]}>成色</Text>
          <View style={styles.conditionWrap}>
            {CONDITIONS.map((item) => {
              const active = form.condition === item;
              return (
                <Pressable
                  key={item}
                  onPress={() => setForm({ ...form, condition: item })}
                  style={[
                    styles.chip,
                    { backgroundColor: active ? c.primary : c.surfaceAlt, borderColor: active ? c.primary : c.border },
                  ]}
                >
                  <Text style={{ color: active ? '#FFFFFF' : c.textSecondary, fontSize: 12 }}>{item}</Text>
                </Pressable>
              );
            })}
          </View>

          <Button
            label={saving ? '保存中…' : '保存素材'}
            onPress={() => void saveMaterial()}
            loading={saving}
            disabled={saving || uploading}
            style={{ marginTop: spacing.sm }}
          />
        </ScrollView>
      </FormModal>

      {/* 类目推荐：依据标题/描述识别平台类目与属性 */}
      <CategoryEditorModal
        visible={categoryModalVisible}
        onClose={() => setCategoryModalVisible(false)}
        title={form.title}
        description={form.description}
        currentName={platformCategory.name ?? ''}
        onApply={(selection) => {
          setPlatformCategory({
            id: selection.candidate.cat_id ?? null,
            name: selection.name,
            path: selection.candidate.path ?? [],
            attributes: selection.attributes,
          });
          setCategoryModalVisible(false);
        }}
      />
    </SafeAreaView>
  );
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  const scheme = useColorScheme();
  const c = colors[scheme === 'dark' ? 'dark' : 'light'];
  return (
    <View style={{ gap: 6 }}>
      <Text style={{ color: c.textSecondary, fontSize: 12 }}>{label}</Text>
      {children}
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1 },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: spacing.lg,
    paddingTop: spacing.md,
    paddingBottom: spacing.sm,
  },
  headerTitle: { ...typography.title },
  headerSub: { fontSize: 12, marginTop: 2 },
  headerBtn: { paddingHorizontal: 16, paddingVertical: 8, borderRadius: 999 },
  headerBtnText: { color: '#FFFFFF', fontSize: 13, fontWeight: '600' },
  iconBtn: {
    width: 38,
    height: 38,
    borderRadius: 19,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
    justifyContent: 'center',
  },
  toolbar: { paddingHorizontal: spacing.lg, paddingBottom: spacing.sm },
  searchBox: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    height: 42,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 12,
  },
  searchInput: { flex: 1, fontSize: 14, paddingVertical: 0 },
  categoryBox: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    minHeight: 44,
    paddingHorizontal: 12,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
  },
  conditionWrap: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  chip: {
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
  },
  batchBar: {
    marginHorizontal: spacing.lg,
    marginBottom: spacing.sm,
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  batchDelete: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderRadius: 999,
  },
  batchDeleteText: { color: '#FFFFFF', fontSize: 12, fontWeight: '600' },
  listContent: { paddingHorizontal: spacing.lg, paddingBottom: 96, paddingTop: 2 },
  card: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    padding: 10,
    borderRadius: 16,
    borderWidth: StyleSheet.hairlineWidth,
  },
  cover: { width: 68, height: 68, borderRadius: 12, backgroundColor: '#F1F5F9' },
  coverEmpty: { alignItems: 'center', justifyContent: 'center' },
  cardBody: { flex: 1, minWidth: 0, gap: 3 },
  title: { fontSize: 14, fontWeight: '600', lineHeight: 19 },
  price: { fontSize: 15, fontWeight: '700' },
  metaRow: { flexDirection: 'row', alignItems: 'center', gap: 8, marginTop: 1 },
  metaPill: { paddingHorizontal: 7, paddingVertical: 2, borderRadius: 999, fontSize: 11, overflow: 'hidden' },
  mediaInfo: { flexDirection: 'row', alignItems: 'center', gap: 3 },
  metaText: { fontSize: 11 },
  categoryText: { flexShrink: 1 },
  check: {
    position: 'absolute',
    left: 6,
    top: 6,
    zIndex: 2,
    width: 20,
    height: 20,
    borderRadius: 10,
    borderWidth: 1.5,
    alignItems: 'center',
    justifyContent: 'center',
  },
  checkMark: { color: '#FFFFFF', fontSize: 12, fontWeight: '700', lineHeight: 14 },
  formBody: { gap: 10, paddingBottom: 24 },
  fieldLabel: { fontSize: 13, fontWeight: '600', marginTop: 2 },
  textarea: { minHeight: 88, textAlignVertical: 'top', paddingTop: 10 },
  imageGrid: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  imageCell: { width: 72, height: 72, borderRadius: 12, overflow: 'hidden' },
  image: { width: '100%', height: '100%' },
  imageRemove: {
    position: 'absolute',
    right: 3,
    top: 3,
    width: 18,
    height: 18,
    borderRadius: 9,
    backgroundColor: 'rgba(0,0,0,0.55)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  imageAdd: {
    width: 72,
    height: 72,
    borderRadius: 12,
    borderWidth: 1,
    borderStyle: 'dashed',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 2,
  },
  segmentRow: { flexDirection: 'row', gap: 8 },
  segment: { flex: 1, paddingVertical: 9, borderRadius: 12, borderWidth: StyleSheet.hairlineWidth, alignItems: 'center' },
  row: { flexDirection: 'row', gap: 10 },
  rowItem: { flex: 1 },
});
