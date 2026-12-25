"""
商品发布动态服务承诺卡片查询路由。

平台 service.cards.list 按分类下发可用服务项（如 10分钟发货、无法使用全额退），
该接口为鱼小铺卖家后台专属；普通账号返回 is_fish_shop=False 且不调用平台接口。
"""
from __future__ import annotations

from typing import Any, Dict

from fastapi import APIRouter, Depends
from loguru import logger
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.deps import get_db_session, require_permission
from app.modules.accounts.services.account import AccountService
from app.modules.publish.services.publish_service_cards import (
    PublishServiceCardsError,
    fetch_publish_service_cards,
)
from common.models.user import User
from common.schemas.common import ApiResponse
from common.services.accounts.account_capability_service import resolve_publish_capability

from ._shared import ServiceCardsQueryRequest

router = APIRouter(prefix="/product-publish", tags=["商品发布"])


@router.post("/service-cards/query", response_model=ApiResponse)
async def query_service_cards(
    req: ServiceCardsQueryRequest,
    current_user: User = Depends(require_permission("product-publish", op="auto")),
    session: AsyncSession = Depends(get_db_session),
) -> Dict[str, Any]:
    """按商品分类查询平台下发的服务承诺开关列表。"""
    cat_id = (req.platform_category_id or "").strip()
    if not cat_id:
        return ApiResponse(success=False, message="请先选择平台分类", data=None)

    account_service = AccountService(session)
    requested_account_id = (req.account_id or "").strip()
    if requested_account_id:
        owner_scope = None if current_user.is_admin else current_user.id
        account = await account_service.get_account_for_user(owner_scope, requested_account_id)
        candidate_accounts = [account] if account and account.cookie else []
        if not candidate_accounts:
            return ApiResponse(success=False, message="指定的闲鱼账号不存在或缺少Cookie")
    else:
        accounts = await account_service.list_accounts(current_user.id)
        candidate_accounts = sorted(
            (item for item in accounts if item.cookie and item.cookie.strip()),
            key=lambda item: (item.status or "").strip().lower() != "active",
        )
    if not candidate_accounts:
        return ApiResponse(success=False, message="当前用户没有可用闲鱼账号")

    item_data = req.model_dump()
    last_error = "获取服务承诺失败"
    personal_only = True
    for account in candidate_accounts:
        try:
            capability = await resolve_publish_capability(account, cookie=account.cookie)
            is_fish_shop = bool(capability.get("is_fish_shop"))
            if capability.get("is_fish_shop") is False and capability.get("detection_reliable", True):
                is_fish_shop = False
            cookie = capability.get("cookies_str") or account.cookie
            if not is_fish_shop:
                # 明确非鱼小铺时不请求无权限接口
                continue
            personal_only = False
            parsed, _ = await fetch_publish_service_cards(
                account_id=account.account_id,
                cookie=cookie,
                owner_id=account.owner_id,
                item_data=item_data,
            )
            services = parsed.get("services") or []
            rights_override = req.user_rights or {}
            options = []
            for service in services:
                code = service["code"]
                options.append({
                    "code": code,
                    "name": service["name"],
                    "desc": service["desc"],
                    "enable": bool(rights_override.get(code, service["default_enable"])),
                    "default_enable": service["default_enable"],
                    "force_chosen": service["force_chosen"],
                    "exclude_service_codes": service["exclude_service_codes"],
                })
            return ApiResponse(
                success=True,
                message="获取服务承诺成功",
                data={
                    "is_fish_shop": True,
                    "support_service": parsed.get("support_service", True),
                    "services": options,
                },
            )
        except PublishServiceCardsError as exc:
            last_error = str(exc)
            logger.warning(
                f"查询动态服务承诺失败: user_id={current_user.id}, "
                f"account_id={account.account_id}, error={last_error}"
            )
        except Exception as exc:
            last_error = f"获取服务承诺异常：{exc}"
            logger.error(
                f"查询动态服务承诺异常: user_id={current_user.id}, "
                f"account_id={account.account_id}, error={exc}"
            )

    if personal_only:
        return ApiResponse(
            success=True,
            message="普通卖家账号不支持动态服务承诺",
            data={"is_fish_shop": False, "support_service": False, "services": []},
        )
    return ApiResponse(success=False, message=last_error, data=None)
