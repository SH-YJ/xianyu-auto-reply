import React from 'react';
import { Pressable, Text, StyleSheet } from 'react-native';
import { useColorScheme } from 'react-native';
import { colors, shadow } from '@/lib/theme';
import { Plus } from 'lucide-react-native';

interface FABProps {
  onPress: () => void;
  label?: string;
  /** 距底部距离：默认 76 用来避开悬浮 Tab 栏，无 Tab 栏的二级页可传更小值 */
  bottom?: number;
}

/** 悬浮主操作按钮（添加…），右下角，对齐 web "新建" CTA 提升可达性。 */
export function FAB({ onPress, label, bottom = 76 }: FABProps) {
  const scheme = useColorScheme();
  const c = colors[scheme === 'dark' ? 'dark' : 'light'];
  if (label) {
    return (
      <Pressable
        onPress={onPress}
        style={({ pressed }) => [
          styles.extended,
          {
            backgroundColor: c.primary,
            bottom,
            opacity: pressed ? 0.9 : 1,
            transform: [{ scale: pressed ? 0.97 : 1 }],
          },
          shadow.floating,
        ]}
      >
        <Plus size={20} stroke="#FFFFFF" />
        <Text style={styles.label}>{label}</Text>
      </Pressable>
    );
  }
  return (
    <Pressable
      onPress={onPress}
      style={({ pressed }) => [
        styles.round,
        {
          backgroundColor: c.primary,
          bottom,
          opacity: pressed ? 0.9 : 1,
          transform: [{ scale: pressed ? 0.95 : 1 }],
        },
        shadow.floating,
      ]}
    >
      <Plus size={24} stroke="#FFFFFF" />
    </Pressable>
  );
}

const styles = StyleSheet.create({
  round: { position: 'absolute', right: 16, width: 56, height: 56, borderRadius: 28, alignItems: 'center', justifyContent: 'center' },
  extended: { position: 'absolute', right: 16, height: 50, paddingHorizontal: 18, borderRadius: 25, flexDirection: 'row', alignItems: 'center', gap: 6 },
  label: { color: '#FFFFFF', fontSize: 15, fontWeight: '600' },
});
