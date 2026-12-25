"""
商品AI提示词模板 API 路由

功能：
1. 查询模板列表（所有用户的模板全部可见，附创建者用户名）
2. 新增模板（归属当前用户）
3. 更新/删除模板（仅限创建者本人）

结构与 chat_quick_phrase.py 保持一致。
"""
from __future__ import annotations

from fastapi import APIRouter, Depends
from pydantic import BaseModel, Field
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.deps import get_db_session, require_permission
from common.models import PromptTemplate, User
from common.schemas.common import ApiResponse


router = APIRouter(prefix="/prompt-templates")


class PromptTemplateRequest(BaseModel):
    """模板新增/更新请求体"""
    title: str = Field(min_length=1, max_length=80)
    content: str = Field(min_length=1, max_length=20000)


def _template_data(template: PromptTemplate, owner_username: str | None = None) -> dict:
    """将模板 ORM 对象转换为前端所需的字典结构"""
    return {
        "id": template.id,
        "owner_id": template.owner_id,
        "owner_username": owner_username,
        "title": template.title,
        "content": template.content,
        "created_at": template.created_at.isoformat() if template.created_at else None,
        "updated_at": template.updated_at.isoformat() if template.updated_at else None,
    }


@router.get("")
async def list_prompt_templates(
    current_user: User = Depends(require_permission("prompt-templates", op="auto")),
    db: AsyncSession = Depends(get_db_session),
):
    """查询全部用户的模板列表（所有用户可见，按更新时间倒序），附创建者用户名"""
    result = await db.execute(
        select(PromptTemplate, User.username)
        .outerjoin(User, User.id == PromptTemplate.owner_id)
        .order_by(PromptTemplate.updated_at.desc(), PromptTemplate.id.desc())
    )
    return ApiResponse(
        success=True,
        data=[_template_data(template, username) for template, username in result.all()],
    )


@router.post("")
async def create_prompt_template(
    req: PromptTemplateRequest,
    current_user: User = Depends(require_permission("prompt-templates", op="auto")),
    db: AsyncSession = Depends(get_db_session),
):
    """新增一条模板，归属于当前用户"""
    template = PromptTemplate(
        owner_id=current_user.id,
        title=req.title.strip(),
        content=req.content.strip(),
    )
    db.add(template)
    await db.commit()
    await db.refresh(template)
    return ApiResponse(success=True, message="模板已保存", data=_template_data(template, current_user.username))


@router.put("/{template_id}")
async def update_prompt_template(
    template_id: int,
    req: PromptTemplateRequest,
    current_user: User = Depends(require_permission("prompt-templates", op="auto")),
    db: AsyncSession = Depends(get_db_session),
):
    """更新指定模板（仅限创建者本人）"""
    result = await db.execute(
        select(PromptTemplate).where(
            PromptTemplate.id == template_id,
            PromptTemplate.owner_id == current_user.id,
        )
    )
    template = result.scalar_one_or_none()
    if not template:
        return ApiResponse(success=False, message="模板不存在或仅模板创建者可管理")
    template.title = req.title.strip()
    template.content = req.content.strip()
    await db.commit()
    await db.refresh(template)
    return ApiResponse(success=True, message="模板已更新", data=_template_data(template, current_user.username))


@router.delete("/{template_id}")
async def delete_prompt_template(
    template_id: int,
    current_user: User = Depends(require_permission("prompt-templates", op="auto")),
    db: AsyncSession = Depends(get_db_session),
):
    """删除指定模板（仅限创建者本人）"""
    result = await db.execute(
        select(PromptTemplate).where(
            PromptTemplate.id == template_id,
            PromptTemplate.owner_id == current_user.id,
        )
    )
    template = result.scalar_one_or_none()
    if not template:
        return ApiResponse(success=False, message="模板不存在或仅模板创建者可管理")
    await db.delete(template)
    await db.commit()
    return ApiResponse(success=True, message="模板已删除")
