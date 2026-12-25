import { getApiClient } from './client';

// ---------------------------------------------------------------------------
// 闲鱼已发布商品列表（对齐 web src/api/items.ts 的 getItemsPaginated）
// 后端路由前缀: /api/v1/items
// ---------------------------------------------------------------------------

const PREFIX = '/api/v1/items';

/** 多规格商品的价格/库存明细（来自列表 item_sku_list） */
export interface XianyuSku {
  sku_id: string;
  label: string;
  price: string;
  quantity: string;
}

/** 已发布商品（列表展示所需字段，原始响应字段更全，此处只取展示用） */
export interface XianyuItem {
  id: string | number;
  cookie_id: string;
  item_id: string;
  title: string;
  price: string;
  status: string; // item_status_desc，鱼小铺商品的状态文案（普通账号为空）
  /** 本地在售状态：on_sale-在售，off_shelf-已下架 */
  status_raw: 'on_sale' | 'off_shelf';
  /** 上架时间（鱼小铺商品返回，普通账号为空） */
  shelf_time: string;
  quantity: string | number | null;
  /** 本地成本价（仅本地，用于利润计算） */
  cost_price: string;
  /** 主图 URL：从 item_detail（平台商品 JSON）解析，缺失为 null */
  image: string | null;
  /** 规格明细：有值即多规格商品，调价按 sku 提交 */
  sku_list: XianyuSku[];
  is_seller_item: boolean;
  created_at?: string;
}

export interface XianyuItemsPage {
  items: XianyuItem[];
  total: number;
  page: number;
  page_size: number;
  total_pages: number;
}

/**
 * 从 item_detail（平台商品 JSON 字符串）解析主图 URL。
 * 兼容三种结构：detail.image_url / detail.pic_info.picUrl 等 / imageInfoDOList（major=true 为主图）。
 */
function extractImage(itemDetail: unknown): string | null {
  if (typeof itemDetail !== 'string' || !itemDetail) return null;
  try {
    const parsed = JSON.parse(itemDetail) as Record<string, unknown>;

    let url: unknown = parsed.image_url;
    if (!url && parsed.pic_info && typeof parsed.pic_info === 'object') {
      const picInfo = parsed.pic_info as Record<string, unknown>;
      for (const key of ['picUrl', 'url', 'imageUrl', 'pic_url']) {
        if (picInfo[key]) {
          url = picInfo[key];
          break;
        }
      }
    }
    if (!url && Array.isArray(parsed.imageInfoDOList)) {
      const entries = parsed.imageInfoDOList as Array<Record<string, unknown>>;
      const major = entries.find(
        (e) => typeof e === 'object' && e && String(e.major).toLowerCase() === 'true' && e.url,
      );
      const anyImg = entries.find((e) => typeof e === 'object' && e && e.url);
      url = (major || anyImg)?.url;
    }

    return typeof url === 'string' && url ? normalizeImageUrl(url) : null;
  } catch {
    return null;
  }
}

/** 协议相对地址补 https；alicdn 的 http 图片在 https 页面会被拦截 */
function normalizeImageUrl(url: string): string {
  let next = url.trim();
  if (next.startsWith('//')) next = `https:${next}`;
  if (next.startsWith('http://') && next.includes('alicdn.com')) {
    next = `https://${next.slice('http://'.length)}`;
  }
  return next;
}

function mapSkuList(raw: unknown): XianyuSku[] {
  if (!Array.isArray(raw)) return [];
  return (raw as Array<Record<string, unknown>>).map((sku) => {
    const specs = Array.isArray(sku.specs) ? (sku.specs as Array<Record<string, unknown>>) : [];
    return {
      sku_id: String(sku.sku_id ?? ''),
      label:
        specs
          .map((spec) => `${spec.name ?? ''}：${spec.value ?? ''}`)
          .filter((text) => text !== '：')
          .join('，') || String(sku.sku_id ?? ''),
      price: sku.price != null ? String(sku.price) : '',
      quantity: sku.quantity != null ? String(sku.quantity) : '',
    };
  });
}

function mapItem(raw: Record<string, unknown>): XianyuItem {
  return {
    id: raw.id as string | number,
    cookie_id: (raw.cookie_id as string) ?? '',
    item_id: (raw.item_id as string) ?? '',
    title: (raw.item_title as string) || (raw.title as string) || '',
    price: (raw.item_price as string) || (raw.price as string) || '',
    status: (raw.item_status_desc as string) ?? '',
    status_raw: (raw.item_status as string) === 'off_shelf' ? 'off_shelf' : 'on_sale',
    shelf_time: (raw.item_shelf_time as string) ?? '',
    quantity: (raw.item_quantity ?? null) as string | number | null,
    cost_price: (raw.cost_price as string) ?? '0.00',
    image: extractImage(raw.item_detail),
    sku_list: mapSkuList(raw.item_sku_list),
    is_seller_item: Boolean(raw.is_seller_item),
    created_at: raw.created_at as string | undefined,
  };
}

/**
 * 获取闲鱼已发布商品列表（分页）。
 * 后端: GET /api/v1/items/paginated?page&page_size&cookie_id
 * 响应: { success, data: Item[], total, page, page_size, total_pages }
 * cookieId 为空时返回当前权限范围内所有账号的商品。
 */
export async function getXianyuItems(
  page: number = 1,
  pageSize: number = 20,
  cookieId?: string,
  itemStatus?: 'on_sale' | 'off_shelf',
): Promise<XianyuItemsPage> {
  const client = await getApiClient();
  const query: Record<string, string | number> = { page, page_size: pageSize };
  if (cookieId) query.cookie_id = cookieId;
  if (itemStatus) query.item_status = itemStatus;

  const { data } = (await (client.GET as any)(`${PREFIX}/paginated`, {
    params: { query },
  })) as { data?: unknown; error?: unknown };

  const body = (data ?? {}) as Record<string, unknown>;
  // 后端响应为 { success, data: [...], total, ... }；兼容裸数组与 { items: [...] }
  const rawList = Array.isArray(body.data)
    ? (body.data as Record<string, unknown>[])
    : Array.isArray(body)
      ? (body as Record<string, unknown>[])
      : Array.isArray((body as Record<string, unknown>).items)
        ? ((body as Record<string, unknown>).items as Record<string, unknown>[])
        : [];

  const total = typeof body.total === 'number' ? body.total : rawList.length;
  return {
    items: rawList.map(mapItem),
    total,
    page: typeof body.page === 'number' ? body.page : page,
    page_size: typeof body.page_size === 'number' ? body.page_size : pageSize,
    total_pages:
      typeof body.total_pages === 'number'
        ? body.total_pages
        : total > 0 ? Math.ceil(total / pageSize) : 0,
  };
}
