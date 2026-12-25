import { getApiClient, extractError } from './client';
import { ApiError } from './errors';
import { getServerUrl, getToken } from '@/lib/config';

// ---------------------------------------------------------------------------
// 鱼小铺商品改价 / 编辑（卖家视角）
// 后端路由前缀: /api/v1/items
// ---------------------------------------------------------------------------

/** 单规格改价请求 */
export interface ItemPriceUpdate {
  price: number;
  quantity: number;
}

/** 多规格改价请求 */
export interface ItemSkuPrice {
  sku_id: string;
  price: number;
  quantity: number;
}

export interface ItemPriceUpdateMulti {
  skus: ItemSkuPrice[];
}

/** 商品编辑表单（seller-detail 回填 + seller-edit 提交） */
export interface SellerItemForm {
  title: string;
  description: string;
  price: number;
  original_price?: number | null;
  images: string[];
  videos?: SellerVideo[];
  specifications?: Array<Record<string, unknown>>;
  sku_rows?: Array<Record<string, unknown>>;
  quantity: number;
  address?: string | null;
  address_expected_text?: string | null;
  delivery_method?: 'express' | 'pickup';
  shipping_method?: 'free' | 'distance' | 'fixed' | 'template' | 'none';
  support_pickup?: boolean;
  postage?: number;
  brand?: string | null;
  condition?: string | null;
  platform_title?: string;
  platform_category_id?: string | null;
  platform_category_name?: string | null;
  platform_channel_category_id?: string | null;
  platform_channel_category_name?: string | null;
  platform_leaf_id?: string | null;
  platform_tb_category_id?: string | null;
  /** 平台类目属性（成色、品牌等），编辑时原样回传 */
  platform_attributes?: Array<Record<string, unknown>>;
}

/** 提交给 seller-edit 的完整载荷 */
export type SellerItemEditPayload = SellerItemForm;

/** 统一解包 { success, data } 包裹格式 */
function unwrap<T>(data: unknown): T | null {
  if (data && typeof data === 'object') {
    const obj = data as Record<string, unknown>;
    if ('data' in obj && obj.data != null) return obj.data as T;
    if ('success' in obj && obj.success === false) return null;
  }
  return (data as T) ?? null;
}

/**
 * 商品改价（单规格传 price+quantity，多规格传 skus 数组）
 */
export async function updateItemPrice(
  cookieId: string,
  itemId: string,
  payload: ItemPriceUpdate | ItemPriceUpdateMulti,
): Promise<{ success: boolean; message?: string }> {
  const client = await getApiClient();
  const { data, error } = (await (client.PUT as any)(
    `/api/v1/items/${encodeURIComponent(cookieId)}/${encodeURIComponent(itemId)}/price`,
    { body: payload },
  )) as { data?: { success?: boolean; message?: string }; error?: unknown };
  if (error) throw await extractError(error);
  return { success: data?.success ?? true, message: data?.message };
}

/**
 * 获取平台编辑详情（用于编辑表单回填）
 * 仅 is_seller_item=true 的商品可用
 */
export async function getSellerItemDetail(
  cookieId: string,
  itemId: string,
): Promise<{ form: Partial<SellerItemForm> }> {
  const client = await getApiClient();
  const { data, error } = (await (client.GET as any)(
    `/api/v1/items/${encodeURIComponent(cookieId)}/${encodeURIComponent(itemId)}/seller-detail`,
  )) as { data?: unknown; error?: unknown };
  if (error) throw await extractError(error);
  const body = unwrap<{ form?: Partial<SellerItemForm> }>(data);
  if (!body) throw new Error('获取商品编辑详情失败');
  return body as { form: Partial<SellerItemForm> };
}

/**
 * 提交平台编辑（全量覆盖式提交）
 * 成功后后端自动重新同步该账号商品
 */
export async function updateSellerItem(
  cookieId: string,
  itemId: string,
  form: SellerItemEditPayload,
): Promise<{ success: boolean; message?: string }> {
  const client = await getApiClient();
  const { data, error } = (await (client.PUT as any)(
    `/api/v1/items/${encodeURIComponent(cookieId)}/${encodeURIComponent(itemId)}/seller-edit`,
    { body: form },
  )) as { data?: { success?: boolean; message?: string }; error?: unknown };
  if (error) throw await extractError(error);
  return { success: data?.success ?? true, message: data?.message };
}

/** 平台视频 / 本地上传视频的统一结构 */
export interface SellerVideo {
  file_id?: string;
  url?: string;
  path?: string;
  name?: string;
  size?: number;
  cover?: string;
  width?: number;
  height?: number;
  duration?: number;
}

type UploadFile = { uri: string; name: string; type: string; file?: Blob };

/** multipart 上传（图片/视频共用） */
async function postProductFiles(path: string, files: UploadFile[]): Promise<Record<string, unknown>> {
  const baseUrl = await getServerUrl();
  const token = await getToken();
  const form = new FormData();
  files.forEach((item, index) => {
    if (item.file) {
      form.append('files', item.file);
      return;
    }
    form.append(
      'files',
      { uri: item.uri, name: item.name || `file-${index}`, type: item.type } as unknown as Blob,
    );
  });

  const response = await fetch(`${baseUrl}/api/v1/product-publish${path}`, {
    method: 'POST',
    headers: token ? { Authorization: `Bearer ${token}` } : undefined,
    body: form,
  });
  const body = (await response.json().catch(() => null)) as
    | { success?: boolean; message?: string; data?: Record<string, unknown> }
    | null;
  if (!response.ok || !body?.success || !body.data) {
    throw new ApiError(body?.message || `上传失败 (${response.status})`, response.status);
  }
  return body.data;
}

/**
 * 上传商品图片（最多 9 张）。
 * 返回的 url 可直接填入编辑表单，`/static/...` 由后端落盘解析。
 */
export async function uploadSellerImages(files: UploadFile[]): Promise<string[]> {
  const data = await postProductFiles('/upload/images', files);
  const urls = data.urls;
  if (!Array.isArray(urls) || urls.length === 0) throw new ApiError('图片上传失败', 0);
  return urls as string[];
}

/** 上传商品视频（最多 3 个），返回视频对象用于表单回填 */
export async function uploadSellerVideos(files: UploadFile[]): Promise<SellerVideo[]> {
  const data = await postProductFiles('/upload/videos', files);
  const videos = data.videos;
  if (!Array.isArray(videos) || videos.length === 0) throw new ApiError('视频上传失败', 0);
  return videos as SellerVideo[];
}

/** 成本价仅存本地商品表，不提交到闲鱼平台 */
export async function updateItemCostPrice(
  cookieId: string,
  itemId: string,
  costPrice: string,
): Promise<void> {
  const client = await getApiClient();
  const { data, error } = (await (client.PUT as any)(
    `/api/v1/items/${encodeURIComponent(cookieId)}/${encodeURIComponent(itemId)}`,
    { body: { cost_price: costPrice } },
  )) as { data?: { success?: boolean; message?: string }; error?: unknown };
  if (error) throw await extractError(error);
  if (data && data.success === false) throw new ApiError(data.message || '成本价保存失败', 0);
}

/**
 * 商品批量删除（平台删除 + 本地记录清理）
 * 返回新增的 local_deleted_count / local_failed_ids 供 UI 展示
 */
export async function batchDeleteItems(
  cookieId: string,
  itemIds: string[],
): Promise<{ success: boolean; message?: string; local_deleted_count?: number; local_failed_ids?: string[] }> {
  const client = await getApiClient();
  const { data, error } = (await (client.POST as any)(
    '/api/v1/items/batch-delete-xianyu',
    { body: { cookie_id: cookieId, item_ids: itemIds } },
  )) as {
    data?: {
      success?: boolean;
      message?: string;
      local_deleted_count?: number;
      local_failed_ids?: string[];
    };
    error?: unknown;
  };
  if (error) throw await extractError(error);
  return {
    success: data?.success ?? true,
    message: data?.message,
    local_deleted_count: data?.local_deleted_count,
    local_failed_ids: data?.local_failed_ids,
  };
}
