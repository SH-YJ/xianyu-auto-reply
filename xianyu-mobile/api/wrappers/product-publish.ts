import { getApiClient } from './client';

const PREFIX = '/api/v1/product-publish';

/** 解开 {success, message, data} 信封（后端业务失败也返回 HTTP 200，靠 success 区分） */
function unwrapData<T>(body: unknown): T {
  if (body && typeof body === 'object' && 'success' in body && 'data' in body) {
    const obj = body as { success: unknown; data: unknown };
    if (obj.success === true || obj.success === 'true') return obj.data as T;
    const msg = (body as { message?: string }).message || '操作失败';
    throw new Error(msg);
  }
  return body as T;
}

/** 从本地 uri 推断扩展名与 MIME 类型 */
function mimeFromUri(uri: string): { name: string; type: string } {
  const ext = (uri.split('.').pop() || 'jpg').toLowerCase().split('?')[0];
  const typeMap: Record<string, string> = {
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    png: 'image/png',
    gif: 'image/gif',
    webp: 'image/webp',
    heic: 'image/heic',
    bmp: 'image/bmp',
  };
  return { name: `image.${ext}`, type: typeMap[ext] || 'image/jpeg' };
}

export interface UploadedImages {
  paths: string[];
  urls: string[];
}

/** 账号发布能力（鱼小铺 / 普通卖家） */
export interface PublishAccountCapability {
  account_id: string;
  is_fish_shop: boolean;
  support_sku_or_inventory?: boolean;
  commission_config?: {
    title?: string;
    tips?: string;
    percent?: string;
    max_commission?: string;
  };
}

/** 单品发布载荷（对齐后端 PublishSingleRequest） */
export interface PublishSinglePayload {
  account_id: string;
  title: string;
  description: string;
  price: number;
  original_price?: number | null;
  category?: string | null;
  platform_category_id?: string | null;
  platform_category_name?: string | null;
  platform_channel_category_id?: string | null;
  platform_channel_category_name?: string | null;
  platform_leaf_id?: string | null;
  platform_tb_category_id?: string | null;
  platform_category_path?: { id: string; name: string }[];
  platform_attributes?: Record<string, unknown>[];
  category_source?: 'manual' | 'recommendation';
  /** 后端会把 /static/... 或本地绝对路径解析为可上传文件 */
  images: string[];
  videos?: Record<string, unknown>[];
  quantity?: number;
  stock?: number;
  specifications?: Record<string, unknown>[];
  sku_rows?: Record<string, unknown>[];
  address?: string | null;
  address_expected_text?: string | null;
  delivery_method?: 'express' | 'pickup';
  shipping_method?: 'free' | 'distance' | 'fixed' | 'template' | 'none';
  support_pickup?: boolean;
  postage?: number;
  brand?: string | null;
  condition?: string;
}

export interface PublishSingleResult {
  success: boolean;
  message: string;
  item_url?: string | null;
  item_id?: string | null;
  sync_status?: 'success' | 'failed' | 'skipped';
  sync_message?: string | null;
  sync_total_count?: number;
  sync_saved_count?: number;
}

/** 查询账号是否开通鱼小铺及其发布能力 */
export async function getPublishAccountCapability(
  accountId: string,
): Promise<PublishAccountCapability> {
  const client = await getApiClient();
  const { data, error } = (await (client.GET as any)(
    `${PREFIX}/accounts/${encodeURIComponent(accountId)}/capability`,
  )) as { data?: unknown; error?: unknown };
  if (error) throw new Error(extractMessage(error));
  return unwrapData<PublishAccountCapability>(data);
}

/**
 * 单品发布（同步调用闲鱼发布接口）。
 * 业务失败也返回 HTTP 200，因此不抛错，由调用方展示 success/message。
 */
export async function publishSingle(payload: PublishSinglePayload): Promise<PublishSingleResult> {
  const client = await getApiClient();
  const { data, error } = (await (client.POST as any)(`${PREFIX}/publish/single`, {
    body: payload,
  })) as { data?: unknown; error?: unknown };
  if (error) throw new Error(extractMessage(error));
  const body = data as
    | {
        success?: boolean;
        message?: string;
        data?: Omit<PublishSingleResult, 'success' | 'message'>;
      }
    | undefined;
  if (!body) throw new Error('发布请求失败');
  return {
    success: body.success === true,
    message: body.message || (body.success ? '商品发布成功' : '发布失败'),
    ...(body.data ?? {}),
  };
}

function extractMessage(error: unknown): string {
  if (typeof error === 'object' && error) {
    const detail = (error as { detail?: unknown }).detail;
    if (typeof detail === 'string' && detail) return detail;
    const message = (error as { message?: unknown }).message;
    if (typeof message === 'string' && message) return message;
  }
  return '请求失败';
}

/**
 * 上传商品兜底图片（multipart/form-data，字段名 files，多文件）。
 * 返回 {paths, urls}，提交任务时取 urls 填入 material_defaults.images
 * （与 web AiListingTaskPanel 一致：images 存预览 url）。
 * RN FormData 文件字段需 { uri, name, type }，openapi-fetch 识别 FormData 后交由 fetch 自动设置 boundary。
 */
export async function uploadProductImages(uris: string[]): Promise<UploadedImages> {
  if (uris.length === 0) return { paths: [], urls: [] };

  const client = await getApiClient();

  const formData = new FormData();
  uris.forEach((uri) => {
    const { name, type } = mimeFromUri(uri);
    formData.append('files', { uri, name, type } as any);
  });

  const { data } = (await (client.POST as any)(`${PREFIX}/upload/images`, {
    body: formData,
  })) as { data?: unknown };

  return unwrapData<UploadedImages>(data);
}
