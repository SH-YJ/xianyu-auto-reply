import { getApiClient } from './client';

// ---------------------------------------------------------------------------
// 商品素材库（对齐 web src/api/productPublish.ts 的素材库接口）
// 后端路由前缀: /api/v1/product-publish
// ---------------------------------------------------------------------------

const PREFIX = '/api/v1/product-publish';

/** 素材视频 */
export interface MaterialVideo {
  file_id?: string;
  url?: string;
  path?: string;
  name?: string;
  size?: number;
  cover?: string;
}

/** 素材实体（列表接口返回完整字段，此处只声明移动端用到的部分） */
export interface ProductMaterial {
  id: number;
  title: string;
  description: string;
  price: number;
  price_mode: 'fixed' | 'random';
  price_min?: number | null;
  price_max?: number | null;
  original_price?: number | null;
  category?: string | null;
  platform_category_id?: string | null;
  platform_category_name?: string | null;
  platform_category_path?: { id?: string; name?: string }[];
  platform_attributes?: { name?: string; value?: unknown; attr_name?: string; attr_value?: unknown }[];
  images: string[];
  videos?: MaterialVideo[];
  quantity: number;
  condition: string;
  created_at?: string;
  [key: string]: unknown;
}

export interface MaterialListResult {
  list: ProductMaterial[];
  total: number;
  page: number;
  page_size: number;
  total_pages: number;
}

/** 新建 / 更新素材的提交参数 */
export interface MaterialPayload {
  title: string;
  description: string;
  price: number;
  price_mode?: 'fixed' | 'random';
  price_min?: number | null;
  price_max?: number | null;
  original_price?: number | null;
  category?: string | null;
  condition?: string;
  quantity?: number;
  images: string[];
  videos?: MaterialVideo[];
  [key: string]: unknown;
}

type ApiBody<T> = { success?: boolean; message?: string; data?: T };

/** 分页查询素材列表 */
export async function getMaterials(
  page: number,
  pageSize: number,
  filters?: { title?: string; category?: string; condition?: string },
): Promise<MaterialListResult> {
  const client = await getApiClient();
  const query: Record<string, string | number> = { page, page_size: pageSize };
  if (filters?.title?.trim()) query.title = filters.title.trim();
  if (filters?.category?.trim()) query.category = filters.category.trim();
  if (filters?.condition) query.condition = filters.condition;
  const { data, error } = (await (client.GET as any)(`${PREFIX}/materials`, {
    params: { query },
  })) as { data?: ApiBody<MaterialListResult>; error?: unknown };
  if (error) throw new Error(extractMessage(error));
  if (!data?.success || !data.data) throw new Error(data?.message || '加载素材失败');
  return data.data;
}

/** 新建素材 */
export async function createMaterial(payload: MaterialPayload): Promise<void> {
  const client = await getApiClient();
  const { data, error } = (await (client.POST as any)(`${PREFIX}/materials`, {
    body: payload,
  })) as { data?: ApiBody<unknown>; error?: unknown };
  if (error) throw new Error(extractMessage(error));
  if (data?.success === false) throw new Error(data.message || '保存素材失败');
}

/** 更新素材 */
export async function updateMaterial(id: number, payload: Partial<MaterialPayload>): Promise<void> {
  const client = await getApiClient();
  const { data, error } = (await (client.PUT as any)(`${PREFIX}/materials/${id}`, {
    body: payload,
  })) as { data?: ApiBody<unknown>; error?: unknown };
  if (error) throw new Error(extractMessage(error));
  if (data?.success === false) throw new Error(data.message || '保存素材失败');
}

/** 删除素材 */
export async function deleteMaterial(id: number): Promise<void> {
  const client = await getApiClient();
  const { data, error } = (await (client.DELETE as any)(`${PREFIX}/materials/${id}`)) as {
    data?: ApiBody<unknown>;
    error?: unknown;
  };
  if (error) throw new Error(extractMessage(error));
  if (data?.success === false) throw new Error(data.message || '删除素材失败');
}

/** 批量删除素材 */
export async function batchDeleteMaterials(ids: number[]): Promise<void> {
  const client = await getApiClient();
  const { data, error } = (await (client.POST as any)(`${PREFIX}/materials/batch-delete`, {
    body: { ids },
  })) as { data?: ApiBody<unknown>; error?: unknown };
  if (error) throw new Error(extractMessage(error));
  if (data?.success === false) throw new Error(data.message || '批量删除失败');
}

/** 素材价格文案：随机价格显示区间 */
export function formatMaterialPrice(material: ProductMaterial): string {
  const fmt = (value?: number | null) =>
    typeof value === 'number' ? `¥${value.toFixed(2).replace(/\.00$/, '')}` : '';
  if (material.price_mode === 'random' && material.price_min != null && material.price_max != null) {
    return `${fmt(material.price_min)} ~ ${fmt(material.price_max)}`;
  }
  return fmt(material.price);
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
