/**
 * 全局枚举展示映射
 *
 * 约定：
 * 1. 所有「枚举值 -> 中文文案 + 标签样式」的映射集中在这里维护，页面不要再各自声明；
 * 2. 统一结构 `EnumMeta { label, className }`，取不到时用 `getEnumMeta` 回退为灰色「未知」；
 * 3. 按业务域分区，命名统一 `XXX_META`（纯文案映射用 `XXX_LABELS`）；
 * 4. 同一枚举在不同页面样式不同时，保留各自语义的映射（如订单状态徽章 vs 聊天页浅色块），
 *    不要为了合并而改变现有视觉。
 */

export interface EnumMeta {
  /** 中文文案 */
  label: string
  /** 标签/文字样式类名 */
  className: string
}

/** 未知值兜底样式 */
export const UNKNOWN_ENUM_META: EnumMeta = {
  label: '未知',
  className: 'badge-gray',
}

/** 取枚举元信息；未命中时回退为 unknown 或自定义兜底 */
export function getEnumMeta(
  map: Record<string, EnumMeta>,
  key?: string | null,
  fallback: EnumMeta = UNKNOWN_ENUM_META,
): EnumMeta {
  return (key && map[key]) || fallback
}

/* ==================== 账号 / 登录 ==================== */

/** 账号状态（账号登录日志页） */
export const ACCOUNT_STATUS_META: Record<string, EnumMeta> = {
  active: { label: '启用', className: 'bg-green-100 text-green-700 dark:bg-green-900/30 dark:text-green-400' },
  inactive: { label: '禁用', className: 'bg-red-100 text-red-700 dark:bg-red-900/30 dark:text-red-400' },
  disabled: { label: '禁用', className: 'bg-red-100 text-red-700 dark:bg-red-900/30 dark:text-red-400' },
  suspended: { label: '暂停', className: 'bg-orange-100 text-orange-700 dark:bg-orange-900/30 dark:text-orange-400' },
  unknown: { label: '未知', className: 'bg-gray-100 text-gray-700 dark:bg-gray-700 dark:text-gray-300' },
}

/** 账号状态（文字色 + 浅底样式，批次详情页使用） */
export const ACCOUNT_STATUS_TEXT_META: Record<string, EnumMeta> = {
  active: { label: '启用', className: 'text-green-600 dark:text-green-400 bg-green-50 dark:bg-green-900/20' },
  inactive: { label: '禁用', className: 'text-red-600 dark:text-red-400 bg-red-50 dark:bg-red-900/20' },
  disabled: { label: '禁用', className: 'text-red-600 dark:text-red-400 bg-red-50 dark:bg-red-900/20' },
  suspended: { label: '暂停', className: 'text-orange-600 dark:text-orange-400 bg-orange-50 dark:bg-orange-900/20' },
  unknown: { label: '未知', className: 'text-slate-500 dark:text-slate-400 bg-slate-50 dark:bg-slate-800/30' },
}

/** 账号登录结果 */
export const LOGIN_STATUS_META: Record<string, EnumMeta> = {
  success: { label: '成功', className: 'bg-green-100 text-green-700 dark:bg-green-900/30 dark:text-green-400' },
  failed: { label: '失败', className: 'bg-red-100 text-red-700 dark:bg-red-900/30 dark:text-red-400' },
  skipped_cooldown: { label: '冷却跳过', className: 'bg-yellow-100 text-yellow-700 dark:bg-yellow-900/30 dark:text-yellow-400' },
  no_credentials: { label: '未配置账密', className: 'bg-gray-100 text-gray-700 dark:bg-gray-700 dark:text-gray-300' },
}

/** 登录失败 / 跳过细分原因（纯文案） */
export const LOGIN_FAILURE_REASON_LABELS: Record<string, string> = {
  bad_credentials: '账号或密码错误',
  baxia_punish_captcha: '风控图形验证（如找松鼠）',
  account_info_missing: '无法获取账号信息',
  no_credentials: '未配置账号或密码',
  cookie_already_updated_externally: 'Cookie已被外部更新',
  cookie_update_failed: 'Cookie更新或重启失败',
  login_no_cookie_returned: '登录未返回Cookie',
  login_cooldown: '密码登录冷却中',
  password_error_cooldown: '账密错误冷却中',
  exception: '其他异常',
}

/* ==================== 系统 / 权限 ==================== */

/** 系统用户状态 */
export const USER_STATUS_META: Record<string, EnumMeta> = {
  ACTIVE: { label: '正常', className: 'bg-emerald-100 text-emerald-700 dark:bg-emerald-900/30 dark:text-emerald-300' },
  INACTIVE: { label: '停用', className: 'bg-slate-100 text-slate-700 dark:bg-slate-700/50 dark:text-slate-300' },
  SUSPENDED: { label: '封禁', className: 'bg-amber-100 text-amber-700 dark:bg-amber-900/30 dark:text-amber-300' },
  DELETED: { label: '已删除', className: 'bg-red-100 text-red-700 dark:bg-red-900/30 dark:text-red-300' },
}

/** 权限点类型 */
export const PERMISSION_TYPE_META: Record<string, EnumMeta> = {
  directory: { label: '目录', className: 'badge-warning' },
  menu: { label: '菜单', className: 'badge-primary' },
  button: { label: '按钮', className: 'badge-gray' },
}

/** 操作日志动作 */
export const OPERATION_ACTION_META: Record<string, EnumMeta> = {
  create: { label: '新增', className: 'badge-success' },
  update: { label: '修改', className: 'badge-primary' },
  delete: { label: '删除', className: 'badge-warning' },
  other: { label: '其他', className: 'badge-gray' },
}

/** 数据库备份结果 */
export const DB_BACKUP_STATUS_META: Record<string, EnumMeta> = {
  success: { label: '成功', className: 'bg-green-100 text-green-700 dark:bg-green-900/30 dark:text-green-400' },
  failed: { label: '失败', className: 'bg-red-100 text-red-700 dark:bg-red-900/30 dark:text-red-400' },
}

/* ==================== 订单 ==================== */

/** 订单状态（徽章样式，订单列表 / 详情共用） */
export const ORDER_STATUS_BADGE_META: Record<string, EnumMeta> = {
  pending_payment: { label: '待付款', className: 'badge-warning' },
  processing: { label: '处理中', className: 'badge-warning' },
  pending_ship: { label: '待发货', className: 'badge-info' },
  processed: { label: '已处理', className: 'badge-info' },
  shipped: { label: '已发货', className: 'badge-success' },
  completed: { label: '已完成', className: 'badge-success' },
  refunding: { label: '退款中', className: 'badge-warning' },
  refunded: { label: '已退款', className: 'badge-danger' },
  cancelled: { label: '已关闭', className: 'badge-danger' },
  unknown: { label: '未知', className: 'badge-gray' },
}

/** 订单状态（聊天工作台浅色块样式） */
export const CHAT_ORDER_STATUS_META: Record<string, EnumMeta> = {
  pending_payment: { label: '待付款', className: 'bg-orange-50 text-orange-600 dark:bg-orange-900/30 dark:text-orange-300' },
  pending_ship: { label: '待发货', className: 'bg-blue-50 text-blue-600 dark:bg-blue-900/30 dark:text-blue-300' },
  pending: { label: '待发货', className: 'bg-blue-50 text-blue-600 dark:bg-blue-900/30 dark:text-blue-300' },
  paid: { label: '待发货', className: 'bg-blue-50 text-blue-600 dark:bg-blue-900/30 dark:text-blue-300' },
  shipped: { label: '已发货', className: 'bg-green-50 text-green-600 dark:bg-green-900/30 dark:text-green-300' },
  completed: { label: '交易成功', className: 'bg-green-50 text-green-600 dark:bg-green-900/30 dark:text-green-300' },
  cancelled: { label: '交易关闭', className: 'bg-gray-100 text-gray-500 dark:bg-gray-700 dark:text-gray-300' },
  closed: { label: '交易关闭', className: 'bg-gray-100 text-gray-500 dark:bg-gray-700 dark:text-gray-300' },
  refunding: { label: '退款中', className: 'bg-orange-50 text-orange-600 dark:bg-orange-900/30 dark:text-orange-300' },
  refunded: { label: '已退款', className: 'bg-gray-100 text-gray-500 dark:bg-gray-700 dark:text-gray-300' },
}

/** 发货方式（聊天工作台文案） */
export const DELIVERY_METHOD_LABELS: Record<string, string> = {
  manual: '手动发货',
  auto: '自动发货',
  scheduled: '定时发货',
}

/* ==================== 代理订单 / 分销 ==================== */

/** 代理订单状态 */
export const AGENT_ORDER_STATUS_META: Record<string, EnumMeta> = {
  delivered: { label: '已发货', className: 'bg-blue-100 text-blue-700 dark:bg-blue-900/30 dark:text-blue-400' },
  settled: { label: '已结算', className: 'bg-green-100 text-green-700 dark:bg-green-900/30 dark:text-green-400' },
  failed: { label: '失败', className: 'bg-red-100 text-red-700 dark:bg-red-900/30 dark:text-red-400' },
}

/** 代理订单来源 */
export const AGENT_ORDER_SOURCE_META: Record<string, EnumMeta> = {
  pickup: { label: '提货', className: 'bg-emerald-100 text-emerald-700 dark:bg-emerald-900/30 dark:text-emerald-400' },
  order: { label: '闲鱼订单', className: 'bg-slate-100 text-slate-600 dark:bg-slate-700/50 dark:text-slate-300' },
}

/** 对接层级 */
export const DOCK_LEVEL_LABELS: Record<number, string> = {
  1: '一级对接',
  2: '二级对接',
}

/** 手续费承担方 */
export const FEE_PAYER_LABELS: Record<string, string> = {
  dealer: '分销商',
  distributor: '货主',
}

/** 资金流水类型 */
export const FUND_FLOW_TYPE_LABELS: Record<string, string> = {
  income: '收入',
  expense: '支出',
  fee: '手续费',
}

/** 卡券类型（纯文案，所有页面共用） */
export const CARD_TYPE_LABELS: Record<string, string> = {
  api: 'API',
  text: '文本',
  data: '批量',
  image: '图片',
  yifan_api: '亦凡API',
  group_buy: '团购券码',
}

/** 卡券类型徽章样式（卡券管理页） */
export const CARD_TYPE_BADGE: Record<string, EnumMeta> = {
  api: { label: 'API', className: 'badge-info' },
  text: { label: '文本', className: 'badge-success' },
  data: { label: '批量', className: 'badge-warning' },
  image: { label: '图片', className: 'badge-purple' },
  group_buy: { label: '团购券码', className: 'badge-warning' },
}

/** 卡券类型色块样式（货源管理页） */
export const CARD_TYPE_STYLES: Record<string, EnumMeta> = {
  api: { label: 'API', className: 'bg-purple-100 text-purple-700 dark:bg-purple-900/30 dark:text-purple-400' },
  text: { label: '文本', className: 'bg-blue-100 text-blue-700 dark:bg-blue-900/30 dark:text-blue-400' },
  data: { label: '批量', className: 'bg-green-100 text-green-700 dark:bg-green-900/30 dark:text-green-400' },
  image: { label: '图片', className: 'bg-orange-100 text-orange-700 dark:bg-orange-900/30 dark:text-orange-400' },
}

/* ==================== 商品 / 发布 / 监控 ==================== */

/** 自动发货模式（图标由页面侧按需补充） */
export const DELIVERY_MODE_META: Record<string, EnumMeta> = {
  '': { label: '未配置', className: 'bg-gray-100 text-gray-500 hover:bg-gray-200 dark:bg-gray-800 dark:text-gray-400 dark:hover:bg-gray-700' },
  auto_confirm: { label: '确认发货', className: 'bg-green-100 text-green-700 hover:bg-green-200 dark:bg-green-900/30 dark:text-green-400 dark:hover:bg-green-900/50' },
  confirm_before_send: { label: '先发货后发卡', className: 'bg-cyan-100 text-cyan-700 hover:bg-cyan-200 dark:bg-cyan-900/30 dark:text-cyan-300 dark:hover:bg-cyan-900/50' },
  send_before_confirm: { label: '先发卡后发货', className: 'bg-amber-100 text-amber-700 hover:bg-amber-200 dark:bg-amber-900/30 dark:text-amber-300 dark:hover:bg-amber-900/50' },
  only_send_card: { label: '只发卡券', className: 'bg-orange-100 text-orange-700 hover:bg-orange-200 dark:bg-orange-900/30 dark:text-orange-300 dark:hover:bg-orange-900/50' },
}

/** 自动续售状态边框样式 */
export const ITEM_AUTO_RELIST_STATUS_CLASS: Record<string, string> = {
  active: 'border-emerald-200 bg-emerald-50 text-emerald-700',
  waiting: 'border-amber-200 bg-amber-50 text-amber-700',
  retrying: 'border-amber-200 bg-amber-50 text-amber-700',
  error: 'border-red-200 bg-red-50 text-red-700',
  disabled: 'border-slate-200 bg-slate-50 text-slate-600',
}

/** 发布日志状态 */
export const PUBLISH_LOG_STATUS_META: Record<string, EnumMeta> = {
  pending: { label: '待处理', className: 'badge-gray' },
  publishing: { label: '发布中', className: 'badge-warning' },
  success: { label: '成功', className: 'badge-success' },
  failed: { label: '失败', className: 'badge-danger' },
}

/** 发布地址来源 */
export const PUBLISH_ADDRESS_SOURCE_META: Record<string, EnumMeta> = {
  material: { label: '素材地址', className: 'badge-primary' },
  account_pool: { label: '账号随机', className: 'badge-warning' },
  global_pool: { label: '全局随机', className: 'badge-gray' },
  personal_pool: { label: '个人随机', className: 'badge-primary' },
}

/** AI 上架任务状态 */
export const AI_LISTING_TASK_STATUS_META: Record<string, EnumMeta> = {
  pending: { label: '等待中', className: 'badge-info' },
  running: { label: '生成中', className: 'badge-info' },
  success: { label: '已完成', className: 'badge-success' },
  partial: { label: '部分成功', className: 'badge-warning' },
  failed: { label: '失败', className: 'badge-danger' },
  canceled: { label: '已取消', className: 'badge-gray' },
}

/** 商品监控日志执行结果 */
export const MONITOR_LOG_STATUS_META: Record<string, EnumMeta> = {
  success: { label: '成功', className: 'bg-green-100 text-green-700 dark:bg-green-900/30 dark:text-green-400' },
  partial: { label: '部分成功', className: 'bg-amber-100 text-amber-700 dark:bg-amber-900/30 dark:text-amber-400' },
  failed: { label: '失败', className: 'bg-red-100 text-red-700 dark:bg-red-900/30 dark:text-red-400' },
}

/** 团购券码状态 */
export const GROUP_BUY_CODE_STATUS_META: Record<string, EnumMeta> = {
  available: { label: '待使用', className: 'badge-success' },
  sending: { label: '发放中', className: 'badge-warning' },
  delivered: { label: '已核销', className: 'badge-info' },
  refund_pending: { label: '退款待审核', className: 'badge-danger' },
  voided: { label: '已作废', className: 'badge-gray' },
  exported: { label: '已导出', className: 'badge-violet' },
}

/** 团购券码平台：数据库与接口统一存简写 value（mt/dp/dy），界面展示中文 label */
export const GROUP_BUY_PLATFORM_OPTIONS: { value: string; label: string }[] = [
  { value: 'mt', label: '美团' },
  { value: 'dp', label: '大众点评' },
  { value: 'dy', label: '抖音' },
]

const GROUP_BUY_PLATFORM_LABELS: Record<string, string> = {
  mt: '美团',
  dp: '大众点评',
  dy: '抖音',
}

/** 平台简写（mt/dp/dy）→ 中文展示名；未知值原样返回 */
export function getGroupBuyPlatformLabel(value?: string | null): string {
  if (!value) return ''
  return GROUP_BUY_PLATFORM_LABELS[value] || value
}

/* ==================== 自动回复日志 ==================== */

export const AUTO_REPLY_STRATEGY_LABELS: Record<string, string> = {
  keyword: '关键词回复',
  ai: 'AI回复',
  default: '默认回复',
  auto_delivery: '自动发货',
}

export const AUTO_REPLY_DEFAULT_SCOPE_LABELS: Record<string, string> = {
  item: '商品默认',
  account: '账号默认',
}

export const AUTO_REPLY_MODE_LABELS: Record<string, string> = {
  text: '文本',
  image: '图片',
  text_image: '图文',
}

export const AUTO_REPLY_MATCHED_RULE_TYPE_LABELS: Record<string, string> = {
  keyword_item: '商品关键词',
  keyword_common: '通用关键词',
  ai: 'AI回复',
  default_item: '商品默认回复',
  default_account: '账号默认回复',
}

export const AUTO_REPLY_DECISION_REASON_LABELS: Record<string, string> = {
  processing: '处理中',
  self_message: '本人发送消息',
  system_message: '系统消息',
  auto_delivery_trigger: '自动发货触发消息',
  item_not_belong: '商品不属于当前账号',
  duplicate_message: '重复消息',
  skip_reply_filter: '命中过滤规则',
  reply_sent: '已发送回复',
  send_failed: '发送失败',
}

/** 自动回复发送状态文案 */
export const AUTO_REPLY_SEND_STATUS_LABELS: Record<string, string> = {
  success: '发送成功',
  failed: '发送失败',
  unknown: '待确认',
  timeout: '超时',
  paused: '暂停回复',
}

/** 自动回复发送状态文字颜色 */
export const AUTO_REPLY_SEND_STATUS_CLASSES: Record<string, string> = {
  success: 'text-green-600 dark:text-green-400',
  failed: 'text-red-600 dark:text-red-400',
  unknown: 'text-slate-500 dark:text-slate-400',
  timeout: 'text-amber-600 dark:text-amber-400',
  paused: 'text-yellow-600 dark:text-yellow-400',
}

/* ==================== 设置 ==================== */

/** 密码登录模式 */
export const PASSWORD_LOGIN_MODE_LABELS: Record<string, string> = {
  protocol: '协议登录',
  browser: '浏览器登录',
}

/** 滑块验证模式 */
export const SLIDER_MODE_LABELS: Record<string, string> = {
  browser: '浏览器自动滑动',
  real_mouse: '真实鼠标滑动',
}

/** Token 接口模式 */
export const TOKEN_API_MODE_LABELS: Record<string, string> = {
  web: '网页接口',
  remote: '远程接口',
}

/** 系统二维码类型 */
export const QRCODE_TYPE_LABELS: Record<string, string> = {
  wechat: '微信群二维码',
  qq: 'QQ群二维码',
  wechat_official: '微信公众号二维码',
  telegram: 'TG二维码',
  reward: '赞赏码',
}

/** 飞书机器人接入模式 */
export const FEISHU_BOT_MODE_LABELS: Record<string, string> = {
  callback: '请求地址回调',
  long_connection: '长连接',
}

/* ==================== 批次日志（带图标的状态样式，图标在各页面维护） ==================== */

/** Cookie 刷新批次状态 */
export const COOKIE_REFRESH_STATUS_META: Record<string, EnumMeta> = {
  initialized: { label: '初始化', className: 'text-amber-600 dark:text-amber-400' },
  success: { label: '成功', className: 'text-green-600 dark:text-green-400' },
  failed: { label: '失败', className: 'text-red-600 dark:text-red-400' },
}

/** API Cookie 续期批次状态 */
export const API_COOKIE_RENEW_STATUS_META: Record<string, EnumMeta> = {
  success: { label: '成功', className: 'text-green-600 dark:text-green-400' },
  cookie_updated: { label: 'Cookie更新', className: 'text-blue-600 dark:text-blue-400' },
  failed: { label: '失败', className: 'text-red-600 dark:text-red-400' },
}

/** 登录续期批次状态 */
export const LOGIN_RENEW_STATUS_META: Record<string, EnumMeta> = {
  success: { label: '正常', className: 'text-green-600 dark:text-green-400' },
  token_refreshed: { label: '令牌刷新', className: 'text-blue-600 dark:text-blue-400' },
  session_expired: { label: 'Session过期', className: 'text-amber-600 dark:text-amber-400' },
  failed: { label: '失败', className: 'text-red-600 dark:text-red-400' },
}

/** 批量账号弹窗字段 */
export const BATCH_ACCOUNT_FIELD_LABELS: Record<string, string> = {
  account_ids: '采集账号',
  order_account_ids: '下单账号',
}
