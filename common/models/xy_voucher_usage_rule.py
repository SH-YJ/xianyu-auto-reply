"""团购券使用规则模型

功能：
1. 定义团购券使用规则表结构（xy_voucher_usage_rules）
2. 一个配置一条规则（config_id 唯一），存储有效期、可用日期、时段、预约等约束
3. source/confirmed_at 记录数据来源与确认时间，供 AI 客服判断回答可靠性
"""
from __future__ import annotations

from datetime import datetime

from sqlalchemy import BigInteger, Boolean, DateTime, Integer, JSON, String, Text, UniqueConstraint
from sqlalchemy.orm import Mapped, mapped_column

from common.db.base_class import Base, TimestampMixin

# 主键类型：MySQL 用 BIGINT 自增，SQLite（单元测试内存库）只对 INTEGER 主键自增
_PK_BIGINT = BigInteger().with_variant(Integer, "sqlite")


class VoucherUsageRule(TimestampMixin, Base):
    """团购券使用规则表 - 配置维度的使用约束（一个配置一条）"""

    __tablename__ = "xy_voucher_usage_rules"
    __table_args__ = (
        # config_id 唯一约束本身即索引，不再额外建冗余索引
        UniqueConstraint("config_id", name="uk_vur_config_id"),
    )

    id: Mapped[int] = mapped_column(_PK_BIGINT, primary_key=True, autoincrement=True, comment="规则ID")
    config_id: Mapped[int] = mapped_column(
        BigInteger, nullable=False, comment="团购券配置ID（关联 xy_voucher_configs.id）"
    )
    validity_start: Mapped[datetime | None] = mapped_column(DateTime, nullable=True, comment="有效期开始时间")
    validity_end: Mapped[datetime | None] = mapped_column(DateTime, nullable=True, comment="有效期结束时间")
    available_days: Mapped[list | None] = mapped_column(
        JSON, nullable=True, comment="可用日期，如 [\"周一\"..\"周日\"] 或说明文本数组"
    )
    time_slots: Mapped[list | None] = mapped_column(JSON, nullable=True, comment="可用时段（JSON 数组，如 [\"11:00-14:00\"]）")
    holiday_limit: Mapped[str | None] = mapped_column(Text, nullable=True, comment="节假日使用限制说明")
    need_booking: Mapped[bool] = mapped_column(
        Boolean, nullable=False, default=False, server_default="0", comment="是否需要提前预约"
    )
    room_limit: Mapped[str | None] = mapped_column(Text, nullable=True, comment="房间/包间限制说明")
    stacking: Mapped[str | None] = mapped_column(Text, nullable=True, comment="叠加使用规则说明")
    redeem_method: Mapped[str | None] = mapped_column(Text, nullable=True, comment="核销方式说明")
    refund_policy: Mapped[str | None] = mapped_column(Text, nullable=True, comment="退款政策说明")
    source: Mapped[str | None] = mapped_column(String(120), nullable=True, comment="数据来源说明（如 商家确认/商品页）")
    confirmed_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True, comment="规则确认时间")
