"""团购券 FAQ 模型

功能：
1. 定义共享 FAQ 库表结构（xy_faq）
2. 按 intent_code（如 STORE_QUERY/PRICE_QUERY 等）分类，canonical_question + variants 支持问题匹配
3. owner_id 为空表示通用 FAQ（所有用户可用，仅管理员维护）；
   非空表示该用户创建的 FAQ（普通用户仅可管理自己的 FAQ）
4. FAQ 与商品的关联为多对多，见 xy_faq_items（多个商品可共享同一 FAQ）
5. review_status 控制审核状态，只有 approved 且 enabled 的 FAQ 会被 AI 客服检索
"""
from __future__ import annotations

from sqlalchemy import BigInteger, Boolean, Index, Integer, JSON, String, Text
from sqlalchemy.orm import Mapped, mapped_column

from common.db.base_class import Base, TimestampMixin

# 主键类型：MySQL 用 BIGINT 自增，SQLite（单元测试内存库）只对 INTEGER 主键自增
_PK_BIGINT = BigInteger().with_variant(Integer, "sqlite")


class VoucherFaq(TimestampMixin, Base):
    """团购券 FAQ 表 - AI 客服共享问答知识库"""

    __tablename__ = "xy_faq"
    __table_args__ = (
        Index("idx_faq_intent_code", "intent_code"),
        Index("idx_faq_owner_id", "owner_id"),
    )

    id: Mapped[int] = mapped_column(_PK_BIGINT, primary_key=True, autoincrement=True, comment="FAQ ID")
    owner_id: Mapped[int | None] = mapped_column(
        BigInteger, nullable=True,
        comment="所属用户ID（NULL=通用FAQ，所有用户可用，仅管理员维护）",
    )
    intent_code: Mapped[str] = mapped_column(
        String(64), nullable=False,
        comment="意图分类码（STORE_QUERY/PRICE_QUERY/USAGE_RULE_QUERY 等）",
    )
    canonical_question: Mapped[str] = mapped_column(Text, nullable=False, comment="标准问题")
    variants: Mapped[list | None] = mapped_column(JSON, nullable=True, comment="问题变体列表（用于匹配）")
    answer_template: Mapped[str] = mapped_column(Text, nullable=False, comment="答案模板")
    required_data: Mapped[str | None] = mapped_column(Text, nullable=True, comment="回答所需数据说明（如需调用哪个工具）")
    review_status: Mapped[str] = mapped_column(
        String(20), nullable=False, default="pending", server_default="pending",
        comment="审核状态：pending-待审核，approved-已通过",
    )
    source_message_ids: Mapped[list | None] = mapped_column(JSON, nullable=True, comment="来源消息ID列表（审计用）")
    enabled: Mapped[bool] = mapped_column(
        Boolean, nullable=False, default=True, server_default="1", comment="是否启用"
    )
