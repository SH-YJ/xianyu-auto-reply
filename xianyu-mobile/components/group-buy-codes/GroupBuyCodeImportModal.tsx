import { useEffect, useMemo, useState } from 'react';
import { View, Text, StyleSheet, ActivityIndicator, Pressable, ScrollView, Alert } from 'react-native';
import { useColorScheme } from 'react-native';
import { Button, FormModal, Input } from '@/components/ui';
import { colors, spacing, typography, radius } from '@/lib/theme';
import { useAccountsStore } from '@/stores/accounts';
import { getXianyuItems, type XianyuItem } from '@/api/wrappers/items';
import { batchImportGroupBuyCodes, getAvailableGroupBuyCodes } from '@/api/wrappers/group-buy-codes';
import { GROUP_BUY_PLATFORM_OPTIONS } from '@/lib/groupBuyPlatform';

/** 快速导入预填（从「按商品汇总」的规格行进入）：账号 + 商品 + 规格锁定，只粘贴券码 */
export interface GroupBuyCodeImportPreset {
  accountId: string;
  itemId: string;
  itemTitle?: string;
  specName?: string;
  specValue?: string;
  /** 快速导入预填的平台简写（如 mt） */
  platform?: string;
}

interface Props {
  visible: boolean;
  onClose: () => void;
  onImported: () => void;
  /** 快速导入：锁定账号 + 商品 + 规格 */
  preset?: GroupBuyCodeImportPreset;
}

const SPEC_NONE_LABEL = '不区分规格';

/** 规格选项 value 编码为 `规格名:规格值`，空串表示不区分规格 */
function parseSelectedSpec(value: string): { name: string; value: string } | undefined {
  if (!value) return undefined;
  const idx = value.indexOf(':');
  if (idx <= 0 || idx === value.length - 1) return undefined;
  return { name: value.slice(0, idx), value: value.slice(idx + 1) };
}

/** `名：值，名：值` → 取第一组 `名:值` 作为规格选项 value（与卡券表单的解析口径一致） */
function skuToSpecValue(skuLabel: string): string {
  const first = skuLabel.split('，')[0] || '';
  const idx = first.indexOf('：') !== -1 ? first.indexOf('：') : first.indexOf(':');
  if (idx <= 0 || idx === first.length - 1) return '';
  return `${first.slice(0, idx)}:${first.slice(idx + 1)}`;
}

export function GroupBuyCodeImportModal({ visible, onClose, onImported, preset }: Props) {
  const scheme = useColorScheme();
  const c = colors[scheme === 'dark' ? 'dark' : 'light'];
  const accounts = useAccountsStore((s) => s.options);
  const loadAccounts = useAccountsStore((s) => s.load);

  const [accountId, setAccountId] = useState('');
  const [items, setItems] = useState<XianyuItem[]>([]);
  const [itemsLoading, setItemsLoading] = useState(false);
  const [itemKeyword, setItemKeyword] = useState('');
  const [selectedItem, setSelectedItem] = useState<{ item_id: string; title: string; skus: XianyuItem['sku_list'] } | null>(null);
  const [specValue, setSpecValue] = useState('');
  const [availableCount, setAvailableCount] = useState<number | null>(null);
  const [codes, setCodes] = useState('');
  const [remark, setRemark] = useState('');
  const [platform, setPlatform] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const isQuick = !!preset;

  // 每次打开时重置表单；快速导入带入锁定的账号/商品/规格
  useEffect(() => {
    if (!visible) return;
    setError(null);
    setCodes('');
    setRemark('');
    setPlatform(preset?.platform || '');
    setSubmitting(false);
    setAvailableCount(null);
    if (preset) {
      setAccountId(preset.accountId);
      setSelectedItem({ item_id: preset.itemId, title: preset.itemTitle || '', skus: [] });
      setSpecValue(preset.specName && preset.specValue ? `${preset.specName}:${preset.specValue}` : '');
      setItems([]);
      setItemKeyword('');
      void loadAccounts();
      return;
    }
    setAccountId('');
    setSelectedItem(null);
    setSpecValue('');
    setItems([]);
    setItemKeyword('');
    void loadAccounts();
  }, [visible, preset, loadAccounts]);

  // 选择账号后加载该账号的在售商品
  useEffect(() => {
    if (!visible || isQuick || !accountId) {
      setItems([]);
      return;
    }
    let cancelled = false;
    setItemsLoading(true);
    getXianyuItems(1, 100, accountId, 'on_sale')
      .then((page) => { if (!cancelled) setItems(page.items); })
      .catch(() => { if (!cancelled) setItems([]); })
      .finally(() => { if (!cancelled) setItemsLoading(false); });
    return () => { cancelled = true; };
  }, [visible, isQuick, accountId]);

  // 在售商品按关键词前端过滤（标题 / 商品ID）
  const filteredItems = useMemo(() => {
    const kw = itemKeyword.trim().toLowerCase();
    if (!kw) return items;
    return items.filter((i) => i.title.toLowerCase().includes(kw) || i.item_id.toLowerCase().includes(kw));
  }, [items, itemKeyword]);

  const specOptions = useMemo(() => {
    if (!selectedItem || selectedItem.skus.length <= 1) return [];
    const seen = new Set<string>();
    return selectedItem.skus
      .map((sku) => skuToSpecValue(sku.label))
      .filter((value) => {
        if (!value || seen.has(value)) return false;
        seen.add(value);
        return true;
      });
  }, [selectedItem]);

  function handleSelectAccount(id: string) {
    setAccountId(id);
    setSelectedItem(null);
    setSpecValue('');
    setItemKeyword('');
    setAvailableCount(null);
  }

  function handleSelectItem(item: XianyuItem) {
    setSelectedItem({ item_id: item.item_id, title: item.title, skus: item.sku_list });
    setSpecValue('');
    setAvailableCount(null);
    getAvailableGroupBuyCodes(accountId, item.item_id)
      .then((list) => setAvailableCount(list.length))
      .catch(() => setAvailableCount(null));
  }

  async function handleSubmit() {
    if (submitting) return;
    if (!accountId) { setError('请选择账号'); return; }
    if (!selectedItem) { setError('请选择要绑定的商品'); return; }
    if (!platform) { setError('请选择券码平台'); return; }
    if (!codes.trim()) { setError('请粘贴券码内容'); return; }
    const spec = parseSelectedSpec(specValue);
    try {
      setSubmitting(true);
      setError(null);
      const result = await batchImportGroupBuyCodes({
        account_id: accountId,
        item_id: selectedItem.item_id,
        item_title: selectedItem.title,
        remark: remark.trim() || undefined,
        platform: platform.trim(),
        spec_name: spec?.name,
        spec_value: spec?.value,
        codes,
      });
      onClose();
      Alert.alert('导入完成', `新增 ${result.added}，重复 ${result.duplicated}，无效 ${result.invalid}`);
      onImported();
    } catch (e) {
      setError((e as Error).message || '导入失败');
    } finally {
      setSubmitting(false);
    }
  }

  const accountLabel = (id: string) => {
    const account = accounts.find((a) => a.id === id);
    return account?.remark ? `${id} (${account.remark})` : id;
  };

  return (
    <FormModal visible={visible} onClose={onClose} title={isQuick ? '快速导入券码' : '导入团购券码'} contentStyle={styles.sheet}>
      {/* 表单区可滚动、底部按钮固定：常规导入的字段多，小屏上不会把按钮挤出屏幕 */}
      <ScrollView style={styles.sheetScroll} keyboardShouldPersistTaps="handled" contentContainerStyle={styles.sheetBody}>
      {error ? <Text style={[styles.errorText, { color: c.error }]}>{error}</Text> : null}

      {isQuick && selectedItem ? (
        // 快速导入：账号 + 商品 + 规格锁定为汇总里点的那一行，只展示不可改
        <View style={[styles.lockedBox, { backgroundColor: c.surfaceAlt }]}>
          <Text style={[styles.lockedAccount, { color: c.textSecondary }]}>{accountLabel(accountId)}</Text>
          <Text style={[styles.lockedTitle, { color: c.text }]} numberOfLines={2}>{selectedItem.title || '未命名商品'}</Text>
          <Text style={[styles.lockedId, { color: c.textMuted }]}>{selectedItem.item_id}</Text>
          <View style={styles.lockedSpecRow}>
            <Text style={[styles.label, { color: c.textSecondary }]}>规格</Text>
            <Text style={[styles.specChip, { backgroundColor: c.surface, color: specValue ? c.primary : c.textSecondary }]}>
              {specValue || SPEC_NONE_LABEL}
            </Text>
          </View>
        </View>
      ) : (
        <>
          <Text style={[styles.label, { color: c.textSecondary }]}>闲鱼账号</Text>
          {accounts.length === 0 ? (
            <Text style={[styles.hint, { color: c.textMuted }]}>暂无可用账号</Text>
          ) : (
            <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.chips}>
              {accounts.map((a) => {
                const on = accountId === a.id;
                return (
                  <Pressable key={a.id} onPress={() => handleSelectAccount(a.id)}
                    style={[styles.chip, { backgroundColor: on ? c.primary : c.surfaceAlt, borderColor: on ? c.primary : c.border }]}>
                    <Text style={[styles.chipText, { color: on ? '#FFFFFF' : c.text }]} numberOfLines={1}>{a.remark || a.id}</Text>
                  </Pressable>
                );
              })}
            </ScrollView>
          )}

          <Text style={[styles.label, { color: c.textSecondary }]}>绑定商品</Text>
          {accountId ? (
            <>
              <Input value={itemKeyword} onChangeText={setItemKeyword} placeholder="输入商品ID或标题过滤" autoCapitalize="none" autoCorrect={false} style={styles.input} />
              {selectedItem ? (
                <View style={[styles.lockedBox, { backgroundColor: c.surfaceAlt }]}>
                  <View style={styles.selectedRow}>
                    <View style={styles.selectedText}>
                      <Text style={[styles.lockedTitle, { color: c.text }]} numberOfLines={2}>{selectedItem.title || '未命名商品'}</Text>
                      <Text style={[styles.lockedId, { color: c.textMuted }]}>{selectedItem.item_id}</Text>
                    </View>
                    <Pressable hitSlop={8} onPress={() => { setSelectedItem(null); setSpecValue(''); setAvailableCount(null); }}>
                      <Text style={[styles.cancelText, { color: c.primary }]}>重选</Text>
                    </Pressable>
                  </View>
                  {availableCount !== null ? (
                    <Text style={[styles.hint, { color: c.textMuted }]}>当前待使用券码 {availableCount} 个</Text>
                  ) : null}
                </View>
              ) : itemsLoading ? (
                <ActivityIndicator color={c.primary} style={styles.loader} />
              ) : filteredItems.length > 0 ? (
                <ScrollView style={[styles.itemList, { borderColor: c.border }]} nestedScrollEnabled>
                  {filteredItems.map((item) => (
                    <Pressable key={item.item_id} onPress={() => handleSelectItem(item)} style={({ pressed }) => [styles.itemRow, { borderColor: c.border }, pressed && { opacity: 0.7 }]}>
                      <Text style={[styles.itemTitle, { color: c.text }]} numberOfLines={1}>{item.title || '未命名商品'}</Text>
                      <Text style={[styles.lockedId, { color: c.textMuted }]}>{item.item_id}</Text>
                    </Pressable>
                  ))}
                </ScrollView>
              ) : (
                <Text style={[styles.hint, { color: c.textMuted }]}>
                  {itemKeyword.trim() ? '未找到匹配的商品，请更换关键词' : '该账号暂无在售商品'}
                </Text>
              )}
            </>
          ) : (
            <Text style={[styles.hint, { color: c.textMuted }]}>选择账号后自动加载该账号的在售商品</Text>
          )}

          {selectedItem && specOptions.length > 0 ? (
            <>
              <Text style={[styles.label, { color: c.textSecondary }]}>券码规格</Text>
              <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.chips}>
                {[{ value: '', label: SPEC_NONE_LABEL }, ...specOptions.map((value) => ({ value, label: value }))].map((opt) => {
                  const on = specValue === opt.value;
                  return (
                    <Pressable key={opt.value || 'none'} onPress={() => setSpecValue(opt.value)}
                      style={[styles.chip, { backgroundColor: on ? c.primary : c.surfaceAlt, borderColor: on ? c.primary : c.border }]}>
                      <Text style={[styles.chipText, { color: on ? '#FFFFFF' : c.text }]}>{opt.label}</Text>
                    </Pressable>
                  );
                })}
              </ScrollView>
              <Text style={[styles.hint, { color: c.textMuted }]}>多规格商品按规格分批导入：发货时只领取对应规格的券码</Text>
            </>
          ) : null}
        </>
      )}

      <Text style={[styles.label, { color: c.textSecondary }]}>券码平台（必选）</Text>
      <View style={styles.chips}>
        {GROUP_BUY_PLATFORM_OPTIONS.map((opt) => {
          const on = platform === opt.value;
          return (
            <Pressable key={opt.value} onPress={() => setPlatform(opt.value)}
              style={[styles.chip, { backgroundColor: on ? c.primary : c.surfaceAlt, borderColor: on ? c.primary : c.border }]}>
              <Text style={[styles.chipText, { color: on ? '#FFFFFF' : c.text }]}>{opt.label}</Text>
            </Pressable>
          );
        })}
      </View>
      <Text style={[styles.hint, { color: c.textMuted }]}>设置后生成的券码图片会把平台 Logo 嵌在二维码中心</Text>

      <Text style={[styles.label, { color: c.textSecondary }]}>
        {platform === 'dy' ? '券码 + 二维码内容（每行一组）' : '券码内容（一行一个）'}
      </Text>
      <Input
        value={codes}
        onChangeText={setCodes}
        placeholder={platform === 'dy'
          ? '券码 空格或Tab 二维码内容，如：\n882736451029 https://v.douyin.com/xxxx/'
          : 'GB-XXXX-XXXX-0001\nGB-XXXX-XXXX-0002\nGB-XXXX-XXXX-0003'}
        multiline
        autoCapitalize="none"
        autoCorrect={false}
        style={styles.codesInput}
      />
      <Text style={[styles.hint, { color: c.textMuted }]}>
        {platform === 'dy'
          ? '抖音券码与二维码内容不一致时：前为券码，后为二维码内容（Tab/空格/逗号分隔）；重复券码自动跳过'
          : '一行一个券码，也支持「券码 空格 二维码内容」；重复券码自动跳过，单次最多 1000 个'}
      </Text>

      <Text style={[styles.label, { color: c.textSecondary }]}>备注（可选）</Text>
      <Input value={remark} onChangeText={setRemark} placeholder="如：11月团购批次" style={styles.input} />
      </ScrollView>

      <View style={styles.actions}>
        <Button label="取消" variant="secondary" onPress={onClose} disabled={submitting} style={styles.actionBtn} />
        <Button label="确认导入" onPress={handleSubmit} loading={submitting} style={styles.actionBtn} />
      </View>
    </FormModal>
  );
}

const styles = StyleSheet.create({
  sheet: { maxHeight: '92%' },
  // 滚动区必须限定高度：FormModal 的 maxHeight 只裁切不约束子元素，不限高时底部按钮会被挤出屏幕
  sheetScroll: { maxHeight: 460 },
  sheetBody: { gap: spacing.md },
  label: { ...typography.caption, fontWeight: '600', marginBottom: -spacing.xs },
  hint: { ...typography.small },
  errorText: { ...typography.caption },
  input: { marginTop: 0 },
  chips: { gap: spacing.sm, paddingVertical: spacing.xs },
  chip: { paddingHorizontal: spacing.md, paddingVertical: spacing.sm, borderRadius: radius.full, borderWidth: 1, maxWidth: 180 },
  chipText: { ...typography.caption },
  lockedBox: { borderRadius: radius.md, padding: spacing.md, gap: spacing.xs },
  lockedAccount: { ...typography.small },
  lockedTitle: { ...typography.caption, fontWeight: '600' },
  lockedId: { ...typography.small },
  lockedSpecRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm, marginTop: spacing.xs },
  specChip: { ...typography.small, paddingHorizontal: spacing.sm, paddingVertical: 2, borderRadius: radius.sm },
  selectedRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm },
  selectedText: { flex: 1 },
  cancelText: { ...typography.caption, fontWeight: '600' },
  loader: { paddingVertical: spacing.md },
  itemList: { maxHeight: 220, borderRadius: radius.md, borderWidth: StyleSheet.hairlineWidth },
  itemRow: { paddingHorizontal: spacing.md, paddingVertical: spacing.sm, borderTopWidth: StyleSheet.hairlineWidth },
  itemTitle: { ...typography.caption },
  codesInput: { minHeight: 120, paddingTop: spacing.md, textAlignVertical: 'top' as const },
  actions: { flexDirection: 'row', gap: spacing.sm },
  actionBtn: { flex: 1 },
});
