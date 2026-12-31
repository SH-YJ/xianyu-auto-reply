from __future__ import annotations

from pydantic import BaseModel, ConfigDict, Field


class AIReplySettings(BaseModel):
    model_config = ConfigDict(protected_namespaces=())
    
    ai_enabled: bool = False
    provider_type: str = "openai_compatible"
    model_name: str = "qwen-plus"
    api_key: str = ""
    base_url: str = "https://dashscope.aliyuncs.com/compatible-mode/v1"
    custom_prompts: str = ""
    ai_time_range_start: str = ""
    ai_time_range_end: str = ""
    manual_reply_ai_pause_enabled: bool = False
    manual_reply_ai_pause_minutes: int = Field(default=10, ge=1, le=1440)
    # 视觉识别：开启后买家发来的图片会传给支持视觉的模型看图回复
    vision_enabled: bool = False
    # 团购券 AI 客服开关：
    # - 事实预注入默认开启（只读查库拼进 prompt，风险低）
    # - 工具调用默认关闭（function calling 灰度放量用）
    agent_fact_injection_enabled: bool = True
    agent_tools_enabled: bool = False


class AIReplySettingsUpdate(BaseModel):
    model_config = ConfigDict(protected_namespaces=())

    ai_enabled: bool | None = None
    provider_type: str | None = None
    model_name: str | None = None
    api_key: str | None = None
    base_url: str | None = None
    custom_prompts: str | None = None
    enabled: bool | None = None
    ai_time_range_start: str | None = None
    ai_time_range_end: str | None = None
    manual_reply_ai_pause_enabled: bool | None = None
    # 不在更新入参上限制取值范围：前端清空输入会传 0，若在此用 ge/le 校验会触发
    # FastAPI 422（非统一 200 格式）。取值范围统一由 service 层 clamp 到 1-1440。
    manual_reply_ai_pause_minutes: int | None = None
    vision_enabled: bool | None = None
    agent_fact_injection_enabled: bool | None = None
    agent_tools_enabled: bool | None = None


class AIModelListRequest(BaseModel):
    provider_type: str = "openai_compatible"
    base_url: str = "https://dashscope.aliyuncs.com/compatible-mode/v1"
    api_key: str = ""
    # api_key 为掩码/空时，后端用该账号已保存的真实密钥拉取模型列表
    cookie_id: str = ""
