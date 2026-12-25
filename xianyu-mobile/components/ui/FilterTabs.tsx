import React from 'react';
import { View, Text, Pressable, StyleSheet, ScrollView, Platform } from 'react-native';
import { useColorScheme } from 'react-native';
import { colors, spacing } from '@/lib/theme';

export interface FilterTab {
  key: string;
  label: string;
  count?: number;
}

interface FilterTabsProps {
  tabs: FilterTab[];
  active: string;
  onChange: (key: string) => void;
}

/** 横向状态筛选 tab（全部/待发货/已完成…），选中为主色胶囊，计数单独成小标签 */
export function FilterTabs({ tabs, active, onChange }: FilterTabsProps) {
  const scheme = useColorScheme();
  const c = colors[scheme === 'dark' ? 'dark' : 'light'];

  const renderTab = (t: FilterTab) => {
    const on = active === t.key;
    return (
      <Pressable
        key={t.key}
        onPress={() => onChange(t.key)}
        style={({ pressed }) => [
          styles.tab,
          {
            backgroundColor: on ? c.primary : c.surface,
            borderColor: on ? c.primary : c.borderLight,
          },
          pressed && { opacity: 0.85 },
        ]}
      >
        <Text style={[styles.label, { color: on ? '#FFFFFF' : c.textSecondary }]}>
          {t.label}
        </Text>
        {t.count != null ? (
          <View
            style={[
              styles.countChip,
              { backgroundColor: on ? 'rgba(255,255,255,0.22)' : c.surfaceAlt },
            ]}
          >
            <Text style={[styles.countText, { color: on ? '#FFFFFF' : c.textMuted }]}>
              {t.count}
            </Text>
          </View>
        ) : null}
      </Pressable>
    );
  };

  // 网页端改为换行展示：浏览器里横向滚动没有明显滚动条提示，靠右的 tab 容易被裁掉
  if (Platform.OS === 'web') {
    return <View style={[styles.container, styles.wrapContainer]}>{tabs.map(renderTab)}</View>;
  }

  return (
    <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.container}>
      {tabs.map(renderTab)}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  container: {
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.sm,
    gap: spacing.sm,
    alignItems: 'center',
  },
  wrapContainer: { flexDirection: 'row', flexWrap: 'wrap' },
  tab: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    height: 34,
    paddingHorizontal: 12,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
  },
  label: { fontSize: 13, fontWeight: '600' },
  countChip: {
    minWidth: 18,
    height: 18,
    paddingHorizontal: 5,
    borderRadius: 9,
    alignItems: 'center',
    justifyContent: 'center',
  },
  countText: { fontSize: 11, fontWeight: '600' },
});
