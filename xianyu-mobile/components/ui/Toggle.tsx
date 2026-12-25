import { useEffect, useRef } from 'react';
import {
  Animated,
  Pressable,
  StyleSheet,
  useColorScheme,
  type StyleProp,
  type ViewStyle,
} from 'react-native';
import { colors } from '@/lib/theme';

export interface ToggleProps {
  value: boolean;
  onValueChange: (value: boolean) => void;
  disabled?: boolean;
  /** false/true 状态下的轨道颜色，默认使用主题色与浅灰 */
  trackColor?: { false?: string; true?: string };
  /** 兼容原生 Switch 的写法，统一忽略：滑块固定白色 */
  thumbColor?: string;
  ios_backgroundColor?: string;
  style?: StyleProp<ViewStyle>;
}

const TRACK_WIDTH = 48;
const TRACK_HEIGHT = 28;
const THUMB_SIZE = 22;
const THUMB_OFFSET = 3;

/**
 * iOS 风格开关：主题色轨道 + 白色滑块 + 弹性位移。
 * 统一替换 react-native 自带 Switch，避免各端原生样式（尤其 Web 绿色轨道）不一致。
 */
export function Toggle({
  value,
  onValueChange,
  disabled = false,
  trackColor,
  style,
}: ToggleProps) {
  const scheme = useColorScheme();
  const c = colors[scheme === 'dark' ? 'dark' : 'light'];
  const anim = useRef(new Animated.Value(value ? 1 : 0)).current;

  useEffect(() => {
    Animated.spring(anim, {
      toValue: value ? 1 : 0,
      speed: 22,
      bounciness: 5,
      // 背景色与位移都走 JS 驱动，保证 Web 端一致
      useNativeDriver: false,
    }).start();
  }, [anim, value]);

  const trackBackground = anim.interpolate({
    inputRange: [0, 1],
    outputRange: [
      trackColor?.false ?? (scheme === 'dark' ? 'rgba(255,255,255,0.18)' : 'rgba(15,23,42,0.16)'),
      trackColor?.true ?? c.primary,
    ],
  });

  const translateX = anim.interpolate({
    inputRange: [0, 1],
    outputRange: [THUMB_OFFSET, TRACK_WIDTH - THUMB_SIZE - THUMB_OFFSET],
  });

  return (
    <Pressable
      accessibilityRole="switch"
      accessibilityState={{ checked: value, disabled }}
      disabled={disabled}
      onPress={() => onValueChange(!value)}
      hitSlop={6}
      style={[
        styles.track,
        { opacity: disabled ? 0.5 : 1 },
        style,
      ]}
    >
      <Animated.View style={[styles.trackFill, { backgroundColor: trackBackground }]} />
      <Animated.View style={[styles.thumb, { transform: [{ translateX }] }]} />
    </Pressable>
  );
}

const styles = StyleSheet.create({
  track: {
    width: TRACK_WIDTH,
    height: TRACK_HEIGHT,
    justifyContent: 'center',
  },
  trackFill: {
    position: 'absolute',
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    borderRadius: TRACK_HEIGHT / 2,
  },
  thumb: {
    width: THUMB_SIZE,
    height: THUMB_SIZE,
    borderRadius: THUMB_SIZE / 2,
    backgroundColor: '#FFFFFF',
    shadowColor: '#000',
    shadowOpacity: 0.18,
    shadowRadius: 2.5,
    shadowOffset: { width: 0, height: 1 },
    elevation: 2,
  },
});
