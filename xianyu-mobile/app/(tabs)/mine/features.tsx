import { useState } from 'react';
import { View, Text, StyleSheet, Pressable, ScrollView, TextInput } from 'react-native';
import { useRouter } from 'expo-router';
import { useColorScheme } from 'react-native';
import { colors, spacing, typography } from '@/lib/theme';
import { useAuthStore } from '@/stores/auth';
import {
  User,
  Settings,
  Info,
  ChevronRight,
  Search,
  X,
  MessageSquare,
  Filter,
  LayoutDashboard,
  Bell,
  BellOff,
  Megaphone,
  BarChart3,
  HelpCircle,
  FileText,
  ShoppingCart,
  Bug,
  Radar,
  Users,
  FolderTree,
  ScrollText,
  Share2,
  MessageCircle,
  Package,
  Wallet,
  Terminal,
  UserCog,
  Shield,
  Send,
  Ticket,
  Ban,
  Sparkles,
  History,
  SlidersHorizontal,
  Clock,
  Database,
} from 'lucide-react-native';

type MenuItem = { label: string; icon: typeof User; onPress: () => void; adminOnly?: boolean };
type MenuSection = { title: string; items: MenuItem[] };

/**
 * 功能中心：原先堆在「我的」页面上的全部功能入口，
 * 现在收纳到「我的」右上角设置按钮里，按模块分组展示。
 */
export default function FeaturesScreen() {
  const scheme = useColorScheme();
  const c = colors[scheme === 'dark' ? 'dark' : 'light'];
  const router = useRouter();
  const user = useAuthStore((s) => s.user);

  // 分组菜单（adminOnly: true 项仅管理员可见，与 Web 端导航一致；组内保持功能顺序）
  const menuSections: MenuSection[] = [
    {
      title: '核心功能',
      items: [
        { label: '仪表盘', icon: LayoutDashboard, onPress: () => router.push('/(tabs)/mine/dashboard') },
        { label: '商品搜索', icon: Search, onPress: () => router.push('/(tabs)/mine/search') },
        { label: '账号管理', icon: User, onPress: () => router.push('/(tabs)/mine/accounts') },
      ],
    },
    {
      title: '消息与回复',
      items: [
        { label: '关键词管理', icon: MessageSquare, onPress: () => router.push('/(tabs)/mine/keywords') },
        { label: '消息过滤', icon: Filter, onPress: () => router.push('/(tabs)/mine/message-filters') },
        { label: '卡券管理', icon: Ticket, onPress: () => router.push('/(tabs)/mine/cards') },
        { label: '黑名单管理', icon: Ban, onPress: () => router.push('/(tabs)/mine/blacklist') },
      ],
    },
    {
      title: '通知',
      items: [
        { label: '通知渠道', icon: Bell, onPress: () => router.push('/(tabs)/mine/notification-channels') },
        { label: '消息通知绑定', icon: Send, onPress: () => router.push('/(tabs)/mine/message-notifications') },
        { label: '通知管理', icon: BellOff, onPress: () => router.push('/(tabs)/mine/notifications') },
      ],
    },
    {
      title: '运营',
      items: [
        { label: '公告', icon: Megaphone, onPress: () => router.push('/(tabs)/mine/announcements') },
        { label: '数据分析', icon: BarChart3, onPress: () => router.push('/(tabs)/mine/data-analysis') },
        { label: '风控日志', icon: Shield, onPress: () => router.push('/(tabs)/mine/risk-logs') },
        { label: '反馈', icon: MessageCircle, onPress: () => router.push('/(tabs)/mine/feedback') },
      ],
    },
    {
      title: '分销与推广',
      items: [
        { label: '分销管理', icon: Wallet, onPress: () => router.push('/(tabs)/mine/distribution') },
        { label: '爬虫任务', icon: Bug, onPress: () => router.push('/(tabs)/mine/crawler') },
        { label: '上新监控', icon: Radar, onPress: () => router.push('/(tabs)/mine/listing-monitor') },
        { label: '监控分类', icon: FolderTree, onPress: () => router.push('/(tabs)/mine/monitor-categories') },
        { label: '监控日志', icon: ScrollText, onPress: () => router.push('/(tabs)/mine/monitor-logs') },
        { label: '兜底账号', icon: Users, onPress: () => router.push('/(tabs)/mine/monitor-fallback') },
        { label: '商品发布', icon: ShoppingCart, onPress: () => router.push('/(tabs)/mine/product-publish') },
        { label: '商品管理', icon: Package, onPress: () => router.push('/(tabs)/mine/items') },
        { label: 'AI 上架', icon: Sparkles, onPress: () => router.push('/(tabs)/mine/ai-listing') },
        { label: '上架历史', icon: History, onPress: () => router.push('/(tabs)/mine/ai-listing-history') },
        { label: 'AI 配置', icon: SlidersHorizontal, onPress: () => router.push('/(tabs)/mine/ai-listing-configs') },
        { label: '共享扫码', icon: Share2, onPress: () => router.push('/(tabs)/mine/shared-scan') },
      ],
    },
    {
      title: '设置',
      items: [
        { label: '系统设置', icon: Settings, onPress: () => router.push('/(tabs)/mine/settings'), adminOnly: true },
        { label: '个人设置', icon: UserCog, onPress: () => router.push('/(tabs)/mine/personal') },
      ],
    },
    {
      title: '日志',
      items: [
        { label: '日志查看', icon: ScrollText, onPress: () => router.push('/(tabs)/mine/logs'), adminOnly: true },
        { label: 'APP 日志', icon: Terminal, onPress: () => router.push('/(tabs)/mine/app-logs') },
      ],
    },
    {
      title: '管理',
      items: [
        { label: '用户管理', icon: Users, onPress: () => router.push('/(tabs)/mine/admin-users'), adminOnly: true },
        { label: '定时任务', icon: Clock, onPress: () => router.push('/(tabs)/mine/scheduled-tasks'), adminOnly: true },
        { label: '数据管理', icon: Database, onPress: () => router.push('/(tabs)/mine/data-management'), adminOnly: true },
      ],
    },
    {
      title: '其他',
      items: [
        { label: '免责声明', icon: FileText, onPress: () => router.push('/(tabs)/mine/disclaimer') },
        { label: '使用教程', icon: HelpCircle, onPress: () => router.push('/(tabs)/mine/tutorial') },
        { label: '关于', icon: Info, onPress: () => router.push('/(tabs)/mine/about') },
      ],
    },
  ];

  // 按角色过滤：普通用户不显示管理员页面（与 Web 端 adminOnly 逻辑一致）；过滤后为空的组整体隐藏
  const [menuSearch, setMenuSearch] = useState('');
  const q = menuSearch.trim().toLowerCase();
  const visibleSections = menuSections
    .map((section) => ({
      ...section,
      items: (user?.is_admin ? section.items : section.items.filter((item) => !item.adminOnly))
        .filter((item) => !q || item.label.toLowerCase().includes(q)),
    }))
    .filter((section) => section.items.length > 0);

  return (
    <View style={[styles.container, { backgroundColor: c.background }]}>
      <ScrollView
        contentContainerStyle={styles.content}
        showsVerticalScrollIndicator={false}
        keyboardShouldPersistTaps="handled"
      >
        {/* 搜索框：功能较多，便于快速定位 */}
        <View style={[styles.search, { backgroundColor: c.surface, borderColor: c.border }]}>
          <Search size={16} stroke={c.textMuted} />
          <TextInput
            value={menuSearch}
            onChangeText={setMenuSearch}
            placeholder="搜索功能"
            placeholderTextColor={c.textMuted}
            style={[styles.searchInput, { color: c.text }]}
          />
          {menuSearch ? (
            <Pressable onPress={() => setMenuSearch('')} hitSlop={10}>
              <X size={16} stroke={c.textMuted} />
            </Pressable>
          ) : null}
        </View>

        {visibleSections.length > 0 ? (
          visibleSections.map((section) => (
            <View key={section.title}>
              <Text style={[styles.sectionTitle, { color: c.textMuted }]}>{section.title}</Text>
              <View style={[styles.group, { backgroundColor: c.surface }]}>
                {section.items.map((item, index) => {
                  const Icon = item.icon;
                  return (
                    <Pressable
                      key={item.label}
                      onPress={item.onPress}
                      style={({ pressed }) => [
                        styles.row,
                        index > 0 && { borderTopColor: c.borderLight, borderTopWidth: StyleSheet.hairlineWidth },
                        pressed && { backgroundColor: c.surfaceAlt },
                      ]}
                    >
                      <View style={[styles.iconTile, { backgroundColor: c.primary + '16' }]}>
                        <Icon size={17} stroke={c.primary} />
                      </View>
                      <Text style={[styles.rowLabel, { color: c.text }]}>{item.label}</Text>
                      <ChevronRight size={17} stroke={c.textMuted} />
                    </Pressable>
                  );
                })}
              </View>
            </View>
          ))
        ) : (
          <Text style={[styles.empty, { color: c.textMuted }]}>未找到匹配的功能</Text>
        )}
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1 },
  content: { padding: spacing.lg, paddingBottom: spacing.xxxl, gap: spacing.xl },
  search: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    height: 42,
    paddingHorizontal: spacing.md,
    borderRadius: 12,
    borderWidth: 1,
  },
  searchInput: { flex: 1, fontSize: 15, paddingVertical: 0 },
  sectionTitle: {
    ...typography.caption,
    fontSize: 12,
    fontWeight: '600',
    letterSpacing: 0.3,
    marginBottom: spacing.sm,
    marginLeft: spacing.sm,
  },
  group: {
    borderRadius: 16,
    overflow: 'hidden',
  },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.md,
    paddingHorizontal: spacing.lg,
    paddingVertical: 12,
  },
  iconTile: {
    width: 30,
    height: 30,
    borderRadius: 9,
    alignItems: 'center',
    justifyContent: 'center',
  },
  rowLabel: { ...typography.body, flex: 1, fontSize: 15 },
  empty: {
    ...typography.caption,
    textAlign: 'center',
    paddingVertical: spacing.xxxl,
  },
});
