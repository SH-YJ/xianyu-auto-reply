import { useState, useEffect, useCallback, useRef, type ComponentType, type ReactNode } from 'react';
import {
  View,
  Text,
  StyleSheet,
  Alert,
  ActivityIndicator,
  KeyboardAvoidingView,
  Platform,
  ScrollView,
  Pressable,
  TextInput,
  type TextInputProps,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useRouter } from 'expo-router';
import { useColorScheme } from 'react-native';
import {
  ChevronRight,
  Eye,
  EyeOff,
  Fish,
  KeyRound,
  Link2,
  Lock,
  Mail,
  Server,
  ShieldAlert,
  ShieldCheck,
  UserRound,
} from 'lucide-react-native';
import { Button, FormModal } from '@/components/ui';
import { GeetestCaptcha } from '@/components/GeetestCaptcha';
import { colors, spacing, typography } from '@/lib/theme';
import { isTimeoutError, isTransportError, withTransportRetry, withTimeout } from '@/lib/timeout';
import { useAuthStore } from '@/stores/auth';
import { useConfigStore } from '@/stores/config';
import {
  login,
  loginWithEmail,
  loginWithVerificationCode,
  sendEmailCode,
  validateGeetest,
  getPublicSettings,
  extractUser,
  type LoginResponse,
} from '@/api/wrappers/auth';

type Tab = 'account' | 'email' | 'code';

interface GeetestResult {
  challenge: string;
  validate: string;
  seccode: string;
}

/** 服务端二次校验的超时：接口正常 0.1~2 秒返回，卡住说明连接已失效，尽早换连接重发 */
const VERIFY_TIMEOUT_MS = 8000;

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function isValidEmail(email: string) {
  return EMAIL_RE.test(email);
}

/** 宽松解析布尔型系统设置：兼容 true / 'true' / '1' / 1 与大小写、空白差异 */
function isTruthySetting(value: unknown): boolean {
  if (value === true || value === 1) return true;
  const text = String(value ?? '').trim().toLowerCase();
  return text === 'true' || text === '1';
}

type FieldIcon = ComponentType<{ size?: number; color?: string }>;

interface AuthFieldProps extends TextInputProps {
  icon: FieldIcon;
  /** 输入框右侧操作（如显示密码、发送验证码） */
  trailing?: ReactNode;
}

/** 带前置图标与聚焦高亮的登录输入框 */
function AuthField({ icon: Icon, trailing, style, onFocus, onBlur, ...props }: AuthFieldProps) {
  const scheme = useColorScheme();
  const c = colors[scheme === 'dark' ? 'dark' : 'light'];
  const [focused, setFocused] = useState(false);

  return (
    <View
      style={[
        styles.field,
        {
          backgroundColor: c.surfaceAlt,
          borderColor: focused ? c.primary : 'transparent',
        },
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
      {trailing}
    </View>
  );
}

/** 60 秒倒计时 hook */
function useCountdown() {
  const [countdown, setCountdown] = useState(0);
  useEffect(() => {
    if (countdown <= 0) return;
    const t = setTimeout(() => setCountdown((c) => c - 1), 1000);
    return () => clearTimeout(t);
  }, [countdown]);
  const start = useCallback(() => setCountdown(60), []);
  return { countdown, start, running: countdown > 0 };
}

export default function LoginScreen() {
  const scheme = useColorScheme();
  const c = colors[scheme === 'dark' ? 'dark' : 'light'];
  const router = useRouter();
  const setAuth = useAuthStore((s) => s.setAuth);
  const serverUrl = useConfigStore((s) => s.serverUrl);
  const addProfile = useConfigStore((s) => s.addProfile);

  // 服务器地址可直接在登录页编辑，避免配置错误时无法登录
  const [serverSheetOpen, setServerSheetOpen] = useState(false);
  const [serverInput, setServerInput] = useState('');
  const [serverSaving, setServerSaving] = useState(false);

  const [tab, setTab] = useState<Tab>('account');

  // 公共设置
  const [captchaEnabled, setCaptchaEnabled] = useState(false);
  const [registrationEnabled, setRegistrationEnabled] = useState(false);

  // 账号登录
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);

  // 邮箱登录
  const [email, setEmail] = useState('');
  const [emailPassword, setEmailPassword] = useState('');
  const [showEmailPassword, setShowEmailPassword] = useState(false);

  // 验证码登录
  const [codeEmail, setCodeEmail] = useState('');
  const [verificationCode, setVerificationCode] = useState('');
  const [emailSessionId, setEmailSessionId] = useState('');
  const codeCountdown = useCountdown();
  const [sendingCode, setSendingCode] = useState(false);

  const [loading, setLoading] = useState(false);

  // 极验滑块验证
  const [captchaVisible, setCaptchaVisible] = useState(false);
  const [captchaInline, setCaptchaInline] = useState(false);
  const [geetestResult, setGeetestResult] = useState<GeetestResult | null>(null);
  // 服务端二次校验
  const [verifying, setVerifying] = useState(false);
  const [captchaError, setCaptchaError] = useState<{ message: string; action: string } | null>(
    null,
  );
  /** 滑块已通过、但结果没送达服务器的校验结果：重试时直接重发，不必重新滑动 */
  const unsentGeetestRef = useRef<GeetestResult | null>(null);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const settings = await getPublicSettings();
        if (cancelled) return;
        setCaptchaEnabled(isTruthySetting(settings.login_captcha_enabled));
        setRegistrationEnabled(isTruthySetting(settings.registration_enabled));
      } catch {
        // 读取失败时保持默认（无滑块、不显示注册入口），不阻塞登录
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  async function applyLoginResponse(resp: LoginResponse) {
    if (resp.success && resp.token) {
      const user = extractUser(resp);
      if (user) {
        await setAuth(resp.token, resp.refresh_token ?? '', user);
        router.replace('/(tabs)/messages');
      } else {
        Alert.alert('登录失败', '响应数据不完整');
      }
    } else {
      Alert.alert('登录失败', resp.message ?? '未知错误');
    }
  }

  /** 判断响应消息是否与滑块验证相关（失效/未完成/校验失败） */
  function isCaptchaError(message?: string | null) {
    if (!message) return false;
    return (
      message.includes('验证') ||
      message.includes('滑块') ||
      message.includes('challenge') ||
      message.includes('极验')
    );
  }

  /** 把滑块结果交给服务端二次校验，通过后记录；传输层失败会自动换连接重试一次 */
  async function submitGeetestResult(result: GeetestResult) {
    setVerifying(true);
    setCaptchaError(null);
    try {
      await withTransportRetry(
        () => validateGeetest(result.challenge, result.validate, result.seccode),
        VERIFY_TIMEOUT_MS,
      );
      unsentGeetestRef.current = null;
      setGeetestResult(result);
    } catch (e) {
      // 结果没送达服务器（断连/超时）时留住它，重试只需重发；被服务端明确拒绝才要重新滑动
      const unsent = isTransportError(e);
      unsentGeetestRef.current = unsent ? result : null;
      setCaptchaError({
        message: unsent
          ? '网络连接中断，验证结果没能发到服务器'
          : `校验未通过：${(e as Error).message || '请重新完成滑块验证'}`,
        action: unsent ? '重试' : '重新验证',
      });
    } finally {
      setVerifying(false);
    }
  }

  /** 滑块验证成功：先撤掉弹层（校验失败时不能让遮罩挡住登录页），再做服务端二次校验 */
  async function handleCaptchaSuccess(challenge: string, validate: string, seccode: string) {
    setGeetestResult(null);
    setCaptchaVisible(false);
    setCaptchaInline(false);
    await submitGeetestResult({ challenge, validate, seccode });
  }

  /** 未完成验证时打开验证：上次的滑块结果没送达就重发，否则重新弹出滑块 */
  function handleCaptchaRetry() {
    if (verifying) return;
    const unsent = unsentGeetestRef.current;
    if (unsent) {
      void submitGeetestResult(unsent);
      return;
    }
    setCaptchaError(null);
    setCaptchaVisible(true);
  }

  /** 登录返回滑块相关错误时：重置结果，直接打开验证弹窗并提示重新完成 */
  function handleCaptchaFailure(message: string) {
    setGeetestResult(null);
    setCaptchaVisible(true);
    Alert.alert('需要完成滑块验证', `${message}。已为你打开验证弹窗，完成滑动后重新点击登录即可。`, [
      { text: '去完成' },
    ]);
  }

  // 账号登录
  async function handleAccountLogin() {
    if (!username.trim() || !password.trim()) {
      Alert.alert('提示', '请输入用户名和密码');
      return;
    }
    if (captchaEnabled && !geetestResult) {
      handleCaptchaRetry();
      return;
    }
    setLoading(true);
    try {
      // 超时保护：15 秒 UI 报错（IPv6 黑洞防护），不 cancel 底层请求；传输层失败换连接重试
      const resp = await withTransportRetry(
        () => login(username.trim(), password, geetestResult?.challenge),
        15000,
        'TIMEOUT_15S',
      );
      if (!resp.success && isCaptchaError(resp.message)) {
        handleCaptchaFailure(resp.message ?? '滑块验证已失效');
        return;
      }
      await applyLoginResponse(resp);
    } catch (e) {
      const msg = (e as Error).message;
      if (isTimeoutError(e)) {
        Alert.alert('登录超时', '连接服务器超时（15秒）。\n\n常见原因：域名解析到了不可达的 IPv6 地址。\n建议：返回服务器配置页改用 IP 地址连接');
      } else {
        Alert.alert('登录失败', msg);
      }
    } finally {
      setLoading(false);
    }
  }

  // 邮箱登录
  async function handleEmailLogin() {
    if (!email.trim() || !emailPassword.trim()) {
      Alert.alert('提示', '请输入邮箱和密码');
      return;
    }
    if (!isValidEmail(email.trim())) {
      Alert.alert('提示', '邮箱格式不正确');
      return;
    }
    if (captchaEnabled && !geetestResult) {
      handleCaptchaRetry();
      return;
    }
    setLoading(true);
    try {
      const resp = await withTransportRetry(
        () => loginWithEmail(email.trim(), emailPassword, geetestResult?.challenge),
        15000,
        'TIMEOUT_15S',
      );
      if (!resp.success && isCaptchaError(resp.message)) {
        handleCaptchaFailure(resp.message ?? '滑块验证已失效');
        return;
      }
      await applyLoginResponse(resp);
    } catch (e) {
      const msg = (e as Error).message;
      if (isTimeoutError(e)) {
        Alert.alert('登录超时', '连接服务器超时（15秒）。\n\n建议：返回服务器配置页改用 IP 地址连接');
      } else {
        Alert.alert('登录失败', msg);
      }
    } finally {
      setLoading(false);
    }
  }

  // 发送验证码（用于验证码登录）
  async function handleSendCode() {
    if (!codeEmail.trim()) {
      Alert.alert('提示', '请输入邮箱');
      return;
    }
    if (!isValidEmail(codeEmail.trim())) {
      Alert.alert('提示', '邮箱格式不正确');
      return;
    }
    if (codeCountdown.running) return;
    setSendingCode(true);
    try {
      const resp = await sendEmailCode(codeEmail.trim(), 'login');
      if (resp.success && resp.session_id) {
        setEmailSessionId(resp.session_id);
        codeCountdown.start();
        Alert.alert('已发送', '验证码已发送至邮箱');
      } else {
        Alert.alert('发送失败', '验证码发送失败，请稍后重试');
      }
    } catch (e) {
      Alert.alert('发送失败', (e as Error).message);
    } finally {
      setSendingCode(false);
    }
  }

  // 验证码登录
  async function handleCodeLogin() {
    if (!codeEmail.trim() || !verificationCode.trim()) {
      Alert.alert('提示', '请输入邮箱和验证码');
      return;
    }
    if (!isValidEmail(codeEmail.trim())) {
      Alert.alert('提示', '邮箱格式不正确');
      return;
    }
    if (!emailSessionId) {
      Alert.alert('提示', '请先发送验证码');
      return;
    }
    setLoading(true);
    try {
      const resp = await withTimeout(
        loginWithVerificationCode(codeEmail.trim(), verificationCode.trim(), emailSessionId),
        15000,
        'TIMEOUT_15S',
      );
      await applyLoginResponse(resp);
    } catch (e) {
      const msg = (e as Error).message;
      if (isTimeoutError(e)) {
        Alert.alert('登录超时', '连接服务器超时（15秒）。\n\n建议：返回服务器配置页改用 IP 地址连接');
      } else {
        Alert.alert('登录失败', msg);
      }
    } finally {
      setLoading(false);
    }
  }

  function openServerSheet() {
    setServerInput(serverUrl ?? '');
    setServerSheetOpen(true);
  }

  /** 登录页直接修改服务器地址：先测试连接，成功后再保存并激活 */
  async function handleSaveServer() {
    const raw = serverInput.trim();
    if (!raw) {
      Alert.alert('提示', '请输入服务器地址');
      return;
    }
    let normalized = raw.startsWith('http') ? raw : `http://${raw}`;
    normalized = normalized.replace(/\/+$/, '');

    setServerSaving(true);
    try {
      const resp = await withTimeout(
        fetch(`${normalized}/api/v1/health/ping`, { headers: { Accept: 'application/json' } }),
        15000,
        'TIMEOUT_15S',
      );
      if (!resp.ok) throw new Error(`服务器返回 HTTP ${resp.status}`);
      const data = (await resp.json().catch(() => null)) as
        | { success?: boolean; data?: { status?: string } }
        | null;
      if (data?.success !== true && data?.data?.status !== 'ok') {
        throw new Error('服务器响应格式不正确');
      }
      await addProfile({ name: '默认服务器', url: normalized });
      setServerSheetOpen(false);
    } catch (e) {
      Alert.alert(
        '连接失败',
        isTimeoutError(e)
          ? '连接超时（15秒），请检查地址是否正确，或改用 IP 直连'
          : (e as Error).message || '连接失败',
      );
    } finally {
      setServerSaving(false);
    }
  }

  const tabs: { key: Tab; label: string }[] = [
    { key: 'account', label: '账号登录' },
    { key: 'email', label: '邮箱登录' },
    { key: 'code', label: '验证码登录' },
  ];

  return (
    <SafeAreaView style={[styles.container, { backgroundColor: c.background }]}>
      {/* 背景光斑：低饱和主色，避免大面积纯色显得单调 */}
      <View pointerEvents="none" style={[styles.blob, styles.blobTop, { backgroundColor: c.primary }]} />
      <View pointerEvents="none" style={[styles.blob, styles.blobBottom, { backgroundColor: c.primary }]} />

      <KeyboardAvoidingView
        behavior={Platform.OS === 'ios' ? 'padding' : undefined}
        style={styles.content}
      >
        <ScrollView contentContainerStyle={styles.scroll} keyboardShouldPersistTaps="handled">
          {/* 品牌区 */}
          <View style={styles.hero}>
            <View style={[styles.logo, { backgroundColor: c.primary }]}>
              <Fish size={30} color="#FFFFFF" strokeWidth={2.2} />
            </View>
            <Text style={[styles.title, { color: c.text }]}>闲鱼管家</Text>
            <Text style={[styles.slogan, { color: c.textSecondary }]}>
              自动回复 · 商品管理 · 高效经营
            </Text>
            <Pressable
              onPress={openServerSheet}
              accessibilityRole="button"
              accessibilityLabel="修改服务器地址"
              style={({ pressed }) => [
                styles.serverPill,
                { backgroundColor: c.surface, borderColor: c.borderLight, opacity: pressed ? 0.7 : 1 },
              ]}
            >
              <Server size={12} color={c.textMuted} />
              <Text style={[styles.serverText, { color: c.textSecondary }]} numberOfLines={1}>
                {serverUrl ?? '未配置服务器'}
              </Text>
              <ChevronRight size={13} color={c.textMuted} />
            </Pressable>
          </View>

          {/* 登录方式切换 */}
          <View style={[styles.segment, { backgroundColor: c.surfaceAlt }]}>
            {tabs.map((t) => {
              const active = t.key === tab;
              return (
                <Pressable
                  key={t.key}
                  onPress={() => setTab(t.key)}
                  style={[
                    styles.segmentItem,
                    active && { backgroundColor: c.surface, borderColor: c.borderLight },
                  ]}
                >
                  <Text
                    style={[
                      styles.segmentLabel,
                      { color: active ? c.text : c.textSecondary },
                      active && styles.segmentLabelActive,
                    ]}
                  >
                    {t.label}
                  </Text>
                </Pressable>
              );
            })}
          </View>

          {/* 表单卡片 */}
          <View style={[styles.card, { backgroundColor: c.surface, borderColor: c.borderLight }]}>
            {tab === 'account' && (
              <>
                <AuthField
                  icon={UserRound}
                  value={username}
                  onChangeText={setUsername}
                  placeholder="用户名"
                  autoCapitalize="none"
                  autoCorrect={false}
                />
                <AuthField
                  icon={Lock}
                  value={password}
                  onChangeText={setPassword}
                  placeholder="密码"
                  secureTextEntry={!showPassword}
                  trailing={
                    <Pressable
                      hitSlop={8}
                      onPress={() => setShowPassword(!showPassword)}
                      style={styles.fieldAction}
                    >
                      {showPassword ? (
                        <Eye size={18} color={c.textMuted} />
                      ) : (
                        <EyeOff size={18} color={c.textMuted} />
                      )}
                    </Pressable>
                  }
                />
              </>
            )}

            {tab === 'email' && (
              <>
                <AuthField
                  icon={Mail}
                  value={email}
                  onChangeText={setEmail}
                  placeholder="邮箱地址"
                  autoCapitalize="none"
                  autoCorrect={false}
                  keyboardType="email-address"
                />
                <AuthField
                  icon={Lock}
                  value={emailPassword}
                  onChangeText={setEmailPassword}
                  placeholder="密码"
                  secureTextEntry={!showEmailPassword}
                  trailing={
                    <Pressable
                      hitSlop={8}
                      onPress={() => setShowEmailPassword(!showEmailPassword)}
                      style={styles.fieldAction}
                    >
                      {showEmailPassword ? (
                        <Eye size={18} color={c.textMuted} />
                      ) : (
                        <EyeOff size={18} color={c.textMuted} />
                      )}
                    </Pressable>
                  }
                />
              </>
            )}

            {tab === 'code' && (
              <>
                <AuthField
                  icon={Mail}
                  value={codeEmail}
                  onChangeText={setCodeEmail}
                  placeholder="邮箱地址"
                  autoCapitalize="none"
                  autoCorrect={false}
                  keyboardType="email-address"
                />
                <AuthField
                  icon={KeyRound}
                  value={verificationCode}
                  onChangeText={setVerificationCode}
                  placeholder="6 位验证码"
                  keyboardType="number-pad"
                  trailing={
                    <Pressable
                      hitSlop={6}
                      onPress={handleSendCode}
                      disabled={codeCountdown.running || sendingCode}
                      style={styles.fieldAction}
                    >
                      <Text
                        style={[
                          styles.codeActionText,
                          {
                            color:
                              codeCountdown.running || sendingCode ? c.textMuted : c.primary,
                          },
                        ]}
                      >
                        {sendingCode
                          ? '发送中...'
                          : codeCountdown.running
                            ? `${codeCountdown.countdown}s`
                            : '发送验证码'}
                      </Text>
                    </Pressable>
                  }
                />
              </>
            )}

            {(tab === 'account' || tab === 'email') && captchaEnabled && (
              <Pressable
                onPress={handleCaptchaRetry}
                disabled={!!geetestResult || verifying}
                accessibilityRole="button"
                accessibilityState={{ disabled: !!geetestResult || verifying, busy: verifying }}
                style={[
                  styles.captchaRow,
                  {
                    backgroundColor: geetestResult
                      ? c.success + '14'
                      : captchaError
                        ? c.error + '0D'
                        : c.surfaceAlt,
                    borderColor: geetestResult
                      ? c.success + '55'
                      : captchaError
                        ? c.error + '40'
                        : 'transparent',
                  },
                ]}
              >
                {verifying ? (
                  <ActivityIndicator size="small" color={c.primary} />
                ) : captchaError ? (
                  <ShieldAlert size={16} color={c.error} />
                ) : (
                  <ShieldCheck size={16} color={geetestResult ? c.success : c.textSecondary} />
                )}
                <Text
                  numberOfLines={2}
                  style={[
                    styles.captchaText,
                    {
                      flexShrink: 1,
                      textAlign: 'left',
                      color: geetestResult ? c.success : captchaError ? c.error : c.textSecondary,
                    },
                  ]}
                >
                  {verifying
                    ? '正在校验验证结果...'
                    : geetestResult
                      ? '已完成滑块验证'
                      : captchaError
                        ? captchaError.message
                        : '完成滑块验证'}
                </Text>
                {!geetestResult && !verifying ? (
                  captchaError ? (
                    <Text style={[styles.captchaActionText, { color: c.primary }]}>
                      {captchaError.action}
                    </Text>
                  ) : (
                    <ChevronRight size={15} color={c.textMuted} />
                  )
                ) : null}
              </Pressable>
            )}
            {(tab === 'account' || tab === 'email') && captchaEnabled && !geetestResult && (
              <Pressable onPress={() => setCaptchaInline(true)} style={styles.inlineLinkWrap}>
                <Text style={[styles.inlineLink, { color: c.primary }]}>
                  拖不动滑块？点这里换一种方式重试
                </Text>
              </Pressable>
            )}

            <Button
              label="登录"
              onPress={
                tab === 'account'
                  ? handleAccountLogin
                  : tab === 'email'
                    ? handleEmailLogin
                    : handleCodeLogin
              }
              loading={loading}
              style={styles.loginBtn}
            />
          </View>

          <View style={styles.links}>
            <Pressable onPress={() => router.push('/(onboarding)/forgot-password')}>
              <Text style={[styles.link, { color: c.textSecondary }]}>忘记密码</Text>
            </Pressable>
            {registrationEnabled ? (
              <>
                <View style={[styles.linkDivider, { backgroundColor: c.border }]} />
                <Pressable onPress={() => router.push('/(onboarding)/register')}>
                  <Text style={[styles.link, { color: c.primary }]}>注册账号</Text>
                </Pressable>
              </>
            ) : null}
          </View>
        </ScrollView>
      </KeyboardAvoidingView>
      <GeetestCaptcha
        visible={captchaVisible}
        onClose={() => setCaptchaVisible(false)}
        onSuccess={handleCaptchaSuccess}
      />
      <GeetestCaptcha
        visible={captchaInline}
        inline
        onClose={() => setCaptchaInline(false)}
        onSuccess={handleCaptchaSuccess}
      />

      {/* 登录页直接修改服务器配置 */}
      <FormModal
        visible={serverSheetOpen}
        onClose={() => setServerSheetOpen(false)}
        title="服务器配置"
      >
        <Text style={[styles.hint, { color: c.textMuted }]}>
          填写后台地址，保存前会先测试连接
        </Text>
        <AuthField
          icon={Link2}
          value={serverInput}
          onChangeText={setServerInput}
          placeholder="http://your-server-ip:8095"
          autoCapitalize="none"
          autoCorrect={false}
          keyboardType="url"
        />
        <Button
          label="测试并保存"
          onPress={() => void handleSaveServer()}
          loading={serverSaving}
          style={styles.saveServerBtn}
        />
      </FormModal>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, overflow: 'hidden' },
  content: { flex: 1 },
  scroll: {
    flexGrow: 1,
    justifyContent: 'center',
    paddingHorizontal: spacing.xl,
    paddingVertical: spacing.xxxl,
    gap: spacing.xl,
  },
  // 背景光斑
  blob: { position: 'absolute', borderRadius: 999, opacity: 0.08 },
  blobTop: { width: 260, height: 260, top: -90, right: -80 },
  blobBottom: { width: 220, height: 220, bottom: -80, left: -70 },
  // 品牌区
  hero: { alignItems: 'center', gap: spacing.sm },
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
  title: { ...typography.largeTitle, fontSize: 26, marginTop: spacing.xs },
  slogan: { ...typography.small },
  serverPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    maxWidth: '90%',
    marginTop: 2,
    paddingHorizontal: spacing.md,
    paddingVertical: 5,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
  },
  serverText: { ...typography.small, flexShrink: 1 },
  hint: { ...typography.small, marginTop: spacing.xs },
  saveServerBtn: { marginTop: spacing.md, minHeight: 50, borderRadius: 14 },
  // 登录方式切换
  segment: { flexDirection: 'row', gap: 4, padding: 4, borderRadius: 16 },
  segmentItem: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 9,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: 'transparent',
  },
  segmentLabel: { ...typography.caption, fontSize: 13 },
  segmentLabelActive: { fontWeight: '700' },
  // 表单卡片
  card: {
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
  fieldAction: { paddingLeft: spacing.xs, paddingVertical: 6 },
  codeActionText: { fontSize: 13, fontWeight: '600' },
  captchaRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    paddingVertical: 11,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: 'transparent',
  },
  captchaText: { ...typography.caption, fontSize: 13 },
  captchaActionText: { fontSize: 13, fontWeight: '600' },
  inlineLinkWrap: { alignSelf: 'center' },
  inlineLink: { ...typography.small, fontWeight: '500' },
  loginBtn: { marginTop: spacing.xs, minHeight: 50, borderRadius: 14 },
  // 底部链接
  links: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: spacing.md },
  link: { fontSize: 14, fontWeight: '500' },
  linkDivider: { width: 1, height: 12 },
});
