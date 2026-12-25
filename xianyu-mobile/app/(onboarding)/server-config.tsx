import { useState, useEffect, type ComponentType } from 'react';
import {
  View,
  Text,
  StyleSheet,
  ScrollView,
  Pressable,
  TextInput,
  type TextInputProps,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useRouter } from 'expo-router';
import { useColorScheme } from 'react-native';
import * as Clipboard from 'expo-clipboard';
import { Fish, Link2, Server, Tag } from 'lucide-react-native';
import { Button } from '@/components/ui';
import { useAlert } from '@/components/ui/Alert';
import { colors, spacing, typography } from '@/lib/theme';
import { isTimeoutError, withTimeout } from '@/lib/timeout';
import { useConfigStore } from '@/stores/config';
import { useAuthStore } from '@/stores/auth';
import { logger, subscribeLogs, exportLogsAsString, type LogEntry } from '@/lib/logger';

type FieldIcon = ComponentType<{ size?: number; color?: string }>;

/** 带前置图标与聚焦高亮的输入框，与登录页保持一致的视觉语言 */
function AuthField({ icon: Icon, style, onFocus, onBlur, ...props }: TextInputProps & { icon: FieldIcon }) {
  const scheme = useColorScheme();
  const c = colors[scheme === 'dark' ? 'dark' : 'light'];
  const [focused, setFocused] = useState(false);

  return (
    <View
      style={[
        styles.field,
        { backgroundColor: c.surfaceAlt, borderColor: focused ? c.primary : 'transparent' },
      ]}
    >
      <Icon size={18} color={focused ? c.primary : c.textMuted} />
      <TextInput
        placeholderTextColor={c.textMuted}
        {...props}
        onFocus={(event) => {
          setFocused(true);
          onFocus?.(event);
        }}
        onBlur={(event) => {
          setFocused(false);
          onBlur?.(event);
        }}
        style={[styles.fieldInput, { color: c.text }, style]}
      />
    </View>
  );
}

export default function ServerConfigScreen() {
  const scheme = useColorScheme();
  const c = colors[scheme === 'dark' ? 'dark' : 'light'];
  const router = useRouter();
  const showAlert = useAlert();
  const addProfile = useConfigStore((s) => s.addProfile);
  const serverUrl = useConfigStore((s) => s.serverUrl);
  // 已登录时从「我的」进入：保存后返回上一页，不跳登录页
  const token = useAuthStore((s) => s.token);
  const [name, setName] = useState('');
  const [url, setUrl] = useState('');
  const [testing, setTesting] = useState(false);
  const [logs, setLogs] = useState<LogEntry[]>([]);
  const [showLogs, setShowLogs] = useState(false);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    const unsub = subscribeLogs((newLogs) => setLogs(newLogs.slice(0, 30)));
    return unsub;
  }, []);

  function formatTime(ts: number): string {
    const d = new Date(ts);
    return `${d.getHours().toString().padStart(2, '0')}:${d.getMinutes().toString().padStart(2, '0')}:${d.getSeconds().toString().padStart(2, '0')}`;
  }

  async function handleCopyLogs() {
    try {
      await Clipboard.setStringAsync(exportLogsAsString());
    } catch {
      // expo-clipboard native module not available in this build
    }
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  }

  async function handleSave() {
    if (!url.trim()) {
      showAlert({ title: '提示', message: '请输入服务器地址' });
      return;
    }
    let normalizedUrl = url.trim();
    if (!normalizedUrl.startsWith('http')) {
      normalizedUrl = `http://${normalizedUrl}`;
    }
    normalizedUrl = normalizedUrl.replace(/\/+$/, '');

    setTesting(true);
    logger.info('CONFIG', `测试连接: ${normalizedUrl}/api/v1/health/ping`);
    try {
      const testUrl = `${normalizedUrl}/api/v1/health/ping`;

      // 超时保护：15 秒内未响应则 UI 报错（不 cancel 请求，避免 canceled 报错）
      // 注意：域名可能解析到不可达的 IPv6 地址导致连接黑洞，超时提示用 IP 直连
      const fetchPromise = fetch(testUrl, { headers: { Accept: 'application/json' } });
      const resp = await withTimeout(fetchPromise, 15000, 'TIMEOUT_15S');

      logger.info('CONFIG', `响应状态: ${resp.status}`);
      if (!resp.ok) throw new Error(`服务器返回 HTTP ${resp.status}`);
      const data = await resp.json();
      if (data?.success !== true && data?.data?.status !== 'ok') {
        throw new Error('服务器响应格式不正确');
      }
      logger.info('CONFIG', `连接成功，保存服务器: ${normalizedUrl}`);
      await addProfile({ name: name.trim() || '默认服务器', url: normalizedUrl });
      if (token) router.back();
      else router.replace('/(onboarding)/login');
    } catch (e) {
      const err = e as Error;
      let msg = err.message || '未知错误';
      if (isTimeoutError(e)) {
        msg = '连接超时（15秒）。\n\n常见原因：域名解析到了不可达的 IPv6 地址。\n建议：改用 IP 地址连接，如 http://113.205.186.225:18095\n（IP 可在电脑上 ping 域名获得）';
      } else if (msg === 'Network request failed') {
        msg = '网络请求失败，请检查：\n1. 服务器地址是否正确\n2. 手机网络是否正常\n3. 服务器是否正在运行\n\n若用域名失败，建议改用 IP 地址直连';
      }
      logger.error('CONFIG', `连接失败: ${msg}`, { rawError: err.message, url: normalizedUrl });
      showAlert({ title: '连接失败', message: msg, copyable: true });
    } finally {
      setTesting(false);
    }
  }

  async function handleSkip() {
    if (!url.trim()) {
      showAlert({ title: '提示', message: '请输入服务器地址' });
      return;
    }
    let normalizedUrl = url.trim();
    if (!normalizedUrl.startsWith('http')) normalizedUrl = `http://${normalizedUrl}`;
    normalizedUrl = normalizedUrl.replace(/\/+$/, '');
    logger.info('CONFIG', `跳过测试，直接保存: ${normalizedUrl}`);
    await addProfile({ name: name.trim() || '默认服务器', url: normalizedUrl });
    if (token) router.back();
    else router.replace('/(onboarding)/login');
  }

  return (
    <SafeAreaView style={[styles.container, { backgroundColor: c.background }]}>
      {/* 背景光斑：与登录页保持同一套视觉语言 */}
      <View pointerEvents="none" style={[styles.blob, styles.blobTop, { backgroundColor: c.primary }]} />

      <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
        {/* Hero */}
        <View style={styles.hero}>
          <View style={[styles.logo, { backgroundColor: c.primary }]}>
            <Fish size={28} color="#FFFFFF" strokeWidth={2.2} />
          </View>
          <Text style={[styles.appName, { color: c.text }]}>连接服务器</Text>
          <Text style={[styles.subtitle, { color: c.textSecondary }]}>
            填写后台地址，测试通过后即可开始使用
          </Text>
          {serverUrl ? (
            <View style={[styles.currentPill, { backgroundColor: c.surface, borderColor: c.borderLight }]}>
              <Server size={12} color={c.textMuted} />
              <Text style={[styles.currentText, { color: c.textSecondary }]} numberOfLines={1}>
                当前：{serverUrl}
              </Text>
            </View>
          ) : null}
        </View>

        {/* 表单 */}
        <View style={[styles.form, { backgroundColor: c.surface, borderColor: c.borderLight }]}>
          <Text style={[styles.label, { color: c.textSecondary }]}>服务器地址</Text>
          <AuthField
            icon={Link2}
            value={url}
            onChangeText={setUrl}
            placeholder="http://your-server-ip:8095"
            autoCapitalize="none"
            autoCorrect={false}
            keyboardType="url"
          />
          <Text style={[styles.label, { color: c.textSecondary, marginTop: spacing.xs }]}>
            名称（可选）
          </Text>
          <AuthField
            icon={Tag}
            value={name}
            onChangeText={setName}
            placeholder="如：我的服务器"
          />

          <Button
            label={testing ? '测试连接中...' : '测试并保存'}
            onPress={handleSave}
            loading={testing}
            style={styles.primaryBtn}
          />
          <Button label="跳过测试直接保存" onPress={handleSkip} variant="ghost" />
        </View>

        {/* 日志区域 */}
        {logs.length > 0 && (
          <View style={[styles.logSection, { backgroundColor: c.surface, borderColor: c.borderLight }]}>
            <View style={styles.logHeader}>
              <Text style={[styles.logTitle, { color: c.text }]}>调试日志</Text>
              <View style={{ flexDirection: 'row', gap: spacing.sm }}>
                <Pressable onPress={handleCopyLogs} style={({ pressed }) => [styles.logBtn, { backgroundColor: copied ? c.success : c.surfaceAlt, borderColor: copied ? c.success : c.border }, pressed && { opacity: 0.7 }]}>
                  <Text style={{ fontSize: 11, fontWeight: '600', color: copied ? '#FFF' : c.textSecondary }}>{copied ? '✓ 已复制' : '复制日志'}</Text>
                </Pressable>
                <Pressable onPress={() => setShowLogs(!showLogs)} style={({ pressed }) => [styles.logBtn, { backgroundColor: c.surfaceAlt, borderColor: c.border }, pressed && { opacity: 0.7 }]}>
                  <Text style={{ fontSize: 11, fontWeight: '600', color: c.textSecondary }}>{showLogs ? '收起' : '展开'}</Text>
                </Pressable>
              </View>
            </View>
            {showLogs && (
              <ScrollView style={styles.logList} nestedScrollEnabled>
                {logs.map((log) => (
                  <View key={log.id} style={[styles.logItem, { borderBottomColor: c.borderLight }]}>
                    <Text style={[styles.logMeta, { color: c.textMuted }]}>
                      {formatTime(log.timestamp)} [{log.tag}] {log.level.toUpperCase()}
                    </Text>
                    <Text style={[styles.logMsg, { color: c.textSecondary }]} selectable>{log.message}</Text>
                    {log.data && <Text style={[styles.logData, { color: c.textMuted }]} selectable>{log.data}</Text>}
                  </View>
                ))}
              </ScrollView>
            )}
          </View>
        )}
      </ScrollView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, overflow: 'hidden' },
  content: { padding: spacing.xl, gap: spacing.xl, paddingBottom: spacing.xxxl },
  blob: { position: 'absolute', borderRadius: 999, opacity: 0.08 },
  blobTop: { width: 240, height: 240, top: -100, right: -80 },
  hero: { alignItems: 'center', gap: spacing.sm, marginTop: spacing.lg, marginBottom: spacing.sm },
  logo: {
    width: 64,
    height: 64,
    borderRadius: 20,
    alignItems: 'center',
    justifyContent: 'center',
    shadowColor: '#0F172A',
    shadowOffset: { width: 0, height: 6 },
    shadowOpacity: 0.18,
    shadowRadius: 14,
    elevation: 8,
  },
  appName: { ...typography.largeTitle, fontSize: 24, marginTop: spacing.xs },
  subtitle: { ...typography.caption },
  currentPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    maxWidth: '92%',
    marginTop: 2,
    paddingHorizontal: spacing.md,
    paddingVertical: 5,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
  },
  currentText: { ...typography.small, flexShrink: 1 },
  form: {
    borderRadius: 22,
    padding: spacing.lg,
    gap: spacing.md,
    borderWidth: StyleSheet.hairlineWidth,
    shadowColor: '#0F172A',
    shadowOffset: { width: 0, height: 6 },
    shadowOpacity: 0.06,
    shadowRadius: 16,
    elevation: 3,
  },
  label: { ...typography.small, fontWeight: '500' as const },
  field: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    minHeight: 50,
    paddingHorizontal: spacing.lg,
    borderRadius: 14,
    borderWidth: 1.5,
  },
  fieldInput: { flex: 1, fontSize: 15, paddingVertical: 12, paddingHorizontal: 0 },
  primaryBtn: { marginTop: spacing.xs, minHeight: 50, borderRadius: 14 },
  logSection: {
    borderRadius: 18,
    borderWidth: StyleSheet.hairlineWidth,
    padding: spacing.md,
    gap: spacing.sm,
  },
  logHeader: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  logTitle: { ...typography.caption, fontWeight: '600' },
  logBtn: { paddingHorizontal: 10, paddingVertical: 4, borderRadius: 999, borderWidth: 1 },
  logList: { maxHeight: 220, gap: 4 },
  logItem: { paddingVertical: 6, borderBottomWidth: StyleSheet.hairlineWidth, gap: 2 },
  logMeta: { fontSize: 10, fontFamily: 'monospace' },
  logMsg: { fontSize: 12, fontFamily: 'monospace', lineHeight: 16 },
  logData: { fontSize: 11, fontFamily: 'monospace', opacity: 0.7, lineHeight: 14 },
});
