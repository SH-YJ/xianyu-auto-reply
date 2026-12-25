import AsyncStorage from '@react-native-async-storage/async-storage';

// 聊天买家备注（本地存储）：按 账号ID + 买家ID 保存，仅影响本机展示。
const STORAGE_KEY = 'chat_buyer_remarks';

export type BuyerRemarkMap = Record<string, string>;

/** 备注映射键：同一买家在不同卖家账号下互不影响 */
export function buyerRemarkKey(accountId: string, buyerId: string): string {
  return `${accountId}:${buyerId}`;
}

/** 读取全部买家备注（读取/解析失败返回空映射，不影响聊天页加载） */
export async function getAllBuyerRemarks(): Promise<BuyerRemarkMap> {
  try {
    const raw = await AsyncStorage.getItem(STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const result: BuyerRemarkMap = {};
    Object.entries(parsed as Record<string, unknown>).forEach(([key, value]) => {
      if (typeof value === 'string' && value) result[key] = value;
    });
    return result;
  } catch {
    return {};
  }
}

/** 获取某个会话买家的备注 */
export async function getBuyerRemark(accountId: string, buyerId: string): Promise<string> {
  if (!accountId || !buyerId) return '';
  const map = await getAllBuyerRemarks();
  return map[buyerRemarkKey(accountId, buyerId)] || '';
}

/** 保存买家备注；传空字符串表示清除备注 */
export async function saveBuyerRemark(
  accountId: string,
  buyerId: string,
  remark: string,
): Promise<void> {
  if (!accountId || !buyerId) return;
  const map = await getAllBuyerRemarks();
  const key = buyerRemarkKey(accountId, buyerId);
  const value = remark.trim();
  if (value) map[key] = value;
  else delete map[key];
  await AsyncStorage.setItem(STORAGE_KEY, JSON.stringify(map));
}
