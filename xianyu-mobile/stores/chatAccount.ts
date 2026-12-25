import AsyncStorage from '@react-native-async-storage/async-storage';
import { create } from 'zustand';

/** 上次选择的账号，重启后仍沿用，避免默认回到第一个账号 */
const STORAGE_KEY = 'chat.selectedAccountId';

/** 读取上次选择的账号 ID（没有记录时返回 null） */
export async function readStoredChatAccountId(): Promise<string | null> {
  try {
    return await AsyncStorage.getItem(STORAGE_KEY);
  } catch {
    return null;
  }
}

interface ChatAccountState {
  /** 消息页当前选中的闲鱼账号（跨页面共享，如「我发布的」默认按它筛选） */
  accountId: string | null;
  accountName: string | null;
  setAccount: (id: string | null, name: string | null) => void;
}

export const useChatAccountStore = create<ChatAccountState>((set) => ({
  accountId: null,
  accountName: null,
  setAccount: (accountId, accountName) => {
    set({ accountId, accountName });
    if (!accountId) return;
    // 持久化选择结果，下次启动优先恢复到该账号
    void AsyncStorage.setItem(STORAGE_KEY, accountId).catch(() => {});
  },
}));
