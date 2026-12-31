"""
商品目录模型

功能：
1. 定义商品目录表结构（xy_catalog_items）
2. 缓存闲鱼商品信息（标题、价格等）
3. 关联账号，支持商品元数据存储
4. 支持商品级别AI提示词配置
"""
from __future__ import annotations

from datetime import datetime
from decimal import Decimal

from sqlalchemy import BigInteger, Boolean, DateTime, Index, Integer, JSON, Numeric, String, Text
from sqlalchemy.orm import Mapped, mapped_column, relationship

from common.db.base_class import Base


class XYCatalogItem(Base):
    """商品目录表 - 缓存闲鱼商品信息"""

    __tablename__ = "xy_catalog_items"
    __table_args__ = (
        # 复合索引：加速与 xy_keyword_rules 的 (account_pk, item_id) JOIN 查询
        Index("idx_cat_account_item", "account_id", "item_id"),
        # 复合索引：加速商品管理列表分页查询（owner_id 过滤 + created_at 倒序）
        Index("idx_cat_owner_created", "owner_id", "created_at"),
        # 管理员全量列表与按账号列表按时间、主键稳定分页。
        Index("idx_cat_created_id", "created_at", "id"),
        Index("idx_cat_account_created_id", "account_id", "created_at", "id"),
        # 与卡券关联表按商品标识查询，模型建表与存量自检保持一致。
        Index("idx_item_id", "item_id"),
        # 按绑定的团购券配置清理/查询商品（删除配置解绑时使用）。
        Index("idx_cat_voucher_config_id", "voucher_config_id"),
    )

    id: Mapped[int] = mapped_column(BigInteger, primary_key=True, autoincrement=True, comment="商品ID")
    owner_id: Mapped[int] = mapped_column(BigInteger, index=True, comment="所属用户ID")
    account_pk: Mapped[int] = mapped_column(
        "account_id",
        BigInteger,
        index=True,
        comment="关联账号ID",
    )
    item_id: Mapped[str] = mapped_column(String(64), nullable=False, comment="商品标识")
    title: Mapped[str | None] = mapped_column(String(255), comment="商品标题")
    price: Mapped[str | None] = mapped_column(String(32), comment="商品价格")
    cost_price: Mapped[Decimal] = mapped_column(
        Numeric(10, 2),
        default=Decimal("0.00"),
        server_default="0.00",
        comment="成本价（元），用于计算订单利润",
    )
    want_count: Mapped[int] = mapped_column(
        Integer,
        default=0,
        server_default="0",
        comment="想要人数（从平台商品标签解析）",
    )
    ai_prompt: Mapped[str | None] = mapped_column(Text, comment="商品AI提示词")
    ai_reply_enabled: Mapped[bool] = mapped_column(
        Boolean, default=False, comment="是否开启该商品的AI回复"
    )
    voucher_config_id: Mapped[int | None] = mapped_column(
        BigInteger, nullable=True, comment="绑定的团购券配置ID（xy_voucher_configs.id）"
    )
    message_notify_enabled: Mapped[bool] = mapped_column(
        Boolean, default=True, server_default="1", comment="是否允许该商品的消息通知"
    )
    is_rebate_link: Mapped[bool] = mapped_column(
        Boolean,
        default=False,
        server_default="0",
        comment="是否为返利链接商品：直拍也触发默认回复，且下单后自动取消订单",
    )
    item_status: Mapped[str] = mapped_column(
        String(20),
        default="on_sale",
        server_default="on_sale",
        comment="本地在售状态：on_sale-在售，off_shelf-已下架",
    )
    is_polished: Mapped[bool | None] = mapped_column("is_polished", default=False, comment="是否擦亮")
    metadata_json: Mapped[dict | None] = mapped_column("metadata", JSON, comment="商品元数据")
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), comment="创建时间")
    updated_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), onupdate=datetime.now, comment="更新时间")

    account: Mapped["XYAccount"] = relationship(
        "XYAccount",
        primaryjoin="XYCatalogItem.account_pk == XYAccount.id",
        foreign_keys="[XYCatalogItem.account_pk]",
        back_populates="catalog_items",
        viewonly=True,
    )

    # 多对多关联关系 - 通过 xy_card_item_relations 表关联卡券
    card_relations = relationship(
        "CardItemRelation",
        primaryjoin="XYCatalogItem.item_id == CardItemRelation.item_id",
        foreign_keys="[CardItemRelation.item_id]",
        viewonly=True,
        lazy="select",
    )

