"""
账号管理API路由

功能：
1. 账号列表查询
2. 账号创建、更新、删除
3. 账号状态管理（启用/禁用）
4. 账号配置更新（备注、自动确认、暂停时长）
5. 自动启动/停止WebSocket任务
"""
from __future__ import annotations

from fastapi import APIRouter, Body, Depends, HTTPException, Query, Response, UploadFile, File, Form, status
from sqlalchemy import func, select, text

from app.api import deps
from common.models.user import User
from common.models.xy_account import XYAccount
from common.utils.crypto.secret_crypto import mask_secret
from common.utils.temporal.time_utils import safe_isoformat
from common.schemas.account import (
    AccountAutoPolishUpdate,
    AccountBatchIdsUpdate,
    AccountBatchStatusUpdate,
    AccountAutoRedFlowerUpdate,
    AccountAiReplyBlockOrderedUsersUpdate,
    AccountCookieUpdate,
    AccountCreate,
    AccountDeliveryDisabledUpdate,
    AccountDetail,
    AccountOption,
    AccountLoginInfoUpdate,
    AccountMessageExpireTimeUpdate,
    AccountPauseDurationUpdate,
    AccountRemarkUpdate,
    AccountReplyDelayUpdate,
    AccountRemindConfirmUpdate,
    AccountScheduledRedeliveryUpdate,
    AccountScheduledRateUpdate,
    AccountStatusUpdate,
    DeliveryBlockRulesUpdate,
)
from common.schemas.common import ApiResponse
from common.services.ai.ai_provider_service import read_ai_enabled
from common.services.accounts.token_renewal_cache_service import delete_token_cache
from common.utils.account.cookie_refresh import diff_cookie_strings, merge_and_save_account_cookies
from common.utils.crypto.auth_scope import resolve_owner_scope
from common.utils.xianyu.xianyu_utils import close_account_notice
from app.modules.accounts.services.account import AccountService
from app.modules.chat.services.auto_reply_stats import AutoReplyStatsService
from app.modules.analytics.services.dashboard_stats import DashboardStatsService


router = APIRouter(prefix="/cookies")

from ._shared import _get_account_or_404, _normalize_batch_account_ids

@router.post("/export")
async def export_accounts(
    request: dict = Body(default={}),
    current_user: User = Depends(deps.require_permission("accounts", op="auto")),
    session=Depends(deps.get_db_session),
) -> Response:
    """导出账号数据为Excel文件

    支持两种模式：
    - 勾选导出：传入 account_ids 列表
    - 筛选导出：不传 account_ids，按筛选条件导出

    请求体：
    {
        "account_ids": ["id1", "id2"],  // 可选，勾选的账号ID
        "status": "active",             // 可选，状态筛选
        "account_id": "关键词",          // 可选，账号ID模糊搜索
        "has_password": true             // 可选，是否配置密码
    }
    """
    from app.modules.accounts.services.account_export import AccountExportService

    owner_id, _ = resolve_owner_scope(current_user)
    export_service = AccountExportService(session)

    account_ids = request.get("account_ids")
    # 构建筛选条件
    filters = None
    if not account_ids:
        filters = {}
        status_filter = request.get("status")
        account_id_filter = request.get("account_id")
        has_password = request.get("has_password")
        if status_filter:
            filters["status"] = status_filter
        if account_id_filter:
            filters["account_id"] = account_id_filter
        if has_password is not None:
            filters["has_password"] = has_password

    try:
        output = await export_service.export_accounts(
            owner_id=owner_id,
            account_ids=account_ids,
            filters=filters,
        )
    except Exception as exc:
        from loguru import logger
        logger.error(f"导出账号数据失败: {exc}")
        raise HTTPException(status_code=500, detail=f"导出失败: {str(exc)}")

    return Response(
        content=output.getvalue(),
        media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        headers={"Content-Disposition": "attachment; filename=accounts_export.xlsx"},
    )


@router.post("/import")
async def import_accounts(
    file: UploadFile = File(..., description="Excel文件"),
    enable_all: bool = Form(default=False, description="是否全部启用"),
    current_user: User = Depends(deps.require_permission("accounts", op="auto")),
    session=Depends(deps.get_db_session),
):
    """导入账号数据（从Excel文件）

    支持两种模式：
    - enable_all=false：按Excel中的状态导入（启用的启用，禁用的仅入库）
    - enable_all=true：所有账号强制启用并启动WebSocket任务
    """
    from app.modules.accounts.services.account_import import AccountImportService

    if not file.filename or not file.filename.endswith(".xlsx"):
        return ApiResponse(success=False, message="请上传 .xlsx 格式的Excel文件")

    max_import_size = 10 * 1024 * 1024
    try:
        content = await file.read(max_import_size + 1)
    except Exception as exc:
        return ApiResponse(success=False, message=f"读取文件失败: {str(exc)}")
    if len(content) > max_import_size:
        return ApiResponse(success=False, message="Excel文件大小不能超过10MB")

    import_service = AccountImportService(session, current_user.id)
    result = await import_service.import_accounts(content, enable_all=enable_all)
    return result


@router.post("/detect-account-type/batch", response_model=ApiResponse)
async def detect_account_type_batch(
    account_ids: list[str],
    current_user: User = Depends(deps.require_permission("accounts", op="auto")),
) -> ApiResponse:
    """批量手动检测账号属性（是否开通鱼小铺），逐个顺序检测避免并发触发风控。

    结果统一落库 xy_accounts.account_type，各分流点（商品抓取/改价/发布/手续费）
    读取本地属性精确分流；检测失败或判定不可信时不动该账号的存量值。
    """
    from common.db.session import async_session_maker
    from common.services.accounts.account_capability_service import refresh_account_capability
    from sqlalchemy import select

    owner_id, _ = resolve_owner_scope(current_user)
    normalized_ids = _normalize_batch_account_ids(account_ids)
    if not normalized_ids:
        return ApiResponse(success=False, message="未选择任何账号", data=None)

    results: list[dict] = []
    success_count = 0
    failed_count = 0
    async with async_session_maker() as session:
        for account_id in normalized_ids:
            stmt = select(XYAccount).where(XYAccount.account_id == account_id)
            if owner_id is not None:
                stmt = stmt.where(XYAccount.owner_id == owner_id)
            account = (await session.execute(stmt)).scalars().first()
            if not account:
                results.append({"account_id": account_id, "success": False, "message": "账号不存在"})
                failed_count += 1
                continue
            if not (account.cookie or "").strip():
                results.append({"account_id": account_id, "success": False, "message": "账号Cookie为空"})
                failed_count += 1
                continue
            summary = await refresh_account_capability(account, source="batch")
            ok = bool(summary.get("success"))
            if ok:
                success_count += 1
            else:
                failed_count += 1
            results.append(
                {
                    "account_id": account_id,
                    "success": ok,
                    "account_type": summary.get("account_type") or "",
                    "message": summary.get("message") or "",
                }
            )

    return ApiResponse(
        success=failed_count == 0,
        message=f"批量账号属性检测完成，成功 {success_count} 个，失败 {failed_count} 个",
        data={
            "results": results,
            "success_count": success_count,
            "failed_count": failed_count,
        },
    )


@router.post("/{account_id}/detect-account-type", response_model=ApiResponse)
async def detect_account_type(
    account_id: str,
    current_user: User = Depends(deps.require_permission("accounts", op="auto")),
    account_service: AccountService = Depends(deps.get_account_service),
) -> ApiResponse:
    """手动检测单个账号属性（是否开通鱼小铺），强制重新探测并落库。"""
    from common.services.accounts.account_capability_service import refresh_account_capability

    account = await _get_account_or_404(current_user, account_id, account_service)
    if not (account.cookie or "").strip():
        return ApiResponse(success=False, message="账号Cookie为空，请先重新登录账号", data=None)
    summary = await refresh_account_capability(account, source="manual")
    return ApiResponse(
        success=bool(summary.get("success")),
        message=str(summary.get("message") or ""),
        data={
            "account_id": account.account_id,
            "account_type": summary.get("account_type") or "",
            "detected_at": summary.get("detected_at"),
        },
    )


@router.post("/renew-login")
async def renew_account_login(
    account_ids: list[str],
    current_user: User = Depends(deps.require_permission("accounts", op="auto")),
) -> ApiResponse:
    """批量账号续期（调用 silentHasLogin.do + setLoginSettings.do 续期Cookie）

    通过共通服务同时调用两个续期接口，将返回的 Set-Cookie 增量合并到账号现有 cookie 中。

    Args:
        account_ids: 账号ID列表（account_id 字符串，支持批量）
    """
    from common.db.session import async_session_maker
    from common.services.accounts.cookie_renew_api_service import cookie_renew_api_service
    from sqlalchemy import select

    owner_id, is_admin = resolve_owner_scope(current_user)

    results = []
    success_count = 0
    failed_count = 0

    async with async_session_maker() as session:
        for account_id in account_ids:
            try:
                # 获取账号信息（通过 account_id 字符串）
                stmt = select(XYAccount).where(XYAccount.account_id == account_id)
                if owner_id is not None:
                    stmt = stmt.where(XYAccount.owner_id == owner_id)
                result = await session.execute(stmt)
                account = result.scalars().first()

                if not account:
                    results.append({"account_id": account_id, "success": False, "message": "账号不存在"})
                    failed_count += 1
                    continue

                cookies_str = account.cookie or ""
                if not cookies_str.strip():
                    results.append({"account_id": account_id, "success": False, "message": "账号Cookie为空"})
                    failed_count += 1
                    continue

                # 调用共通服务执行接口续期
                renew_result = await cookie_renew_api_service.renew(cookies_str, account_id)

                # 不管续期是否成功，只要有Cookie字段更新就先写入数据库
                if renew_result.updated_cookie_names and renew_result.new_cookies_str != cookies_str:
                    # 只把续期实际变化（含被移除）的 Cookie 字段在行锁保护下合并写回，
                    # 未涉及的字段保留数据库最新值；合并在本会话事务内完成，随下面的提交一并落库
                    changed_cookies, deleted_cookie_keys = diff_cookie_strings(
                        cookies_str, renew_result.new_cookies_str
                    )
                    await merge_and_save_account_cookies(
                        session,
                        account_id,
                        changed_cookies,
                        delete_keys=deleted_cookie_keys,
                        commit=False,
                    )
                    await session.commit()

                if not renew_result.success:
                    results.append({
                        "account_id": account_id,
                        "account_name": account.account_id,
                        "success": False,
                        "message": renew_result.api_message or "续期接口未返回有效Cookie",
                    })
                    failed_count += 1
                    continue

                # 续期成功，自动启用账号
                if account.status != "active":
                    account.status = "active"
                    account.disable_reason = None
                    await session.commit()

                # 通知 WebSocket 服务启动/重启账号任务
                try:
                    from app.core.websocket_client import websocket_client
                    await websocket_client.start_account(account.account_id, renew_result.new_cookies_str or cookies_str, account.owner_id)
                except Exception as ws_e:
                    from loguru import logger
                    logger.warning(f"账号 {account.account_id} 续期成功但启动WebSocket任务失败: {ws_e}")

                if renew_result.updated_cookie_names:
                    results.append({
                        "account_id": account_id,
                        "account_name": account.account_id,
                        "success": True,
                        "message": f"续期成功，更新了 {len(renew_result.updated_cookie_names)} 个字段：{', '.join(renew_result.updated_cookie_names)}",
                    })
                else:
                    results.append({
                        "account_id": account_id,
                        "account_name": account.account_id,
                        "success": True,
                        "message": "续期成功，Cookie无变化",
                    })
                success_count += 1

            except Exception as e:
                await session.rollback()
                results.append({
                    "account_id": account_id,
                    "success": False,
                    "message": f"续期异常: {str(e)}",
                })
                failed_count += 1

    return ApiResponse(
        success=True,
        message=f"批量续期完成：成功 {success_count} 个，失败 {failed_count} 个",
        data={"results": results, "success_count": success_count, "failed_count": failed_count},
    )
