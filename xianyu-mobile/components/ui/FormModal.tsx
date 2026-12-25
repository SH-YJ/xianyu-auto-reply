import { useEffect, useRef, useState, type ReactNode } from 'react';
import {
  Modal,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  View,
  Text,
  StyleSheet,
  Animated,
  useColorScheme,
  useWindowDimensions,
  type StyleProp,
  type ViewStyle,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { X } from 'lucide-react-native';
import { colors, spacing } from '@/lib/theme';

export interface FormModalProps {
  visible: boolean;
  onClose: () => void;
  /** 标题栏文案；不传则不渲染标题栏（内容自带关闭入口） */
  title?: string;
  children: ReactNode;
  /** 覆盖内容容器样式（如自定义 maxHeight） */
  contentStyle?: StyleProp<ViewStyle>;
}

/**
 * 表单底部弹层：Modal + KeyboardAvoidingView，键盘弹出时输入区不会被遮挡。
 * 遮罩单独淡入、弹层单独上滑，避免整块（含黑色遮罩）一起从底部滑上来。
 */
export function FormModal({
  visible,
  onClose,
  title,
  children,
  contentStyle,
}: FormModalProps) {
  const scheme = useColorScheme();
  const c = colors[scheme === 'dark' ? 'dark' : 'light'];
  const insets = useSafeAreaInsets();
  const { height: windowHeight } = useWindowDimensions();

  // mounted 控制 Modal 卸载时机，让关闭动画能完整播放
  const [mounted, setMounted] = useState(visible);
  const backdrop = useRef(new Animated.Value(0)).current;
  const translateY = useRef(new Animated.Value(windowHeight * 0.6)).current;

  useEffect(() => {
    if (visible) {
      setMounted(true);
      backdrop.setValue(0);
      translateY.setValue(windowHeight * 0.6);
      // 等 Modal 完成挂载后再启动动画，首帧不会闪
      requestAnimationFrame(() => {
        Animated.parallel([
          Animated.timing(backdrop, {
            toValue: 1,
            duration: 160,
            useNativeDriver: Platform.OS !== 'web',
          }),
          Animated.spring(translateY, {
            toValue: 0,
            speed: 16,
            bounciness: 4,
            useNativeDriver: Platform.OS !== 'web',
          }),
        ]).start();
      });
    } else if (mounted) {
      Animated.parallel([
        Animated.timing(backdrop, {
          toValue: 0,
          duration: 140,
          useNativeDriver: Platform.OS !== 'web',
        }),
        Animated.timing(translateY, {
          toValue: windowHeight * 0.6,
          duration: 180,
          useNativeDriver: Platform.OS !== 'web',
        }),
      ]).start(({ finished }) => {
        if (finished) setMounted(false);
      });
    }
    // mounted 不参与依赖：只跟随 visible 变化驱动动画
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visible]);

  return (
    <Modal visible={mounted} transparent animationType="none" onRequestClose={onClose}>
      <KeyboardAvoidingView
        style={styles.avoid}
        behavior={Platform.OS === 'ios' ? 'padding' : undefined}
      >
        <Animated.View style={[styles.backdrop, { opacity: backdrop }]}>
          <Pressable style={styles.backdropPress} onPress={onClose} />
        </Animated.View>

        <Animated.View
          style={[
            styles.sheet,
            {
              backgroundColor: c.surface,
              paddingBottom: Math.max(insets.bottom, spacing.xl),
              transform: [{ translateY }],
            },
            contentStyle,
          ]}
        >
          <View style={[styles.handle, { backgroundColor: c.border }]} />
          {title ? (
            <View style={styles.header}>
              <Text style={[styles.title, { color: c.text }]}>{title}</Text>
              <Pressable
                onPress={onClose}
                hitSlop={8}
                style={({ pressed }) => [
                  styles.closeBtn,
                  { backgroundColor: c.surfaceAlt },
                  pressed && { opacity: 0.7 },
                ]}
              >
                <X size={16} stroke={c.textSecondary} />
              </Pressable>
            </View>
          ) : null}
          {children}
        </Animated.View>
      </KeyboardAvoidingView>
    </Modal>
  );
}

const styles = StyleSheet.create({
  avoid: { flex: 1, justifyContent: 'flex-end' },
  backdrop: {
    position: 'absolute',
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    backgroundColor: 'rgba(15,23,42,0.45)',
  },
  backdropPress: { flex: 1 },
  sheet: {
    maxHeight: '90%',
    borderTopLeftRadius: 24,
    borderTopRightRadius: 24,
    paddingHorizontal: spacing.lg,
    paddingTop: spacing.sm,
    gap: spacing.md,
    overflow: 'hidden',
  },
  handle: {
    width: 40,
    height: 4,
    borderRadius: 2,
    alignSelf: 'center',
    marginBottom: spacing.xs,
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing.md,
  },
  title: { fontSize: 17, fontWeight: '600', flex: 1, letterSpacing: -0.2 },
  closeBtn: {
    width: 30,
    height: 30,
    borderRadius: 15,
    alignItems: 'center',
    justifyContent: 'center',
  },
});
