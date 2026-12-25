from __future__ import annotations

from datetime import datetime

from pydantic import BaseModel


class OrderOut(BaseModel):
    id: str
    order_id: str
    cookie_id: str | None = None
    item_id: str | None = None
    item_title: str | None = None  # 商品标题
    buyer_id: str | None = None
    buyer_fish_nick: str | None = None  # 买家闲鱼昵称（明文）
    chat_id: str | None = None  # 聊天会话ID
    sku_info: str | None = None
    quantity: int
    amount: str
    # 利润相关：按商品成本价与账号手续费率实时计算
    # 成本价在界面上统一按「整单口径」展示/录入，与同行的售价、手续费、利润一致；
    # 单件成本价（订单覆盖优先，否则取下单快照/商品成本价）仅用于多数量订单的明细提示
    cost_price: str = "0.00"  # 整单成本价（元）= 单件成本价 × 数量
    cost_unit_price: str = "0.00"  # 单件成本价（元），订单覆盖优先，否则取商品成本价
    cost_price_source: str = "none"  # 成本价来源：order-订单覆盖 / item-商品成本价 / none-未设置
    fee_rate: str = "0.006"  # 手续费率（小数，0.006=0.6%，0.016=1.6%）
    fee_amount: str = "0.00"  # 手续费金额（元）
    profit: str = "0.00"  # 利润（元）= 售价 - 手续费 - 成本价（均为整单口径）
    status: str
    is_bargain: bool = False  # 是否小刀
    is_rated: bool = False  # 是否已评价
    is_red_flower: bool = False  # 是否已求小红花
    is_unregistered: bool = False  # 是否已请求注销接口
    unregister_error_reason: str | None = None  # 注销接口错误原因
    # 收货人信息
    receiver_name: str | None = None  # 收货人姓名
    receiver_phone: str | None = None  # 收货人手机号
    receiver_address: str | None = None  # 收货地址
    # 发货信息
    delivery_method: str | None = None  # 发货方式：manual-手动发货, auto-自动发货, scheduled-定时发货
    delivery_content: str | None = None  # 发货内容（卡券内容）
    delivery_fail_reason: str | None = None  # 发货失败原因
    card_only_delivered: bool = False  # 只发卡券流程已处理，防止平台待发货状态导致重复耗卡
    # 关联自动发货消息日志的发送状态
    delivery_send_status: str | None = None  # 消息日志发送状态：success/failed/unknown/timeout
    delivery_send_fail_reason: str | None = None  # 消息日志发送失败原因
    is_agent_order: bool = False  # 是否是代销订单
    source: str | None = None  # 数据来源
    placed_at: datetime | None = None  # 订单时间（下单时间）
    auto_confirm_at: datetime | None = None  # 平台自动确认收货时间
    remind_confirm_at: datetime | None = None  # 最近一次提醒收货时间（平台同一订单每天仅支持提醒一次）
    soon_settle: bool = False  # 待收货且自动确认收货时间 ≤24 小时（马上回款）
    created_at: datetime | None = None
    updated_at: datetime | None = None


class OrderListResponse(BaseModel):
    success: bool = True
    data: list[OrderOut]

