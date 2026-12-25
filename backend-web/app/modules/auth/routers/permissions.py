"""
权限点管理路由（权限管理页 + 动态菜单）

功能：
1. 权限点 CRUD（目录/菜单/按钮三类节点）
2. 返回当前用户的动态菜单树（供侧边栏渲染）
3. 返回完整权限树（供角色授权 Modal 勾选）

设计要点：
- 权限点即菜单：type=menu 的节点带 path/icon，前端据此渲染侧边栏
- 删除保护：有子节点或被角色引用时禁止删除
- 仅超管可管理权限点；动态菜单接口对所有登录用户开放（返回其有权访问的部分）
"""
from __future__ import annotations

from typing import Optional

from fastapi import APIRouter, Depends, HTTPException, status
from pydantic import BaseModel, Field
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.api import deps
from common.models.rbac import Permission, RolePermission
from common.models.user import User
from common.schemas.common import ApiResponse
from common.services.rbac.service import get_user_permission_codes

router = APIRouter(tags=["权限管理"])

# 合法节点类型
VALID_TYPES = {"directory", "menu", "button"}


class PermissionCreateRequest(BaseModel):
    """新建权限点请求"""
    code: str = Field(min_length=1, max_length=64, description="权限点编码（全局唯一）")
    name: str = Field(min_length=1, max_length=64, description="名称")
    type: str = Field(default="menu", description="节点类型：directory/menu/button")
    parent_code: Optional[str] = Field(default=None, max_length=64, description="父级 code")
    path: Optional[str] = Field(default=None, max_length=255, description="前端路由路径")
    icon: Optional[str] = Field(default=None, max_length=64, description="图标名")
    sort: int = Field(default=0, description="排序序号")
    visible: bool = Field(default=True, description="是否在侧边栏显示")
    admin_only: bool = Field(default=False, description="是否仅超管可见")
    is_viewable: bool = Field(default=False, description="是否只读查看类")
    enabled: bool = Field(default=True, description="是否启用")
    keep_alive: bool = Field(default=False, description="是否缓存页面（KeepAlive，仅菜单类型生效）")


class PermissionUpdateRequest(BaseModel):
    """更新权限点请求（code 不可改）"""
    name: Optional[str] = Field(default=None, min_length=1, max_length=64)
    type: Optional[str] = None
    parent_code: Optional[str] = Field(default=None, max_length=64)
    path: Optional[str] = Field(default=None, max_length=255)
    icon: Optional[str] = Field(default=None, max_length=64)
    sort: Optional[int] = None
    visible: Optional[bool] = None
    admin_only: Optional[bool] = None
    is_viewable: Optional[bool] = None
    enabled: Optional[bool] = None
    keep_alive: Optional[bool] = None


class PermissionReorderItem(BaseModel):
    """拖拽重排的单个节点（只允许改层级与排序）"""
    code: str = Field(min_length=1, max_length=64, description="权限点编码")
    parent_code: Optional[str] = Field(default=None, max_length=64, description="新父级 code（空表示顶级）")
    sort: int = Field(default=0, description="新排序序号")


class PermissionReorderRequest(BaseModel):
    """批量重排请求（拖拽后一次性提交）"""
    items: list[PermissionReorderItem] = Field(default_factory=list)


def _build_node(perm: Permission, children: list[dict] | None = None) -> dict:
    """把权限点转为前端节点结构。"""
    return {
        "id": perm.id,
        "code": perm.code,
        "name": perm.name,
        "type": perm.type or "menu",
        "parent_code": perm.parent_code,
        "path": perm.path,
        "icon": perm.icon,
        "sort": perm.sort or 0,
        "visible": bool(perm.visible),
        "admin_only": bool(perm.admin_only),
        "is_viewable": bool(perm.is_viewable),
        "enabled": bool(perm.enabled),
        "keep_alive": bool(perm.keep_alive),
        "children": children or [],
    }


def _build_tree(rows: list[Permission]) -> list[dict]:
    """把扁平权限点列表组装成树（按 parent_code 关联）。"""
    by_code: dict[str, Permission] = {row.code: row for row in rows}
    children_map: dict[str | None, list[Permission]] = {}
    for row in rows:
        # 父级不存在时挂到根，避免孤儿节点丢失
        parent = row.parent_code if row.parent_code in by_code else None
        children_map.setdefault(parent, []).append(row)

    def build(parent: str | None) -> list[dict]:
        nodes = sorted(children_map.get(parent, []), key=lambda p: (p.sort or 0, p.id))
        return [_build_node(node, build(node.code)) for node in nodes]

    return build(None)


@router.get("/menu-tree", response_model=ApiResponse)
async def get_my_menu_tree(
    current_user: User = Depends(deps.get_current_active_user),
    session: AsyncSession = Depends(deps.get_db_session),
) -> ApiResponse:
    """当前用户可访问的动态菜单树（侧边栏数据源）。

    - 超管：返回全部启用且 visible 的目录/菜单
    - 其他用户：按权限点过滤（拥有模块/子菜单权限才可见）
    """
    rows = list(
        (await session.execute(
            select(Permission).where(
                Permission.enabled.is_(True),
                Permission.type.in_(("directory", "menu")),
                Permission.visible.is_(True),
            )
        )).scalars().all()
    )

    if not current_user.is_admin:
        granted = await get_user_permission_codes(session, current_user)
        # 保留：自身有权限的节点 + 有可见子节点的目录
        keep_codes: set[str] = set()
        by_code = {row.code: row for row in rows}
        for row in rows:
            if row.code in granted:
                keep_codes.add(row.code)
                # 祖先链也保留，否则子节点无法挂到树上
                parent = row.parent_code
                while parent and parent in by_code:
                    keep_codes.add(parent)
                    parent = by_code[parent].parent_code
        rows = [row for row in rows if row.code in keep_codes]

    return ApiResponse(success=True, message="获取成功", data={"menus": _build_tree(rows)})


@router.get("/permissions/tree", response_model=ApiResponse)
async def get_permission_tree(
    _: User = Depends(deps.require_role("ADMIN")),
    session: AsyncSession = Depends(deps.get_db_session),
) -> ApiResponse:
    """完整权限树（角色授权 Modal 的勾选数据源，仅超管）。"""
    rows = list(
        (await session.execute(
            select(Permission).order_by(Permission.sort, Permission.id)
        )).scalars().all()
    )
    return ApiResponse(success=True, message="获取成功", data={"tree": _build_tree(rows)})


@router.get("/permissions", response_model=ApiResponse)
async def list_permissions(
    keyword: Optional[str] = None,
    type: Optional[str] = None,
    _: User = Depends(deps.require_role("ADMIN")),
    session: AsyncSession = Depends(deps.get_db_session),
) -> ApiResponse:
    """权限点平铺列表（权限管理页表格数据源，仅超管）。"""
    stmt = select(Permission).order_by(Permission.sort, Permission.id)
    if type:
        stmt = stmt.where(Permission.type == type)
    if keyword:
        like = f"%{keyword.strip()}%"
        stmt = stmt.where(
            Permission.name.ilike(like) | Permission.code.ilike(like)
        )
    rows = list((await session.execute(stmt)).scalars().all())

    # 统计每个权限点被多少角色引用（删除前提示用）
    counts = dict(
        (await session.execute(
            select(RolePermission.permission_id, func.count()).group_by(RolePermission.permission_id)
        )).all()
    )
    data = []
    for row in rows:
        node = _build_node(row)
        node["role_count"] = counts.get(row.id, 0)
        data.append(node)
    return ApiResponse(success=True, message="获取成功", data={"permissions": data})


@router.post("/permissions", response_model=ApiResponse)
async def create_permission(
    payload: PermissionCreateRequest,
    _: User = Depends(deps.require_role("ADMIN")),
    session: AsyncSession = Depends(deps.get_db_session),
) -> ApiResponse:
    """新建权限点（目录/菜单/按钮）。"""
    if payload.type not in VALID_TYPES:
        return ApiResponse(success=False, message="节点类型仅支持 directory/menu/button")

    existing = (
        await session.execute(select(Permission).where(Permission.code == payload.code))
    ).scalar_one_or_none()
    if existing:
        return ApiResponse(success=False, message="权限点编码已存在")

    if payload.parent_code:
        parent = (
            await session.execute(select(Permission).where(Permission.code == payload.parent_code))
        ).scalar_one_or_none()
        if parent is None:
            return ApiResponse(success=False, message="父级权限点不存在")

    perm = Permission(
        code=payload.code,
        name=payload.name,
        type=payload.type,
        parent_code=payload.parent_code or None,
        path=payload.path or None,
        icon=payload.icon or None,
        sort=payload.sort,
        visible=payload.visible,
        admin_only=payload.admin_only,
        is_viewable=payload.is_viewable,
        enabled=payload.enabled,
        # 页面缓存只对菜单类型有意义
        keep_alive=payload.keep_alive if payload.type == "menu" else False,
    )
    session.add(perm)
    await session.commit()
    await session.refresh(perm)
    return ApiResponse(success=True, message="权限点创建成功", data=_build_node(perm))


@router.put("/permissions/reorder", response_model=ApiResponse)
async def reorder_permissions(
    payload: PermissionReorderRequest,
    _: User = Depends(deps.require_role("ADMIN")),
    session: AsyncSession = Depends(deps.get_db_session),
) -> ApiResponse:
    """批量调整权限点的层级与排序（拖拽编辑）。

    只允许改 parent_code 与 sort，不碰 name/path/icon 等字段。
    按钮节点（type=button）不参与拖拽：其父级必须是菜单，且层级不可变，
    这里对按钮只更新 sort（同一菜单内的操作顺序）。
    """
    if not payload.items:
        return ApiResponse(success=False, message="没有需要调整的节点")

    codes = [item.code for item in payload.items]
    rows = list(
        (await session.execute(select(Permission).where(Permission.code.in_(codes)))).scalars().all()
    )
    by_code = {row.code: row for row in rows}

    missing = [code for code in codes if code not in by_code]
    if missing:
        return ApiResponse(success=False, message=f"权限点不存在：{','.join(missing)}")

    # 校验父级：必须存在且不能形成环
    for item in payload.items:
        node = by_code[item.code]
        parent_code = item.parent_code or None

        if parent_code:
            if parent_code == item.code:
                return ApiResponse(success=False, message=f"「{node.name}」的父级不能是自己")
            parent = by_code.get(parent_code) or (
                await session.execute(select(Permission).where(Permission.code == parent_code))
            ).scalar_one_or_none()
            if parent is None:
                return ApiResponse(success=False, message=f"父级权限点不存在：{parent_code}")

            # 层级合法性：
            # - 按钮只能挂在菜单下（按钮是菜单内的操作）
            # - 目录只能挂在目录下（目录是顶层分组容器，不能塞进菜单）
            if node.type == "button" and parent.type != "menu":
                return ApiResponse(
                    success=False,
                    message=f"按钮「{node.name}」只能挂在菜单下，不能挂到{parent.type}",
                )
            if node.type == "directory" and parent.type != "directory":
                return ApiResponse(
                    success=False,
                    message=f"目录「{node.name}」只能挂在目录下，不能挂到{parent.type}",
                )

        # 环检测：新父级不能是自己的后代
        if parent_code:
            cursor = parent_code
            seen: set[str] = set()
            while cursor and cursor not in seen:
                if cursor == item.code:
                    return ApiResponse(success=False, message=f"「{node.name}」不能移动到自己的子节点下")
                seen.add(cursor)
                parent_row = by_code.get(cursor)
                if parent_row is None:
                    parent_row = (
                        await session.execute(select(Permission).where(Permission.code == cursor))
                    ).scalar_one_or_none()
                cursor = parent_row.parent_code if parent_row else None

    for item in payload.items:
        node = by_code[item.code]
        node.parent_code = item.parent_code or None
        node.sort = item.sort

    await session.commit()
    return ApiResponse(success=True, message=f"已调整 {len(payload.items)} 个节点的层级与排序")


@router.put("/permissions/{permission_id}", response_model=ApiResponse)
async def update_permission(
    permission_id: int,
    payload: PermissionUpdateRequest,
    _: User = Depends(deps.require_role("ADMIN")),
    session: AsyncSession = Depends(deps.get_db_session),
) -> ApiResponse:
    """更新权限点（code 不可修改）。"""
    perm = await session.get(Permission, permission_id)
    if perm is None:
        return ApiResponse(success=False, message="权限点不存在")

    data = payload.model_dump(exclude_unset=True)
    if not data:
        return ApiResponse(success=False, message="请至少填写一个修改项")

    if "type" in data and data["type"] not in VALID_TYPES:
        return ApiResponse(success=False, message="节点类型仅支持 directory/menu/button")

    # 页面缓存只对菜单类型生效：改成目录/按钮时自动关闭，避免残留脏配置
    effective_type = data.get("type", perm.type or "menu")
    if effective_type != "menu" and ("type" in data or "keep_alive" in data):
        data["keep_alive"] = False

    if "parent_code" in data and data["parent_code"]:
        if data["parent_code"] == perm.code:
            return ApiResponse(success=False, message="父级不能是自己")
        parent = (
            await session.execute(select(Permission).where(Permission.code == data["parent_code"]))
        ).scalar_one_or_none()
        if parent is None:
            return ApiResponse(success=False, message="父级权限点不存在")

    for field_name, value in data.items():
        setattr(perm, field_name, value if value != "" else None)

    await session.commit()
    await session.refresh(perm)
    return ApiResponse(success=True, message="权限点更新成功", data=_build_node(perm))


@router.delete("/permissions/{permission_id}", response_model=ApiResponse)
async def delete_permission(
    permission_id: int,
    _: User = Depends(deps.require_role("ADMIN")),
    session: AsyncSession = Depends(deps.get_db_session),
) -> ApiResponse:
    """删除权限点（有子节点时禁止删除；被角色引用的菜单/按钮禁止删除）。

    目录（directory）是纯侧边栏分组容器，不参与任何权限判定，
    因此即使 xy_role_permissions 里还残留指向它的记录，也允许直接删除并顺带清理。
    否则用户在权限页把目录下的元素清空后，会被「仍被 N 个角色使用」永久挡住。
    """
    perm = await session.get(Permission, permission_id)
    if perm is None:
        return ApiResponse(success=False, message="权限点不存在")

    child_count = (
        await session.execute(
            select(func.count()).select_from(Permission).where(Permission.parent_code == perm.code)
        )
    ).scalar() or 0
    if child_count:
        return ApiResponse(success=False, message=f"该节点下还有 {child_count} 个子节点，请先删除子节点")

    is_directory = (perm.type or "menu") == "directory"

    if not is_directory:
        role_count = (
            await session.execute(
                select(func.count()).select_from(RolePermission).where(
                    RolePermission.permission_id == perm.id
                )
            )
        ).scalar() or 0
        if role_count:
            return ApiResponse(
                success=False, message=f"该权限点仍被 {role_count} 个角色使用，请先取消授权"
            )
    else:
        # 目录：残留的角色授权是历史种子留下的死数据，删除目录时一并清理
        stale_links = (
            (await session.execute(
                select(RolePermission).where(RolePermission.permission_id == perm.id)
            )).scalars().all()
        )
        for link in stale_links:
            await session.delete(link)

    await session.delete(perm)
    await session.commit()
    return ApiResponse(success=True, message="权限点已删除")


__all__ = ["router"]
