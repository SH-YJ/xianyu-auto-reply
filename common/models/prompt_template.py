"""商品AI提示词模板模型"""
from __future__ import annotations

from sqlalchemy import BigInteger, Index, Integer, String, Text
from sqlalchemy.orm import Mapped, mapped_column

from common.db.base_class import Base, TimestampMixin


class PromptTemplate(TimestampMixin, Base):
    """归属于单个后台用户的商品AI提示词模板（所有用户可见，仅创建者可管理）

    content 中允许使用 {变量名} 占位；变量列表不落库，
    由前端/调用方正则提取（见 extractVariables）。
    """

    __tablename__ = "xy_prompt_templates"
    __table_args__ = (
        Index("idx_prompt_template_owner_sort", "owner_id", "updated_at"),
    )

    id: Mapped[int] = mapped_column(BigInteger, primary_key=True, autoincrement=True, comment="主键ID")
    owner_id: Mapped[int] = mapped_column(BigInteger, nullable=False, index=True, comment="归属用户（本系统用户ID，即创建者）")
    title: Mapped[str] = mapped_column(String(80), nullable=False, comment="模板标题")
    content: Mapped[str] = mapped_column(Text, nullable=False, comment="模板内容（支持 {变量名} 占位）")
