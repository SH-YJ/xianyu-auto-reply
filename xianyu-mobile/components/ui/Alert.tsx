/**
 * 全局消息弹框
 *
 * 替代原生 Alert.alert，支持：
 * 1. 长按消息文本复制到剪贴板
 * 2. 暗色模式
 *
 * AlertProvider 挂载时 monkey-patch 全局 RN Alert.alert，
 * 使所有页面的 Alert.alert(...) 调用自动显示本弹框。
 */

import React, { useState, createContext, useContext, useCallback, useEffect } from 'react';
import { Modal, View, Text, StyleSheet, Pressable, Alert as RNAlert } from 'react-native';
import { useColorScheme } from 'react-native';
import * as Clipboard from 'expo-clipboard';
import { colors, spacing } from '@/lib/theme';

interface AlertOptions {
  title?: string;
  message: string;
  buttons?: { text: string; onPress?: () => void; style?: 'default' | 'cancel' | 'destructive' }[];
  copyable?: boolean; // 是否允许长按复制，默认 true
}

type ShowAlertFn = (options: AlertOptions) => void;

const AlertContext = createContext<ShowAlertFn>(() => {});

export function useAlert() {
  return useContext(AlertContext);
}

// 供 monkey-patch 后调用的引用
let globalShowAlert: ShowAlertFn = () => {};

/**
 * 兜底：在 React 组件树外（如 API 层）调用 Alert 时使用。
 * 正常情况下页面代码中的 Alert.alert 已被 patch 拦截。
 */
export function showAlertGlobal(options: AlertOptions) {
  globalShowAlert(options);
}

export function AlertProvider({ children }: { children: React.ReactNode }) {
  const scheme = useColorScheme();
  const c = colors[scheme === 'dark' ? 'dark' : 'light'];
  const [visible, setVisible] = useState(false);
  const [options, setOptions] = useState<AlertOptions>({ message: '' });

  const show = useCallback((opts: AlertOptions) => {
    setOptions({ copyable: true, ...opts });
    setVisible(true);
  }, []);

  const close = useCallback(() => setVisible(false), []);

  // Monkey-patch 全局 RN Alert.alert → 可复制弹框
  // 所有页面的 Alert.alert(...) 调用无需修改即获得复制功能
  useEffect(() => {
    globalShowAlert = show;
    const original = RNAlert.alert.bind(RNAlert);
    (RNAlert as { alert: unknown }).alert = (
      title?: string,
      message?: string,
      buttons?: { text: string; onPress?: () => void; style?: 'default' | 'cancel' | 'destructive' }[],
    ) => {
      show({
        title,
        message: message ?? '',
        buttons: buttons && buttons.length > 0 ? buttons : [{ text: '确定' }],
      });
    };
    return () => {
      RNAlert.alert = original;
    };
  }, [show]);

  const handleCopy = async () => {
    const text = `${options.title ? options.title + '\n' : ''}${options.message}`;
    try {
      await Clipboard.setStringAsync(text);
    } catch {
      // expo-clipboard native module not available in this build
    }
  };

  const buttons = options.buttons ?? [{ text: '确定', onPress: close }];

  return (
    <AlertContext.Provider value={show}>
      {children}
      <Modal visible={visible} transparent animationType="fade" onRequestClose={close}>
        <Pressable style={styles.overlay} onPress={close}>
          <Pressable
            style={[
              styles.dialog,
              { backgroundColor: c.surface, borderColor: c.borderLight },
            ]}
            onPress={() => {}}
          >
            <View style={styles.content}>
              {options.title && (
                <Text style={[styles.title, { color: c.text }]}>{options.title}</Text>
              )}
              {options.message ? (
                <Text
                  style={[styles.message, { color: c.textSecondary }]}
                  selectable
                  onLongPress={options.copyable === false ? undefined : handleCopy}
                >
                  {options.message}
                </Text>
              ) : null}
            </View>

            <View style={styles.btnRow}>
              {buttons.map((btn, i) => {
                const isCancel = btn.style === 'cancel';
                const isDestructive = btn.style === 'destructive';
                return (
                  <Pressable
                    key={i}
                    onPress={() => {
                      close();
                      btn.onPress?.();
                    }}
                    style={({ pressed }) => [
                      styles.btn,
                      {
                        backgroundColor: isCancel ? c.surfaceAlt : isDestructive ? c.error : c.primary,
                        opacity: pressed ? 0.82 : 1,
                      },
                    ]}
                  >
                    <Text
                      style={[styles.btnText, { color: isCancel ? c.text : '#FFFFFF' }]}
                    >
                      {btn.text}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          </Pressable>
        </Pressable>
      </Modal>
    </AlertContext.Provider>
  );
}

const styles = StyleSheet.create({
  overlay: {
    flex: 1,
    justifyContent: 'center',
    alignItems: 'center',
    backgroundColor: 'rgba(15,23,42,0.42)',
    padding: 32,
  },
  dialog: {
    width: '100%',
    maxWidth: 304,
    borderRadius: 24,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: 'hidden',
    shadowColor: '#000',
    shadowOpacity: 0.2,
    shadowRadius: 28,
    shadowOffset: { width: 0, height: 12 },
    elevation: 10,
  },
  content: {
    paddingHorizontal: spacing.lg + 2,
    paddingTop: spacing.xl,
    paddingBottom: spacing.md,
    gap: 6,
  },
  title: {
    fontSize: 17,
    fontWeight: '700',
    textAlign: 'center',
    letterSpacing: -0.2,
  },
  message: {
    fontSize: 14,
    lineHeight: 21,
    textAlign: 'center',
  },
  btnRow: {
    flexDirection: 'row',
    gap: spacing.sm,
    paddingHorizontal: spacing.lg,
    paddingBottom: spacing.lg,
  },
  btn: {
    flex: 1,
    height: 44,
    borderRadius: 12,
    alignItems: 'center',
    justifyContent: 'center',
  },
  btnText: {
    fontSize: 15,
    fontWeight: '600',
  },
});
