"""「卖同款」发布接口。

用商品管理中的已有商品配置发布一条全新商品：前端在商品编辑弹窗里调整后提交，
后端调用闲鱼发布接口创建新商品，并把原商品的本地配置复制到新商品。
"""
from __future__ import annotations

from fastapi import APIRouter, Depends, HTTPException, status
from pydantic import Field
from sqlalchemy.ext.asyncio import AsyncSession

from app.api import deps
from app.modules.accounts.services.account import AccountService
from app.modules.items.services.item_sell_same import sell_same_item
from common.models.user import User
from common.schemas.common import ApiResponse
from common.schemas.item import SellerItemEditRequest
from common.utils.crypto.auth_scope import resolve_owner_scope

router = APIRouter(prefix="/items", tags=["items"])


class SellSameItemRequest(SellerItemEditRequest):
    """卖同款请求：在商品编辑载荷基础上补充发布账号与本地成本价。"""

    account_id: str | None = Field(
        default=None, max_length=80, description="发布账号ID，不传时发布到原商品账号"
    )
    cost_price: float | None = Field(default=None, ge=0, le=99999999, description="新商品成本价（元）")


@router.post("/{cookie_id}/{item_id}/sell-same", response_model=ApiResponse)
async def sell_same_listing(
    cookie_id: str,
    item_id: str,
    payload: SellSameItemRequest,
    current_user: User = Depends(deps.require_permission("items", op="auto")),
    account_service: AccountService = Depends(deps.get_account_service),
    session: AsyncSession = Depends(deps.get_db_session),
) -> ApiResponse:
    """按原商品配置发布一条全新商品，并复用原商品的本地配置。"""
    owner_id, _ = resolve_owner_scope(current_user)

    source_account = await account_service.get_account_for_user(owner_id, cookie_id)
    if not source_account:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="原商品所属账号不存在")

    target_account = source_account
    if payload.account_id and payload.account_id != source_account.account_id:
        target_account = await account_service.get_account_for_user(owner_id, payload.account_id)
        if not target_account:
            raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="发布账号不存在")

    result = await sell_same_item(
        session=session,
        source_account=source_account,
        target_account=target_account,
        source_item_id=item_id,
        item_data=payload.model_dump(),
    )
    return ApiResponse(
        success=bool(result.get("success")),
        message=result.get("message", ""),
        data={
            key: result.get(key)
            for key in (
                "item_id",
                "item_url",
                "sync_status",
                "sync_message",
                "sync_total_count",
                "sync_saved_count",
                "copied_config",
            )
        },
    )


__all__ = ["router"]