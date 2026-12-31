"""团购券 FAQ-商品关联模型

功能：
1. 定义 FAQ 与商品的多对多关联表结构（xy_faq_items）
2. owner_id 为商品所属用户ID（xy_catalog_items.owner_id），用于归属隔离
3. item_id 关联 xy_catalog_items.item_id，faq_id 关联 xy_faq.id（无外键）
4. 同一 FAQ 可被多个商品共享；同一商品可绑定多条 FAQ
"""
from __future__ import annotations

from sqlalchemy import BigInteger, Index, Integer, String, UniqueConstraint
from sqlalchemy.orm import Mapped, mapped_column

from common.db.base_class import Base, TimestampMixin

# 主键类型：MySQL 用 BIGINT 自增，SQLite（单元测试内存库）只对 INTEGER 主键自增
_PK_BIGINT = BigInteger().with_variant(Integer, "sqlite")


class VoucherFaqItem(TimestampMixin, Base):
    """团购券 FAQ-商品关联表 - 标记商品绑定了哪些 FAQ"""

    __tablename__ = "xy_faq_items"
    __table_args__ = (
        UniqueConstraint("faq_id", "owner_id", "item_id", name="uk_faq_item"),
        Index("idx_faq_item_owner_item", "owner_id", "item_id"),
        Index("idx_faq_item_faq_id", "faq_id"),
    )

    id: Mapped[int] = mapped_column(_PK_BIGINT, primary_key=True, autoincrement=True, comment="关联ID")
    owner_id: Mapped[int] = mapped_column(
        BigInteger, nullable=False, comment="商品所属用户ID（xy_catalog_items.owner_id）"
    )
    item_id: Mapped[str] = mapped_column(String(64), nullable=False, comment="闲鱼商品ID")
    faq_id: Mapped[int] = mapped_column(
        BigInteger, nullable=False, comment="FAQ ID（关联 xy_faq.id）"
    )
