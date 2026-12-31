"""团购券配置模型

功能：
1. 定义团购券配置表结构（xy_voucher_configs）
2. 配置是独立可复用的实体：门店适用、套餐、使用规则均挂在 config_id 上
3. 多个商品（xy_catalog_items.voucher_config_id）可绑定复用同一配置
"""
from __future__ import annotations

from sqlalchemy import BigInteger, Index, Integer, String
from sqlalchemy.orm import Mapped, mapped_column

from common.db.base_class import Base, TimestampMixin

# 主键类型：MySQL 用 BIGINT 自增，SQLite（单元测试内存库）只对 INTEGER 主键自增
_PK_BIGINT = BigInteger().with_variant(Integer, "sqlite")


class VoucherConfig(TimestampMixin, Base):
    """团购券配置表 - 独立可复用的团购券配置实体"""

    __tablename__ = "xy_voucher_configs"
    __table_args__ = (
        Index("idx_voucher_config_owner_id", "owner_id"),
    )

    id: Mapped[int] = mapped_column(_PK_BIGINT, primary_key=True, autoincrement=True, comment="配置ID")
    owner_id: Mapped[int] = mapped_column(BigInteger, nullable=False, comment="所属用户ID")
    name: Mapped[str] = mapped_column(String(100), nullable=False, comment="配置名称")
    description: Mapped[str | None] = mapped_column(String(500), nullable=True, comment="配置说明")
