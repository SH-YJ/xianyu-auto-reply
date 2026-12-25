import { Stack, useRouter } from 'expo-router';
import { StatusBar } from 'expo-status-bar';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { useEffect } from 'react';
import { Platform } from 'react-native';
import { useConfigStore } from '@/stores/config';
import { useAuthStore } from '@/stores/auth';
import { Loading } from '@/components/ui';
import { AlertProvider } from '@/components/ui/Alert';
import { ErrorBoundary } from '@/components/ErrorBoundary';
import { verifyToken } from '@/api/wrappers/auth';
import { logger } from '@/lib/logger';

export default function RootLayout() {
  const initConfig = useConfigStore((s) => s.init);
  const initAuth = useAuthStore((s) => s.init);
  const configLoading = useConfigStore((s) => s.loading);
  const authLoading = useAuthStore((s) => s.loading);
  const token = useAuthStore((s) => s.token);
  const serverUrl = useConfigStore((s) => s.serverUrl);
  const verifyAndSetUser = useAuthStore((s) => s.verifyAndSetUser);
  const logout = useAuthStore((s) => s.logout);
  const router = useRouter();

  useEffect(() => {
    logger.info('APP', '应用启动，初始化配置和认证状态...');
    initConfig();
    initAuth();
  }, []);

  // Web 端移除浏览器给 input/textarea 加的默认聚焦黑框（RNW 不会重置 outline）；
  // 同时隐藏 Edge/IE 自带的密码可见按钮，密码显隐统一由页面自己的眼睛按钮控制
  useEffect(() => {
    if (Platform.OS !== 'web' || typeof document === 'undefined') return;
    const style = document.createElement('style');
    style.id = 'web-input-focus-reset';
    style.textContent = `
      input:focus, textarea:focus, select:focus { outline: none !important; }
      input::-ms-reveal, input::-ms-clear { display: none !important; }
      input::-webkit-credentials-auto-fill-button,
      input::-webkit-textfield-decoration-container { visibility: hidden !important; }
    `;
    document.head.appendChild(style);
    return () => {
      style.remove();
    };
  }, []);

  // 有 token 时验证有效性
  useEffect(() => {
    if (!token || configLoading) return;
    logger.info('AUTH', '验证 token 有效性...');
    verifyToken()
      .then((resp) => {
        if (resp.authenticated && resp.user_id != null && resp.username != null) {
          logger.info('AUTH', `token 有效: user=${resp.username}`);
          verifyAndSetUser({
            user_id: resp.user_id,
            username: resp.username,
            is_admin: resp.is_admin ?? false,
            account_limit: resp.account_limit ?? null,
          });
        } else {
          logger.warn('AUTH', 'token 无效，清除登录状态');
          logout();
        }
      })
      .catch((e) => {
        logger.warn('AUTH', `验证失败(服务器不可达?): ${(e as Error).message}`);
      });
  }, [token, configLoading]);

  // token 被清除时（如 401）自动跳转登录页
  useEffect(() => {
    if (authLoading || configLoading) return;
    if (!token && serverUrl) {
      // token 从有到无，说明登出或 401，需跳转登录
      logger.info('AUTH', 'token 已清除，跳转登录页');
      router.replace('/(onboarding)/login');
    } else if (!serverUrl) {
      logger.info('AUTH', '未配置服务器，跳转配置页');
      router.replace('/(onboarding)/server-config');
    }
  }, [token, serverUrl, authLoading, configLoading]);

  if (configLoading || authLoading) {
    return <Loading />;
  }

  return (
    <ErrorBoundary>
      <AlertProvider>
        <SafeAreaProvider>
          <StatusBar style="auto" />
          <Stack screenOptions={{ headerShown: false }}>
            <Stack.Screen name="index" />
            <Stack.Screen name="(onboarding)" />
            <Stack.Screen name="(tabs)" />
            {/* 聊天详情放在 Tabs 之外，进入后隐藏底部 Tab 栏 */}
            <Stack.Screen name="chat/[id]" options={{ animation: 'slide_from_right' }} />
            {/* 发布商品：从 Tab 栏中间按钮进入，整页覆盖 Tab 栏 */}
            <Stack.Screen name="publish/single" options={{ animation: 'slide_from_right' }} />
          </Stack>
        </SafeAreaProvider>
      </AlertProvider>
    </ErrorBoundary>
  );
}
