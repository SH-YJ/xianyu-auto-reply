import { View, Text, StyleSheet } from 'react-native';
import { spacing, type ThemeColors } from '@/lib/theme';

/** 订单详情弹窗中的「标签 + 值」展示行 */
export function DetailRow({
  label,
  value,
  c,
}: {
  label: string;
  value: string;
  c: ThemeColors;
}) {
  return (
    <View style={styles.detailRow}>
      <Text style={[styles.detailLabel, { color: c.textMuted }]}>{label}</Text>
      <Text style={[styles.detailValue, { color: c.text }]} selectable>
        {value}
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  detailRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: spacing.md,
  },
  detailLabel: { fontSize: 13, width: 76, flexShrink: 0, lineHeight: 21 },
  detailValue: { fontSize: 14, lineHeight: 21, flex: 1, flexWrap: 'wrap' },
});
