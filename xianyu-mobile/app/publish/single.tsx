import { useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  Image,
  Linking,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
  useColorScheme,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useRouter } from 'expo-router';
import * as ImagePicker from 'expo-image-picker';
import {
  ArrowLeft,
  CheckCircle2,
  ChevronRight,
  FolderOpen,
  ImagePlus,
  MapPin,
  RefreshCw,
  Search,
  X,
  XCircle,
} from 'lucide-react-native';
import { Button, Card, FormModal, Input, Toggle } from '@/components/ui';
import {
  CategoryEditorModal,
  type CategorySelection,
} from '@/components/CategoryEditorModal';
import { colors, spacing, typography } from '@/lib/theme';
import { useAccountsStore } from '@/stores/accounts';
import { useChatAccountStore } from '@/stores/chatAccount';
import { useConfigStore } from '@/stores/config';
import { searchAmapInputTips, type AmapInputTip } from '@/api/wrappers/addresses';
import { getMaterials, formatMaterialPrice, type ProductMaterial } from '@/api/wrappers/materials';
import {
  getPublishAccountCapability,
  publishSingle,
  uploadProductImages,
  type PublishAccountCapability,
  type PublishSingleResult,
} from '@/api/wrappers/product-publish';

const MAX_IMAGES = 9;
const TITLE_MAX = 30;
const DESC_MAX = 1500;
const PERSONAL_DEFAULT_STOCK = 1;

const SHIPPING_OPTIONS: Array<{
  value: 'free' | 'distance' | 'fixed' | 'template' | 'none';
  label: string;
}> = [
  { value: 'free', label: '包邮' },
  { value: 'distance', label: '按距离计费' },
  { value: 'fixed', label: '一口价' },
  { value: 'template', label: '运费模板' },
  { value: 'none', label: '无需邮寄' },
];

interface PlatformState {
  id: string;
  name: string;
  channelId: string;
  channelName: string;
  leafId: string;
  tbId: string;
  path: { id: string; name: string }[];
  attributes: Record<string, unknown>[];
  source: 'manual' | 'recommendation';
}

const EMPTY_PLATFORM: PlatformState = {
  id: '',
  name: '',
  channelId: '',
  channelName: '',
  leafId: '',
  tbId: '',
  path: [],
  attributes: [],
  source: 'manual',
};

interface ImageItem {
  /** 提交给后端的路径（/static/... 或服务器绝对路径） */
  path: string;
  /** 预览地址 */
  preview: string;
}

/** 单品发布：填写商品信息，通过闲鱼接口直接发布（对齐 Web 端 ProductPublish） */
export default function PublishSingleScreen() {
  const scheme = useColorScheme();
  const c = colors[scheme === 'dark' ? 'dark' : 'light'];
  const router = useRouter();
  const serverUrl = useConfigStore((s) => s.serverUrl);
  const accounts = useAccountsStore((s) => s.options);
  const loadAccounts = useAccountsStore((s) => s.load);
  const chatAccountId = useChatAccountStore((s) => s.accountId);

  // ---------------- 账号与发布能力 ----------------
  const [accountId, setAccountId] = useState('');
  const [accountPickerOpen, setAccountPickerOpen] = useState(false);
  const [capability, setCapability] = useState<PublishAccountCapability | null>(null);
  const [capabilityError, setCapabilityError] = useState('');
  const [capabilityLoading, setCapabilityLoading] = useState(false);
  const [capabilityRetry, setCapabilityRetry] = useState(0);
  const capabilityRequest = useRef(0);

  // ---------------- 表单 ----------------
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [price, setPrice] = useState('');
  const [originalPrice, setOriginalPrice] = useState('');
  const [quantity, setQuantity] = useState('1');
  const [images, setImages] = useState<ImageItem[]>([]);
  const [videos, setVideos] = useState<Record<string, unknown>[]>([]);
  const [specifications, setSpecifications] = useState<Record<string, unknown>[]>([]);
  const [skuRows, setSkuRows] = useState<Record<string, unknown>[]>([]);
  const [platform, setPlatform] = useState<PlatformState>(EMPTY_PLATFORM);
  const [shippingMethod, setShippingMethod] = useState<
    'free' | 'distance' | 'fixed' | 'template' | 'none'
  >('free');
  const [postage, setPostage] = useState('0');
  const [supportPickup, setSupportPickup] = useState(false);
  const [address, setAddress] = useState('');
  const [addressExpected, setAddressExpected] = useState('');
  const [brand, setBrand] = useState('');
  const [condition, setCondition] = useState('全新');

  const [uploading, setUploading] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [result, setResult] = useState<PublishSingleResult | null>(null);

  // ---------------- 弹层状态 ----------------
  const [categoryOpen, setCategoryOpen] = useState(false);
  const [materialOpen, setMaterialOpen] = useState(false);
  const [materials, setMaterials] = useState<ProductMaterial[]>([]);
  const [materialsLoading, setMaterialsLoading] = useState(false);
  const [materialKeyword, setMaterialKeyword] = useState('');
  const [addressOpen, setAddressOpen] = useState(false);
  const [addressKeyword, setAddressKeyword] = useState('');
  const [addressTips, setAddressTips] = useState<AmapInputTip[]>([]);
  const [addressSearching, setAddressSearching] = useState(false);
  const [addressSearched, setAddressSearched] = useState(false);
  const [addressError, setAddressError] = useState('');

  const isFishShop = capability?.is_fish_shop !== false;
  const capabilityReady = Boolean(capability && capability.account_id === accountId);

  useEffect(() => {
    void loadAccounts();
  }, [loadAccounts]);

  // 默认沿用消息页所选账号，否则取第一个启用账号
  useEffect(() => {
    if (accountId || accounts.length === 0) return;
    const preferred =
      accounts.find((item) => item.id === chatAccountId) ??
      accounts.find((item) => item.enabled) ??
      accounts[0];
    setAccountId(preferred.id);
  }, [accounts, chatAccountId, accountId]);

  useEffect(() => {
    const requestId = ++capabilityRequest.current;
    setCapability(null);
    setCapabilityError('');
    if (!accountId) {
      setCapabilityLoading(false);
      return;
    }
    setCapabilityLoading(true);
    getPublishAccountCapability(accountId)
      .then((data) => {
        if (capabilityRequest.current !== requestId) return;
        setCapability(data);
      })
      .catch((error) => {
        if (capabilityRequest.current !== requestId) return;
        setCapabilityError((error as Error).message || '账号发布能力检测失败');
      })
      .finally(() => {
        if (capabilityRequest.current === requestId) setCapabilityLoading(false);
      });
  }, [accountId, capabilityRetry]);

  // 普通卖家不支持视频/独立库存，切账号后同步收敛表单
  useEffect(() => {
    if (!capability || capability.is_fish_shop) return;
    setVideos([]);
    setQuantity(String(PERSONAL_DEFAULT_STOCK));
  }, [capability]);

  const accountLabel = (() => {
    const found = accounts.find((item) => item.id === accountId);
    if (!found) return '请选择发布账号';
    return found.remark ? `${found.remark}（${found.id}）` : found.id;
  })();

  const resolveUrl = (url: string) => (url.startsWith('/') && serverUrl ? `${serverUrl}${url}` : url);

  // ---------------- 素材库导入 ----------------
  async function loadMaterials(keyword?: string) {
    setMaterialsLoading(true);
    try {
      const res = await getMaterials(1, 50, { title: keyword });
      setMaterials(res.list);
    } catch (error) {
      Alert.alert('加载素材失败', (error as Error).message);
    } finally {
      setMaterialsLoading(false);
    }
  }

  function openMaterialPicker() {
    setMaterialOpen(true);
    void loadMaterials(materialKeyword);
  }

  function applyMaterial(material: ProductMaterial) {
    const raw = material as unknown as Record<string, unknown>;
    setTitle(material.title ?? '');
    setDescription(material.description ?? '');
    setPrice(
      material.price_mode === 'random' && material.price_min != null
        ? String(material.price_min)
        : String(material.price ?? ''),
    );
    setOriginalPrice(material.original_price != null ? String(material.original_price) : '');
    setImages((material.images ?? []).slice(0, MAX_IMAGES).map((url) => ({ path: url, preview: url })));
    setVideos((material.videos ?? []) as unknown as Record<string, unknown>[]);
    setSpecifications((raw.specifications ?? []) as Record<string, unknown>[]);
    setSkuRows((raw.sku_rows ?? []) as Record<string, unknown>[]);
    setCondition(material.condition || '全新');
    setBrand(typeof raw.brand === 'string' ? raw.brand : '');
    setPlatform({
      id: String(raw.platform_category_id ?? ''),
      name: String(raw.platform_category_name ?? ''),
      channelId: String(raw.platform_channel_category_id ?? ''),
      channelName: String(raw.platform_channel_category_name ?? ''),
      leafId: String(raw.platform_leaf_id ?? ''),
      tbId: String(raw.platform_tb_category_id ?? ''),
      path: Array.isArray(raw.platform_category_path)
        ? (raw.platform_category_path as { id?: string; name?: string }[]).map((item) => ({
            id: String(item.id ?? ''),
            name: String(item.name ?? ''),
          }))
        : [],
      attributes: Array.isArray(raw.platform_attributes)
        ? (raw.platform_attributes as Record<string, unknown>[])
        : [],
      source: raw.category_source === 'recommendation' ? 'recommendation' : 'manual',
    });
    setShippingMethod(
      (typeof raw.shipping_method === 'string'
        ? raw.shipping_method
        : Number(raw.postage ?? 0) > 0
          ? 'fixed'
          : 'free') as typeof shippingMethod,
    );
    setPostage(String(raw.postage ?? 0));
    setSupportPickup(Boolean(raw.support_pickup));
    setAddress(typeof raw.address === 'string' ? raw.address : '');
    setAddressExpected(String(raw.address_expected_text ?? ''));
    setQuantity(String(material.quantity ?? 1));
    setMaterialOpen(false);
    setResult(null);
  }

  // ---------------- 图片 ----------------
  async function pickImages() {
    const remaining = MAX_IMAGES - images.length;
    if (remaining <= 0) {
      Alert.alert('提示', `最多上传 ${MAX_IMAGES} 张图片`);
      return;
    }
    const picked = await ImagePicker.launchImageLibraryAsync({
      mediaTypes: ['images'],
      allowsMultipleSelection: true,
      selectionLimit: remaining,
      quality: 0.9,
    });
    if (picked.canceled || !picked.assets?.length) return;
    setUploading(true);
    try {
      const uris = picked.assets.slice(0, remaining).map((asset) => asset.uri);
      const uploaded = await uploadProductImages(uris);
      const next = uploaded.paths.map((path, index) => ({
        path,
        preview: uploaded.urls[index] ?? path,
      }));
      setImages((prev) => [...prev, ...next].slice(0, MAX_IMAGES));
    } catch (error) {
      Alert.alert('上传失败', (error as Error).message);
    } finally {
      setUploading(false);
    }
  }

  function removeImage(index: number) {
    setImages((prev) => prev.filter((_, itemIndex) => itemIndex !== index));
  }

  // ---------------- 所在地搜索 ----------------
  async function searchAddress(keyword: string) {
    setAddressSearching(true);
    setAddressError('');
    try {
      const tips = await searchAmapInputTips(keyword);
      setAddressTips(tips);
      setAddressSearched(true);
    } catch (error) {
      setAddressTips([]);
      setAddressError((error as Error).message || '所在地搜索失败');
    } finally {
      setAddressSearching(false);
    }
  }

  function selectAddress(tip: AmapInputTip) {
    setAddress(tip.name);
    setAddressExpected(tip.expected_text || tip.name);
    setAddressOpen(false);
  }

  // ---------------- 发布 ----------------
  async function handlePublish() {
    if (!accountId) return Alert.alert('提示', '请选择发布账号');
    if (capabilityLoading) return Alert.alert('提示', '正在检测账号发布能力，请稍候');
    if (!capabilityReady) return Alert.alert('提示', '账号发布能力尚未确认，请重试检测');

    const trimmedTitle = title.trim();
    const trimmedDescription = description.trim();
    if (!trimmedTitle) return Alert.alert('提示', '请填写商品标题');
    if (!trimmedDescription) return Alert.alert('提示', '请填写宝贝描述');
    if (trimmedDescription.length > DESC_MAX) return Alert.alert('提示', '宝贝描述不能超过1500字');
    // 平台取描述首行作为商品标题，超长会被拒绝
    const descFirstLine = trimmedDescription.split('\n')[0] || '';
    if (descFirstLine.length > TITLE_MAX) return Alert.alert('提示', '宝贝描述第一行将作为闲鱼商品标题，不能超过30字');
    const publishPrice = Number(price);
    if (!Number.isFinite(publishPrice) || publishPrice <= 0) return Alert.alert('提示', '请填写有效价格');
    if (images.length === 0) return Alert.alert('提示', '请至少上传一张商品图片');
    if (!isFishShop && (specifications.length > 0 || skuRows.length > 0)) {
      return Alert.alert('提示', '普通卖家账号不能发布多规格商品，请改用无规格素材');
    }
    if (!isFishShop && shippingMethod === 'template') {
      return Alert.alert('提示', '普通卖家账号不支持运费模板，请重新选择发货方式');
    }
    if (isFishShop && specifications.length > 0 && skuRows.length === 0) {
      return Alert.alert('提示', '规格数据不完整，请改用 Web 端补充规格');
    }

    setSubmitting(true);
    setResult(null);
    try {
      const response = await publishSingle({
        account_id: accountId,
        title: trimmedTitle,
        description: trimmedDescription,
        price: publishPrice,
        original_price: originalPrice.trim() ? Number(originalPrice) : null,
        category: platform.name || null,
        platform_category_id: platform.id || null,
        platform_category_name: platform.name || null,
        platform_channel_category_id: platform.channelId || null,
        platform_channel_category_name: platform.channelName || null,
        platform_leaf_id: platform.leafId || null,
        platform_tb_category_id: platform.tbId || null,
        platform_category_path: platform.path,
        platform_attributes: platform.attributes,
        category_source: platform.source,
        images: images.map((item) => item.path),
        videos: isFishShop ? videos : [],
        quantity: isFishShop ? Math.max(1, Number(quantity) || 1) : PERSONAL_DEFAULT_STOCK,
        stock: isFishShop ? Math.max(1, Number(quantity) || 1) : PERSONAL_DEFAULT_STOCK,
        specifications: isFishShop ? specifications : [],
        sku_rows: isFishShop ? skuRows : [],
        address: address || null,
        address_expected_text: addressExpected || null,
        shipping_method: shippingMethod,
        delivery_method: shippingMethod === 'none' ? 'pickup' : 'express',
        support_pickup: supportPickup,
        postage: Number(postage) || 0,
        brand: brand || null,
        condition: condition || '全新',
      });
      setResult(response);
      if (response.success && response.sync_message) {
        Alert.alert('发布成功', response.sync_message);
      }
    } catch (error) {
      setResult({ success: false, message: (error as Error).message || '发布请求失败' });
    } finally {
      setSubmitting(false);
    }
  }

  const platformLabel = platform.name || '未设置类目，点击选择';

  return (
    <SafeAreaView style={[styles.container, { backgroundColor: c.background }]} edges={['top']}>
      <View style={[styles.header, { borderBottomColor: c.borderLight }]}>
        <Pressable
          onPress={() => router.back()}
          hitSlop={8}
          style={({ pressed }) => [styles.backBtn, { opacity: pressed ? 0.6 : 1 }]}
        >
          <ArrowLeft size={20} stroke={c.text} />
        </Pressable>
        <Text style={[styles.headerTitle, { color: c.text }]}>发布商品</Text>
        <Pressable
          onPress={openMaterialPicker}
          style={({ pressed }) => [styles.importBtn, { backgroundColor: c.primaryLight, opacity: pressed ? 0.7 : 1 }]}
        >
          <FolderOpen size={13} stroke={c.primary} />
          <Text style={[styles.importText, { color: c.primary }]}>素材库</Text>
        </Pressable>
      </View>

      <ScrollView
        style={styles.scroll}
        contentContainerStyle={styles.list}
        keyboardShouldPersistTaps="handled"
      >
        <Card style={styles.section}>
          <Text style={[styles.sectionTitle, { color: c.text }]}>发布账号</Text>
          <Pressable
            onPress={() => setAccountPickerOpen(true)}
            style={({ pressed }) => [
              styles.field,
              { borderColor: c.border, backgroundColor: c.surfaceAlt, opacity: pressed ? 0.7 : 1 },
            ]}
          >
            <Text
              style={[styles.fieldText, { color: accountId ? c.text : c.textMuted }]}
              numberOfLines={1}
            >
              {accountLabel}
            </Text>
            <ChevronRight size={15} stroke={c.textMuted} />
          </Pressable>

          {capabilityLoading ? (
            <View style={styles.statusRow}>
              <ActivityIndicator size="small" color={c.primary} />
              <Text style={[styles.statusText, { color: c.textMuted }]}>正在检测账号发布能力...</Text>
            </View>
          ) : capabilityError ? (
            <View style={[styles.errorBox, { borderColor: c.error + '55', backgroundColor: c.error + '12' }]}>
              <Text style={[styles.errorText, { color: c.error }]}>{capabilityError}</Text>
              <Pressable
                onPress={() => setCapabilityRetry((value) => value + 1)}
                style={({ pressed }) => [styles.retryBtn, { borderColor: c.border, opacity: pressed ? 0.7 : 1 }]}
              >
                <RefreshCw size={12} stroke={c.textSecondary} />
                <Text style={[styles.retryText, { color: c.textSecondary }]}>重新检测</Text>
              </Pressable>
            </View>
          ) : capability ? (
            <View style={styles.statusRow}>
              <View
                style={[
                  styles.dot,
                  { backgroundColor: capability.is_fish_shop ? c.success : c.textMuted },
                ]}
              />
              <Text style={[styles.statusText, { color: c.textSecondary }]}>
                {capability.is_fish_shop ? '鱼小铺账号' : '普通卖家账号'}
                {capability.is_fish_shop ? ' · 支持多规格与视频' : ' · 单规格，不支持视频'}
              </Text>
            </View>
          ) : null}
        </Card>

        <Card style={styles.section}>
          <Text style={[styles.sectionTitle, { color: c.text }]}>基础信息</Text>
          <View style={styles.labelRow}>
            <Text style={[styles.label, { color: c.textSecondary }]}>商品标题（仅本系统展示）</Text>
            <Text style={[styles.counter, { color: c.textMuted }]}>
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
            <Text style={[styles.counter, { color: c.textMuted }]}>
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
              styles.field,
              { borderColor: c.border, backgroundColor: c.surfaceAlt, opacity: pressed ? 0.7 : 1 },
            ]}
          >
            <Text
              style={[styles.fieldText, { color: platform.name ? c.text : c.textMuted }]}
              numberOfLines={1}
            >
              {platformLabel}
            </Text>
            <ChevronRight size={15} stroke={c.textMuted} />
          </Pressable>
          {platform.attributes.length > 0 ? (
            <View style={styles.attrWrap}>
              {platform.attributes.slice(0, 8).map((attr, index) => {
                const text = [attr.property_name, attr.value_name ?? attr.text]
                  .filter(Boolean)
                  .join(': ');
                if (!text) return null;
                return (
                  <View key={`${text}-${index}`} style={[styles.attrChip, { backgroundColor: c.surfaceAlt }]}>
                    <Text style={[styles.attrText, { color: c.textSecondary }]} numberOfLines={1}>
                      {text}
                    </Text>
                  </View>
                );
              })}
            </View>
          ) : null}
        </Card>

        <Card style={styles.section}>
          <View style={styles.sectionHead}>
            <Text style={[styles.sectionTitle, { color: c.text }]}>宝贝图片</Text>
            <Text style={[styles.counter, { color: c.textMuted }]}>
              {images.length}/{MAX_IMAGES} · 首图为主图
            </Text>
          </View>
          <View style={styles.imageGrid}>
            {images.map((item, index) => (
              <View key={`${item.path}-${index}`} style={styles.imageTile}>
                <Image source={{ uri: resolveUrl(item.preview) }} style={styles.image} />
                {index === 0 ? (
                  <View style={[styles.coverTag, { backgroundColor: c.primary + 'CC' }]}>
                    <Text style={styles.coverTagText}>首图</Text>
                  </View>
                ) : null}
                <Pressable
                  hitSlop={6}
                  onPress={() => removeImage(index)}
                  style={styles.removeBtn}
                >
                  <X size={11} stroke="#FFF" />
                </Pressable>
              </View>
            ))}
            {images.length < MAX_IMAGES ? (
              <Pressable
                onPress={() => void pickImages()}
                disabled={uploading}
                style={({ pressed }) => [
                  styles.addTile,
                  { borderColor: c.border, opacity: pressed ? 0.6 : 1 },
                ]}
              >
                {uploading ? (
                  <ActivityIndicator size="small" color={c.primary} />
                ) : (
                  <>
                    <ImagePlus size={18} stroke={c.textMuted} />
                    <Text style={[styles.addText, { color: c.textMuted }]}>添加图片</Text>
                  </>
                )}
              </Pressable>
            ) : null}
          </View>
        </Card>

        <Card style={styles.section}>
          <Text style={[styles.sectionTitle, { color: c.text }]}>价格与库存</Text>
          {isFishShop && skuRows.length > 0 ? (
            <>
              <Text style={[styles.hint, { color: c.textMuted }]}>
                该商品包含多规格，价格与库存沿用素材设置
              </Text>
              {skuRows.slice(0, 10).map((row, index) => {
                const specs = (row.specs ?? {}) as Record<string, string>;
                const specsText = Object.values(specs).filter(Boolean).join(' / ');
                return (
                  <View key={index} style={[styles.skuRow, { borderColor: c.borderLight }]}>
                    <Text style={[styles.skuName, { color: c.text }]} numberOfLines={1}>
                      {specsText || `规格 ${index + 1}`}
                    </Text>
                    <Text style={[styles.skuMeta, { color: c.textSecondary }]}>
                      ¥{String(row.price ?? '')} · 库存 {String(row.stock ?? '')}
                    </Text>
                  </View>
                );
              })}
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

              {isFishShop ? (
                <>
                  <Text style={[styles.label, { color: c.textSecondary, marginTop: spacing.md }]}>
                    库存
                  </Text>
                  <Input
                    value={quantity}
                    onChangeText={setQuantity}
                    keyboardType="number-pad"
                    placeholder="1"
                  />
                </>
              ) : null}
            </>
          )}
        </Card>

        <Card style={styles.section}>
          <Text style={[styles.sectionTitle, { color: c.text }]}>发货设置</Text>
          <View style={styles.chipRow}>
            {SHIPPING_OPTIONS.filter((option) => isFishShop || option.value !== 'template').map(
              (option) => {
                const selected = shippingMethod === option.value;
                return (
                  <Pressable
                    key={option.value}
                    onPress={() => setShippingMethod(option.value)}
                    style={[
                      styles.chip,
                      {
                        backgroundColor: selected ? c.primary : c.background,
                        borderColor: selected ? c.primary : c.border,
                      },
                    ]}
                  >
                    <Text style={[styles.chipText, { color: selected ? '#FFF' : c.text }]}>
                      {option.label}
                    </Text>
                  </Pressable>
                );
              },
            )}
          </View>

          <View style={[styles.optionRow, { borderColor: c.borderLight }]}>
            <Text style={[styles.optionLabel, { color: c.text }]}>支持自提</Text>
            <Toggle
              value={supportPickup}
              onValueChange={setSupportPickup}
              trackColor={{ false: c.border, true: c.primary }}
            />
          </View>

          {shippingMethod !== 'free' && shippingMethod !== 'none' ? (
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
          ) : null}

          <Text style={[styles.label, { color: c.textSecondary, marginTop: spacing.md }]}>
            宝贝所在地
          </Text>
          <Pressable
            onPress={() => {
              setAddressOpen(true);
              setAddressSearched(false);
              setAddressTips([]);
              setAddressError('');
            }}
            style={({ pressed }) => [
              styles.field,
              { borderColor: c.border, backgroundColor: c.surfaceAlt, opacity: pressed ? 0.7 : 1 },
            ]}
          >
            <MapPin size={15} stroke={c.textMuted} />
            <Text
              style={[styles.fieldText, { color: address ? c.text : c.textMuted }]}
              numberOfLines={1}
            >
              {address || '搜索并选择宝贝所在地'}
            </Text>
            <ChevronRight size={15} stroke={c.textMuted} />
          </Pressable>
        </Card>

        {result ? (
          <Card
            style={[
              styles.section,
              styles.resultCard,
              { borderLeftColor: result.success ? c.success : c.error },
            ]}
          >
            <View style={styles.resultHead}>
              {result.success ? (
                <CheckCircle2 size={18} stroke={c.success} />
              ) : (
                <XCircle size={18} stroke={c.error} />
              )}
              <Text style={[styles.resultTitle, { color: result.success ? c.success : c.error }]}>
                {result.message}
              </Text>
            </View>
            {result.item_url ? (
              <Pressable onPress={() => void Linking.openURL(result.item_url as string)}>
                <Text style={[styles.resultLink, { color: c.primary }]}>查看商品 ›</Text>
              </Pressable>
            ) : null}
            {result.sync_status === 'success' || result.sync_status === 'failed' ? (
              <Text style={[styles.hint, { color: c.textMuted }]}>
                {result.sync_status === 'success'
                  ? `已自动获取 ${result.sync_total_count ?? 0} 个商品，入库 ${result.sync_saved_count ?? 0} 个商品`
                  : result.sync_message}
              </Text>
            ) : null}
          </Card>
        ) : null}
      </ScrollView>

      <View style={[styles.footer, { backgroundColor: c.background, borderTopColor: c.borderLight }]}>
        <Button
          label={capabilityLoading ? '检测账号能力...' : '立即发布'}
          onPress={() => void handlePublish()}
          loading={submitting}
          disabled={uploading || capabilityLoading || !capabilityReady}
        />
      </View>

      {/* 发布账号 */}
      <FormModal visible={accountPickerOpen} onClose={() => setAccountPickerOpen(false)} title="选择发布账号">
        <ScrollView style={styles.pickerList}>
          {accounts.length === 0 ? (
            <Text style={[styles.emptyText, { color: c.textMuted }]}>
              当前没有可用的闲鱼账号，请先到「账号管理」添加账号
            </Text>
          ) : (
            accounts.map((account) => {
              const selected = account.id === accountId;
              return (
                <Pressable
                  key={account.id}
                  onPress={() => {
                    setAccountId(account.id);
                    setAccountPickerOpen(false);
                  }}
                  style={({ pressed }) => [
                    styles.pickerRow,
                    { borderColor: c.borderLight, opacity: pressed ? 0.6 : 1 },
                  ]}
                >
                  <View style={styles.pickerBody}>
                    <Text style={[styles.pickerTitle, { color: c.text }]} numberOfLines={1}>
                      {account.remark || account.id}
                    </Text>
                    <Text style={[styles.pickerMeta, { color: c.textMuted }]} numberOfLines={1}>
                      {account.id}
                      {account.enabled ? '' : ' · 未启动'}
                    </Text>
                  </View>
                  {selected ? <CheckCircle2 size={16} stroke={c.primary} /> : null}
                </Pressable>
              );
            })
          )}
        </ScrollView>
      </FormModal>

      {/* 素材库 */}
      <FormModal visible={materialOpen} onClose={() => setMaterialOpen(false)} title="从素材库导入">
        <View style={styles.searchRow}>
          <Input
            value={materialKeyword}
            onChangeText={setMaterialKeyword}
            placeholder="搜索素材标题"
            returnKeyType="search"
            style={styles.searchInput}
            onSubmitEditing={() => void loadMaterials(materialKeyword)}
          />
          <Pressable
            onPress={() => void loadMaterials(materialKeyword)}
            style={({ pressed }) => [
              styles.searchBtn,
              { backgroundColor: c.primary, opacity: pressed ? 0.8 : 1 },
            ]}
          >
            <Search size={16} stroke="#FFF" />
          </Pressable>
        </View>
        <ScrollView style={styles.pickerList} keyboardShouldPersistTaps="handled">
          {materialsLoading ? (
            <ActivityIndicator color={c.primary} style={styles.pickerLoading} />
          ) : materials.length === 0 ? (
            <Text style={[styles.emptyText, { color: c.textMuted }]}>
              素材库为空，请先在「素材库」中新建素材
            </Text>
          ) : (
            materials.map((material) => {
              const cover = material.images?.[0];
              return (
                <Pressable
                  key={material.id}
                  onPress={() => applyMaterial(material)}
                  style={({ pressed }) => [
                    styles.materialRow,
                    { borderColor: c.borderLight, opacity: pressed ? 0.6 : 1 },
                  ]}
                >
                  {cover ? (
                    <Image source={{ uri: resolveUrl(cover) }} style={styles.materialCover} />
                  ) : (
                    <View style={[styles.materialCover, { backgroundColor: c.surfaceAlt }]} />
                  )}
                  <View style={styles.pickerBody}>
                    <Text style={[styles.pickerTitle, { color: c.text }]} numberOfLines={2}>
                      {material.title}
                    </Text>
                    <Text style={[styles.pickerMeta, { color: c.primary }]}>
                      {formatMaterialPrice(material)}
                    </Text>
                  </View>
                </Pressable>
              );
            })
          )}
        </ScrollView>
      </FormModal>

      {/* 所在地 */}
      <FormModal visible={addressOpen} onClose={() => setAddressOpen(false)} title="宝贝所在地">
        <Text style={[styles.hint, { color: c.textMuted, marginTop: 0 }]}>
          选择精准地址，帮助推荐更多同城买家
        </Text>
        <View style={styles.searchRow}>
          <Input
            value={addressKeyword}
            onChangeText={setAddressKeyword}
            placeholder="搜索地址，如：北京银泰中心"
            returnKeyType="search"
            style={styles.searchInput}
            onSubmitEditing={() => {
              const keyword = addressKeyword.trim();
              if (keyword) void searchAddress(keyword);
            }}
          />
          <Pressable
            onPress={() => {
              const keyword = addressKeyword.trim();
              if (keyword) void searchAddress(keyword);
            }}
            style={({ pressed }) => [
              styles.searchBtn,
              { backgroundColor: c.primary, opacity: pressed ? 0.8 : 1 },
            ]}
          >
            <Search size={16} stroke="#FFF" />
          </Pressable>
        </View>
        <ScrollView style={styles.addressResults} keyboardShouldPersistTaps="handled">
          {addressSearching ? (
            <ActivityIndicator color={c.primary} style={styles.pickerLoading} />
          ) : addressError ? (
            <Text style={[styles.emptyText, { color: c.error }]}>{addressError}</Text>
          ) : addressSearched && addressTips.length === 0 ? (
            <Text style={[styles.emptyText, { color: c.textMuted }]}>高德地图未返回匹配的所在地</Text>
          ) : !addressSearched ? (
            <Text style={[styles.emptyText, { color: c.textMuted }]}>请输入关键词搜索宝贝所在地</Text>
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
                  <View style={styles.pickerBody}>
                    <Text style={[styles.pickerTitle, { color: c.text }]} numberOfLines={1}>
                      {tip.name}
                    </Text>
                    {meta ? (
                      <Text style={[styles.pickerMeta, { color: c.textMuted }]} numberOfLines={1}>
                        {meta}
                      </Text>
                    ) : null}
                  </View>
                </Pressable>
              );
            })
          )}
        </ScrollView>
      </FormModal>

      <CategoryEditorModal
        visible={categoryOpen}
        onClose={() => setCategoryOpen(false)}
        title={title}
        description={description}
        currentName={platform.name}
        onApply={(selection: CategorySelection) => {
          const candidate = selection.candidate;
          setPlatform({
            id: candidate.cat_id ?? '',
            name: candidate.cat_name ?? selection.name,
            channelId: candidate.channel_cat_id ?? '',
            channelName: candidate.channel_cat_name ?? '',
            leafId: candidate.leaf_id ?? '',
            tbId: candidate.tb_cat_id ?? '',
            path: (candidate.path ?? []).map((item) => ({
              id: String(item.id ?? item.cat_id ?? ''),
              name: String(item.name ?? item.cat_name ?? ''),
            })),
            attributes: selection.attributes as unknown as Record<string, unknown>[],
            source: 'recommendation',
          });
        }}
      />
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1 },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    paddingHorizontal: spacing.lg,
    // Web 端安全区为 0，标题和「素材库」按钮会贴住顶部，这里补一点上边距
    paddingTop: spacing.lg,
    paddingBottom: spacing.sm,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  backBtn: { padding: 4 },
  headerTitle: { ...typography.heading, flex: 1 },
  importBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: spacing.sm,
    paddingVertical: 6,
    borderRadius: 999,
  },
  importText: { fontSize: 12, fontWeight: '600' },
  scroll: { flex: 1 },
  list: { padding: spacing.lg, gap: spacing.md, paddingBottom: spacing.xl },
  section: { gap: spacing.xs },
  sectionHead: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  sectionTitle: { ...typography.heading, fontSize: 15, marginBottom: spacing.xs },
  labelRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  label: { ...typography.caption },
  counter: { ...typography.small },
  hint: { ...typography.small, marginTop: spacing.xs },
  descriptionInput: { minHeight: 100, textAlignVertical: 'top' },
  field: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
    minHeight: 44,
    paddingHorizontal: spacing.md,
    borderRadius: 10,
    borderWidth: 1,
  },
  fieldText: { flex: 1, fontSize: 13 },
  statusRow: { flexDirection: 'row', alignItems: 'center', gap: 6, marginTop: spacing.xs },
  statusText: { ...typography.small, flex: 1 },
  dot: { width: 7, height: 7, borderRadius: 4 },
  errorBox: { borderWidth: 1, borderRadius: 10, padding: spacing.sm, gap: spacing.xs },
  errorText: { ...typography.small },
  retryBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    alignSelf: 'flex-start',
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: spacing.sm,
    paddingVertical: 4,
  },
  retryText: { fontSize: 11, fontWeight: '600' },
  attrWrap: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.xs, marginTop: spacing.xs },
  attrChip: { paddingHorizontal: spacing.sm, paddingVertical: 4, borderRadius: 8 },
  attrText: { fontSize: 11 },
  imageGrid: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.sm, paddingVertical: spacing.xs },
  imageTile: { width: '31%', aspectRatio: 1, borderRadius: 12, overflow: 'hidden' },
  image: { width: '100%', height: '100%' },
  coverTag: { position: 'absolute', left: 0, right: 0, bottom: 0, paddingVertical: 2, alignItems: 'center' },
  coverTagText: { color: '#FFF', fontSize: 9, fontWeight: '600' },
  removeBtn: {
    position: 'absolute',
    top: 4,
    right: 4,
    width: 18,
    height: 18,
    borderRadius: 9,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: 'rgba(0,0,0,0.55)',
  },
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
  skuRow: {
    borderTopWidth: StyleSheet.hairlineWidth,
    paddingTop: spacing.sm,
    marginTop: spacing.xs,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing.sm,
  },
  skuName: { fontSize: 13, fontWeight: '600', flex: 1 },
  skuMeta: { ...typography.small },
  chipRow: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 6, paddingVertical: spacing.xs },
  chip: { paddingHorizontal: 10, paddingVertical: 5, borderRadius: 999, borderWidth: 1 },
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
  resultCard: { borderLeftWidth: 3, gap: spacing.xs },
  resultHead: { flexDirection: 'row', alignItems: 'flex-start', gap: spacing.xs },
  resultTitle: { ...typography.caption, flex: 1, fontWeight: '600' },
  resultLink: { ...typography.small, fontWeight: '600' },
  footer: { padding: spacing.lg, borderTopWidth: StyleSheet.hairlineWidth },
  pickerList: { maxHeight: 360, marginTop: spacing.sm },
  pickerLoading: { marginVertical: spacing.xl },
  emptyText: { ...typography.small, textAlign: 'center', paddingVertical: spacing.xl },
  pickerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    paddingVertical: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  pickerBody: { flex: 1, minWidth: 0, gap: 2 },
  pickerTitle: { fontSize: 13, fontWeight: '500' },
  pickerMeta: { fontSize: 11 },
  searchRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm, marginTop: spacing.sm },
  searchInput: { flex: 1 },
  searchBtn: {
    width: 44,
    height: 44,
    borderRadius: 12,
    alignItems: 'center',
    justifyContent: 'center',
  },
  materialRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    paddingVertical: spacing.sm,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  materialCover: { width: 52, height: 52, borderRadius: 10 },
  addressResults: { maxHeight: 300, marginTop: spacing.sm },
  addressItem: {
    flexDirection: 'row',
    gap: spacing.xs,
    paddingVertical: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  addressItemIcon: { marginTop: 2 },
});
