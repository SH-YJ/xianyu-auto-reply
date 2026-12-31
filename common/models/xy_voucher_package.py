"""团购券套餐模型

功能：
1. 定义团购券配置套餐表结构（xy_voucher_packages）
2. 一个配置（config_id）可配置多个套餐（如单人餐/双人餐），按 sort_order 排序展示
"""
from __future__ import annotations

from decimal import Decimal

from sqlalchemy import BigInteger, Index, Integer, Numeric, String, Text
from sqlalchemy.orm import Mapped, mapped_column

from common.db.base_class import Base, TimestampMixin


# 主键类型：MySQL 用 BIGINT 自增，SQLite（单元测试内存库）只对 INTEGER 主键自增
_PK_BIGINT = BigInteger().with_variant(Integer, "sqlite")


class VoucherPackage(TimestampMixin, Base):
    """团购券套餐表 - 配置的套餐明细"""

    __tablename__ = "xy_voucher_packages"
    __table_args__ = (
        Index("idx_voucher_package_config_id", "config_id"),
    )

    id: Mapped[int] = mapped_column(_PK_BIGINT, primary_key=True, autoincrement=True, comment="套餐ID")
    config_id: Mapped[int] = mapped_column(
        BigInteger, nullable=False, comment="团购券配置ID（关联 xy_voucher_configs.id）"
    )
    package_name: Mapped[str] = mapped_column(String(200), nullable=False, comment="套餐名称")
    people_count: Mapped[int | None] = mapped_column(Integer, nullable=True, comment="适用人数（可空）")
    package_content: Mapped[str | None] = mapped_column(Text, nullable=True, comment="套餐内容明细")
    price: Mapped[Decimal | None] = mapped_column(Numeric(10, 2), nullable=True, comment="套餐价格（元）")
    sort_order: Mapped[int] = mapped_column(
        Integer, nullable=False, default=0, server_default="0", comment="排序序号（越小越靠前）"
    )
    status: Mapped[str] = mapped_column(
        String(20), nullable=False, default="active", server_default="active", comment="状态：active-生效，inactive-停用"
    )
