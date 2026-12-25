"""团购券码模型"""
from __future__ import annotations

from datetime import datetime
from typing import Optional

from sqlalchemy import BigInteger, DateTime, Index, String, UniqueConstraint, func
from sqlalchemy.orm import Mapped, mapped_column

from common.db.base_class import Base


class GroupBuyCode(Base):
    """团购券码表

    一个商品可绑定多个券码，券码为纯文本内容。
    发货（当前为聊天工作台的测试发送）后由 available 变为 delivered（已核销）。
    """

    __tablename__ = "xy_group_buy_codes"

    __table_args__ = (
        UniqueConstraint("account_id", "item_id", "code", name="uk_gbc_account_item_code"),
        Index("idx_gbc_account_item_status", "account_id", "item_id", "status"),
        Index("idx_gbc_owner_id_id", "owner_id", "id"),
    )

    id: Mapped[int] = mapped_column(BigInteger, primary_key=True, autoincrement=True, comment="券码ID")
    owner_id: Mapped[int] = mapped_column(BigInteger, nullable=False, comment="所属用户ID")
    account_id: Mapped[str] = mapped_column(String(80), nullable=False, comment="闲鱼账号ID")
    item_id: Mapped[str] = mapped_column(String(64), nullable=False, comment="绑定商品ID")
    item_title: Mapped[Optional[str]] = mapped_column(String(255), nullable=True, comment="商品标题快照")
    spec_name: Mapped[Optional[str]] = mapped_column(String(255), nullable=True, comment="规格名称（多规格卡券按规格领码，NULL=不区分规格）")
    spec_value: Mapped[Optional[str]] = mapped_column(String(255), nullable=True, comment="规格值（与规格名称成对匹配）")
    code: Mapped[str] = mapped_column(String(255), nullable=False, comment="券码文本内容")
    platform: Mapped[Optional[str]] = mapped_column(
        String(32), nullable=True, comment="券码平台简写（mt=美团，dp=大众点评，dy=抖音）"
    )
    qr_content: Mapped[Optional[str]] = mapped_column(
        String(1024), nullable=True, comment="二维码实际编码内容（抖音等券码与二维码内容不一致的平台使用，NULL=同券码）"
    )
    status: Mapped[str] = mapped_column(
        String(20), nullable=False, default="available", comment="状态：available-可用，sending-发放中，delivered-已核销"
    )
    remark: Mapped[Optional[str]] = mapped_column(String(255), nullable=True, comment="备注")
    order_no: Mapped[Optional[str]] = mapped_column(String(64), nullable=True, comment="发放订单号（测试发送为空）")
    buyer_id: Mapped[Optional[str]] = mapped_column(String(64), nullable=True, comment="买家ID")
    image_url: Mapped[Optional[str]] = mapped_column(String(512), nullable=True, comment="最近一次发送的二维码图片URL")
    delivered_at: Mapped[Optional[datetime]] = mapped_column(DateTime, nullable=True, comment="核销时间")
    created_at: Mapped[datetime] = mapped_column(DateTime, server_default=func.now(), comment="创建时间")
    updated_at: Mapped[datetime] = mapped_column(
        DateTime, server_default=func.now(), onupdate=func.now(), comment="更新时间"
    )
