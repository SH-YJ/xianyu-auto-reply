"""
在线聊天(新) - 聊天记录导出 API 路由

功能：
1. 启动「某商品指定时间段购买前聊天记录」导出任务
2. 查询导出任务进度
3. 下载导出的 Excel 文件

导出任务由 ChatExportService 后台异步执行（逐会话从闲鱼 IM 拉取），
进度写入 Redis 供前端轮询；Excel 临时文件通过任务ID下载（不做静态直链暴露）。
"""
from __future__ import annotations

import asyncio
from datetime import datetime
from urllib.parse import quote

from fastapi import APIRouter, Depends
from fastapi.responses import JSONResponse, StreamingResponse
from loguru import logger
from pydantic import BaseModel, Field

from app.api.deps import get_db_session, require_permission
from app.modules.chat.routers.chat_new._shared import _get_owned_chat_account
from app.modules.chat.services.chat_new.chat_export_service import (
    ChatExportError,
    get_chat_export_service,
)
from common.models import User
from common.schemas.common import ApiResponse
from sqlalchemy.ext.asyncio import AsyncSession

router = APIRouter(prefix="/chat-new")

# 文件下载分块大小
_DOWNLOAD_CHUNK_SIZE = 64 * 1024


class StartExportRequest(BaseModel):
    """启动导出任务请求体"""

    item_id: str = Field(min_length=1, max_length=64, description="商品ID")
    # 北京时间 "YYYY-MM-DDTHH:mm"（DateTimePicker 输出格式），按北京时间解析
    start_time: str = Field(min_length=10, max_length=32, description="开始时间 YYYY-MM-DDTHH:mm")
    end_time: str = Field(min_length=10, max_length=32, description="结束时间 YYYY-MM-DDTHH:mm")


def _parse_beijing_time(value: str, field_name: str) -> datetime:
    """把前端传来的 "YYYY-MM-DDTHH:mm[:ss]" 解析为北京时间 naive datetime"""
    text = value.strip().replace("T", " ")
    for fmt in ("%Y-%m-%d %H:%M:%S", "%Y-%m-%d %H:%M"):
        try:
            return datetime.strptime(text, fmt)
        except ValueError:
            continue
    raise ChatExportError(f"{field_name}格式不正确，应为 YYYY-MM-DD HH:MM")


@router.post("/export-pre-purchase/{account_id}")
async def start_pre_purchase_export(
    account_id: str,
    req: StartExportRequest,
    current_user: User = Depends(require_permission("online-chat-new", op="auto")),
    db: AsyncSession = Depends(get_db_session),
):
    """
    启动导出任务：导出指定商品在时间段内、买家下单之前的全部会话消息为 Excel

    任务异步执行（涉及逐会话从闲鱼IM拉取消息，会话多时耗时较长），
    返回 taskId 后前端轮询进度接口，完成后调用下载接口获取文件。
    """
    account = await _get_owned_chat_account(account_id, current_user, db)
    if not account:
        return ApiResponse(success=False, message="账号不存在或无权操作")

    try:
        start_dt = _parse_beijing_time(req.start_time, "开始时间")
        end_dt = _parse_beijing_time(req.end_time, "结束时间")
    except ChatExportError as e:
        return ApiResponse(success=False, message=str(e))

    service = get_chat_export_service()
    try:
        task_id = await service.start_export(
            db,
            account_id,
            account.owner_id,
            req.item_id.strip(),
            start_dt,
            end_dt,
        )
    except ChatExportError as e:
        return ApiResponse(success=False, message=str(e))

    logger.info(
        f"【{account_id}】用户 {current_user.id} 启动购买前聊天记录导出任务 "
        f"{task_id}: item={req.item_id}, {req.start_time} ~ {req.end_time}"
    )
    return ApiResponse(success=True, message="导出任务已启动", data={"taskId": task_id})


@router.get("/export-pre-purchase/status/{account_id}/{task_id}")
async def get_export_status(
    account_id: str,
    task_id: str,
    current_user: User = Depends(require_permission("online-chat-new", op="auto")),
    db: AsyncSession = Depends(get_db_session),
):
    """查询导出任务进度（前端轮询）"""
    if not await _get_owned_chat_account(account_id, current_user, db):
        return ApiResponse(success=False, message="账号不存在或无权操作")
    status = await get_chat_export_service().get_status(account_id, task_id)
    if not status:
        return ApiResponse(success=False, message="任务不存在或已过期")
    return ApiResponse(success=True, data=status)


@router.get("/export-pre-purchase/download/{account_id}/{task_id}")
async def download_export_file(
    account_id: str,
    task_id: str,
    current_user: User = Depends(require_permission("online-chat-new", op="auto")),
    db: AsyncSession = Depends(get_db_session),
):
    """下载导出的 Excel 文件（文件按任务ID存储，保留期内可重复下载）"""
    if not await _get_owned_chat_account(account_id, current_user, db):
        # 下载失败必须用非 200 状态码：前端按 response.ok 区分文件与错误体，
        # 200 + JSON 会被当成 Excel 保存成损坏文件
        return JSONResponse(
            status_code=403,
            content={"success": False, "message": "账号不存在或无权操作"},
        )

    result = await get_chat_export_service().get_download_path(account_id, task_id)
    if not result:
        return JSONResponse(
            status_code=404,
            content={"success": False, "message": "文件不存在或已过期，请重新导出"},
        )

    file_path, file_name = result

    # 构造响应前打开文件句柄，避免定位成功后到读取之间被清理（对齐 db_backup_logs.py）
    try:
        file_handle = file_path.open("rb")
    except OSError as e:
        logger.warning(f"打开导出文件失败 task={task_id} path={file_path}: {e}")
        return JSONResponse(
            status_code=404,
            content={"success": False, "message": "文件不存在或无法读取，请重新导出"},
        )

    def iter_file():
        with file_handle:
            while chunk := file_handle.read(_DOWNLOAD_CHUNK_SIZE):
                yield chunk

    # 文件名按 RFC 5987 编码，兼容中文
    disposition = f"attachment; filename*=UTF-8''{quote(file_name)}"
    return StreamingResponse(
        iter_file(),
        media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        headers={"Content-Disposition": disposition},
    )
