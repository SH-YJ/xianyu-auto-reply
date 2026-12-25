from __future__ import annotations

from pydantic import BaseModel


class SystemSettingUpdate(BaseModel):
    value: str
    description: str | None = None


class SystemSettingsBatchUpdate(BaseModel):
    """同一事务中批量更新多个系统设置。"""

    settings: dict[str, SystemSettingUpdate]


class RemoteTokenTestRequest(BaseModel):
    remote_url: str
    remote_secret_key: str


class RemotePasswordLoginTestRequest(BaseModel):
    remote_url: str
    remote_secret_key: str


class FeishuBotConfigUpdate(BaseModel):
    """飞书机器人配置更新。"""

    enabled: bool
    mode: str = "callback"
    app_id: str = ""
    app_secret: str = ""
    verification_token: str = ""
    encrypt_key: str = ""


class FeishuBotTestRequest(BaseModel):
    """飞书机器人凭证测试；缺省字段回落到已保存配置。"""

    app_id: str = ""
    app_secret: str = ""

