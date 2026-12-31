"""
AI回复设置服务

功能：
1. 管理账号的AI回复配置
2. 存储在账号metadata JSON中
3. 支持模型名称、API密钥、自定义提示词等
"""
from __future__ import annotations

from sqlalchemy import select, update
from sqlalchemy.ext.asyncio import AsyncSession

from common.services.ai.ai_provider_service import (
    DEFAULT_AI_BASE_URL,
    DEFAULT_AI_PROVIDER_TYPE,
    clean_ai_text,
    get_ai_settings_missing_fields,
    normalize_ai_provider_type,
    read_ai_enabled,
)
from common.models.xy_account import XYAccount
from common.utils.crypto.secret_crypto import decrypt_secret, encrypt_secret, mask_secret, should_keep_value

DEFAULT_AI_SETTINGS = {
    "ai_enabled": False,
    "provider_type": DEFAULT_AI_PROVIDER_TYPE,
    "model_name": "qwen-plus",
    "api_key": "",
    "base_url": DEFAULT_AI_BASE_URL,
    "custom_prompts": "",
    "ai_time_range_start": "",
    "ai_time_range_end": "",
    "manual_reply_ai_pause_enabled": False,
    "manual_reply_ai_pause_minutes": 10,
    "vision_enabled": False,
    # 团购券 AI 客服开关：预注入默认开（风险低），工具调用默认关（灰度）
    "agent_fact_injection_enabled": True,
    "agent_tools_enabled": False,
}


class AIReplySettingsService:
    """Stores AI reply settings within the XYAccount metadata JSON blob."""

    def __init__(self, session: AsyncSession):
        self.session = session

    def _extract_settings(self, account: XYAccount, *, mask_api_key: bool = False) -> dict:
        stored = (account.metadata_json or {}).get("ai_reply_settings") or {}
        payload = DEFAULT_AI_SETTINGS.copy()
        payload.update({k: v for k, v in stored.items() if v is not None})
        payload["ai_enabled"] = read_ai_enabled(stored)
        payload["provider_type"] = normalize_ai_provider_type(
            payload.get("provider_type"),
            payload.get("base_url"),
            payload.get("model_name"),
        )
        payload["model_name"] = clean_ai_text(payload.get("model_name"))
        # api_key 读取即解密；对外回显时再掩码（对内合并/测试连接用明文）
        api_key_plain = decrypt_secret(clean_ai_text(payload.get("api_key")))
        payload["api_key"] = mask_secret(api_key_plain) if mask_api_key else api_key_plain
        payload["base_url"] = clean_ai_text(payload.get("base_url"))
        payload["custom_prompts"] = payload.get("custom_prompts") or ""
        payload["ai_time_range_start"] = payload.get("ai_time_range_start") or ""
        payload["ai_time_range_end"] = payload.get("ai_time_range_end") or ""
        payload["manual_reply_ai_pause_enabled"] = bool(
            payload.get("manual_reply_ai_pause_enabled", False)
        )
        payload["manual_reply_ai_pause_minutes"] = max(
            1, min(1440, int(payload.get("manual_reply_ai_pause_minutes", 10) or 10))
        )
        payload["vision_enabled"] = bool(payload.get("vision_enabled", False))
        # 团购券 agent 开关：旧数据无此字段时走默认值，保证向后兼容
        payload["agent_fact_injection_enabled"] = bool(
            payload.get("agent_fact_injection_enabled", True)
        )
        payload["agent_tools_enabled"] = bool(payload.get("agent_tools_enabled", False))
        return payload

    async def get_settings(self, account: XYAccount) -> dict:
        # 对外（前端回显）不返回明文 api_key，返回掩码
        return self._extract_settings(account, mask_api_key=True)

    async def get_settings_internal(self, account: XYAccount) -> dict:
        """服务端调用外部 AI 时使用：返回解密后的完整配置（api_key 为明文）。"""
        return self._extract_settings(account)

    async def update_settings(self, account: XYAccount, payload: dict) -> dict:
        # 先获取现有设置，然后合并新的设置
        existing = self._extract_settings(account)
        
        # 只更新payload中明确提供的字段
        merged = existing.copy()
        if "ai_enabled" in payload:
            merged["ai_enabled"] = bool(payload.get("ai_enabled"))
        elif "enabled" in payload:
            merged["ai_enabled"] = bool(payload.get("enabled"))
        if "provider_type" in payload:
            merged["provider_type"] = normalize_ai_provider_type(
                payload.get("provider_type"),
                payload.get("base_url") or merged.get("base_url"),
                payload.get("model_name") or merged.get("model_name"),
            )
        if "model_name" in payload:
            merged["model_name"] = clean_ai_text(payload.get("model_name"))
        if "api_key" in payload:
            new_key = clean_ai_text(payload.get("api_key"))
            if should_keep_value(new_key):
                # 掩码/未提供 = 保留已存密钥；空串 = 清空（新函数已定义三态语义）
                merged["api_key"] = existing["api_key"]
            else:
                merged["api_key"] = new_key
        if "base_url" in payload:
            merged["base_url"] = clean_ai_text(payload.get("base_url"))
        if "custom_prompts" in payload:
            merged["custom_prompts"] = payload.get("custom_prompts") or ""
        if "ai_time_range_start" in payload:
            merged["ai_time_range_start"] = payload.get("ai_time_range_start") or ""
        if "ai_time_range_end" in payload:
            merged["ai_time_range_end"] = payload.get("ai_time_range_end") or ""
        if "manual_reply_ai_pause_enabled" in payload:
            merged["manual_reply_ai_pause_enabled"] = bool(
                payload.get("manual_reply_ai_pause_enabled")
            )
        if "vision_enabled" in payload:
            merged["vision_enabled"] = bool(payload.get("vision_enabled"))
        if "agent_fact_injection_enabled" in payload:
            merged["agent_fact_injection_enabled"] = bool(
                payload.get("agent_fact_injection_enabled")
            )
        if "agent_tools_enabled" in payload:
            merged["agent_tools_enabled"] = bool(payload.get("agent_tools_enabled"))
        if "manual_reply_ai_pause_minutes" in payload:
            merged["manual_reply_ai_pause_minutes"] = int(
                payload.get("manual_reply_ai_pause_minutes") or 10
            )
        merged["provider_type"] = normalize_ai_provider_type(
            merged.get("provider_type"),
            merged.get("base_url"),
            merged.get("model_name"),
        )
        if merged.get("ai_enabled"):
            missing_fields = get_ai_settings_missing_fields(merged)
            if missing_fields:
                raise ValueError(f"AI配置未填写完整，请先补全：{'、'.join(missing_fields)}")
        merged["enabled"] = merged["ai_enabled"]
        
        # 统一在持久化前加密：existing 解密自库内，写回必须重新加密，
        # 否则不含 api_key 的更新（如移动端保存）会把明文写回库里
        merged["api_key"] = encrypt_secret(clean_ai_text(merged.get("api_key") or ""))
        metadata = dict(account.metadata_json or {})
        metadata["ai_reply_settings"] = merged
        stmt = (
            update(XYAccount)
            .where(XYAccount.id == account.id)
            .values(metadata_json=metadata)
        )
        await self.session.execute(stmt)
        await self.session.commit()
        account.metadata_json = metadata
        return merged

    async def list_settings(self, owner_id: int) -> dict[str, dict]:
        stmt = select(XYAccount).where(XYAccount.owner_id == owner_id)
        result = await self.session.execute(stmt)
        accounts = result.scalars().all()
        return {account.account_id: self._extract_settings(account, mask_api_key=True) for account in accounts}
