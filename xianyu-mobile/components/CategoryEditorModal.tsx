import { useEffect, useRef, useState } from 'react';
import {
  View,
  Text,
  StyleSheet,
  Pressable,
  ScrollView,
  ActivityIndicator,
  useColorScheme,
} from 'react-native';
import { Check, RefreshCw } from 'lucide-react-native';
import { Button, FormModal } from '@/components/ui';
import { colors, spacing, typography } from '@/lib/theme';
import {
  recommendPlatformCategory,
  candidateLabel,
  attributeFromOption,
  type PlatformAttribute,
  type PlatformCategoryCandidate,
  type PlatformCategoryProperty,
  type PlatformCategoryPropertyOption,
} from '@/api/wrappers/categories';

export interface CategorySelection {
  name: string;
  candidate: PlatformCategoryCandidate;
  attributes: PlatformAttribute[];
}

interface CategoryEditorModalProps {
  visible: boolean;
  onClose: () => void;
  /** 用于推荐类目的标题/描述 */
  title: string;
  description: string;
  /** 当前已选类目名 */
  currentName: string;
  onApply: (selection: CategorySelection) => void;
}

/**
 * 类目编辑弹层：按标题/描述推荐类目，选中后可调整平台属性。
 * 接口与 Web 端 PlatformCategoryRecommender 相同。
 */
export function CategoryEditorModal({
  visible,
  onClose,
  title,
  description,
  currentName,
  onApply,
}: CategoryEditorModalProps) {
  const scheme = useColorScheme();
  const c = colors[scheme === 'dark' ? 'dark' : 'light'];

  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [candidates, setCandidates] = useState<PlatformCategoryCandidate[]>([]);
  const [properties, setProperties] = useState<PlatformCategoryProperty[]>([]);
  const [selected, setSelected] = useState<PlatformCategoryCandidate | null>(null);
  const [picked, setPicked] = useState<Record<string, PlatformCategoryPropertyOption[]>>({});
  const [retryNonce, setRetryNonce] = useState(0);
  const requestVersion = useRef(0);

  const recommendTitle = (title || description).trim().slice(0, 200);
  const recommendDescription = (description || title).trim();

  useEffect(() => {
    if (!visible) return;
    const version = ++requestVersion.current;
    setLoading(true);
    setError('');
    setCandidates([]);
    setProperties([]);
    setSelected(null);
    setPicked({});

    recommendPlatformCategory({
      title: recommendTitle,
      description: recommendDescription,
    })
      .then((result) => {
        if (version !== requestVersion.current) return;
        setCandidates(result.candidates);
        setProperties(result.properties);
        if (result.candidates[0]) {
          setSelected(result.candidates[0]);
          applyDefaults(result.properties);
        } else {
          setError('接口未返回可用的商品类目，请修改标题后重试');
        }
      })
      .catch((e: Error) => {
        if (version !== requestVersion.current) return;
        setError(e.message || '类目推荐失败，请稍后重试');
      })
      .finally(() => {
        if (version === requestVersion.current) setLoading(false);
      });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visible, retryNonce]);

  /** 采用接口标记的默认属性 */
  function applyDefaults(props: PlatformCategoryProperty[]) {
    const next: Record<string, PlatformCategoryPropertyOption[]> = {};
    props.forEach((property) => {
      const defaults = property.options.filter((option) => option.is_selected && option.value_name?.trim());
      if (defaults.length) {
        next[property.property_id] = property.is_multiple ? defaults : defaults.slice(0, 1);
      }
    });
    setPicked(next);
  }

  /** 选中候选类目后重新拉取该类目的平台属性 */
  async function selectCandidate(candidate: PlatformCategoryCandidate) {
    const version = ++requestVersion.current;
    setSelected(candidate);
    setProperties([]);
    setPicked({});
    setError('');
    setLoading(true);
    try {
      const result = await recommendPlatformCategory({
        title: recommendTitle,
        description: recommendDescription,
        cat_id: candidate.cat_id,
        cat_name: candidate.cat_name,
        channel_cat_id: candidate.channel_cat_id,
      });
      if (version !== requestVersion.current) return;
      setProperties(result.properties);
      applyDefaults(result.properties);
    } catch (e) {
      if (version !== requestVersion.current) return;
      setError((e as Error).message || '获取类目属性失败，请重试');
    } finally {
      if (version === requestVersion.current) setLoading(false);
    }
  }

  function toggleOption(property: PlatformCategoryProperty, option: PlatformCategoryPropertyOption) {
    setPicked((prev) => {
      const current = prev[property.property_id] ?? [];
      const exists = current.some(
        (item) => item.value_id === option.value_id && item.value_name === option.value_name,
      );
      if (property.is_multiple) {
        return {
          ...prev,
          [property.property_id]: exists
            ? current.filter(
                (item) => !(item.value_id === option.value_id && item.value_name === option.value_name),
              )
            : [...current, option],
        };
      }
      return { ...prev, [property.property_id]: exists ? [] : [option] };
    });
  }

  function handleApply() {
    if (!selected) return;
    const attributes = properties
      .flatMap((property) =>
        (picked[property.property_id] ?? []).map((option) => attributeFromOption(property, option)),
      )
      .filter((attribute): attribute is PlatformAttribute => Boolean(attribute));
    onApply({
      name: candidateLabel(selected),
      candidate: selected,
      attributes,
    });
    onClose();
  }

  return (
    <FormModal visible={visible} onClose={onClose} title="编辑商品类目">
      <View style={styles.headRow}>
        <Text style={[styles.headHint, { color: c.textMuted }]} numberOfLines={1}>
          当前：{currentName || '未设置'} · 按标题描述推荐
        </Text>
        <Pressable
          onPress={() => setRetryNonce((n) => n + 1)}
          style={({ pressed }) => [styles.retryBtn, { borderColor: c.border, opacity: pressed ? 0.6 : 1 }]}
        >
          <RefreshCw size={12} stroke={c.textSecondary} />
          <Text style={[styles.retryText, { color: c.textSecondary }]}>重新推荐</Text>
        </Pressable>
      </View>

      {error ? <Text style={[styles.errorText, { color: c.error }]}>{error}</Text> : null}

      {loading && candidates.length === 0 ? (
        <ActivityIndicator color={c.primary} style={styles.loading} />
      ) : (
        <ScrollView style={styles.body} keyboardShouldPersistTaps="handled">
          {candidates.map((candidate, index) => {
            const isSelected =
              selected?.cat_id === candidate.cat_id &&
              selected?.channel_cat_id === candidate.channel_cat_id &&
              selected?.cat_name === candidate.cat_name;
            const meta = (candidate.path ?? [])
              .map((item) => String(item.name ?? item.cat_name ?? ''))
              .filter(Boolean)
              .join(' > ');
            return (
              <Pressable
                key={`${candidate.cat_id ?? candidate.channel_cat_id ?? 'cat'}-${index}`}
                onPress={() => selectCandidate(candidate)}
                style={({ pressed }) => [
                  styles.candidate,
                  {
                    borderColor: isSelected ? c.primary : c.borderLight,
                    backgroundColor: isSelected ? c.primary + '10' : 'transparent',
                    opacity: pressed ? 0.7 : 1,
                  },
                ]}
              >
                <View style={styles.candidateBody}>
                  <Text style={[styles.candidateName, { color: c.text }]} numberOfLines={1}>
                    {candidateLabel(candidate)}
                  </Text>
                  {meta ? (
                    <Text style={[styles.candidateMeta, { color: c.textMuted }]} numberOfLines={1}>
                      {meta}
                    </Text>
                  ) : null}
                </View>
                {isSelected ? <Check size={16} stroke={c.primary} strokeWidth={3} /> : null}
              </Pressable>
            );
          })}

          {properties.length > 0 ? (
            <View style={styles.attrSection}>
              <Text style={[styles.attrTitle, { color: c.textSecondary }]}>平台属性</Text>
              {properties.map((property) => {
                const chosen = picked[property.property_id] ?? [];
                return (
                  <View key={property.property_id} style={styles.attrGroup}>
                    <Text style={[styles.attrName, { color: c.text }]}>
                      {property.property_name}
                      {property.is_multiple ? '（可多选）' : ''}
                    </Text>
                    <View style={styles.chipWrap}>
                      {property.options.map((option, optionIndex) => {
                        const active = chosen.some(
                          (item) =>
                            item.value_id === option.value_id && item.value_name === option.value_name,
                        );
                        return (
                          <Pressable
                            key={`${option.value_id ?? option.value_name}-${optionIndex}`}
                            onPress={() => toggleOption(property, option)}
                            style={({ pressed }) => [
                              styles.optionChip,
                              {
                                borderColor: active ? c.primary : c.border,
                                backgroundColor: active ? c.primary : c.background,
                                opacity: pressed ? 0.7 : 1,
                              },
                            ]}
                          >
                            <Text style={[styles.optionText, { color: active ? '#FFF' : c.text }]}>
                              {option.value_name}
                            </Text>
                          </Pressable>
                        );
                      })}
                    </View>
                  </View>
                );
              })}
            </View>
          ) : null}
        </ScrollView>
      )}

      <View style={styles.actions}>
        <Button label="取消" variant="secondary" style={styles.actionBtn} onPress={onClose} />
        <Button
          label="应用类目"
          style={styles.actionBtn}
          disabled={!selected || loading}
          loading={loading && candidates.length > 0}
          onPress={handleApply}
        />
      </View>
    </FormModal>
  );
}

const styles = StyleSheet.create({
  headRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm },
  headHint: { ...typography.small, flex: 1 },
  retryBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: spacing.sm,
    paddingVertical: 5,
    borderRadius: 999,
    borderWidth: 1,
  },
  retryText: { fontSize: 11 },
  errorText: { ...typography.small, textAlign: 'center' },
  loading: { marginVertical: spacing.xl },
  body: { maxHeight: 380, marginTop: spacing.xs },
  candidate: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    borderWidth: 1,
    borderRadius: 12,
    paddingHorizontal: spacing.md,
    paddingVertical: 10,
    marginBottom: spacing.xs,
  },
  candidateBody: { flex: 1, minWidth: 0 },
  candidateName: { fontSize: 14, fontWeight: '600' },
  candidateMeta: { fontSize: 11, marginTop: 2 },
  attrSection: { marginTop: spacing.md },
  attrTitle: { ...typography.small, marginBottom: spacing.xs },
  attrGroup: { marginBottom: spacing.md },
  attrName: { fontSize: 13, fontWeight: '600', marginBottom: 6 },
  chipWrap: { flexDirection: 'row', flexWrap: 'wrap', gap: 6 },
  optionChip: { paddingHorizontal: 10, paddingVertical: 5, borderRadius: 999, borderWidth: 1 },
  optionText: { fontSize: 12 },
  actions: { flexDirection: 'row', gap: spacing.sm },
  actionBtn: { flex: 1 },
});
