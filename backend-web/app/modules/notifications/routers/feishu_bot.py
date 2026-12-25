"""
飞书机器人路由

功能：
1. POST /callback：飞书回调入口（公开路由，不做登录鉴权；
   安全性由 Verification Token 校验与可选的 encrypt_key 加密/签名校验保证）
2. GET/PUT /config：管理员读取/保存机器人配置（系统设置键值存储）
3. POST /test：管理员测试凭证可用性（获取租户令牌）
"""
from __future__ import annotations

from fastapi import APIRouter, Depends, Request
from fastapi.responses import JSONResponse
from loguru import logger
from sqlalchemy.ext.asyncio import AsyncSession

from app.api import deps
from app.modules.notifications.services.feishu_bot import (
    CallbackOutcome,
    FeishuBotError,
    handle_feishu_callback,
    load_feishu_bot_config,
    save_feishu_bot_config,
    test_feishu_credentials,
    validate_feishu_bot_config,
)
from app.modules.notifications.services.feishu_ws_client import feishu_ws_supervisor
from app.modules.system.services.system_setting import SystemSettingService
from common.models.user import User
from common.schemas.common import ApiResponse
from common.schemas.system_setting import FeishuBotConfigUpdate, FeishuBotTestRequest

router = APIRouter(prefix="/feishu-bot", tags=["飞书机器人"])

# 飞书开发者后台「事件与回调-请求地址」填写的回调路径（域名部分由部署环境决定）
CALLBACK_PATH = "/api/v1/feishu-bot/callback"


@router.post("/callback")
async def feishu_callback(
    request: Request,
    session: AsyncSession = Depends(deps.get_db_session),  # noqa: B008
) -> JSONResponse:
    """接收飞书事件与卡片交互回调。

    注意：这是全系统唯一无需登录的写入口之一，
    认证依赖 Verification Token / encrypt_key 配置，务必在后台填写。
    """
    raw_body = await request.body()
    service = SystemSettingService(session)
    try:
        config = await load_feishu_bot_config(service)
        outcome: CallbackOutcome = await handle_feishu_callback(
            raw_body=raw_body,
            headers=request.headers,
            config=config,
            session=session,
        )
    except FeishuBotError as exc:
        logger.warning("📱 飞书回调处理失败: {}", exc)
        return JSONResponse(status_code=400, content={"code": 400, "msg": str(exc)})
    except Exception:  # noqa: BLE001 - 异常按 500 返回，飞书会重试并触发去重保护
        logger.exception("📱 飞书回调处理异常")
        return JSONResponse(status_code=500, content={"code": 500, "msg": "internal error"})
    return JSONResponse(status_code=outcome.status_code, content=outcome.payload or {})


@router.get("/config", response_model=ApiResponse)
async def get_feishu_bot_config(
    current_user: User = Depends(deps.require_role("ADMIN")),  # noqa: B008
    service: SystemSettingService = Depends(deps.get_system_setting_service),  # noqa: B008
) -> ApiResponse:
    """管理员读取机器人配置（含回调地址提示）。"""
    config = await load_feishu_bot_config(service)
    return ApiResponse(
        success=True,
        data={
            "enabled": config.enabled,
            "mode": config.mode,
            "app_id": config.app_id,
            "app_secret": config.app_secret,
            "verification_token": config.verification_token,
            "encrypt_key": config.encrypt_key,
            "callback_path": CALLBACK_PATH,
            "ws_running": feishu_ws_supervisor.is_running(),
        },
    )


@router.put("/config", response_model=ApiResponse)
async def update_feishu_bot_config(
    payload: FeishuBotConfigUpdate,
    current_user: User = Depends(deps.require_role("ADMIN")),  # noqa: B008
    service: SystemSettingService = Depends(deps.get_system_setting_service),  # noqa: B008
) -> ApiResponse:
    """管理员保存机器人配置。"""
    error_message = validate_feishu_bot_config(
        enabled=payload.enabled,
        mode=payload.mode.strip(),
        app_id=payload.app_id.strip(),
        app_secret=payload.app_secret.strip(),
        verification_token=payload.verification_token.strip(),
        encrypt_key=payload.encrypt_key.strip(),
    )
    if error_message:
        return ApiResponse(success=False, code=40001, message=error_message)

    try:
        await save_feishu_bot_config(
            service,
            enabled=payload.enabled,
            mode=payload.mode.strip(),
            app_id=payload.app_id,
            app_secret=payload.app_secret,
            verification_token=payload.verification_token,
            encrypt_key=payload.encrypt_key,
        )
    except Exception as exc:  # noqa: BLE001 - 保存异常必须回滚并转为统一业务响应
        await service.rollback()
        logger.opt(exception=exc).error(
            "飞书机器人配置保存异常：exception_type={} exception={}", type(exc).__name__, exc
        )
        return ApiResponse(success=False, code=40001, message="飞书机器人配置保存失败，请稍后重试")
    return ApiResponse(success=True, message="飞书机器人配置已保存")


@router.post("/test", response_model=ApiResponse)
async def test_feishu_bot_config(
    payload: FeishuBotTestRequest,
    current_user: User = Depends(deps.require_role("ADMIN")),  # noqa: B008
    service: SystemSettingService = Depends(deps.get_system_setting_service),  # noqa: B008
) -> ApiResponse:
    """测试凭证可用性：表单值优先，缺省时回落到已保存配置。"""
    config = await load_feishu_bot_config(service)
    app_id = (payload.app_id or config.app_id).strip()
    app_secret = (payload.app_secret or config.app_secret).strip()
    if not app_id or not app_secret:
        return ApiResponse(success=False, code=40001, message="请先填写 App ID 与 App Secret")
    try:
        await test_feishu_credentials(app_id=app_id, app_secret=app_secret)
    except FeishuBotError as exc:
        return ApiResponse(success=False, code=40001, message=str(exc))
    return ApiResponse(success=True, message="凭证有效，已成功获取飞书租户令牌")
