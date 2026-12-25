import React from 'react';
import { View, Text, StyleSheet, Pressable } from 'react-native';
import { useColorScheme } from 'react-native';
import { colors, spacing } from '@/lib/theme';

interface EmptyStateProps {
  /** lucide 图标组件，如 MessageCircle */
  icon?: React.ComponentType<{ size?: number; stroke?: string }>;
  title: string;
  message?: string;
  /** 错误模式：图标/标题用 error 色，配合 onRetry 显示重试按钮 */
  error?: boolean;
  onRetry?: () => void;
  /** 主操作 CTA（如"添加监控商品"），主色实心按钮 */
  actionLabel?: string;
  onAction?: () => void;
}

export function EmptyState({
  icon: Icon,
  title,
  message,
  error = false,
  onRetry,
  actionLabel,
  onAction,
}: EmptyStateProps) {
  const scheme = useColorScheme();
  const c = colors[scheme === 'dark' ? 'dark' : 'light'];
  const tone = error ? c.error : c.textMuted;

  return (
    <View style={styles.container}>
      {Icon && (
        <View
          style={[
            styles.iconWrap,
            { backgroundColor: error ? c.error + '12' : c.surfaceAlt },
          ]}
        >
          <Icon size={32} stroke={tone} />
        </View>
      )}
      <Text style={[styles.title, { color: error ? c.error : c.text }]}>{title}</Text>
      {message ? (
        <Text style={[styles.message, { color: c.textMuted }]}>{message}</Text>
      ) : null}
      {error && onRetry ? (
        <Pressable
          onPress={onRetry}
          style={({ pressed }) => [
            styles.outlineBtn,
            { borderColor: c.border, opacity: pressed ? 0.7 : 1 },
          ]}
        >
          <Text style={[styles.outlineText, { color: c.text }]}>重试</Text>
        </Pressable>
      ) : null}
      {actionLabel && onAction ? (
        <Pressable
          onPress={onAction}
          style={({ pressed }) => [
            styles.ctaBtn,
            { backgroundColor: c.primary, opacity: pressed ? 0.85 : 1 },
          ]}
        >
          <Text style={styles.ctaText}>{actionLabel}</Text>
        </Pressable>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 48,
    paddingHorizontal: spacing.xl,
    gap: spacing.sm,
  },
  iconWrap: {
    width: 72,
    height: 72,
    borderRadius: 24,
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: spacing.xs,
  },
  title: { fontSize: 15, fontWeight: '600', textAlign: 'center' },
  message: { fontSize: 13, lineHeight: 19, textAlign: 'center' },
  outlineBtn: {
    marginTop: spacing.sm,
    height: 40,
    paddingHorizontal: spacing.xl,
    borderRadius: 999,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  outlineText: { fontSize: 14, fontWeight: '600' },
  ctaBtn: {
    marginTop: spacing.sm,
    height: 42,
    paddingHorizontal: spacing.xl,
    borderRadius: 999,
    alignItems: 'center',
    justifyContent: 'center',
  },
  ctaText: { color: '#FFFFFF', fontSize: 14, fontWeight: '600' },
});
