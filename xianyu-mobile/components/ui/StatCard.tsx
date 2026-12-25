import React from 'react';
import { View, Text, Pressable, StyleSheet } from 'react-native';
import { useColorScheme } from 'react-native';
import { colors, spacing, shadow } from '@/lib/theme';
import { ChevronRight } from 'lucide-react-native';

interface StatCardProps {
  label: string;
  value: string | number;
  /** lucide 图标组件 */
  icon?: React.ComponentType<{ size?: number; stroke?: string; color?: string }>;
  /** 图标底色背景 */
  accent?: string;
  /** 点击跳转（整卡可点） */
  onPress?: () => void;
}

/** 可点击统计卡：图标 + 大数值 + 标签 + 右箭头 */
export function StatCard({ label, value, icon: Icon, accent, onPress }: StatCardProps) {
  const scheme = useColorScheme();
  const c = colors[scheme === 'dark' ? 'dark' : 'light'];
  const bg = accent ?? c.primaryLight;
  return (
    <Pressable
      onPress={onPress}
      disabled={!onPress}
      style={({ pressed }) => [
        styles.card,
        { backgroundColor: c.surface, borderColor: c.borderLight },
        shadow.card,
        pressed && onPress && { opacity: 0.85, transform: [{ scale: 0.985 }] },
      ]}
    >
      <View style={styles.row}>
        {Icon && (
          <View style={[styles.icon, { backgroundColor: bg }]}>
            <Icon size={18} stroke={accent ? '#FFFFFF' : c.primary} />
          </View>
        )}
        <View style={styles.content}>
          <Text style={[styles.value, { color: c.text }]} numberOfLines={1}>
            {value}
          </Text>
          <Text style={[styles.label, { color: c.textMuted }]} numberOfLines={1}>
            {label}
          </Text>
        </View>
        {onPress && <ChevronRight size={16} stroke={c.textMuted} />}
      </View>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  card: { flex: 1, borderRadius: 16, padding: spacing.md + 2, borderWidth: StyleSheet.hairlineWidth },
  row: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm + 2 },
  icon: { width: 40, height: 40, borderRadius: 12, alignItems: 'center', justifyContent: 'center' },
  content: { flex: 1, gap: 2 },
  value: { fontSize: 22, fontWeight: '700', letterSpacing: -0.3 },
  label: { fontSize: 12 },
});
