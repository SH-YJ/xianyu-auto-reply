import { getApiClient, extractError } from './client';
import { ApiError } from './errors';

/** 高德输入提示返回的地址候选（与 Web 端 AddressPickerModal 使用同一接口） */
export interface AmapInputTip {
  id: string;
  name: string;
  district: string;
  adcode: string;
  location: string;
  address: string;
  typecode: string;
  city: string;
  search_keyword: string;
  expected_text: string;
}

/** 按关键词搜索宝贝所在地 */
export async function searchAmapInputTips(
  keywords: string,
  city = '全国',
): Promise<AmapInputTip[]> {
  const client = await getApiClient();
  const { data, error } = (await (client.GET as any)(
    '/api/v1/product-publish/addresses/input-tips',
    { params: { query: { keywords, city } } },
  )) as {
    data?: { success?: boolean; message?: string; data?: { tips?: AmapInputTip[] } };
    error?: unknown;
  };
  if (error) throw await extractError(error);
  if (!data?.success) throw new ApiError(data?.message || '所在地搜索失败', 0);
  return data.data?.tips ?? [];
}
