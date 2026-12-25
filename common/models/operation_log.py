"""
操作审计日志模型

功能：
1. 定义操作审计日志表结构（xy_operation_logs）
2. 记录系统用户的写操作（新增/修改/删除）与敏感操作，用于事后追溯

设计要点：
- 只追加，不做 UPDATE / DELETE
- 记录操作者、动作、目标资源、结果、耗时、客户端 IP
- 不记录请求体明文（避免密码/Cookie 泄漏），仅记录必要的摘要字段
- 与业务日志（如 xy_user_login_logs）相互独立
"""
from __future__ import annotations

from datetime import datetime

from sqlalchemy import BigInteger, Boolean, DateTime, Index, Integer, String, Text, func
from sqlalchemy.orm import Mapped, mapped_column

from common.db.base_class import Base


class XYOperationLog(Base):
    """操作审计日志表 - 记录系统用户的写操作与敏感操作"""

    __tablename__ = "xy_operation_logs"
    __table_args__ = (
        Index("idx_ol_owner_created", "owner_id", "created_at"),
        Index("idx_ol_created_at", "created_at"),
        Index("idx_ol_module_action", "module", "action"),
        Index("idx_ol_success", "success"),
    )

    id: Mapped[int] = mapped_column(BigInteger, primary_key=True, autoincrement=True, comment="日志ID")
    # 操作者用户ID（超管/普通用户均为系统用户）
    owner_id: Mapped[int | None] = mapped_column(
        BigInteger, nullable=True, comment="操作者用户ID（未认证时为 NULL）"
    )
    # 操作者用户名快照（用户改名后仍可追溯当时的账号）
    operator_name: Mapped[str | None] = mapped_column(String(64), comment="操作者用户名快照")
    # 功能模块（对应权限点模块 code，如 items/orders）
    module: Mapped[str | None] = mapped_column(String(64), comment="功能模块（权限点模块 code）")
    # 动作：create/update/delete/other
    action: Mapped[str] = mapped_column(String(16), comment="动作：create/update/delete/other")
    # 业务动作描述（如「批量删除商品默认回复」），便于人工阅读
    summary: Mapped[str | None] = mapped_column(String(255), comment="动作描述")
    # 请求方法与路径
    http_method: Mapped[str | None] = mapped_column(String(8), comment="HTTP 方法")
    request_path: Mapped[str | None] = mapped_column(String(512), comment="请求路径")
    # 目标资源标识（如商品ID/账号ID，从路径或参数提取）
    target: Mapped[str | None] = mapped_column(String(255), comment="目标资源标识")
    # 是否成功
    success: Mapped[bool] = mapped_column(Boolean, default=False, comment="是否成功")
    # HTTP 状态码
    status_code: Mapped[int | None] = mapped_column(Integer, comment="HTTP 状态码")
    # 耗时（毫秒）
    duration_ms: Mapped[int | None] = mapped_column(Integer, comment="处理耗时（毫秒）")
    # 结果说明 / 失败原因
    message: Mapped[str | None] = mapped_column(String(512), comment="结果说明或失败原因")
    # 附加信息（JSON 字符串，仅存非敏感摘要）
    detail: Mapped[str | None] = mapped_column(Text, comment="附加信息（JSON，仅非敏感摘要）")
    client_ip: Mapped[str | None] = mapped_column(String(64), comment="客户端IP")
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True),
        server_default=func.now(),
        comment="创建时间",
    )
