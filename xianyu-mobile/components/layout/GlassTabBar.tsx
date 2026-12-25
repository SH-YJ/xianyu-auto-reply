// expo-router 内置了 react-navigation，直接从其内部路径取类型，避免额外依赖
import type { BottomTabBarProps } from 'expo-router/build/react-navigation/bottom-tabs';
import { BlurView } from 'expo-blur';
import { useRouter } from 'expo-router';
import { Circle, Images, MessageCircle, Plus, QrCode, User } from 'lucide-react-native';
import { Fragment, useEffect, useRef } from 'react';
import {
  Animated,
  Pressable,
  StyleSheet,
  Text,
  useColorScheme,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { colors } from '@/lib/theme';

/** 玻璃 Tab 栏自身高度 */
export const GLASS_TAB_BAR_HEIGHT = 64;

const TAB_META: Record<string, { label: string; Icon: typeof MessageCircle }> = {
  messages: { label: '消息', Icon: MessageCircle },
  products: { label: '团购券码', Icon: QrCode },
  materials: { label: '素材库', Icon: Images },
  mine: { label: '我的', Icon: User },
};

/**
 * iOS 26 风格的悬浮玻璃 Tab 栏：
 * 半透明磨砂底 + 顶部高光 + 主题色药丸指示器 + 轻微上浮，仅占屏幕底部一条悬浮胶囊。
 */
export function GlassTabBar({ state, navigation, descriptors }: BottomTabBarProps) {
  const insets = useSafeAreaInsets();
  const dark = useColorScheme() === 'dark';
  const c = colors[dark ? 'dark' : 'light'];
  const enter = useRef(new Animated.Value(0)).current;
  const router = useRouter();
  // 中部突起的发布按钮插在 Tab 正中，需要给两侧的 Tab 留出避让空间
  const centerIndex = Math.ceil(state.routes.length / 2);

  useEffect(() => {
    Animated.timing(enter, {
      toValue: 1,
      duration: 420,
      useNativeDriver: true,
    }).start();
  }, [enter]);

  // 当前 Tab 内的导航栈如果不在根页（如「我的 → 全部功能 / 设置」），隐藏悬浮 Tab 栏
  const focusedRoute = state.routes[state.index];
  const nestedIndex = (focusedRoute?.state as { index?: number } | undefined)?.index;
  if (typeof nestedIndex === 'number' && nestedIndex > 0) {
    return null;
  }

  return (
    <Animated.View
      pointerEvents="box-none"
      style={[
        styles.wrap,
        {
          bottom: Math.max(insets.bottom, 10) + 6,
          opacity: enter,
          transform: [
            {
              translateY: enter.interpolate({
                inputRange: [0, 1],
                outputRange: [18, 0],
              }),
            },
          ],
        },
      ]}
    >
      <BlurView
        intensity={dark ? 50 : 70}
        tint={dark ? 'dark' : 'light'}
        style={[
          styles.bar,
          {
            backgroundColor: dark ? 'rgba(18,20,26,0.62)' : 'rgba(255,255,255,0.62)',
            borderColor: dark ? 'rgba(255,255,255,0.14)' : 'rgba(255,255,255,0.75)',
          },
        ]}
      >
        {/* 顶部镜面高光，制造玻璃边缘的折射感 */}
        <View
          pointerEvents="none"
          style={[
            styles.specular,
            { backgroundColor: dark ? 'rgba(255,255,255,0.10)' : 'rgba(255,255,255,0.70)' },
          ]}
        />
        <View style={styles.row}>
          {state.routes.map((route, index) => {
            // orders/products 这类目录没有 _layout，expo-router 的 route.name 可能是 "orders/index"
            const routeKey = route.name.replace(/\/index$/, '');
            const meta = TAB_META[routeKey];
            const options = descriptors[route.key]?.options;
            const label =
              meta?.label ??
              (typeof options?.title === 'string' ? options.title : routeKey);
            const Icon = meta?.Icon ?? Circle;

            const focused = state.index === index;
            const onPress = () => {
              const event = navigation.emit({
                type: 'tabPress',
                target: route.key,
                canPreventDefault: true,
              });
              if (!focused && !event.defaultPrevented) {
                navigation.navigate(route.name);
              }
            };
            const onLongPress = () => {
              navigation.emit({ type: 'tabLongPress', target: route.key });
            };

            return (
              <Fragment key={route.key}>
                {index === centerIndex ? <View style={styles.centerSpacer} pointerEvents="none" /> : null}
                <GlassTabItem
                  label={label}
                  Icon={Icon}
                  focused={focused}
                  onPress={onPress}
                  onLongPress={onLongPress}
                  tint={c.primary}
                  muted={c.textMuted}
                  pill={c.primary + '24'}
                />
              </Fragment>
            );
          })}
        </View>
      </BlurView>

      {/* 中部突起的「发布商品」按钮：放在 BlurView 外，避免被玻璃层的 overflow 裁切 */}
      <Animated.View style={[styles.publishWrap, { opacity: enter, transform: [{ translateY: enter.interpolate({ inputRange: [0, 1], outputRange: [18, 0] }) }] }]}>
        <Pressable
          onPress={() => router.push('/publish/single')}
          accessibilityRole="button"
          accessibilityLabel="发布商品"
          style={({ pressed }) => [
            styles.publishBtn,
            {
              backgroundColor: c.primary,
              transform: [{ scale: pressed ? 0.93 : 1 }],
            },
          ]}
        >
          <Plus size={26} stroke="#FFFFFF" strokeWidth={2.6} />
        </Pressable>
      </Animated.View>
    </Animated.View>
  );
}

type GlassTabItemProps = {
  label: string;
  Icon: typeof MessageCircle;
  focused: boolean;
  tint: string;
  muted: string;
  pill: string;
  onPress: () => void;
  onLongPress: () => void;
};

function GlassTabItem({
  label,
  Icon,
  focused,
  tint,
  muted,
  pill,
  onPress,
  onLongPress,
}: GlassTabItemProps) {
  const focusAnim = useRef(new Animated.Value(focused ? 1 : 0)).current;
  const pressAnim = useRef(new Animated.Value(1)).current;

  useEffect(() => {
    Animated.spring(focusAnim, {
      toValue: focused ? 1 : 0,
      useNativeDriver: true,
      speed: 18,
      bounciness: 8,
    }).start();
  }, [focused, focusAnim]);

  const iconScale = focusAnim.interpolate({ inputRange: [0, 1], outputRange: [1, 1.08] });
  const lift = focusAnim.interpolate({ inputRange: [0, 1], outputRange: [0, -1] });

  return (
    <Pressable
      style={styles.item}
      onPress={onPress}
      onLongPress={onLongPress}
      onPressIn={() => {
        Animated.spring(pressAnim, {
          toValue: 0.92,
          useNativeDriver: true,
          speed: 40,
          bounciness: 0,
        }).start();
      }}
      onPressOut={() => {
        Animated.spring(pressAnim, {
          toValue: 1,
          useNativeDriver: true,
          speed: 24,
          bounciness: 6,
        }).start();
      }}
      accessibilityRole="button"
      accessibilityState={focused ? { selected: true } : {}}
      accessibilityLabel={label}
    >
      <Animated.View
        style={[
          styles.itemInner,
          { transform: [{ translateY: lift }, { scale: Animated.multiply(iconScale, pressAnim) }] },
        ]}
      >
        {/*
          药丸作为内容盒的绝对填充层：它的尺寸完全等于「图标 + 文字 + 内边距」，
          不再用 top/bottom 猜高度，因此不会再出现文字露在药丸外面
        */}
        <Animated.View
          pointerEvents="none"
          style={[StyleSheet.absoluteFill, styles.pill, { backgroundColor: pill, opacity: focusAnim }]}
        />
        <View style={styles.iconWrap}>
          <Icon size={22} stroke={focused ? tint : muted} />
        </View>
        <Text style={[styles.label, { color: focused ? tint : muted }]}>{label}</Text>
      </Animated.View>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  wrap: {
    position: 'absolute',
    left: 14,
    right: 14,
    // 圆角放在外层：Web 端 box-shadow 跟随元素盒子，外层为直角时会出现
    // “里面圆角、外面直角”的方形阴影
    borderRadius: 32,
    backgroundColor: 'transparent',
    shadowColor: '#000',
    shadowOpacity: 0.16,
    shadowRadius: 18,
    shadowOffset: { width: 0, height: 8 },
    elevation: 12,
  },
  bar: {
    height: GLASS_TAB_BAR_HEIGHT,
    borderRadius: 32,
    borderWidth: 1,
    overflow: 'hidden',
  },
  specular: {
    position: 'absolute',
    top: 0,
    left: 22,
    right: 22,
    height: 1.2,
    borderRadius: 1,
  },
  row: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    // 左右留出胶囊圆角半径，避免首/尾 Tab 的选中药丸与玻璃边缘的圆弧相交被裁切
    paddingHorizontal: 20,
  },
  centerSpacer: {
    width: 68,
  },
  publishWrap: {
    position: 'absolute',
    top: -12,
    left: '50%',
    marginLeft: -28,
    width: 56,
    height: 56,
    borderRadius: 28,
    shadowColor: '#000',
    shadowOpacity: 0.16,
    shadowRadius: 8,
    shadowOffset: { width: 0, height: 4 },
    elevation: 10,
  },
  publishBtn: {
    width: 56,
    height: 56,
    borderRadius: 28,
    alignItems: 'center',
    justifyContent: 'center',
  },
  item: {
    flex: 1,
    // Web 端必须显式声明定位上下文，否则药丸的 absolute 会相对外层容器定位
    position: 'relative',
    // 撑满胶囊高度，扩大点击区域
    alignSelf: 'stretch',
    alignItems: 'center',
    justifyContent: 'center',
  },
  pill: {
    // 高度固定、宽度随槽位撑开，圆角取一半形成长胶囊
    borderRadius: 999,
  },
  itemInner: {
    // 药丸的尺寸就是这一层的内容盒：图标 + 文字 + 自身内边距，
    // 内部再用 absoluteFill 画底，保证图标和文字永远被完整包住
    position: 'relative',
    // 横向撑满整个 Tab 槽位，药丸才是横向长条而不是正方形
    alignSelf: 'stretch',
    marginHorizontal: 3,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 999,
    gap: 2,
  },
  iconWrap: {
    height: 22,
    alignItems: 'center',
    justifyContent: 'center',
  },
  label: {
    fontSize: 10,
    fontWeight: '600',
    letterSpacing: 0.2,
  },
});
