"""团购券门店模型

功能：
1. 定义团购券适用门店表结构（xy_voucher_stores）
2. 存储品牌 + 城市 + 门店维度的基础信息与别名（用于 AI 客服模糊匹配）
3. 通过 xy_voucher_product_stores 与团购券配置建立"配置-门店可用"关联（无外键，config_id 关联）
"""
from __future__ import annotations

from sqlalchemy import BigInteger, Index, Integer, JSON, String
from sqlalchemy.orm import Mapped, mapped_column

from common.db.base_class import Base, TimestampMixin

# 主键类型：MySQL 用 BIGINT 自增，SQLite（单元测试内存库）只对 INTEGER 主键自增
_PK_BIGINT = BigInteger().with_variant(Integer, "sqlite")


class VoucherStore(TimestampMixin, Base):
    """团购券适用门店表 - 品牌/城市/门店基础信息"""

    __tablename__ = "xy_voucher_stores"
    __table_args__ = (
        Index("idx_voucher_store_city", "city"),
        Index("idx_voucher_store_brand", "brand"),
    )

    id: Mapped[int] = mapped_column(_PK_BIGINT, primary_key=True, autoincrement=True, comment="门店ID")
    brand: Mapped[str] = mapped_column(String(120), nullable=False, comment="品牌名称")
    city: Mapped[str] = mapped_column(String(64), nullable=False, comment="门店所在城市")
    store_name: Mapped[str] = mapped_column(String(200), nullable=False, comment="门店名称")
    aliases: Mapped[list | None] = mapped_column(JSON, nullable=True, comment="门店别名列表（用于模糊匹配）")
    address: Mapped[str | None] = mapped_column(String(500), nullable=True, comment="门店详细地址")
    status: Mapped[str] = mapped_column(
        String(20), nullable=False, default="active", server_default="active",
        comment="状态：active-营业中，inactive-停用",
    )
    owner_id: Mapped[int] = mapped_column(BigInteger, nullable=False, comment="所属用户ID")
