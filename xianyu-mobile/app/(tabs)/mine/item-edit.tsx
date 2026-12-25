import { useState, useEffect, useCallback } from 'react';
import {
  View,
  Text,
  StyleSheet,
  ScrollView,
  Pressable,
  Image,
  Alert,
  ActivityIndicator,
  useColorScheme,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useLocalSearchParams, useRouter } from 'expo-router';
import * as ImagePicker from 'expo-image-picker';
import { Plus, X, PlayCircle, MapPin, ChevronRight } from 'lucide-react-native';
import { Card, Button, Input, Loading, Toggle, FormModal } from '@/components/ui';
import { colors, spacing, typography } from '@/lib/theme';
import { useConfigStore } from '@/stores/config';
import { searchAmapInputTips, type AmapInputTip } from '@/api/wrappers/addresses';
import { CategoryEditorModal, type CategorySelection } from '@/components/CategoryEditorModal';
import {
  getSellerItemDetail,
  updateSellerItem,
  updateItemCostPrice,
  uploadSellerImages,
  uploadSellerVideos,
  type SellerItemEditPayload,
  type SellerItemForm,
  type SellerVideo,
} from '@/api/wrappers/item-edit';

type ShippingMethod = NonNullable<SellerItemForm['shipping_method']>;

const SHIPPING_OPTIONS: Array<{ value: Exclude<ShippingMethod, 'template'>; label: string }> = [
  { value: 'free', label: '包邮' },
  { value: 'distance', label: '按距离' },
  { value: 'fixed', label: '固定运费' },
  { value: 'none', label: '无需邮寄' },
];

const MAX_IMAGES = 9;
const MAX_VIDEOS = 3;
const TITLE_MAX = 30;
const DESC_MAX = 1500;

interface SkuRowState {
  specs: Record<string, string>;
  price: string;
  stock: string;
}

/**
 * 商品编辑页：字段与 Web 端 SellerItemEditModal 保持一致
 * （图片/视频、成本价、标题描述、平台类目属性、规格价格库存、发货设置）。
 * 提交为全量覆盖，未编辑的平台字段原样回传，避免保存后丢失平台配置。
 */
export default function ItemEditScreen() {
  const scheme = useColorScheme();
  const c = colors[scheme === 'dark' ? 'dark' : 'light'];
  const router = useRouter();
  const { cookieId, itemId, costPrice: initialCostPrice } = useLocalSearchParams<{
    cookieId: string;
    itemId: string;
    costPrice?: string;
  }>();
  const serverUrl = useConfigStore((s) => s.serverUrl);

  /** 上传/回填的图片可能是 /static/... 相对地址，预览时补全域名 */
  const previewUri = (uri: string) =>
    uri.startsWith('/') && serverUrl ? `${serverUrl}${uri}` : uri;

  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [uploadingImage, setUploadingImage] = useState(false);
  const [uploadingVideo, setUploadingVideo] = useState(false);

  // 平台原始表单：保存时原样回传未编辑字段（类目、属性、规格定义等）
  const [rawForm, setRawForm] = useState<SellerItemEditPayload | null>(null);

  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [price, setPrice] = useState('');
  const [originalPrice, setOriginalPrice] = useState('');
  const [quantity, setQuantity] = useState('');
  const [images, setImages] = useState<string[]>([]);
  const [videos, setVideos] = useState<SellerVideo[]>([]);
  const [skuRows, setSkuRows] = useState<SkuRowState[]>([]);
  const [shippingMethod, setShippingMethod] = useState<ShippingMethod>('free');
  const [postage, setPostage] = useState('');
  const [supportPickup, setSupportPickup] = useState(false);
  const [address, setAddress] = useState('');
  const [addressExpected, setAddressExpected] = useState('');
  // 所在地搜索弹窗（与 Web 端 AddressPickerModal 同一接口）
  const [addressPickerOpen, setAddressPickerOpen] = useState(false);
  const [addressKeyword, setAddressKeyword] = useState('');
  const [addressTips, setAddressTips] = useState<AmapInputTip[]>([]);
  const [addressSearching, setAddressSearching] = useState(false);
  const [addressSearched, setAddressSearched] = useState(false);
  const [addressError, setAddressError] = useState('');
  // 可编辑的类目与平台属性：默认沿用详情返回的类目
  const [categoryState, setCategoryState] = useState<CategorySelection | null>(null);
  const [categoryOpen, setCategoryOpen] = useState(false);
  const [costPrice, setCostPrice] = useState(initialCostPrice || '0.00');

  const paramsReady = Boolean(cookieId && itemId);
  const isMultiSpec = skuRows.length > 0;

  /** 当前类目名与属性：优先取用户编辑后的结果 */
  const categoryName = categoryState?.name || String(rawForm?.platform_category_name ?? '');
  const activeAttributes: Array<Record<string, unknown>> = categoryState
    ? (categoryState.attributes as unknown as Array<Record<string, unknown>>)
    : (rawForm?.platform_attributes ?? []);
  const attributeTexts = activeAttributes
    .map((attr) => {
      const name = String(attr.property_name ?? attr.name ?? '');
      const value = String(attr.value_name ?? attr.value ?? attr.text ?? '');
      return name && value ? `${name}：${value}` : '';
    })
    .filter(Boolean);
  const specTexts = (rawForm?.specifications ?? [])
    .map((spec) => {
      const name = String(spec.name ?? '');
      const values = Array.isArray(spec.values)
        ? (spec.values as Array<Record<string, unknown>>)
            .map((v) => String(v.name ?? ''))
            .filter(Boolean)
            .join(' / ')
        : '';
      return name && values ? `${name}：${values}` : '';
    })
    .filter(Boolean);

  const load = useCallback(async () => {
    if (!cookieId || !itemId) {
      setLoadError('缺少 cookieId 或 itemId 参数');
      setLoading(false);
      return;
    }
    setLoading(true);
    setLoadError(null);
    try {
      const { form } = await getSellerItemDetail(cookieId, itemId);
      const raw = form as SellerItemEditPayload;
      setRawForm(raw);
      setTitle(raw.title ?? '');
      setDescription(raw.description ?? '');
      setPrice(raw.price != null ? String(raw.price) : '');
      setOriginalPrice(raw.original_price != null ? String(raw.original_price) : '');
      setQuantity(raw.quantity != null ? String(raw.quantity) : '');
      setImages(Array.isArray(raw.images) ? raw.images : []);
      setVideos(Array.isArray(raw.videos) ? raw.videos : []);
      setSkuRows(
        (raw.sku_rows ?? []).map((row) => ({
          specs: (row.specs as Record<string, string>) ?? {},
          price: row.price != null ? String(row.price) : '',
          stock: row.stock != null ? String(row.stock) : '',
        })),
      );
      // template 表示沿用平台运费模板，保留原值，未点击切换就不会覆盖
      if (raw.shipping_method) setShippingMethod(raw.shipping_method);
      setPostage(raw.postage != null ? String(raw.postage) : '');
      setSupportPickup(Boolean(raw.support_pickup));
      setAddress(raw.address ?? '');
      setAddressExpected(raw.address_expected_text ?? '');
      if (raw.platform_category_name) {
        setCategoryState({
          name: raw.platform_category_name,
          candidate: {
            cat_id: raw.platform_category_id ?? null,
            cat_name: raw.platform_category_name,
            channel_cat_id: raw.platform_channel_category_id ?? null,
            channel_cat_name: raw.platform_channel_category_name ?? null,
            leaf_id: raw.platform_leaf_id ?? null,
            tb_cat_id: raw.platform_tb_category_id ?? null,
          },
          attributes: (raw.platform_attributes ?? []) as unknown as CategorySelection['attributes'],
        });
      }
    } catch (e) {
      setLoadError((e as Error).message || '加载商品详情失败');
    } finally {
      setLoading(false);
    }
  }, [cookieId, itemId]);

  useEffect(() => {
    load();
  }, [load]);

  /** 请求高德输入提示 */
  async function searchAddress(keyword: string) {
    setAddressSearching(true);
    setAddressSearched(true);
    setAddressError('');
    try {
      const tips = await searchAmapInputTips(keyword);
      setAddressTips(tips);
    } catch (e) {
      setAddressTips([]);
      setAddressError((e as Error).message || '所在地搜索失败');
    } finally {
      setAddressSearching(false);
    }
  }

  // 输入停顿 400ms 后自动搜索，与 Web 端一致
  useEffect(() => {
    if (!addressPickerOpen) return;
    const keyword = addressKeyword.trim();
    if (!keyword) {
      setAddressTips([]);
      setAddressSearched(false);
      setAddressError('');
      return;
    }
    const timer = setTimeout(() => {
      void searchAddress(keyword);
    }, 400);
    return () => clearTimeout(timer);
    // searchAddress 只在弹窗内使用，无需加入依赖
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [addressKeyword, addressPickerOpen]);

  function openAddressPicker() {
    setAddressKeyword(address);
    setAddressTips([]);
    setAddressSearched(false);
    setAddressError('');
    setAddressPickerOpen(true);
  }

  function selectAddress(tip: AmapInputTip) {
    if (!tip.location?.trim()) return;
    setAddress(tip.search_keyword || tip.name);
    setAddressExpected(tip.expected_text || tip.name);
    setAddressPickerOpen(false);
  }

  function updateSkuRow(index: number, patch: Partial<Pick<SkuRowState, 'price' | 'stock'>>) {
    setSkuRows((prev) => prev.map((row, i) => (i === index ? { ...row, ...patch } : row)));
  }

  function removeImage(index: number) {
    // 平台要求至少一张图片
    if (images.length <= 1) {
      Alert.alert('提示', '至少保留一张商品图片');
      return;
    }
    setImages((prev) => prev.filter((_, i) => i !== index));
  }

  /** 选择图片，与总共 9 张的上限一起计算 */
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

    const assets = result.assets.slice(0, remaining);
    setUploadingImage(true);
    try {
      const urls = await uploadSellerImages(
        assets.map((asset, index) => ({
          uri: asset.uri,
          name: asset.fileName ?? `image-${Date.now()}-${index}.jpg`,
          type: asset.mimeType ?? 'image/jpeg',
          file: (asset as unknown as { file?: Blob }).file,
        })),
      );
      setImages((prev) => [...prev, ...urls].slice(0, MAX_IMAGES));
    } catch (e) {
      Alert.alert('上传失败', (e as Error).message || '图片上传失败');
    } finally {
      setUploadingImage(false);
    }
  }

  /** 选择视频，最多 3 个 */
  async function pickVideos() {
    const remaining = MAX_VIDEOS - videos.length;
    if (remaining <= 0) {
      Alert.alert('提示', `最多上传 ${MAX_VIDEOS} 个视频`);
      return;
    }
    const result = await ImagePicker.launchImageLibraryAsync({
      mediaTypes: ['videos'],
      allowsMultipleSelection: true,
      selectionLimit: remaining,
    });
    if (result.canceled || !result.assets?.length) return;

    const assets = result.assets.slice(0, remaining);
    setUploadingVideo(true);
    try {
      const uploaded = await uploadSellerVideos(
        assets.map((asset, index) => ({
          uri: asset.uri,
          name: asset.fileName ?? `video-${Date.now()}-${index}.mp4`,
          type: asset.mimeType ?? 'video/mp4',
          file: (asset as unknown as { file?: Blob }).file,
        })),
      );
      setVideos((prev) => [...prev, ...uploaded].slice(0, MAX_VIDEOS));
    } catch (e) {
      Alert.alert('上传失败', (e as Error).message || '视频上传失败');
    } finally {
      setUploadingVideo(false);
    }
  }

  async function handleSave() {
    if (!cookieId || !itemId || !rawForm) return;
    if (!title.trim()) {
      Alert.alert('提示', '请填写商品标题');
      return;
    }
    if (!description.trim()) {
      Alert.alert('提示', '请填写商品描述');
      return;
    }
    if (images.length === 0) {
      Alert.alert('提示', '请至少上传一张商品图片');
      return;
    }

    let priceNum: number;
    if (isMultiSpec) {
      const invalid = skuRows.find(
        (row) =>
          !row.price.trim() ||
          Number(row.price) <= 0 ||
          row.stock.trim() === '' ||
          Number(row.stock) < 0 ||
          !Number.isInteger(Number(row.stock)),
      );
      if (invalid) {
        Alert.alert('提示', '请完善所有规格的价格和库存（库存需为整数）');
        return;
      }
      priceNum = Number(skuRows[0].price);
    } else {
      priceNum = Number(price);
      if (!price.trim() || Number.isNaN(priceNum) || priceNum <= 0) {
        Alert.alert('提示', '请填写有效价格');
        return;
      }
    }

    const quantityNum = parseInt(quantity, 10);
    if (!isMultiSpec) {
      if (!quantity.trim() || Number.isNaN(quantityNum) || quantityNum < 0 || !Number.isInteger(quantityNum)) {
        Alert.alert('提示', '商品库存必须是整数');
        return;
      }
    }

    let originalNum: number | null = null;
    if (originalPrice.trim()) {
      originalNum = Number(originalPrice);
      if (Number.isNaN(originalNum) || originalNum < 0) {
        Alert.alert('提示', '请输入正确的原价');
        return;
      }
    }

    // 与 Web 端一致：只允许改成包邮/无需邮寄，其它方式需在闲鱼后台调整
    const initialShipping = rawForm.shipping_method ?? 'free';
    const initialPostage = Number(rawForm.postage ?? 0) || 0;
    const shippingChanged =
      initialShipping !== shippingMethod || initialPostage !== (Number(postage) || 0);
    if (shippingChanged && shippingMethod !== 'free' && shippingMethod !== 'none') {
      Alert.alert(
        '提示',
        '发货方式目前只支持改为「包邮」或「无需邮寄」；保持平台原有设置不变可正常保存，其它方式请在闲鱼后台修改',
      );
      return;
    }

    let postageNum = 0;
    if (shippingMethod === 'fixed' || shippingMethod === 'distance') {
      postageNum = Number(postage) || 0;
    } else if (shippingMethod === 'template') {
      postageNum = Number(rawForm.postage ?? 0) || 0;
    }

    setSaving(true);
    // 编辑过类目时同步覆盖类目与属性字段
    const categoryPatch: Partial<SellerItemEditPayload> = categoryState
      ? {
          platform_category_id: categoryState.candidate.cat_id ?? rawForm.platform_category_id ?? null,
          platform_category_name:
            categoryState.candidate.cat_name ?? categoryState.name ?? rawForm.platform_category_name ?? null,
          platform_channel_category_id:
            categoryState.candidate.channel_cat_id ?? rawForm.platform_channel_category_id ?? null,
          platform_channel_category_name:
            categoryState.candidate.channel_cat_name ??
            categoryState.name ??
            rawForm.platform_channel_category_name ??
            null,
          platform_leaf_id: categoryState.candidate.leaf_id ?? rawForm.platform_leaf_id ?? null,
          platform_tb_category_id:
            categoryState.candidate.tb_cat_id ?? rawForm.platform_tb_category_id ?? null,
          platform_attributes: categoryState.attributes as unknown as SellerItemEditPayload['platform_attributes'],
          brand:
            categoryState.attributes.find((attr) => attr.property_id === '20000')?.value_name ??
            rawForm.brand ??
            null,
          condition:
            categoryState.attributes.find((attr) => attr.property_id === '20879')?.value_name ??
            rawForm.condition ??
            '全新',
        }
      : {};
    try {
      await updateSellerItem(cookieId, itemId, {
        ...rawForm,
        ...categoryPatch,
        title: title.trim(),
        description,
        price: priceNum,
        original_price: originalNum,
        images,
        videos,
        quantity: isMultiSpec ? 1 : quantityNum,
        shipping_method: shippingMethod,
        support_pickup: supportPickup,
        postage: postageNum,
        address: address.trim() || null,
        address_expected_text: addressExpected || null,
        delivery_method: shippingMethod === 'none' ? 'pickup' : 'express',
        specifications: rawForm.specifications ?? [],
        sku_rows: isMultiSpec
          ? skuRows.map((row) => ({
              specs: row.specs,
              price: Number(row.price),
              stock: Number(row.stock),
            }))
          : [],
      });

      // 平台保存成功后写本地成本价，失败不影响平台已保存的结果
      let costWarning = false;
      try {
        await updateItemCostPrice(cookieId, itemId, costPrice || '0');
      } catch {
        costWarning = true;
      }
      Alert.alert(
        '保存成功',
        costWarning
          ? '商品已同步到闲鱼，但成本价保存失败，请稍后在商品列表重新设置'
          : '商品信息已同步到闲鱼',
        [{ text: '确定', onPress: () => router.back() }],
      );
    } catch (e) {
      Alert.alert('保存失败', (e as Error).message || '商品编辑失败');
    } finally {
      setSaving(false);
    }
  }

  if (loading) {
    return (
      <SafeAreaView style={[styles.container, { backgroundColor: c.background }]} edges={['left', 'right', 'bottom']}>
        <Loading label="正在读取闲鱼商品详情..." />
      </SafeAreaView>
    );
  }

  if (!paramsReady || loadError) {
    return (
      <SafeAreaView style={[styles.container, { backgroundColor: c.background }]} edges={['left', 'right', 'bottom']}>
        <View style={styles.errorWrap}>
          <Text style={[styles.errorTitle, { color: c.error }]}>无法编辑该商品</Text>
          <Text style={[styles.errorText, { color: c.textSecondary }]}>
            {loadError ?? '缺少 cookieId 或 itemId 参数'}
          </Text>
          {paramsReady && (
            <Button label="重试" variant="secondary" onPress={load} style={styles.retryBtn} />
          )}
        </View>
      </SafeAreaView>
    );
  }

  return (
    <SafeAreaView style={[styles.container, { backgroundColor: c.background }]} edges={['left', 'right', 'bottom']}>
      <ScrollView contentContainerStyle={styles.list} keyboardShouldPersistTaps="handled">
        <Card style={styles.section}>
          <View style={styles.sectionHead}>
            <Text style={[styles.sectionTitle, { color: c.text }]}>商品图片与视频</Text>
            <Text style={[styles.sectionMeta, { color: c.textMuted }]}>
              {images.length}/9 图 · {videos.length}/3 视频
            </Text>
          </View>
          <View style={styles.grid}>
            {images.map((uri, idx) => (
              <View key={`${uri}-${idx}`} style={styles.gridItem}>
                <Image source={{ uri: previewUri(uri) }} style={[styles.gridImage, { backgroundColor: c.borderLight }]} />
                {idx === 0 && (
                  <View style={[styles.cornerTag, { backgroundColor: c.primary + 'E6' }]}>
                    <Text style={styles.cornerTagText}>首图</Text>
                  </View>
                )}
                <Pressable
                  onPress={() => removeImage(idx)}
                  hitSlop={6}
                  style={[styles.removeBtn, { backgroundColor: c.text + 'B3' }]}
                >
                  <X size={11} stroke="#FFF" strokeWidth={3} />
                </Pressable>
              </View>
            ))}
            {images.length < MAX_IMAGES && (
              <Pressable
                onPress={pickImages}
                disabled={uploadingImage}
                style={({ pressed }) => [
                  styles.addTile,
                  { borderColor: c.border, opacity: pressed || uploadingImage ? 0.6 : 1 },
                ]}
              >
                {uploadingImage ? (
                  <ActivityIndicator color={c.primary} />
                ) : (
                  <>
                    <Plus size={20} stroke={c.textMuted} />
                    <Text style={[styles.addText, { color: c.textMuted }]}>添加图片</Text>
                  </>
                )}
              </Pressable>
            )}
          </View>

          <View style={styles.videoRow}>
            {videos.map((video, idx) => (
              <View key={`${video.file_id ?? video.url ?? 'video'}-${idx}`} style={styles.videoItem}>
                <View style={[styles.videoTile, { backgroundColor: c.borderLight }]}>
                  <PlayCircle size={26} stroke={c.textMuted} />
                </View>
                <Text style={[styles.videoName, { color: c.textMuted }]} numberOfLines={1}>
                  {video.name || `视频 ${idx + 1}`}
                </Text>
                <Pressable
                  onPress={() => setVideos((prev) => prev.filter((_, i) => i !== idx))}
                  hitSlop={6}
                  style={[styles.removeBtn, { backgroundColor: c.text + 'B3' }]}
                >
                  <X size={11} stroke="#FFF" strokeWidth={3} />
                </Pressable>
              </View>
            ))}
            {videos.length < MAX_VIDEOS && (
              <Pressable
                onPress={pickVideos}
                disabled={uploadingVideo}
                style={({ pressed }) => [
                  styles.addTile,
                  { borderColor: c.border, opacity: pressed || uploadingVideo ? 0.6 : 1 },
                ]}
              >
                {uploadingVideo ? (
                  <ActivityIndicator color={c.primary} />
                ) : (
                  <>
                    <Plus size={20} stroke={c.textMuted} />
                    <Text style={[styles.addText, { color: c.textMuted }]}>添加视频</Text>
                  </>
                )}
              </Pressable>
            )}
          </View>
          <Text style={[styles.hint, { color: c.textMuted }]}>
            平台已有视频已回填，保存时原样保留；删除后保存会同步清空平台视频
          </Text>
        </Card>

        <Card style={styles.section}>
          <Text style={[styles.sectionTitle, { color: c.text }]}>成本价（仅本地）</Text>
          <Input
            value={costPrice}
            onChangeText={setCostPrice}
            keyboardType="decimal-pad"
            placeholder="0.00"
          />
          <Text style={[styles.hint, { color: c.textMuted }]}>
            仅保存到本地商品表用于计算订单利润，不会修改闲鱼平台上的商品价格
          </Text>
        </Card>

        <Card style={styles.section}>
          <Text style={[styles.sectionTitle, { color: c.text }]}>基础信息</Text>

          <View style={styles.labelRow}>
            <Text style={[styles.label, { color: c.textSecondary }]}>商品标题（仅本系统展示）</Text>
            <Text style={[styles.sectionMeta, { color: c.textMuted }]}>
              {title.length}/{TITLE_MAX}
            </Text>
          </View>
          <Input
            value={title}
            onChangeText={setTitle}
            maxLength={TITLE_MAX}
            placeholder="请输入商品标题（最多30字）"
          />

          <View style={[styles.labelRow, { marginTop: spacing.md }]}>
            <Text style={[styles.label, { color: c.textSecondary }]}>宝贝描述</Text>
            <Text style={[styles.sectionMeta, { color: c.textMuted }]}>
              {description.length}/{DESC_MAX}
            </Text>
          </View>
          <Input
            value={description}
            onChangeText={setDescription}
            maxLength={DESC_MAX}
            multiline
            placeholder="第一行将作为闲鱼商品标题（最多30字），请先填写标题再换行"
            style={styles.descriptionInput}
          />

          <Text style={[styles.label, { color: c.textSecondary, marginTop: spacing.md }]}>
            平台类目与属性
          </Text>
          <Pressable
            onPress={() => setCategoryOpen(true)}
            style={({ pressed }) => [
              styles.categoryBox,
              { borderColor: c.border, backgroundColor: c.surfaceAlt, opacity: pressed ? 0.7 : 1 },
            ]}
          >
            <Text
              style={[styles.categoryText, { color: categoryName ? c.text : c.textMuted }]}
              numberOfLines={1}
            >
              {categoryName || '未设置类目，点击选择'}
            </Text>
            <ChevronRight size={15} stroke={c.textMuted} />
          </Pressable>
          {attributeTexts.length > 0 ? (
            <View style={styles.attrWrap}>
              {attributeTexts.map((text, index) => (
                <View key={`${text}-${index}`} style={[styles.attrChip, { backgroundColor: c.surfaceAlt }]}>
                  <Text style={[styles.attrText, { color: c.textSecondary }]}>{text}</Text>
                </View>
              ))}
            </View>
          ) : null}
          <Text style={[styles.hint, { color: c.textMuted }]}>
            点击类目可按标题描述重新推荐，并调整成色、品牌等平台属性
          </Text>
        </Card>

        <Card style={styles.section}>
          <Text style={[styles.sectionTitle, { color: c.text }]}>
            {isMultiSpec ? '规格与价格' : '价格'}
          </Text>
          {isMultiSpec ? (
            <>
              {specTexts.length > 0 && (
                <Text style={[styles.hint, { color: c.textMuted }]}>{specTexts.join('\n')}</Text>
              )}
              {skuRows.map((row, idx) => (
                <View key={idx} style={[styles.skuRow, { borderColor: c.borderLight }]}>
                  <Text style={[styles.skuName, { color: c.text }]} numberOfLines={1}>
                    {Object.values(row.specs).filter(Boolean).join(' / ') || `规格 ${idx + 1}`}
                  </Text>
                  <View style={styles.skuInputs}>
                    <View style={styles.skuField}>
                      <Text style={[styles.label, { color: c.textSecondary }]}>价格</Text>
                      <Input
                        value={row.price}
                        onChangeText={(v) => updateSkuRow(idx, { price: v })}
                        keyboardType="decimal-pad"
                        placeholder="0.00"
                      />
                    </View>
                    <View style={styles.skuField}>
                      <Text style={[styles.label, { color: c.textSecondary }]}>库存</Text>
                      <Input
                        value={row.stock}
                        onChangeText={(v) => updateSkuRow(idx, { stock: v })}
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
              <Text style={[styles.label, { color: c.textSecondary }]}>价格</Text>
              <Input value={price} onChangeText={setPrice} keyboardType="decimal-pad" placeholder="0.00" />

              <Text style={[styles.label, { color: c.textSecondary, marginTop: spacing.md }]}>原价</Text>
              <Input
                value={originalPrice}
                onChangeText={setOriginalPrice}
                keyboardType="decimal-pad"
                placeholder="0.00"
              />

              <Text style={[styles.label, { color: c.textSecondary, marginTop: spacing.md }]}>库存</Text>
              <Input
                value={quantity}
                onChangeText={setQuantity}
                keyboardType="number-pad"
                placeholder="0"
              />
            </>
          )}
        </Card>

        <Card style={styles.section}>
          <Text style={[styles.sectionTitle, { color: c.text }]}>发货设置</Text>
          <View style={styles.chipRow}>
            {SHIPPING_OPTIONS.map((opt) => {
              const selected = shippingMethod === opt.value;
              return (
                <Pressable
                  key={opt.value}
                  onPress={() => setShippingMethod(opt.value)}
                  style={[
                    styles.chip,
                    {
                      backgroundColor: selected ? c.primary : c.background,
                      borderColor: selected ? c.primary : c.border,
                    },
                  ]}
                >
                  <Text style={[styles.chipText, { color: selected ? '#FFF' : c.text }]}>
                    {opt.label}
                  </Text>
                </Pressable>
              );
            })}
          </View>

          <View style={[styles.optionRow, { borderColor: c.borderLight }]}>
            <Text style={[styles.optionLabel, { color: c.text }]}>支持自提</Text>
            <Toggle
              value={supportPickup}
              onValueChange={setSupportPickup}
              trackColor={{ false: c.border, true: c.primary }}
            />
          </View>

          {shippingMethod === 'template' && (
            <Text style={[styles.hint, { color: c.textMuted }]}>
              当前沿用平台运费模板，选择「包邮」或「无需邮寄」可修改
            </Text>
          )}
          {shippingMethod !== 'free' && shippingMethod !== 'none' && shippingMethod !== 'template' && (
            <>
              <Text style={[styles.label, { color: c.textSecondary, marginTop: spacing.sm }]}>
                运费（元）
              </Text>
              <Input
                value={postage}
                onChangeText={setPostage}
                keyboardType="decimal-pad"
                placeholder="0.00"
              />
            </>
          )}

          <Text style={[styles.label, { color: c.textSecondary, marginTop: spacing.md }]}>宝贝所在地</Text>
          <Pressable
            onPress={openAddressPicker}
            style={({ pressed }) => [
              styles.addressField,
              { borderColor: c.border, backgroundColor: c.surfaceAlt, opacity: pressed ? 0.7 : 1 },
            ]}
          >
            <MapPin size={15} stroke={c.textMuted} />
            <Text
              numberOfLines={1}
              style={[styles.addressText, { color: address ? c.text : c.textMuted }]}
            >
              {address || '搜索并选择宝贝所在地'}
            </Text>
            <ChevronRight size={15} stroke={c.textMuted} />
          </Pressable>
        </Card>
      </ScrollView>

      <View style={[styles.footer, { backgroundColor: c.background, borderTopColor: c.borderLight }]}>
        <Button label="保存并同步到闲鱼" onPress={handleSave} loading={saving} />
      </View>

      <CategoryEditorModal
        visible={categoryOpen}
        onClose={() => setCategoryOpen(false)}
        title={title}
        description={description}
        currentName={categoryName}
        onApply={(selection) => setCategoryState(selection)}
      />

      <FormModal
        visible={addressPickerOpen}
        onClose={() => setAddressPickerOpen(false)}
        title="宝贝所在地"
      >
        <Text style={[styles.hint, { color: c.textMuted, marginTop: 0 }]}>
          选择精准地址，帮助推荐更多同城买家
        </Text>
        <Input
          value={addressKeyword}
          onChangeText={setAddressKeyword}
          placeholder="搜索地址，如：北京银泰中心"
          returnKeyType="search"
          onSubmitEditing={() => {
            const keyword = addressKeyword.trim();
            if (keyword) void searchAddress(keyword);
          }}
        />

        <ScrollView style={styles.addressResults} keyboardShouldPersistTaps="handled">
          {addressSearching ? (
            <ActivityIndicator color={c.primary} style={styles.addressLoading} />
          ) : addressError ? (
            <Text style={[styles.addressEmpty, { color: c.error }]}>{addressError}</Text>
          ) : addressSearched && addressTips.length === 0 ? (
            <Text style={[styles.addressEmpty, { color: c.textMuted }]}>
              高德地图未返回匹配的所在地
            </Text>
          ) : !addressSearched ? (
            <Text style={[styles.addressEmpty, { color: c.textMuted }]}>
              请输入关键词搜索宝贝所在地
            </Text>
          ) : (
            addressTips.map((tip, index) => {
              const selectable = Boolean(tip.location?.trim());
              const meta = [tip.district, tip.address].filter(Boolean).join(' · ');
              return (
                <Pressable
                  key={`${tip.id}-${tip.name}-${index}`}
                  disabled={!selectable}
                  onPress={() => selectAddress(tip)}
                  style={({ pressed }) => [
                    styles.addressItem,
                    {
                      borderColor: c.borderLight,
                      opacity: selectable ? (pressed ? 0.6 : 1) : 0.45,
                    },
                  ]}
                >
                  <MapPin size={15} stroke={c.textMuted} style={styles.addressItemIcon} />
                  <View style={styles.addressItemBody}>
                    <Text style={[styles.addressName, { color: c.text }]} numberOfLines={1}>
                      {tip.name}
                    </Text>
                    {meta ? (
                      <Text style={[styles.addressMeta, { color: c.textMuted }]} numberOfLines={1}>
                        {meta}
                      </Text>
                    ) : null}
                    {!selectable && (
                      <Text style={[styles.addressMeta, { color: '#D97706' }]}>
                        暂无坐标，不可选择
                      </Text>
                    )}
                  </View>
                </Pressable>
              );
            })
          )}
        </ScrollView>
      </FormModal>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1 },
  list: { padding: spacing.lg, gap: spacing.md, paddingBottom: spacing.lg },
  section: { gap: spacing.xs },
  sectionHead: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  sectionTitle: { ...typography.heading, fontSize: 15, marginBottom: spacing.xs },
  sectionMeta: { ...typography.small, marginBottom: spacing.xs },
  label: { ...typography.caption },
  labelRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  hint: { ...typography.small, marginTop: spacing.xs },
  descriptionInput: { minHeight: 100, textAlignVertical: 'top' },
  grid: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.sm, paddingVertical: spacing.xs },
  gridItem: { width: '31%', aspectRatio: 1, borderRadius: 12, overflow: 'hidden' },
  gridImage: { width: '100%', height: '100%' },
  addTile: {
    width: '31%',
    aspectRatio: 1,
    borderRadius: 12,
    borderWidth: 1,
    borderStyle: 'dashed',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 4,
  },
  addText: { fontSize: 11 },
  cornerTag: {
    position: 'absolute',
    left: 0,
    right: 0,
    bottom: 0,
    paddingVertical: 2,
    alignItems: 'center',
  },
  cornerTagText: { color: '#FFF', fontSize: 9, fontWeight: '600' },
  removeBtn: {
    position: 'absolute',
    top: 4,
    right: 4,
    width: 18,
    height: 18,
    borderRadius: 9,
    alignItems: 'center',
    justifyContent: 'center',
  },
  videoRow: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.sm, marginTop: spacing.xs },
  videoItem: { width: '31%', aspectRatio: 1, borderRadius: 12, overflow: 'hidden' },
  videoTile: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: 12,
  },
  videoName: { position: 'absolute', left: 4, right: 4, bottom: 4, fontSize: 9 },
  categoryBox: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
    minHeight: 44,
    paddingHorizontal: spacing.md,
    borderRadius: 10,
    borderWidth: 1,
  },
  categoryText: { flex: 1, fontSize: 13 },
  attrWrap: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.xs, marginTop: spacing.xs },
  attrChip: { paddingHorizontal: spacing.sm, paddingVertical: 4, borderRadius: 8 },
  attrText: { fontSize: 12 },
  skuRow: {
    borderTopWidth: StyleSheet.hairlineWidth,
    paddingTop: spacing.md,
    marginTop: spacing.sm,
    gap: spacing.xs,
  },
  skuName: { fontSize: 13, fontWeight: '600' },
  skuInputs: { flexDirection: 'row', gap: spacing.sm },
  skuField: { flex: 1, gap: 4 },
  chipRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: 6,
    paddingVertical: spacing.xs,
  },
  chip: {
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 999,
    borderWidth: 1,
  },
  chipText: { fontSize: 12, fontWeight: '500' },
  optionRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    borderTopWidth: StyleSheet.hairlineWidth,
    paddingTop: spacing.sm,
    marginTop: spacing.xs,
  },
  optionLabel: { fontSize: 13 },
  addressField: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
    minHeight: 44,
    paddingHorizontal: spacing.md,
    borderRadius: 10,
    borderWidth: 1,
  },
  addressText: { flex: 1, fontSize: 13 },
  addressResults: { maxHeight: 300, marginTop: spacing.sm },
  addressLoading: { marginVertical: spacing.lg },
  addressEmpty: { fontSize: 12, textAlign: 'center', paddingVertical: spacing.lg },
  addressItem: {
    flexDirection: 'row',
    gap: spacing.xs,
    paddingVertical: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  addressItemIcon: { marginTop: 2 },
  addressItemBody: { flex: 1, minWidth: 0 },
  addressName: { fontSize: 13 },
  addressMeta: { fontSize: 11, marginTop: 2 },
  footer: { padding: spacing.lg, borderTopWidth: StyleSheet.hairlineWidth },
  errorWrap: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: spacing.xl, gap: spacing.sm },
  errorTitle: { ...typography.heading },
  errorText: { ...typography.caption, textAlign: 'center' },
  retryBtn: { marginTop: spacing.md, minHeight: 40 },
});
