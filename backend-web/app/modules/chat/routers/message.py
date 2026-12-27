"""
消息发送路由
外部系统发送消息接口
"""
from __future__ import annotations

import secrets

from fastapi import APIRouter
from pydantic import BaseModel
from loguru import logger

router = APIRouter(tags=["消息"])


# ==================== 请求/响应模型 ====================

class SendMessageRequest(BaseModel):
    """发送消息请求"""
    api_key: str
    cookie_id: str
    chat_id: str
    to_user_id: str
    message: str


class SendMessageResponse(BaseModel):
    """发送消息响应"""
    success: bool
    message: str


# ==================== 工具函数 ====================

def get_api_secret_key() -> str:
    """获取 /messages/send 的 API 密钥（内部接口令牌，与闲鱼官方接口无关）。

    来源：环境变量 API_SECRET_KEY。
    留空表示未启用该接口 —— 不再有硬编码兜底，避免公开字符串被滥用。
    """
    from app.core.config import get_settings
    settings = get_settings()
    return (settings.api_secret_key or "").strip()


def verify_api_key(api_key: str) -> bool:
    """验证 API 密钥。

    未配置 API_SECRET_KEY 时一律拒绝（接口视为禁用）。
    使用常量时间比较，避免通过响应时间差猜测密钥。
    """
    expected = get_api_secret_key()
    if not expected:
        return False
    return secrets.compare_digest(api_key or "", expected)


def clean_param(param_str: str) -> str:
    """清理参数中的换行符"""
    if isinstance(param_str, str):
        return param_str.replace("\\n", "").replace("\n", "")
    return param_str


# ==================== 路由 ====================

@router.post("/send", response_model=SendMessageResponse)
async def send_message(request: SendMessageRequest):
    """
    发送消息API接口（使用秘钥验证）
    
    用于外部系统（如QQ机器人）向闲鱼发送消息。
    密钥通过环境变量 API_SECRET_KEY 配置；未配置时该接口不可用。
    """
    try:
        # 未配置密钥时直接拒绝，避免接口被误认为可用
        if not get_api_secret_key():
            logger.warning("收到 /messages/send 请求，但未配置 API_SECRET_KEY，已拒绝")
            return SendMessageResponse(
                success=False,
                message="该接口未启用（服务端未配置 API_SECRET_KEY）",
            )

        # 清理参数
        cleaned_api_key = clean_param(request.api_key)
        cleaned_cookie_id = clean_param(request.cookie_id)
        cleaned_chat_id = clean_param(request.chat_id)
        cleaned_to_user_id = clean_param(request.to_user_id)
        cleaned_message = clean_param(request.message)
        
        # 验证API秘钥
        if not cleaned_api_key:
            logger.warning("API秘钥为空")
            return SendMessageResponse(
                success=False,
                message="API秘钥不能为空"
            )
        
        # 验证秘钥
        if not verify_api_key(cleaned_api_key):
            logger.warning(f"API秘钥验证失败（长度={len(cleaned_api_key)}）")
            return SendMessageResponse(
                success=False,
                message="API秘钥验证失败"
            )
        
        # 验证必需参数
        required_params = {
            "cookie_id": cleaned_cookie_id,
            "chat_id": cleaned_chat_id,
            "to_user_id": cleaned_to_user_id,
            "message": cleaned_message,
        }
        
        for param_name, param_value in required_params.items():
            if not param_value:
                logger.warning(f"必需参数 {param_name} 为空")
                return SendMessageResponse(
                    success=False,
                    message=f"参数 {param_name} 不能为空"
                )
        
        # 通过WebSocket服务发送消息
        from app.core.websocket_client import websocket_client
        
        result = await websocket_client.send_message(
            account_id=cleaned_cookie_id,
            chat_id=cleaned_chat_id,
            content=cleaned_message,
            message_type="text",
            to_user_id=cleaned_to_user_id,
        )

        send_data = result.get('data') or {}
        if result.get('success') and send_data.get('send_status') == 'failed':
            reason = send_data.get('send_fail_reason') or '闲鱼服务端拒绝'
            logger.error(f"消息被闲鱼服务端拦截: {cleaned_cookie_id} -> {cleaned_to_user_id}: {reason}")
            return SendMessageResponse(success=False, message=f"消息被闲鱼拦截: {reason}")

        if result.get('success'):
            logger.info(f"消息发送成功: {cleaned_cookie_id} -> {cleaned_to_user_id}")
            return SendMessageResponse(
                success=True,
                message="消息发送成功"
            )
        else:
            error_msg = result.get('message', '发送失败')
            logger.error(f"发送消息失败: {error_msg}")
            return SendMessageResponse(
                success=False,
                message=error_msg
            )
        
    except Exception as e:
        logger.error(f"发送消息异常: {e}")
        return SendMessageResponse(
            success=False,
            message=f"发送消息失败: {str(e)}"
        )
