import AsyncStorage from '@react-native-async-storage/async-storage';
import * as SecureStore from 'expo-secure-store';
import { Platform } from 'react-native';

const IS_WEB = Platform.OS === 'web';

// Web 端没有安全存储，token 保存到 localStorage；原生端继续使用 SecureStore
async function getSecureItem(key: string): Promise<string | null> {
  if (IS_WEB) {
    try {
      return window.localStorage.getItem(key);
    } catch {
      return null;
    }
  }
  return SecureStore.getItemAsync(key);
}

async function setSecureItem(key: string, value: string): Promise<void> {
  if (IS_WEB) {
    try {
      window.localStorage.setItem(key, value);
    } catch {
      // 隐私模式/容量不足时忽略
    }
    return;
  }
  await SecureStore.setItemAsync(key, value);
}

async function deleteSecureItem(key: string): Promise<void> {
  if (IS_WEB) {
    try {
      window.localStorage.removeItem(key);
    } catch {
      // ignore
    }
    return;
  }
  await SecureStore.deleteItemAsync(key);
}

const PROFILES_KEY = 'server_profiles';
const ACTIVE_KEY = 'active_profile_index';
const TOKEN_KEY = 'auth_token';
const REFRESH_TOKEN_KEY = 'refresh_token';

export interface ServerProfile {
  name: string;
  url: string;
}

export async function getServerProfiles(): Promise<ServerProfile[]> {
  const raw = await AsyncStorage.getItem(PROFILES_KEY);
  return raw ? JSON.parse(raw) : [];
}

export async function addServerProfile(profile: ServerProfile): Promise<void> {
  const profiles = await getServerProfiles();
  profiles.push(profile);
  await AsyncStorage.setItem(PROFILES_KEY, JSON.stringify(profiles));
  // 自动激活新添加的 profile
  await setActiveProfileIndex(profiles.length - 1);
}

export async function getActiveProfileIndex(): Promise<number> {
  const raw = await AsyncStorage.getItem(ACTIVE_KEY);
  return raw ? parseInt(raw, 10) : -1;
}

export async function setActiveProfileIndex(index: number): Promise<void> {
  await AsyncStorage.setItem(ACTIVE_KEY, String(index));
}

/**
 * 网页端默认服务地址
 * - 生产（expo export 后由 nginx 托管 /m）：与主站同源，/api 由 nginx 反代
 * - 开发（expo start --web，8081 没有 /api 代理）：默认直连本机后端 8089，
 *   否则 API 请求会落到 expo 开发服务器并返回 index.html
 * - 可通过 EXPO_PUBLIC_API_BASE_URL 覆盖
 */
function getDefaultWebServerUrl(): string | null {
  if (typeof window === 'undefined') return null;
  const envUrl = process.env.EXPO_PUBLIC_API_BASE_URL;
  if (envUrl) return envUrl.replace(/\/$/, '');
  if (typeof __DEV__ !== 'undefined' && __DEV__) {
    return `${window.location.protocol}//${window.location.hostname}:8089`;
  }
  return window.location.origin;
}

export async function getServerUrl(): Promise<string | null> {
  const index = await getActiveProfileIndex();
  if (index < 0) {
    // 网页端默认与主站同源部署，无需先配置服务器地址
    if (IS_WEB) {
      return getDefaultWebServerUrl();
    }
    return null;
  }
  const profiles = await getServerProfiles();
  return profiles[index]?.url ?? null;
}

// 内存缓存：避免每个 API 请求都读 SecureStore（原生模块调用开销大）
let cachedToken: string | null | undefined; // undefined = 未加载
let cachedRefreshToken: string | null | undefined;

export async function getToken(): Promise<string | null> {
  if (cachedToken !== undefined) return cachedToken;
  cachedToken = await getSecureItem(TOKEN_KEY);
  return cachedToken;
}

export async function setToken(token: string): Promise<void> {
  cachedToken = token;
  await setSecureItem(TOKEN_KEY, token);
}

export async function getRefreshToken(): Promise<string | null> {
  if (cachedRefreshToken !== undefined) return cachedRefreshToken;
  cachedRefreshToken = await getSecureItem(REFRESH_TOKEN_KEY);
  return cachedRefreshToken;
}

export async function setRefreshToken(token: string): Promise<void> {
  cachedRefreshToken = token;
  await setSecureItem(REFRESH_TOKEN_KEY, token);
}

export async function clearTokens(): Promise<void> {
  cachedToken = null;
  cachedRefreshToken = null;
  await deleteSecureItem(TOKEN_KEY);
  await deleteSecureItem(REFRESH_TOKEN_KEY);
}
