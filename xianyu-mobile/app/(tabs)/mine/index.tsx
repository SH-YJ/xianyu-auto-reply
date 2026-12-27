import { View, Text, StyleSheet, Pressable, ScrollView } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useRouter, type Href } from 'expo-router';
import { useColorScheme } from 'react-native';
import Constants from 'expo-constants';
import { colors, spacing, typography } from '@/lib/theme';
import { useAuthStore } from '@/stores/auth';
import { logout as apiLogout } from '@/api/wrappers/auth';
import { useConfigStore } from '@/stores/config';
import {
  Settings,
  Server,
  LayoutGrid,
  ChevronRight,
  ShieldCheck,
  LogOut,
  Package,
  CircleDollarSign,
} from 'lucide-react-native';

/** 我的交易入口（数据与跳转暂留空，后续接入接口） */
const TRADE_ITEMS: { key: string; label: string; Icon: typeof Package; route?: Href }[] = [
  { key: 'published', label: '我发布的', Icon: Package, route: '/(tabs)/mine/my-items' },
  { key: 'sold', label: '我卖出的', Icon: CircleDollarSign, route: '/(tabs)/mine/my-sold' },
];

export default function MineScreen() {
  const scheme = useColorScheme();
  const c = colors[scheme === 'dark' ? 'dark' : 'light'];
  const router = useRouter();
  const user = useAuthStore((s) => s.user);
  const logout = useAuthStore((s) => s.logout);
  const serverUrl = useConfigStore((s) => s.serverUrl);

  const initial = user?.username?.charAt(0).toUpperCase() || '?';
  const version = Constants.expoConfig?.version ?? '1.0.0';

  // 功能入口统一收纳到右上角设置按钮里
  const goFeatures = () => router.push('/(tabs)/mine/features');

  async function handleLogout() {
    try {
      await apiLogout();
    } catch {
      // 服务端撤销失败（网络异常/token 已失效）也继续本地清理
    }
    await logout();
    router.replace('/(onboarding)/login');
  }

  return (
    <SafeAreaView style={[styles.container, { backgroundColor: c.background }]}>
      <ScrollView contentContainerStyle={styles.content} showsVerticalScrollIndicator={false}>
        {/* 个人资料 */}
        <View style={[styles.hero, { backgroundColor: c.primary }]}>
          {/* 右上角：服务器配置 + 全部功能 */}
          <View style={styles.heroActions}>
            <Pressable
              onPress={() => router.push('/(onboarding)/server-config')}
              hitSlop={8}
              accessibilityRole="button"
              accessibilityLabel="服务器配置"
              style={({ pressed }) => [styles.actionBtn, pressed && { opacity: 0.7 }]}
            >
              <Server size={17} stroke="#FFFFFF" />
            </Pressable>
            <Pressable
              onPress={goFeatures}
              hitSlop={8}
              accessibilityRole="button"
              accessibilityLabel="全部功能"
              style={({ pressed }) => [styles.actionBtn, pressed && { opacity: 0.7 }]}
            >
              <Settings size={18} stroke="#FFFFFF" />
            </Pressable>
          </View>

          <View style={styles.heroTop}>
            <View style={styles.avatar}>
              <Text style={styles.avatarText}>{initial}</Text>
            </View>
            <View style={styles.heroInfo}>
              <Text style={styles.userName} numberOfLines={1}>
                {user?.username ?? '未知用户'}
              </Text>
              <View style={styles.roleChip}>
                <ShieldCheck size={12} stroke="#FFFFFF" />
                <Text style={styles.roleText}>{user?.is_admin ? '管理员' : '普通用户'}</Text>
              </View>
            </View>
          </View>
          {serverUrl ? (
            <View style={styles.serverRow}>
              <Server size={13} stroke="rgba(255,255,255,0.75)" />
              <Text style={styles.serverText} numberOfLines={1}>
                {serverUrl}
              </Text>
            </View>
          ) : null}
        </View>

        {/* 我的交易 */}
        <View style={[styles.tradeCard, { backgroundColor: c.surface }]}>
          <Text style={[styles.tradeTitle, { color: c.text }]}>我的交易</Text>
          <View style={styles.tradeGrid}>
            {TRADE_ITEMS.map(({ key, label, Icon, route }) => (
              <Pressable
                key={key}
                onPress={() => route && router.push(route)}
                style={({ pressed }) => [
                  styles.tradeItem,
                  { backgroundColor: c.surfaceAlt, opacity: pressed ? 0.7 : 1 },
                ]}
              >
                <View style={[styles.tradeIcon, { backgroundColor: c.primary + '16' }]}>
                  <Icon size={18} stroke={c.primary} strokeWidth={1.9} />
                </View>
                <Text style={[styles.tradeLabel, { color: c.text }]}>{label}</Text>
              </Pressable>
            ))}
          </View>
        </View>

        {/* 功能中心入口 */}
        <Pressable
          onPress={goFeatures}
          style={({ pressed }) => [
            styles.entry,
            { backgroundColor: c.surface },
            pressed && { backgroundColor: c.surfaceAlt },
          ]}
        >
          <View style={[styles.entryIcon, { backgroundColor: c.primary + '16' }]}>
            <LayoutGrid size={20} stroke={c.primary} />
          </View>
          <View style={styles.entryInfo}>
            <Text style={[styles.entryTitle, { color: c.text }]}>功能中心</Text>
            <Text style={[styles.entryDesc, { color: c.textMuted }]}>
              仪表盘、商品、通知与全部设置
            </Text>
          </View>
          <ChevronRight size={18} stroke={c.textMuted} />
        </Pressable>

        {/* 退出登录 */}
        <Pressable
          onPress={handleLogout}
          style={({ pressed }) => [
            styles.logout,
            { backgroundColor: c.surface },
            pressed && { backgroundColor: c.surfaceAlt },
          ]}
        >
          <LogOut size={18} stroke={c.error} />
          <Text style={[styles.logoutText, { color: c.error }]}>退出登录</Text>
        </Pressable>

        <Text style={[styles.version, { color: c.textMuted }]}>闲鱼管家 v{version}</Text>
      </ScrollView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1 },
  content: {
    padding: spacing.lg,
    paddingTop: spacing.md,
    gap: spacing.lg,
    paddingBottom: 96,
  },
  // 卡片右上角操作按钮组
  heroActions: {
    position: 'absolute',
    top: spacing.md,
    right: spacing.md,
    zIndex: 2,
    flexDirection: 'row',
    gap: spacing.sm,
  },
  actionBtn: {
    width: 34,
    height: 34,
    borderRadius: 17,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: 'rgba(255,255,255,0.2)',
    borderWidth: 1,
    borderColor: 'rgba(255,255,255,0.35)',
  },
  // 我的交易
  tradeCard: {
    borderRadius: 20,
    padding: spacing.lg,
    gap: spacing.md,
  },
  tradeTitle: { fontSize: 17, fontWeight: '700', letterSpacing: -0.2 },
  tradeGrid: {
    flexDirection: 'row',
    gap: spacing.sm,
  },
  tradeItem: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    padding: spacing.md,
    borderRadius: 14,
  },
  tradeIcon: {
    width: 32,
    height: 32,
    borderRadius: 10,
    alignItems: 'center',
    justifyContent: 'center',
  },
  tradeLabel: { fontSize: 14, fontWeight: '600' },
  hero: {
    borderRadius: 24,
    padding: spacing.xl,
    gap: spacing.lg,
  },
  heroTop: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.lg,
    // 右侧给右上角的两个操作按钮留出空间，避免长昵称被遮挡
    paddingRight: 84,
  },
  avatar: {
    width: 60,
    height: 60,
    borderRadius: 30,
    backgroundColor: 'rgba(255,255,255,0.22)',
    borderWidth: 1,
    borderColor: 'rgba(255,255,255,0.45)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  avatarText: { color: '#FFFFFF', fontSize: 26, fontWeight: '700' },
  heroInfo: { flex: 1, gap: 8 },
  userName: { color: '#FFFFFF', fontSize: 22, fontWeight: '700', letterSpacing: -0.3 },
  roleChip: {
    flexDirection: 'row',
    alignItems: 'center',
    alignSelf: 'flex-start',
    gap: 4,
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: 20,
    backgroundColor: 'rgba(255,255,255,0.2)',
  },
  roleText: { color: '#FFFFFF', fontSize: 11, fontWeight: '600' },
  serverRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingTop: spacing.md,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: 'rgba(255,255,255,0.25)',
  },
  serverText: { color: 'rgba(255,255,255,0.85)', fontSize: 12, flex: 1 },
  entry: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.md,
    padding: spacing.lg,
    borderRadius: 18,
  },
  entryIcon: {
    width: 40,
    height: 40,
    borderRadius: 12,
    alignItems: 'center',
    justifyContent: 'center',
  },
  entryInfo: { flex: 1, gap: 2 },
  entryTitle: { ...typography.heading, fontSize: 16 },
  entryDesc: { ...typography.small },
  logout: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: spacing.sm,
    height: 52,
    borderRadius: 18,
  },
  logoutText: { fontSize: 15, fontWeight: '600' },
  version: {
    ...typography.small,
    textAlign: 'center',
  },
});
