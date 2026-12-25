## 背景

团购券码目前是独立于卡券的第二套体系：`xy_group_buy_codes` 表按「账号+商品」存码，只能手动导入、聊天页手动发码；自动发货链路里它仅作兜底（商品未配任何卡券时才用）。目标是新增 `group_buy`（团购券码）卡券类型，让它像普通卡券一样在卡券管理建卡、绑商品、参与自动发货。

已确认的三个决策：
1. **券码留在原表**（`xy_group_buy_codes`，仍按账号+商品管理），卡券只作"开关"参与匹配与自动发货，不加列、不迁移表结构
2. **存量数据自动迁移成卡**：启动时按「账号+商品」为存量券码自动建 group_buy 卡并绑定商品（幂等）
3. **发货形式=票夹图**：复用现有 `__GROUP_BUY_TICKET__` 标记链路（领码→渲染票夹图→传CDN→发图→成功核销绑定订单/失败退回可用）

关键语义（已与用户确认理解）：**卡绑商品 = 取码商品，必须一致**。选卡按卡券绑定关系，取码严格按订单的「账号+商品」去券码表领；不一致时安全失败（写失败原因，绝不发别的商品的码）。并发安全由现有 `claim_codes` 的 `FOR UPDATE` 行锁 + available→sending→delivered 状态机保证，一条码不会重复发出。

## 方案总览

group_buy 卡券本身无内容字段（无文本/卡密/图片/API 配置），通过现有 `xy_card_item_relations` 绑定商品。自动发货时按订单的「账号+商品」领码发票夹图。手动发码、券码管理页、旧兜底逻辑全部不动。

## 后端改动

**1. `common/models/card.py`（30 行）+ `backend-web/app/api/routes/cards.py`（CardCreate 注释）**
`type` 注释补上 `group_buy`。type 是自由字符串，无枚举校验，无需改逻辑。

**2. 存量自动迁移 — `common/db/init_database.py`（团购券码重复状态同步块之后，~3970 行）**
启动时执行幂等 SQL：
- 对 `xy_group_buy_codes` 中每个 distinct `(owner_id, item_id)`：
  - **跳过条件**（防重复+防行为回归）：该商品已存在 group_buy 卡（关联表或旧字段 `xy_cards.item_id` 命中），或已绑定其他**启用中的**非 group_buy 卡券（否则原唯一匹配的卡会变成两张、导致自动发货被跳过）
  - 建卡：`INSERT INTO xy_cards (user_id=owner_id, name='团购券码-{item_title||item_id}', type='group_buy', enabled=1)`，同时写 `item_id` 旧字段 + `xy_card_item_relations` 关联行（走现代匹配路径）
- 打日志记录建卡/跳过数量；与同块既有同步逻辑一样用 try/except 包裹不影响启动

**3. 自动发货分支 — `websocket/app/services/xianyu/auto_delivery_handler.py`**
- 类型分发（2576-2606 的 if/elif 链）新增 `group_buy` 分支：调用 `_prepare_group_buy_code_delivery(item_id, item_title, order_id)`（2731 行）；返回 None 时置 fail_reason「团购券码已用完或领取失败」并 return None
- **领码重试加固**：`_prepare_group_buy_code_delivery` 内「get_available 预选 → claim_codes 加锁确认」失败（预选码被并发订单抢走）时换码重试最多 3 次再判失败——group_buy 成为正式发货路径后并发提高，避免整单保守失败
- **标记必须原样作为最终 delivery_content**，绕过 2649-2682 的图文组装（`process_delivery_content_with_description` 拼备注会破坏 `startswith('__GROUP_BUY_TICKET__')` 探测）：加类似 `if group_buy_ticket: delivery_content = group_ticket` 的前置分支
- 发送循环（1615-1652）、核销绑定/退回、落库展示（"团购券码：xxx（二维码已发送）"）、`increment_delivery_count`（2689）全部复用，无需改
- 多数量：`_last_delivery_card_type='group_buy'` 不在 1440 行 `('text','image')` 退化名单，天然按 data 型逐张领码，无需改

**4. 内部补发接口 — `websocket/app/api/routes/internal.py` deliver_order**
scheduler 定时补发和订单页手动发货走这里，它有独立类型分发：
- 1981 行白名单 `('text','data','image','api')` 加入 `'group_buy'`
- 内容循环（2044-2095）加分支：`content = await handler._prepare_group_buy_code_delivery(request.item_id, '', request.order_no)`（自动复用第 3 点的重试加固），领不到按 data 型 early_break 语义处理
- 发送段（2105）：group_buy 标记按图片发送（从标记解析 URL）→ 成功调 `_bind_group_buy_code_to_order`、失败调 `_release_group_buy_code`；final_contents 记「团购券码：xxx（二维码已发送）」（复用 2851 行 `_normalize_record_delivery_content`）

**5. 券码统计接口 — `backend-web/app/api/routes/group_buy_codes.py` + `common/services/group_buy_code_service.py`**
新增 `GET /group-buy-codes/stats?item_ids=a,b,c` → `{item_id: {available, sending, delivered}}`，供卡券详情展示各绑定商品的可用券码数（绑定商品但显示 0 可用 = 码没导到这个商品/账号下，一眼可查）。

**不动**：旧兜底（2300-2316，迁移后仅覆盖没建卡的新导入券码）、`GroupBuyCodeService` 领码/核销/退回逻辑、手动发码 `POST /send`、券码管理页、聊天发券弹窗、`card_delivery_content.py` 提货场景（group_buy 走现有 else 提示不支持提货）。

## 前端改动（PC）

按新增类型的历史惯例改 4 处类型字面量：
- `frontend/src/api/cards.ts`（11 行）：`CardData.type` 联合类型加 `'group_buy'`
- `frontend/src/pages/cards/CardFormModal.tsx`：`cardTypeOptions`（16 行）加 `{ value: 'group_buy', label: '团购券码' }`；类型联合（45 行）扩展；type=group_buy 时隐藏文本/批量/API/图片内容区块和分销对接区块，显示 Alert 说明（自动发货按账号+商品领码发票夹图，券码请到「团购券码」页导入），多规格/延迟/启用等通用项保留
- `frontend/src/pages/cards/Cards.tsx`：类型标签（27-32 行）+ 筛选下拉（274-284 行）
- `frontend/src/pages/cards/CardDetailModal.tsx`：类型标签；group_buy 卡额外显示绑定商品及各商品 可用/发放中/已核销 数量（用第 5 点新接口）
- `frontend/src/pages/items/ItemCardRelationModal.tsx`（42-48 行）：类型标签

## 移动端改动

- `xianyu-mobile/app/(tabs)/mine/cards.tsx`：`TYPE_OPTIONS`（38-43 行）、`typeLabel`/`typeBadgeVariant`（70-85 行）；group_buy 类型隐藏内容字段、显示说明
- `xianyu-mobile/api/wrappers/products.ts`：`CardKind` 联合类型（58 行）加 `'group_buy'`；`mapCard`（496 行）对 group_buy 保留原值（未知类型兜底 'text' 的逻辑会导致迁移出的卡在移动端错标成"文本"）

## 明确不做

- 不给 `xy_group_buy_codes` 加任何列（卡是开关，码不挂卡）
- group_buy 卡不开放分销对接（is_dockable 隐藏；券码按账号+商品归属不适合分销语义）
- 提货（自提）场景不支持 group_buy；移动端团购券码占位 Tab 维持现状

## 验证

本机无 MySQL 不实测（遵循既定校验方式）：
1. `python -m py_compile` 校验所有改动的 Python 文件（card.py、init_database.py、auto_delivery_handler.py、internal.py、group_buy_codes.py、group_buy_code_service.py、cards.py）
2. `npx tsc --noEmit` 校验 frontend；xianyu-mobile 同样 tsc 校验
3. 人工走查：迁移 SQL 的幂等性（重复启动不重复建卡）与跳过条件（已有启用卡券的商品不建卡）；`_prepare_group_buy_code_delivery` 重试路径不漏退回已抢占的码
4. 部署提醒（写入交付说明）：迁移在 backend-web 启动时执行，须先启 backend-web 再启 scheduler；websocket 代码改动需 `docker compose up -d --build websocket`