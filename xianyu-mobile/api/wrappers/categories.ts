import { getApiClient, extractError } from './client';
import { ApiError } from './errors';

/** 平台类目候选（与 Web 端分类推荐接口一致） */
export interface PlatformCategoryCandidate {
  cat_id?: string | null;
  cat_name?: string | null;
  channel_cat_id?: string | null;
  channel_cat_name?: string | null;
  leaf_id?: string | null;
  tb_cat_id?: string | null;
  path?: Array<Record<string, unknown>>;
  score?: number | null;
  is_selected?: boolean;
}

export interface PlatformCategoryPropertyOption {
  property_id: string;
  property_name: string;
  value_id?: string | null;
  value_name: string;
  properties?: string | null;
  channel_cat_id?: string | null;
  tb_cat_id?: string | null;
  is_selected?: boolean;
}

export interface PlatformCategoryProperty {
  property_id: string;
  property_name: string;
  input_word?: string | null;
  is_multiple?: boolean;
  is_decisive_property?: boolean;
  options: PlatformCategoryPropertyOption[];
}

/** 提交给平台的类目属性 */
export interface PlatformAttribute {
  property_id: string;
  property_name: string;
  value_id: string | null;
  value_name: string;
  text: string | null;
  properties: string | null;
}

export interface CategoryRecommendResult {
  candidates: PlatformCategoryCandidate[];
  properties: PlatformCategoryProperty[];
}

/** 按标题/描述推荐类目；传 cat_id 等字段时返回该分类下的平台属性 */
export async function recommendPlatformCategory(params: {
  title: string;
  description: string;
  account_id?: string;
  cat_id?: string | null;
  cat_name?: string | null;
  channel_cat_id?: string | null;
}): Promise<CategoryRecommendResult> {
  const client = await getApiClient();
  const { data, error } = (await (client.POST as any)(
    '/api/v1/product-publish/category/recommend',
    { body: params },
  )) as {
    data?: {
      success?: boolean;
      message?: string;
      data?: { candidates?: PlatformCategoryCandidate[]; properties?: PlatformCategoryProperty[] };
    };
    error?: unknown;
  };
  if (error) throw await extractError(error);
  if (!data?.success || !data.data) throw new ApiError(data?.message || '类目推荐失败', 0);
  return {
    candidates: data.data.candidates ?? [],
    properties: data.data.properties ?? [],
  };
}

/** 候选类目的展示名称 */
export function candidateLabel(candidate: PlatformCategoryCandidate): string {
  const direct = candidate.cat_name || candidate.channel_cat_name;
  if (direct) return direct;
  const fromPath = (candidate.path ?? [])
    .map((item) => String(item.name ?? item.cat_name ?? ''))
    .filter(Boolean)
    .join(' > ');
  return fromPath || '未命名类目';
}

/** 把属性选项转换为提交结构 */
export function attributeFromOption(
  property: PlatformCategoryProperty,
  option: PlatformCategoryPropertyOption,
): PlatformAttribute | null {
  const valueName = option.value_name?.trim();
  if (!valueName) return null;
  const valueId = option.value_id || null;
  return {
    property_id: property.property_id,
    property_name: property.property_name,
    value_id: valueId,
    value_name: valueName,
    text: valueName,
    properties:
      option.properties ||
      (valueId ? `${property.property_id}##${property.property_name}:${valueId}##${valueName}` : null),
  };
}
