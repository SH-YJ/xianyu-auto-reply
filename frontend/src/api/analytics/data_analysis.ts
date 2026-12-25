/**
 * 数据分析API
 *
 * 提供卖家数据概览接口调用
 */
import { post } from '@/utils/request'

const DATA_ANALYSIS_PREFIX = '/api/v1/data-analysis'

/** 卖家数据概览请求参数 */
export interface SellerSummaryRequest {
  account_id: number
  date_type: 'recent1d' | 'recent7d' | 'recent30d' | 'customDate'
  date_range?: string
}

/** Banner数据项 */
export interface BannerDataItem {
  name: string
  cycle: string
  data: number
  dataFormat: string
  dataStr: string
  decimal: boolean
  lastData?: number
  lastDataFormat?: string
  lastDataStr?: string
  ratio?: number
  ratioFormat?: string
  extendInfo?: Record<string, string>
}

/** 图表数据项（每日数据） */
export interface GraphDataItem {
  ds: string
  payAmt: number
  payOrdCnt: number
  payByrCnt: number
  showPv: number
  showUv: number
  ipv: number
  ipvUv: number
  vstPv: number
  vstUv: number
  chatUv: number
  aov: number
  rfdAmt: number
  rfdOrdCnt: number
  showItmCnt: number
  ipvItmCnt: number
  stItmCnt: number
  uctr: number
  onlCnt: number
  rptOrdCnt: number
  rptByrCnt: number
  rpr: number
  fstByrPayAmt: number
  rptByrPayAmt: number
  showPvCmpPctl: number
  payOrdCntCmpPctl: number
  rep3minUvRate: number
  [key: string]: number | string
}

/** 卖家数据概览响应数据 */
export interface SellerSummaryData {
  code: string
  data: {
    graphBannerBenchData: {
      bannerDataList: BannerDataItem[]
      graphDataList: GraphDataItem[]
    }
  }
  extendInfo?: {
    realDateRange?: string[]
  }
  msg: string
}

/** API响应格式 */
export interface SellerSummaryResponse {
  success: boolean
  message: string | null
  data: SellerSummaryData | null
}

/**
 * 获取卖家数据概览
 */
export const getSellerSummary = async (
  payload: SellerSummaryRequest,
): Promise<SellerSummaryResponse> => {
  return post<SellerSummaryResponse>(`${DATA_ANALYSIS_PREFIX}/seller-summary`, payload)
}


/** 流量分布请求参数 */
export interface BrowseSummaryRequest {
  account_id: number
  date_type: 'recent1d' | 'recent7d' | 'recent30d' | 'customDate'
  date_range?: string
}

/** 分布数据项 */
export interface ProfileItem {
  profileCode: string
  profileVal: string
  usrRatio: number
  usrRatioFormat: string
}

/** 流量分布响应数据 */
export interface BrowseSummaryData {
  sceneSourceList: ProfileItem[]
  itemCateList: ProfileItem[]
  buyerActiveList: ProfileItem[]
  buyerProvinceList: ProfileItem[]
}

/** 流量分布API响应 */
export interface BrowseSummaryResponse {
  success: boolean
  message: string | null
  data: { code: string; data: BrowseSummaryData; msg: string } | null
}

/**
 * 获取流量分布数据
 */
export const getBrowseSummary = async (
  payload: BrowseSummaryRequest,
): Promise<BrowseSummaryResponse> => {
  return post<BrowseSummaryResponse>(`${DATA_ANALYSIS_PREFIX}/browse-summary`, payload)
}


/** 商品数据列表请求参数 */
export interface ItemListRequest {
  account_id: number
  date_type: 'recent1d' | 'recent7d' | 'recent30d' | 'customDate'
  date_range?: string
  page?: number
  page_size?: number
}

/** 商品数据行（字段与生意参谋商品明细接口一致） */
export interface ItemDataItem {
  itmId: string
  itmName: string
  itmPicUrl: string
  itmPrice: string
  /** 商品曝光次数 */
  showPv: number
  /** 商品曝光人数 */
  showUv: number
  /** 商品浏览次数 */
  ipv: number
  /** 商品浏览人数 */
  ipvUv: number
  /** 询单人数 */
  chatUv: number
  /** 支付人数 */
  payByrCnt: number
  /** 支付订单数 */
  payOrdCnt: number
  /** 支付金额 */
  payAmt: string
  /** 浏览支付转化率 */
  ipvPayUcvr: string
  /** 发起退款金额/人数/订单数 */
  crtRfdAmt?: string
  crtRfdByrCnt?: number
  crtRfdOrdCnt?: number
  /** 成功退款金额/人数/订单数 */
  succRfdAmt?: string
  succRfdByrCnt?: number
  succRfdOrdCnt?: number
  /** 上架天数 / 最近上架日期 */
  daysOnShelf?: number
  postDt?: string
  [key: string]: unknown
}

/** 商品数据列表响应数据（mtop 返回为 {code, data: {list}, msg} 双层包裹） */
export interface ItemListData {
  code?: string
  msg?: string
  data?: {
    list: ItemDataItem[]
    total?: number
    totalCount?: number
    [key: string]: unknown
  }
  list?: ItemDataItem[]
  total?: number
  totalCount?: number
  [key: string]: unknown
}

/** 商品数据列表API响应 */
export interface ItemListResponse {
  success: boolean
  message: string | null
  data: ItemListData | null
}

/**
 * 获取商品数据列表
 */
export const getItemList = async (
  payload: ItemListRequest,
): Promise<ItemListResponse> => {
  return post<ItemListResponse>(`${DATA_ANALYSIS_PREFIX}/item-list`, payload)
}

/** 商品数据总览请求参数 */
export interface ItemSummaryRequest {
  account_id: number
  date_type: 'recent1d' | 'recent7d' | 'recent30d' | 'customDate'
  date_range?: string
}

/** 商品数据总览 banner 数据块（含前日对比指标列表） */
export interface ItemSummaryBench {
  bannerDataList?: BannerDataItem[]
  [key: string]: unknown
}

/** 商品数据总览响应数据（mtop 返回为 {code, data: {graphBannerBenchData}, msg} 双层包裹） */
export interface ItemSummaryData {
  code?: string
  msg?: string
  data?: {
    graphBannerBenchData?: ItemSummaryBench
    [key: string]: unknown
  }
  graphBannerBenchData?: ItemSummaryBench
  [key: string]: unknown
}

/** 商品数据总览API响应 */
export interface ItemSummaryResponse {
  success: boolean
  message: string | null
  data: ItemSummaryData | null
}

/**
 * 获取商品数据总览
 */
export const getItemSummary = async (
  payload: ItemSummaryRequest,
): Promise<ItemSummaryResponse> => {
  return post<ItemSummaryResponse>(`${DATA_ANALYSIS_PREFIX}/item-summary`, payload)
}

/** 交易数据请求参数 */
export interface TradeDetailRequest {
  account_id: number
  date_type: 'recent1d' | 'recent7d' | 'recent30d' | 'customDate'
  date_range?: string
}

/** 交易数据指标项（结构与 BannerDataItem 相同：本期值 + 前日值 + 涨跌幅） */
export type TradeMetricItem = BannerDataItem

/** 交易数据响应数据（mtop 双层包裹，itemFlowTransferData 为「指标名 → 指标项」键值表） */
export interface TradeDetailData {
  code?: string
  msg?: string
  data?: {
    itemFlowTransferData?: Record<string, TradeMetricItem>
    itemTransferDatas?: Record<string, TradeMetricItem>
    [key: string]: unknown
  }
  itemFlowTransferData?: Record<string, TradeMetricItem>
  itemTransferDatas?: Record<string, TradeMetricItem>
  [key: string]: unknown
}

/** 交易数据API响应 */
export interface TradeDetailResponse {
  success: boolean
  message: string | null
  data: TradeDetailData | null
}

/**
 * 获取交易数据
 */
export const getTradeDetail = async (
  payload: TradeDetailRequest,
): Promise<TradeDetailResponse> => {
  return post<TradeDetailResponse>(`${DATA_ANALYSIS_PREFIX}/trade-detail`, payload)
}

/** 复购情况请求参数 */
export interface RepurchaseSummaryRequest {
  account_id: number
  date_type: 'recent1d' | 'recent7d' | 'recent30d' | 'customDate'
  date_range?: string
}

/** 复购情况响应数据（与商品数据总览同为 graphBannerBenchData 结构） */
export interface RepurchaseSummaryData {
  code?: string
  msg?: string
  data?: {
    graphBannerBenchData?: ItemSummaryBench
    [key: string]: unknown
  }
  graphBannerBenchData?: ItemSummaryBench
  [key: string]: unknown
}

/** 复购情况API响应 */
export interface RepurchaseSummaryResponse {
  success: boolean
  message: string | null
  data: RepurchaseSummaryData | null
}

/**
 * 获取复购情况
 */
export const getRepurchaseSummary = async (
  payload: RepurchaseSummaryRequest,
): Promise<RepurchaseSummaryResponse> => {
  return post<RepurchaseSummaryResponse>(`${DATA_ANALYSIS_PREFIX}/repurchase-summary`, payload)
}
