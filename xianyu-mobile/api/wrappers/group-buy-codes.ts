import { getApiClient, extractError } from './client';
import { ApiError } from './errors';

// ---------------------------------------------------------------------------
// 团购券码（对齐 web src/api/groupBuyCodes.ts）
// 后端路由前缀: /api/v1/group-buy-codes
// 响应统一为 { success, message, data }，这里抽出 data；success=false 时抛 ApiError
// ---------------------------------------------------------------------------

const PREFIX = '/api/v1/group-buy-codes';

export type GroupBuyCodeStatus = 'available' | 'sending' | 'delivered' | 'refund_pending' | 'voided' | 'exported';

export interface GroupBuyCode {
  id: number;
  account_id: string;
  item_id: string;
  item_title: string;
  spec_name: string;
  spec_value: string;
  code: string;
  /** 券码平台简写（mt/dp/dy，空串=未指定） */
  platform: string;
  /** 二维码实际编码内容（抖音等平台用；空串=与券码相同） */
  qr_content: string;
  status: GroupBuyCodeStatus;
  remark: string;
  order_no: string;
  delivered_at: string | null;
  created_at: string | null;
}

export interface GroupBuyCodeQuery {
  page?: number;
  page_size?: number;
  account_id?: string;
  item_id?: string;
  status?: string;
  search?: string;
  /** 规格过滤：spec_name/spec_value 成对精确匹配 */
  spec_name?: string;
  spec_value?: string;
  /** 只取无规格券码 */
  unspec_only?: boolean;
  /** 按券码平台精确筛选 */
  platform?: string;
}

export interface GroupBuyCodePage {
  list: GroupBuyCode[];
  total: number;
}

/** 按 账号+商品+规格+状态 聚合行（「按商品汇总」视图用） */
export interface GroupBuyCodeSummaryRow {
  account_id: string;
  item_id: string;
  item_title: string;
  spec_name: string;
  spec_value: string;
  /** 券码平台（空串=未指定） */
  platform: string;
  status: GroupBuyCodeStatus;
  count: number;
}

export interface BatchImportResult {
  added: number;
  duplicated: number;
  invalid: number;
}

export interface BatchImportPayload {
  account_id: string;
  item_id: string;
  item_title?: string;
  remark?: string;
  /** 券码平台简写（mt/dp/dy），必填 */
  platform: string;
  /** 规格组合（多规格商品按规格分池导入，空=不区分规格） */
  spec_name?: string;
  spec_value?: string;
  /** 券码文本，一行一个 */
  codes: string;
}

export interface GroupBuyCodePreviewResult {
  code: string;
  /** base64 PNG，与发给买家的发货图一致 */
  image_base64: string;
  width: number;
  height: number;
}

/** 后端失败响应（success=false）转成抛错，调用方只需 try/catch */
function unwrap<T>(data: unknown): T {
  const body = (data ?? {}) as { success?: boolean; message?: string; data?: T };
  if (body.success === false) {
    throw new ApiError(body.message || '操作失败', 0);
  }
  return (body.data ?? (body as unknown)) as T;
}

/** 分页查询券码 */
export async function getGroupBuyCodes(params: GroupBuyCodeQuery = {}): Promise<GroupBuyCodePage> {
  const client = await getApiClient();
  const query: Record<string, string | number | boolean> = {};
  if (params.page) query.page = params.page;
  if (params.page_size) query.page_size = params.page_size;
  if (params.account_id) query.account_id = params.account_id;
  if (params.item_id) query.item_id = params.item_id;
  if (params.status) query.status = params.status;
  if (params.search) query.search = params.search;
  if (params.spec_name) query.spec_name = params.spec_name;
  if (params.spec_value) query.spec_value = params.spec_value;
  if (params.unspec_only) query.unspec_only = 'true';
  if (params.platform) query.platform = params.platform;

  const { data, error } = (await (client.GET as any)(PREFIX, { params: { query } })) as {
    data?: unknown;
    error?: unknown;
  };
  if (error) throw await extractError(error);
  const page = unwrap<GroupBuyCodePage>(data);
  return { list: page?.list ?? [], total: page?.total ?? 0 };
}

/** 按商品汇总：按 账号+商品+规格+状态 聚合各状态券码数量 */
export async function getGroupBuyCodeSummary(): Promise<GroupBuyCodeSummaryRow[]> {
  const client = await getApiClient();
  const { data, error } = (await (client.GET as any)(`${PREFIX}/summary`)) as {
    data?: unknown;
    error?: unknown;
  };
  if (error) throw await extractError(error);
  const rows = unwrap<GroupBuyCodeSummaryRow[]>(data);
  return Array.isArray(rows) ? rows : [];
}

/** 查询指定商品当前可用的券码 */
export async function getAvailableGroupBuyCodes(accountId: string, itemId: string): Promise<GroupBuyCode[]> {
  const client = await getApiClient();
  const { data, error } = (await (client.GET as any)(`${PREFIX}/available`, {
    params: { query: { account_id: accountId, item_id: itemId } },
  })) as { data?: unknown; error?: unknown };
  if (error) throw await extractError(error);
  const list = unwrap<GroupBuyCode[]>(data);
  return Array.isArray(list) ? list : [];
}

/** 按账号 + 商品批量导入券码（一行一个） */
export async function batchImportGroupBuyCodes(payload: BatchImportPayload): Promise<BatchImportResult> {
  const client = await getApiClient();
  const { data, error } = (await (client.POST as any)(`${PREFIX}/batch-import`, {
    body: payload,
  })) as { data?: unknown; error?: unknown };
  if (error) throw await extractError(error);
  return unwrap<BatchImportResult>(data);
}

/** 删除券码（已核销/已作废的不可删除） */
export async function deleteGroupBuyCode(id: number): Promise<void> {
  const client = await getApiClient();
  const { data, error } = (await (client.DELETE as any)(`${PREFIX}/${id}`)) as {
    data?: unknown;
    error?: unknown;
  };
  if (error) throw await extractError(error);
  unwrap<unknown>(data);
}

/** 批量删除券码，已核销的自动跳过 */
export async function batchDeleteGroupBuyCodes(ids: number[]): Promise<{ deleted: number; skipped: number }> {
  const client = await getApiClient();
  const { data, error } = (await (client.POST as any)(`${PREFIX}/batch-delete`, {
    body: { ids },
  })) as { data?: unknown; error?: unknown };
  if (error) throw await extractError(error);
  return unwrap<{ deleted: number; skipped: number }>(data);
}

/** 人工审核退款待审核券码：approve-通过退回可用池，void-作废（保留发放记录） */
export async function reviewRefundCode(id: number, action: 'approve' | 'void'): Promise<string> {
  const client = await getApiClient();
  const { data, error } = (await (client.POST as any)(`${PREFIX}/${id}/refund-review`, {
    body: { action },
  })) as { data?: unknown; error?: unknown };
  if (error) throw await extractError(error);
  const body = (data ?? {}) as { message?: string };
  unwrap<unknown>(data);
  return body.message || '';
}

/** 单张券码的发送结果 */
export interface SendCodeResultItem {
  id: number;
  code: string;
  success: boolean;
  message: string;
  image_url?: string;
  message_id?: string;
}

/** 按订单发码发券的响应数据 */
export interface SendCodesData {
  results: SendCodeResultItem[];
  success_count: number;
  fail_count: number;
  order_confirmed?: boolean;
  order_confirm_note?: string;
}

export interface SendGroupBuyCodesPayload {
  account_id: string;
  cid: string;
  to_user_id: string;
  code_ids: number[];
  item_id?: string;
  order_no?: string;
}

/**
 * 按订单发码发券：手动选择多张券码发送给买家并绑定订单。
 * 全部发送成功且绑定订单时会自动确认发货；有一张失败时返回已发送/失败统计。
 */
export async function sendGroupBuyCodes(
  payload: SendGroupBuyCodesPayload,
): Promise<{ success: boolean; message: string; data?: SendCodesData }> {
  const client = await getApiClient();
  const { data, error } = (await (client.POST as any)(`${PREFIX}/send`, {
    body: payload,
  })) as { data?: unknown; error?: unknown };
  if (error) throw await extractError(error);
  const body = (data ?? {}) as { success?: boolean; message?: string; data?: SendCodesData };
  if (body.success === false) {
    throw new ApiError(body.message || '发送失败', 0);
  }
  return {
    success: true,
    message: body.message || '发送完成',
    data: body.data,
  };
}

/** 按券码 ID 预览票夹图：按券码绑定的账号+商品+规格渲染（不领码、不核销） */
export async function previewGroupBuyCodeImage(codeId: number, platformName?: string): Promise<GroupBuyCodePreviewResult> {
  const client = await getApiClient();
  const { data, error } = (await (client.POST as any)(`${PREFIX}/${codeId}/preview-image`, {
    body: platformName === undefined ? {} : { platform_name: platformName },
  })) as { data?: unknown; error?: unknown };
  if (error) throw await extractError(error);
  return unwrap<GroupBuyCodePreviewResult>(data);
}

/** 券码图片被下载/复制后标记为已导出（不再参与自动发货和手动发码），仅待使用券码可标记；返回提示文案 */
export async function exportGroupBuyCode(codeId: number): Promise<string> {
  const client = await getApiClient();
  const { data, error } = (await (client.POST as any)(`${PREFIX}/${codeId}/export`, {
    body: {},
  })) as { data?: unknown; error?: unknown };
  if (error) throw await extractError(error);
  const body = (data ?? {}) as { message?: string };
  unwrap<unknown>(data);
  return body.message || '';
}

/** 退款记录（退款审核弹窗展示平台退款理由用） */
export interface RefundRecord {
  refundId: string;
  reasonText: string;
  statusDesc: string;
}

/** 查询订单的退款记录 */
export async function getRefundRecord(orderNo: string): Promise<RefundRecord[]> {
  const client = await getApiClient();
  const { data, error } = (await (client.GET as any)(`/api/v1/orders/refund-record/${orderNo}`)) as {
    data?: unknown;
    error?: unknown;
  };
  if (error) throw await extractError(error);
  const body = unwrap<{ refunds?: RefundRecord[] }>(data);
  return Array.isArray(body?.refunds) ? body.refunds : [];
}
