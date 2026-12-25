"""商品自动上架规则模型。

与「自动续售」不同，本规则绑定到商品目录中的真实商品：
成交并确认商品已下架后，调用闲鱼 PC 编辑接口把同一个商品重新上架。
"""
from __future__ import annotations

from datetime import datetime

from sqlalchemy import BigInteger, Boolean, DateTime, Index, Integer, String, Text, UniqueConstraint, func
from sqlalchemy.orm import Mapped, mapped_column

from common.db.base_class import Base


class ItemAutoRelistRule(Base):
    """一个商品对应一条自动上架规则。"""

    __tablename__ = "xy_item_auto_relist_rules"
    __table_args__ = (
        UniqueConstraint("owner_id", "account_id", "item_id", name="uk_item_auto_relist"),
        Index("idx_item_auto_relist_due", "enabled", "status", "next_retry_at"),
        Index("idx_item_auto_relist_account_item", "account_id", "item_id"),
    )

    id: Mapped[int] = mapped_column(BigInteger, primary_key=True, autoincrement=True)
    owner_id: Mapped[int] = mapped_column(BigInteger, nullable=False, index=True)
    account_pk: Mapped[int] = mapped_column(BigInteger, nullable=False, default=0)
    account_id: Mapped[str] = mapped_column(String(80), nullable=False, index=True)
    item_id: Mapped[str] = mapped_column(String(64), nullable=False, index=True)
    enabled: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False)
    delay_seconds: Mapped[int] = mapped_column(Integer, nullable=False, default=60)
    # active-监听中 / waiting-等待确认下架 / retrying-重试中 / error-失败 / disabled-已关闭
    status: Mapped[str] = mapped_column(String(24), nullable=False, default="disabled")
    retry_count: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    live_check_count: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    next_retry_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)
    last_order_no: Mapped[str | None] = mapped_column(String(64), nullable=True)
    last_order_id: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    last_order_updated_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)
    last_relisted_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)
    last_error: Mapped[str | None] = mapped_column(Text, nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime, nullable=False, server_default=func.now())
    updated_at: Mapped[datetime] = mapped_column(
        DateTime, nullable=False, server_default=func.now(), onupdate=func.now()
    )
