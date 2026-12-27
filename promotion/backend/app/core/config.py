"""
推广返佣系统 - 服务配置模块

功能：
1. 继承common配置基类
2. 添加推广返佣系统特定配置
3. 从.env文件读取配置
"""
from __future__ import annotations

import json
from functools import lru_cache
from typing import List

from pydantic import Field, computed_field

from common.core.config import BaseConfig


class PromotionConfig(BaseConfig):
    """
    推广返佣系统配置类

    包含推广返佣系统特定配置：
    - 服务端口
    - JWT配置
    - CORS配置
    """

    # 服务配置
    project_name: str = Field(default="推广返佣系统")
    version: str = Field(default="0.1.0")
    api_v1_prefix: str = Field(default="/api/v1")
    service_port: int = Field(default=8092, alias="PROMOTION_PORT")

    # JWT配置
    # 必须通过环境变量 JWT_SECRET_KEY（或服务目录 .env）配置；为空、命中已知弱/占位值
    # 或短于 32 字节时，服务启动即报错退出（见 app/core/security.ensure_jwt_secret_configured），
    # 避免使用 "change-me" 这类公开默认值（可被伪造任意用户令牌）。
    jwt_secret_key: str = Field(default="", alias="JWT_SECRET_KEY", repr=False)
    jwt_algorithm: str = Field(default="HS256")
    access_token_expire_minutes: int = Field(default=30)
    refresh_token_expire_minutes: int = Field(default=60 * 24 * 7)

    # CORS配置
    # 默认仅允许本地前端开发地址；生产环境通过 CORS_ORIGINS 显式配置实际域名，
    # 避免默认 "*" 放任任意站点跨域访问。
    cors_origins_raw: str = Field(
        default="http://localhost:5173,http://127.0.0.1:5173",
        alias="CORS_ORIGINS",
    )

    # 静态文件目录
    static_dir: str = Field(default="static", alias="STATIC_DIR")

    @computed_field(return_type=list[str])
    @property
    def cors_origins(self) -> List[str]:
        """解析CORS配置"""
        raw_value = self.cors_origins_raw.strip()
        if not raw_value:
            return ["http://localhost:5173", "http://127.0.0.1:5173"]
        if raw_value == "*":
            return ["*"]
        try:
            parsed = json.loads(raw_value)
            if isinstance(parsed, list):
                return [str(origin).strip() for origin in parsed if str(origin).strip()]
        except json.JSONDecodeError:
            pass
        return [origin.strip() for origin in raw_value.split(",") if origin.strip()]


@lru_cache
def get_settings() -> PromotionConfig:
    """返回缓存的配置实例"""
    return PromotionConfig()
