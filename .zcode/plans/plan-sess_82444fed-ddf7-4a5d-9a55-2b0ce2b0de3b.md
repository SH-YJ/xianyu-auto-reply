# 把账号级自动发货 4 开关改造为商品级"发货模式"

## Context

账号级 4 个发货开关（auto_confirm 自动确认发货 / confirm_before_send 发货成功再发卡券 / send_before_confirm 卡券发送成功再确认发货 / only_send_card 只发卡券不确认发货）是全账号一刀切：开启"只发卡券"后该账号所有订单都无法无物流发货，无法按商品区分。本次将这 4 个开关合并为一个**商品级"发货模式"**下拉设置，存到商品上；账号级的禁止发货规则、同意后发货等设置保持不变。

**已确认的设计决策：**
- UI：商品列表新增一列"自动发货模式"，每行一个下拉框
- 选项（互斥由单选天然保证）：`""` 不自动发货（默认）/ `auto_confirm` 自动确认发货 / `confirm_before_send` 发货成功再发卡券 / `send_before_confirm` 卡券发送成功再确认发货 / `only_send_card` 只发卡券不确认发货
- 存储位置：`xy_catalog_items.metadata_json["auto_delivery_mode"]`（沿用 is_multi_spec / multi_quantity_delivery 的现有模式，**无需新增列、无 COLUMN_MIGRATIONS**）
- 未配置（含商品不在商品库中）= 不自动发货：付款消息不触发发货流程
- 存量账号开关值不迁移；`xy_accounts` 上 4 列保留在库但代码不再读写（不删列，避免破坏性迁移）
- 保留不动：账号级禁止发货规则（pre_delivery_check）、同意后发货（agree_deliver）、定时补发货总开关（scheduled_redelivery）

## 一、读取层：common

### `common/db/compat.py`
- 新增 `get_item_delivery_flags(cookie_id, item_id) -> dict`：仿照 `get_item_info`（L428-465）两步查询（XYAccount.id → XYCatalogItem.metadata_json），返回 `{"auto_confirm": bool, "confirm_before_send": bool, "send_before_confirm": bool, "only_send_card": bool, "mode": str}`，由 `metadata.get("auto_delivery_mode", "")` 派生 4 个布尔值；查不到商品/异常全 False（= 不自动发货）
- 旧 getter `get_auto_confirm` / `get_confirm_before_send` / `get_send_before_confirm` / `get_only_send_card`（L250-288）删除，全部调用点改走新函数

## 二、websocket 服务

### `websocket/app/services/xianyu/xianyu_async.py`
- 4 个访问器 `is_auto_confirm_enabled()` 等（L1135-1188）改为**接收 item_id** 的形式：内部调 `db_manager.get_item_delivery_flags(cookie_id, item_id)`
- 触发判断（L937、L995）：`is_auto_confirm_enabled() or is_only_send_card_enabled()`（账号级）改为按 parsed_message 的 item_id 查商品模式，mode 为 4 个有效值之一才进 `_handle_auto_delivery_from_message`；未配置走原 `_record_auto_confirm_disabled_reason` 落"商品未配置自动发货模式"类失败原因（文案更新）
- 重发货路径 L825-877：`order_info` 里已有 item_id，only_send_card / 免拼判断改用商品级 flags
- `_handle_auto_delivery_from_message` L1787-1789 的进入条件同样改商品级

### `websocket/app/services/xianyu/auto_delivery_handler.py`
- 委托方法 L1027-1040 加 `item_id` 参数并转发商品级查询
- `_handle_auto_delivery` 内所有消费点（L1165-1167、L1409、L1665-1687、L1715-1789）改传 item_id（作用域内均有）
- `auto_confirm(order_id, item_id)`（L2030-2039）与 `auto_freeshipping`（L2093-2102）的 only_send_card 守卫改商品级
- `_auto_delivery` 内（L2255-2258、L2411、L2426-2450、L2521-2524）同理，item_id 本就是参数

### `websocket/app/api/routes/internal.py`
- `confirm_no_logistics`（L1077-1083）：账号级 only_send_card 拦截改为**该订单商品的** only_send_card 模式拦截，409 文案改为"该商品已开启只发卡券不确认发货，不能执行无物流确认发货"（request 本身带 item_id）
- `_deliver_order_impl`：L1582/L1673/L1691/L1737/L1786/L2203-2209/L2226/L2336-2341 处 `db_manager.get_only_send_card(account_id)`、`get_send_before_confirm`、`get_confirm_before_send`、`xianyu_live.is_auto_confirm_enabled()` 全部改为 `get_item_delivery_flags(account_id, request.item_id)` 派生值（一次取 flags，块内复用；发卡期间复查逻辑 L2203-2209 保留，只是数据源换商品级）

## 三、scheduler

### `scheduler/app/services/scheduler/redelivery_task.py`
- `_get_eligible_accounts`（L206-225）：账号过滤去掉 `auto_confirm == True or only_send_card == True`，改为只要 `scheduled_redelivery == True` 且 active（`agree_deliver_enabled` 保留在 or 条件中）
- `_process_account` / `_get_pending_orders`：对每笔待补发订单按 item_id 查 `get_item_delivery_flags`，mode 为空则跳过该订单（记录跳过原因日志）；其余 only_send_card → card_only_delivered 落库逻辑（L609-638）不变，仅数据源变商品级

## 四、backend-web API

### `backend-web/app/api/routes/items.py`
- 新增 `PUT /{cookie_id}/{item_id}/delivery-mode`：仿 multi-quantity-delivery 路由（L1096-1117），payload `{"delivery_mode": "auto_confirm|confirm_before_send|send_before_confirm|only_send_card|none"}`，校验合法值后 `item_service.update_item(account, item_id, {"auto_delivery_mode": mode})`（none → 存 `""`）

### `common/services/item_service.py`
- `_serialize_item`（L1519-1520 附近）平铺输出 `auto_delivery_mode: metadata.get("auto_delivery_mode", "")`；`update_item` 的 metadata 直写分支已支持任意 key，无需改

### 删除账号级读写
- `backend-web/app/api/routes/cookies.py`：删 4 个 PUT 路由（L697-706、L808-818、L821-831、L834-844）、账号详情/列表响应中 4 个字段（L203-205、L353-355）、`auto_confirm` 列表 Query 筛选（L243）
- `common/schemas/account.py`：删 `AccountDetail` 的 4 字段（L21-27）和 4 个 Update 模型（L86-87、L133-145）
- `backend-web/app/services/account_service.py`：删 4 个 update 方法及互斥联动（L390-399、L615-657）、`auto_confirm` 列表筛选条件（L81、L100、L167-168）
- `backend-web/app/services/account_export_service.py`（L236-253）与 `account_import_service.py`（L265-306）：导出 sheet"账号开关配置"删 4 列（自动确认收货/发货成功再发卡券/卡券发送成功再确认发货/只发卡券不确认发货）及其导入解析与互斥归一，其余列（定时补发货、禁止发货等）保留

## 五、frontend

### `frontend/src/types/index.ts`
- `Item` 接口加 `auto_delivery_mode?: string`

### `frontend/src/api/items.ts`
- 加 `updateItemDeliveryMode(cookieId, itemId, mode)`（仿 L159-167 的 put 包装）

### `frontend/src/pages/items/Items.tsx`（新增一列，仿多数量发货列）
- `ItemColumnKey` 加 `'delivery_mode'`；`defaultItemColumns` 加 `{ key: 'delivery_mode', label: '自动发货模式', visible: true }`
- 表体单元格：每行一个下拉框（Select，沿用项目组件约定），5 个选项；变更 handler 调 api → toast + `loadItems()`（沿用 handleToggleMultiQuantity L805-815 模式，无乐观更新）
- 列设置弹窗自动支持（现有机制）

### `frontend/src/pages/accounts/Accounts.tsx` + `frontend/src/api/accounts.ts`
- 删 4 个开关的 handler（L1338-1430）、UI 按钮（L2562-2613）、账号列表"自动确认发货"筛选（如涉及）、api/accounts.ts 中 4 个 update 函数
- 禁止发货规则入口（L1707-1710、L2779-2785、L4355-4362）**保留不动**（与开关无代码耦合）

## 六、注意事项

- 商品必须存在于 `xy_catalog_items`（即商品管理里能看到）才能配置模式；未同步的商品默认不自动发货——这是"未配置=不发货"语义的自然结果
- `xy_accounts` 4 列保留不删（init_database.py 建表 SQL 与 L2193-2223 迁移条目不动，存量归一化 SQL L2699-2716 保留无害）；websocket L212 的旧 `auto_confirm_settings` 兼容字典不动
- ChatNew/CustomerOrdersPanel 的无物流发货按钮不改（后端 409 文案变化即可）

## 验证（本机无 MySQL，按既有校验方式）

1. `python -m py_compile` 校验所有改动的 .py 文件
2. `cd frontend && npx tsc --noEmit` 校验前端类型
3. 全局 grep 确认无残留引用：`get_auto_confirm(`、`get_only_send_card(`、`updateAccountAutoConfirm`、`AccountOnlySendCardUpdate` 等符号应无调用点
4. 逻辑自查关键路径：付款触发（商品未配置→不触发）、只发卡券商品的确认发货守卫、非只发卡券商品手动无物流发货不再被 409 拦截、scheduler 跳过未配置商品