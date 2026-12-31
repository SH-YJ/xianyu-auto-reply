"""团购券配置-门店关联模型

功能：
1. 定义团购券配置与门店的可用关系表结构（xy_voucher_product_stores）
2. config_id 关联 xy_voucher_configs，store_id 关联 xy_voucher_stores（无外键）
3. usable 标记该配置券在门店是否可用
"""
from __future__ import annotations

from sqlalchemy import BigInteger, Boolean, Index, Integer, UniqueConstraint
from sqlalchemy.orm import Mapped, mapped_column

from common.db.base_class import Base, TimestampMixin

# 主键类型：MySQL 用 BIGINT 自增，SQLite（单元测试内存库）只对 INTEGER 主键自增
_PK_BIGINT = BigInteger().with_variant(Integer, "sqlite")


class VoucherProductStore(TimestampMixin, Base):
    """团购券配置-门店关联表 - 标记配置券在哪些门店可用"""

    __tablename__ = "xy_voucher_product_stores"
    __table_args__ = (
        # (config_id, store_id) 唯一约束的最左前缀即 config_id 索引，不再额外建冗余索引；
        # store_id 单列索引用于删除门店时按 store_id 清理关联
        UniqueConstraint("config_id", "store_id", name="uk_vps_config_store"),
        Index("idx_vps_store_id", "store_id"),
    )

    id: Mapped[int] = mapped_column(_PK_BIGINT, primary_key=True, autoincrement=True, comment="关联ID")
    config_id: Mapped[int] = mapped_column(
        BigInteger, nullable=False, comment="团购券配置ID（关联 xy_voucher_configs.id）"
    )
    store_id: Mapped[int] = mapped_column(BigInteger, nullable=False, comment="门店ID（关联 xy_voucher_stores.id）")
    usable: Mapped[bool] = mapped_column(
        Boolean, nullable=False, default=True, server_default="1", comment="该配置券在此门店是否可用"
    )
