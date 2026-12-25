import React, { useState } from 'react';
import { TextInput, StyleSheet, type TextInputProps } from 'react-native';
import { useColorScheme } from 'react-native';
import { colors, spacing } from '@/lib/theme';

export function Input({ style, onFocus, onBlur, ...props }: TextInputProps) {
  const scheme = useColorScheme();
  const c = colors[scheme === 'dark' ? 'dark' : 'light'];
  const [focused, setFocused] = useState(false);

  return (
    <TextInput
      placeholderTextColor={c.textMuted}
      {...props}
      onFocus={(e) => {
        setFocused(true);
        onFocus?.(e);
      }}
      onBlur={(e) => {
        setFocused(false);
        onBlur?.(e);
      }}
      style={[
        styles.input,
        {
          backgroundColor: c.surfaceAlt,
          color: c.text,
          borderColor: focused ? c.primary : 'transparent',
        },
        style,
      ]}
    />
  );
}

const styles = StyleSheet.create({
  input: {
    fontSize: 15,
    minHeight: 48,
    borderRadius: 12,
    paddingHorizontal: spacing.lg,
    borderWidth: 1.5,
  },
});
