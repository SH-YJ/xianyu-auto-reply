/**
 * 聊天页右上角「更多」底部菜单
 *
 * 对齐参考图：四个圆形图标操作（看TA的主页 / 设置备注 / 加入黑名单 / 举报）+ 取消。
 * 黑名单直接调用闲鱼官方黑名单接口；备注由聊天页弹窗编辑并本地保存。
 */
import { useEffect, useRef, useState } from 'react';
import {
  Alert,
  Animated,
  Linking,
  Modal,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  useWindowDimensions,
  View,
} from 'react-native';
import { useColorScheme } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Ban, PencilLine, TriangleAlert, User } from 'lucide-react-native';
import { colors, spacing, typography } from '@/lib/theme';
import { getBlacklistStatus, changeBlacklist } from '@/api/wrappers/blacklist';

interface ChatMoreMenuProps {
  visible: boolean;
  onClose: () => void;
  accountId?: string;
  cid?: string;
  buyerId?: string;
  buyerName?: string;
  /** 点击「设置备注」：关闭菜单后由聊天页打开备注编辑弹窗 */
  onSetRemark: () => void;
}

export function ChatMoreMenu({
  visible,
  onClose,
  accountId,
  cid,
  buyerId,
  buyerName,
  onSetRemark,
}: ChatMoreMenuProps) {
  const scheme = useColorScheme();
  const c = colors[scheme === 'dark' ? 'dark' : 'light'];
  const insets = useSafeAreaInsets();
  const { height: windowHeight } = useWindowDimensions();

  // 与 FormModal 一致的遮罩/弹层动画：遮罩淡入、弹层上滑，而不是整块一起滑上来
  const [mounted, setMounted] = useState(visible);
  const backdrop = useRef(new Animated.Value(0)).current;
  const translateY = useRef(new Animated.Value(windowHeight * 0.6)).current;

  useEffect(() => {
    if (visible) {
      setMounted(true);
      backdrop.setValue(0);
      translateY.setValue(windowHeight * 0.6);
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
    // mounted 不参与依赖：只跟随 visible 变化驱动动画（与 FormModal 一致）
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visible]);

  const [blacklisted, setBlacklisted] = useState(false);
  const [blacklistLoading, setBlacklistLoading] = useState(false);
  const [blacklisting, setBlacklisting] = useState(false);

  // 每次打开菜单时查询黑名单状态（失败按未拉黑处理，点击时后端仍会校验）
  useEffect(() => {
    if (!visible || !accountId || !cid) return;
    let cancelled = false;
    setBlacklistLoading(true);
    getBlacklistStatus(accountId, cid)
      .then(({ is_blacklisted }) => {
        if (!cancelled) setBlacklisted(is_blacklisted);
      })
      .catch(() => {
        // 查询失败不弹窗打断菜单打开
      })
      .finally(() => {
        if (!cancelled) setBlacklistLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [visible, accountId, cid]);

  function handleViewProfile() {
    onClose();
    if (!buyerId) {
      Alert.alert('提示', '暂无对方闲鱼号');
      return;
    }
    const url = `https://www.goofish.com/personal?userId=${encodeURIComponent(buyerId)}`;
    Linking.openURL(url).catch(() => Alert.alert('打开失败', '无法打开对方闲鱼主页'));
  }

  function handleSetRemark() {
    onClose();
    onSetRemark();
  }

  function handleToggleBlacklist() {
    if (!accountId || !cid) {
      Alert.alert('提示', '当前会话信息不完整');
      return;
    }
    if (blacklistLoading || blacklisting) return;
    const action = blacklisted ? 'remove' : 'add';
    const label = blacklisted ? '解除黑名单' : '加入黑名单';
    onClose();
    Alert.alert(
      `确认${label}`,
      `确认在闲鱼官方${label}客户${buyerName ? ` ${buyerName}` : ''}吗？`,
      [
        { text: '取消', style: 'cancel' },
        {
          text: label,
          style: blacklisted ? 'default' : 'destructive',
          onPress: async () => {
            setBlacklisting(true);
            try {
              await changeBlacklist(accountId, cid, action);
              setBlacklisted(action === 'add');
              Alert.alert('操作成功', `${label}成功`);
            } catch (e) {
              Alert.alert('操作失败', (e as Error).message || `${label}失败`);
            } finally {
              setBlacklisting(false);
            }
          },
        },
      ],
    );
  }

  function handleReport() {
    onClose();
    Alert.alert('举报', '请在闲鱼 App 内该用户主页或聊天页面进行举报。');
  }

  const items = [
    { key: 'profile', label: '看TA的主页', Icon: User, onPress: handleViewProfile },
    { key: 'remark', label: '设置备注', Icon: PencilLine, onPress: handleSetRemark },
    {
      key: 'blacklist',
      label: blacklisted ? '解除黑名单' : '加入黑名单',
      Icon: Ban,
      onPress: handleToggleBlacklist,
      disabled: blacklistLoading || blacklisting,
    },
    { key: 'report', label: '举报', Icon: TriangleAlert, onPress: handleReport },
  ];

  return (
    <Modal visible={mounted} transparent animationType="none" onRequestClose={onClose}>
      <View style={styles.root}>
        <Animated.View style={[styles.backdrop, { opacity: backdrop }]}>
          <Pressable style={styles.backdropPress} onPress={onClose} />
        </Animated.View>
        <Animated.View
          style={[
            styles.sheet,
            {
              backgroundColor: c.surface,
              paddingBottom: Math.max(insets.bottom, spacing.md) + spacing.md,
              transform: [{ translateY }],
            },
          ]}
        >
          <View style={styles.actionsRow}>
            {items.map(({ key, label, Icon, onPress, disabled }) => (
              <Pressable
                key={key}
                onPress={onPress}
                disabled={disabled}
                style={({ pressed }) => [
                  styles.actionItem,
                  (pressed || disabled) && { opacity: disabled ? 0.5 : 0.7 },
                ]}
              >
                <View
                  style={[
                    styles.actionIconWrap,
                    { backgroundColor: scheme === 'dark' ? c.surfaceAlt : '#F5F5F5' },
                  ]}
                >
                  <Icon size={25} color={c.text} strokeWidth={1.8} />
                </View>
                <Text
                  style={[styles.actionLabel, { color: c.textSecondary }]}
                  numberOfLines={1}
                >
                  {label}
                </Text>
              </Pressable>
            ))}
          </View>

          <Pressable
            onPress={onClose}
            style={({ pressed }) => [styles.cancelBtn, pressed && { opacity: 0.6 }]}
          >
            <Text style={[styles.cancelText, { color: c.text }]}>取消</Text>
          </Pressable>
        </Animated.View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, justifyContent: 'flex-end' },
  // 遮罩颜色/动画与 FormModal、Alert 保持同一套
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
    borderTopLeftRadius: 24,
    borderTopRightRadius: 24,
    paddingTop: spacing.xl,
    paddingHorizontal: spacing.sm,
    overflow: 'hidden',
  },
  actionsRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
  },
  actionItem: {
    flex: 1,
    alignItems: 'center',
    gap: spacing.sm,
    paddingVertical: spacing.xs,
  },
  actionIconWrap: {
    width: 56,
    height: 56,
    borderRadius: 28,
    alignItems: 'center',
    justifyContent: 'center',
  },
  actionLabel: {
    ...typography.small,
    fontSize: 13,
  },
  cancelBtn: {
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: spacing.xl,
    marginTop: spacing.sm,
  },
  cancelText: {
    ...typography.body,
    fontWeight: '600',
  },
});
