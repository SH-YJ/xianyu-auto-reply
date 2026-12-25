"""
闲鱼商品编辑服务（鱼小铺 + 普通账号）。

功能：
1. 拉取平台商品详情并转成编辑表单数据；
2. 提交编辑，载荷与单品发布完全共用一套构造器；
3. 提交前重新拉取平台详情作为快照，未改动的图片/视频/地址/运费直接复用，避免全量覆盖丢字段。

说明：
- 鱼小铺账号走卖家后台接口 mtop.idle.pc.backend.idleitem.editdetail / edit；
- 普通账号走个人版 PC 接口 mtop.idle.pc.idleitem.editDetail / edit（与重新上架链路一致）；
- 鱼小铺请求头、spm 参数与单品发布接口一致（抓包确认）；个人版请求体直接是完整载荷，
  不像鱼小铺那样包在 inputJson 里；
- edit 为全量覆盖式提交，不是增量更新，因此必须带上完整载荷；
- 价格单位为分（priceInCent），与已有改价接口（元）不同，切勿混用。
"""
from __future__ import annotations

import json
from pathlib import Path
from typing import Any

from loguru import logger

from app.core.paths import STATIC_ROOT
from app.modules.publish.services.xianyu_direct_payload import DirectPublishError, text as _text
from app.modules.items.services.xianyu_item_edit_mapper import map_edit_detail_to_form
from app.modules.items.services.xianyu_item_payload_builder import build_item_payload
from app.modules.items.services.xianyu_item_snapshot import as_int
from common.services.integrations.xianyu_mtop import mtop_call
from common.services.accounts.account_capability_service import resolve_publish_capability_by_id

EDIT_DETAIL_API = "mtop.idle.pc.backend.idleitem.editdetail"
EDIT_API = "mtop.idle.pc.backend.idleitem.edit"
SELLER_ORIGIN = "https://seller.goofish.com"
SELLER_REFERER = "https://seller.goofish.com/?site=COMMONPRO"
# 抓包确认：编辑接口与发布接口使用同一套 spm 与站点标识
SELLER_EXTRA_PARAMS = {
    "idle_site_biz_code": "COMMONPRO",
    "spm_cnt": "a21107h.42826273.0.0",
}
SELLER_EXTRA_HEADERS = {
    "idle_site_biz_code": "COMMONPRO",
    "idle_user_group_member_id": "",
}
# 普通账号（个人版 PC）编辑接口：与重新上架链路相同的接口与 spm 参数
PERSONAL_EDIT_DETAIL_API = "mtop.idle.pc.idleitem.editDetail"
PERSONAL_EDIT_API = "mtop.idle.pc.idleitem.edit"
PERSONAL_EXTRA_PARAMS = {
    "spm_cnt": "a21ybx.publish.0.0",
    "spm_pre": "a21ybx.publish.0.0",
}
# 业务失败码白名单：平台成功时可能返回这些值，其余非空取值一律视为失败
_SUCCESS_CODES = {"", "0", "200", "success", "SUCCESS"}
# 重新上架时的默认库存：售罄下架的单规格商品平台库存是 0，原样提交等于上架了也买不了
RELIST_DEFAULT_QUANTITY = 1


def _fail(
    message: str,
    *,
    account_invalid: bool,
    cookie: str,
    account_invalid_reason: str = "",
    punish_url: str = "",
) -> dict[str, Any]:
    """构造统一的失败返回，避免各分支重复拼字典。"""
    return {
        "success": False,
        "message": message,
        "account_invalid": account_invalid,
        "account_invalid_reason": account_invalid_reason,
        "punish_url": punish_url,
        "cookies_str": cookie,
        "data": None,
    }


async def _call_seller_api(
    *,
    account_id: str,
    cookie: str,
    owner_id: int | None,
    api: str,
    data: dict[str, Any],
    proxy: str | None = None,
) -> dict[str, Any]:
    """按卖家后台的请求头与 spm 参数调用编辑相关 mtop 接口。

    Args:
        account_id: 闲鱼账号标识。
        cookie: 账号 Cookie。
        owner_id: 账号所属用户ID，令牌刷新回写使用。
        api: mtop 接口名。
        data: 接口业务参数。
        proxy: 可选的 HTTP 代理（后台任务的风控出口）。
    Returns:
        dict: mtop_call 的原始返回（success/account_invalid/res/error/cookies_str）。
    """
    return await mtop_call(
        account_id=account_id,
        cookies_str=cookie,
        api=api,
        version="1.0",
        data=data,
        owner_id=owner_id,
        proxy=proxy,
        extra_params=SELLER_EXTRA_PARAMS,
        origin=SELLER_ORIGIN,
        referer=SELLER_REFERER,
        extra_headers=SELLER_EXTRA_HEADERS,
    )


async def _call_personal_api(
    *,
    account_id: str,
    cookie: str,
    owner_id: int | None,
    api: str,
    data: dict[str, Any],
    proxy: str | None = None,
) -> dict[str, Any]:
    """按普通账号（个人版 PC）的请求参数调用编辑相关 mtop 接口。

    Args:
        account_id: 闲鱼账号标识。
        cookie: 账号 Cookie。
        owner_id: 账号所属用户ID，令牌刷新回写使用。
        api: mtop 接口名。
        data: 接口业务参数（个人版 edit 直接提交完整载荷，不包 inputJson）。
        proxy: 可选的 HTTP 代理（后台任务的风控出口）。
    Returns:
        dict: mtop_call 的原始返回（success/account_invalid/res/error/cookies_str）。
    """
    return await mtop_call(
        account_id=account_id,
        cookies_str=cookie,
        api=api,
        version="1.0",
        data=data,
        owner_id=owner_id,
        proxy=proxy,
        extra_params=PERSONAL_EXTRA_PARAMS,
    )


def _loggable_response(response: dict[str, Any]) -> str:
    """把 mtop 返回裁剪成可写日志的内容（剔除 Cookie 等凭据）。

    Args:
        response: mtop_call 的原始返回。
    Returns:
        str: 仅含业务字段（success/account_invalid/res/error）的 JSON 字符串。
    """
    safe = {key: response.get(key) for key in ("success", "account_invalid", "res", "error")}
    return json.dumps(safe, ensure_ascii=False, default=str)


async def _resolve_account_type(
    *, account_id: str, cookie: str, owner_id: int | None
) -> tuple[str, bool, dict[str, Any] | None]:
    """读取本地账号属性识别账号类型，决定编辑走鱼小铺后台接口还是个人版接口。

    属性统一落库在 xy_accounts.account_type（登录时检测/账号管理页手动刷新，
    见 common/services/account_capability_service.py），本地未检测时才实时探测一次。

    Args:
        account_id: 闲鱼账号标识。
        cookie: 账号 Cookie。
        owner_id: 账号所属用户ID。
    Returns:
        tuple: (可能刷新后的 Cookie, 是否鱼小铺, 失败返回)，识别成功时失败返回为 None。
    """
    capability = await resolve_publish_capability_by_id(
        account_id=account_id, cookie=cookie, owner_id=owner_id
    )
    cookie = capability.get("cookies_str") or cookie
    if not capability.get("success"):
        return cookie, False, _fail(
            capability.get("message") or "账号发布能力检测失败，请稍后重试",
            account_invalid=bool(capability.get("account_invalid")),
            cookie=cookie,
        )
    is_fish_shop = bool(capability.get("is_fish_shop"))
    if not is_fish_shop and not capability.get("detection_reliable", True):
        # 检测不可信也可能是限流/风控导致，此时按个人版接口编辑；
        # 与商品同步链路一致：误判只会让本次编辑失败，不会按错误方式新增商品
        logger.warning(
            f"账号[{account_id}]鱼小铺判定不可信，按普通账号走个人版编辑接口: "
            f"{capability.get('detection_unreliable_reason') or '鱼小铺后台配置暂时取不到'}"
        )
    return cookie, is_fish_shop, None


async def _fetch_edit_detail(
    *,
    account_id: str,
    cookie: str,
    item_id: str,
    owner_id: int | None,
    is_fish_shop: bool,
    proxy: str | None = None,
) -> tuple[str, dict[str, Any] | None, dict[str, Any] | None]:
    """拉取平台商品编辑详情。

    Args:
        account_id: 闲鱼账号标识。
        cookie: 账号 Cookie。
        item_id: 闲鱼商品ID。
        owner_id: 账号所属用户ID。
        is_fish_shop: True 走卖家后台 editdetail，False 走个人版 editDetail。
        proxy: 可选的 HTTP 代理（后台任务的风控出口）。
    Returns:
        tuple: (可能刷新后的 Cookie, 商品详情, 失败返回)，成功时失败返回为 None。
    """
    detail_data = {"itemId": item_id}
    if is_fish_shop:
        response = await _call_seller_api(
            account_id=account_id,
            cookie=cookie,
            owner_id=owner_id,
            api=EDIT_DETAIL_API,
            data=detail_data,
            proxy=proxy,
        )
    else:
        response = await _call_personal_api(
            account_id=account_id,
            cookie=cookie,
            owner_id=owner_id,
            api=PERSONAL_EDIT_DETAIL_API,
            data=detail_data,
            proxy=proxy,
        )
    cookie = response.get("cookies_str") or cookie
    if not response.get("success"):
        logger.error(
            f"闲鱼商品编辑详情接口失败完整返回: account_id={account_id}, item_id={item_id}, "
            f"response={_loggable_response(response)}"
        )
        return (
            cookie,
            None,
            _fail(
                f"获取闲鱼商品详情失败：{response.get('error') or '未知错误'}",
                account_invalid=bool(response.get("account_invalid")),
                account_invalid_reason=response.get("account_invalid_reason") or "",
                punish_url=response.get("punish_url") or "",
                cookie=cookie,
            ),
        )
    res = response.get("res") if isinstance(response.get("res"), dict) else {}
    detail = res.get("data") if isinstance(res.get("data"), dict) else None
    if not detail or not _text(detail.get("itemId")):
        logger.error(
            f"闲鱼商品编辑详情返回结构异常: account_id={account_id}, item_id={item_id}, "
            f"res={json.dumps(res, ensure_ascii=False, default=str)}"
        )
        return cookie, None, _fail("闲鱼未返回商品详情，无法编辑", account_invalid=False, cookie=cookie)
    return cookie, detail, None


def _business_failure_message(res: dict[str, Any]) -> str:
    """从 edit 接口返回里识别「ret 成功但业务失败」的情况。

    抓包中 edit 的响应体为空，成功结构未知，因此按通用标志位判断：
    data 里显式的 success=false 或非白名单 code 一律视为失败。

    Args:
        res: mtop 返回的完整响应 JSON。
    Returns:
        str: 失败提示，判定为成功时返回空串。
    """
    data = res.get("data") if isinstance(res.get("data"), dict) else {}
    if not data:
        return ""
    message = ""
    for key in ("msg", "message", "errorMsg", "errMsg", "resultMsg", "tips"):
        message = _text(data.get(key))
        if message:
            break
    for key in ("success", "isSuccess"):
        if key in data and data.get(key) in (False, "false", "False"):
            return message or "闲鱼返回编辑失败"
    code = _text(data.get("code")) or _text(data.get("errorCode"))
    if code and code not in _SUCCESS_CODES:
        return message or f"闲鱼返回编辑失败（code={code}）"
    return ""


async def fetch_seller_item_edit_detail(
    *, account_id: str, cookie: str, item_id: str, owner_id: int | None = None
) -> dict[str, Any]:
    """拉取平台商品详情并转成编辑表单数据（鱼小铺与普通账号均支持）。

    Args:
        account_id: 闲鱼账号标识（cookie_id）。
        cookie: 账号 Cookie。
        item_id: 闲鱼商品ID。
        owner_id: 账号所属用户ID。
    Returns:
        dict: {success, message, account_invalid, cookies_str, data:{form}}
    """
    item_id = _text(item_id)
    if not item_id:
        return _fail("缺少闲鱼商品ID，无法编辑", account_invalid=False, cookie=cookie)

    cookie, is_fish_shop, failure = await _resolve_account_type(
        account_id=account_id, cookie=cookie, owner_id=owner_id
    )
    if failure:
        return failure

    cookie, detail, failure = await _fetch_edit_detail(
        account_id=account_id,
        cookie=cookie,
        item_id=item_id,
        owner_id=owner_id,
        is_fish_shop=is_fish_shop,
    )
    if failure:
        return failure

    form = map_edit_detail_to_form(detail or {})
    if is_fish_shop:
        # 鱼小铺同时下发当前分类支持的服务承诺开关供前端回显/勾选（普通账号无权限调该接口）
        from app.modules.publish.services.publish_service_cards import (
            fetch_publish_service_cards,
        )

        try:
            card_form = {
                **form,
                "description": form.get("description") or "",
            }
            parsed, cookie = await fetch_publish_service_cards(
                account_id=account_id,
                cookie=cookie,
                owner_id=owner_id,
                item_data=card_form,
            )
            snapshot_rights = {
                item["serviceCode"]: item["enable"]
                for item in (form.get("user_rights_protocols") or [])
                if isinstance(item, dict) and item.get("serviceCode")
            }
            services = parsed.get("services") or []
            options = []
            for service in services:
                code = service["code"]
                options.append({
                    "code": code,
                    "name": service["name"],
                    "desc": service["desc"],
                    "enable": bool(snapshot_rights.get(code, service["default_enable"])),
                    "default_enable": service["default_enable"],
                    "force_chosen": service["force_chosen"],
                    "exclude_service_codes": service["exclude_service_codes"],
                })
            form["service_options"] = options
            form["support_service"] = parsed.get("support_service", True)
        except Exception as exc:
            # 查询动态服务失败不阻塞编辑详情读取，前端回退展示快照中已有的承诺开关
            logger.warning(
                f"商品编辑获取动态服务列表失败: account_id={account_id}, item_id={item_id}, error={exc}"
            )
            form["service_options"] = [
                {
                    "code": item["serviceCode"],
                    "name": item["serviceCode"],
                    "desc": "",
                    "enable": bool(item["enable"]),
                    "default_enable": bool(item["enable"]),
                    "force_chosen": False,
                    "exclude_service_codes": [],
                }
                for item in (form.get("user_rights_protocols") or [])
                if isinstance(item, dict) and item.get("serviceCode")
            ]
    else:
        # 普通账号：直接回显快照中的承诺项（保持原有提交行为）
        form["service_options"] = [
            {
                "code": item["serviceCode"],
                "name": item["serviceCode"],
                "desc": "",
                "enable": bool(item["enable"]),
                "default_enable": bool(item["enable"]),
                "force_chosen": False,
                "exclude_service_codes": [],
            }
            for item in (form.get("user_rights_protocols") or [])
            if isinstance(item, dict) and item.get("serviceCode")
        ]
    return {
        "success": True,
        "message": "获取商品详情成功",
        "account_invalid": False,
        "cookies_str": cookie,
        "data": {"form": form, "is_fish_shop": is_fish_shop},
    }


async def fetch_item_platform_status(
    *, account_id: str, cookie: str, item_id: str, owner_id: int | None = None,
    proxy: str | None = None,
) -> dict[str, Any]:
    """只读查询平台当前的商品在售状态（卖家编辑详情接口的 itemStatus）。

    与重新上架共用同一套编辑详情接口与账号分流，不提交编辑：0-在售，1-已售出，
    -2-已下架，-1-已删除。不调买家侧公开详情接口，避免高频请求触发风控。

    Args:
        account_id: 闲鱼账号标识（cookie_id）。
        cookie: 账号 Cookie。
        item_id: 闲鱼商品ID。
        owner_id: 账号所属用户ID。
        proxy: 可选的 HTTP 代理（后台任务的风控出口）。
    Returns:
        dict: {success, message, account_invalid, account_invalid_reason, punish_url,
        cookies_str, item_status}
    """
    item_id = _text(item_id)
    if not item_id:
        return _fail("缺少闲鱼商品ID，无法查询在售状态", account_invalid=False, cookie=cookie)

    cookie, is_fish_shop, failure = await _resolve_account_type(
        account_id=account_id, cookie=cookie, owner_id=owner_id
    )
    if failure:
        return failure

    cookie, detail, failure = await _fetch_edit_detail(
        account_id=account_id,
        cookie=cookie,
        item_id=item_id,
        owner_id=owner_id,
        is_fish_shop=is_fish_shop,
        proxy=proxy,
    )
    if failure:
        return failure

    detail = detail or {}
    # 个人版与卖家后台的编辑详情都带 itemStatus；兼容个别返回用下划线键名
    raw_status = detail.get("itemStatus")
    if raw_status is None:
        raw_status = detail.get("item_status")
    return {
        "success": True,
        "message": "获取商品在售状态成功",
        "account_invalid": False,
        "account_invalid_reason": "",
        "punish_url": "",
        "cookies_str": cookie,
        "item_status": _text(raw_status),
        "data": None,
    }


async def edit_seller_item(
    *,
    account_id: str,
    cookie: str,
    item_id: str,
    item_data: dict[str, Any],
    owner_id: int | None = None,
    static_root: str | Path | None = None,
) -> dict[str, Any]:
    """提交商品编辑（鱼小铺与普通账号均支持），载荷与单品发布共用构造器。

    Args:
        account_id: 闲鱼账号标识（cookie_id）。
        cookie: 账号 Cookie。
        item_id: 闲鱼商品ID。
        item_data: 编辑表单数据（字段与单品发布一致）。
        owner_id: 账号所属用户ID。
        static_root: 本地静态文件根目录，解析 /static/... 图片路径使用。
    Returns:
        dict: {success, message, account_invalid, cookies_str, data:None}
    """
    item_id = _text(item_id)
    if not item_id:
        return _fail("缺少闲鱼商品ID，无法编辑", account_invalid=False, cookie=cookie)

    cookie, is_fish_shop, failure = await _resolve_account_type(
        account_id=account_id, cookie=cookie, owner_id=owner_id
    )
    if failure:
        return failure

    # 提交前重新拉取平台详情作为快照，避免用过期数据覆盖平台最新状态
    cookie, snapshot, failure = await _fetch_edit_detail(
        account_id=account_id,
        cookie=cookie,
        item_id=item_id,
        owner_id=owner_id,
        is_fish_shop=is_fish_shop,
    )
    if failure:
        return failure

    try:
        user_rights_protocols = None
        if is_fish_shop:
            # 鱼小铺编辑：按动态服务列表与前端 user_rights 合并（未改动的开关沿用快照原值）
            from app.modules.publish.services.publish_service_cards import (
                resolve_user_rights_protocols,
            )

            user_rights_protocols, cookie = await resolve_user_rights_protocols(
                account_id=account_id,
                cookie=cookie,
                owner_id=owner_id,
                item_data=item_data,
                snapshot=snapshot,
            )
        elif isinstance(item_data.get("user_rights"), dict) and item_data.get("user_rights"):
            # 普通账号编辑不调卖家后台服务接口，仅在快照承诺基础上应用用户显式修改的开关
            from app.modules.items.services.xianyu_item_snapshot import snapshot_user_rights

            merged_rights = {
                p["serviceCode"]: p["enable"]
                for p in (snapshot_user_rights(snapshot) or [])
            }
            for code, enabled in item_data["user_rights"].items():
                if isinstance(code, str) and code.strip():
                    merged_rights[code.strip()] = bool(enabled)
            user_rights_protocols = [
                {"enable": enabled, "serviceCode": code}
                for code, enabled in merged_rights.items()
            ]
        payload, cookie = await build_item_payload(
            item_data,
            cookie,
            account_id,
            owner_id,
            static_root=static_root or STATIC_ROOT,
            snapshot=snapshot,
            user_rights_protocols=user_rights_protocols,
        )
    except DirectPublishError as exc:
        return _fail(str(exc), account_invalid=exc.account_invalid, cookie=cookie)

    # edit 与 publish 的载荷字段完全一致，只多一个 itemId（抓包确认）
    payload["itemId"] = item_id
    # 抓包中 edit 的 itemCatDTO 不带 leafId，平台编辑详情也不返回该字段，为空时不提交
    cat_dto = payload.get("itemCatDTO")
    if isinstance(cat_dto, dict) and not _text(cat_dto.get("leafId")):
        cat_dto.pop("leafId", None)
    if is_fish_shop:
        response = await _call_seller_api(
            account_id=account_id,
            cookie=cookie,
            owner_id=owner_id,
            api=EDIT_API,
            data={"inputJson": json.dumps(payload, ensure_ascii=False, separators=(",", ":"))},
        )
    else:
        # 个人版 edit 直接接收完整载荷，不包 inputJson；场景标记与个人版发布保持一致
        payload["sourceId"] = _text(snapshot.get("sourceId")) or item_id
        payload["bizcode"] = "pcMainPublish"
        payload["publishScene"] = "pcMainPublish"
        response = await _call_personal_api(
            account_id=account_id,
            cookie=cookie,
            owner_id=owner_id,
            api=PERSONAL_EDIT_API,
            data=payload,
        )
    cookie = response.get("cookies_str") or cookie
    # 抓包中 edit 响应体为空，成功结构未知：无论成败都打印完整返回，便于据实收紧判定
    logger.info(
        f"闲鱼商品编辑接口完整返回: account_id={account_id}, item_id={item_id}, "
        f"response={_loggable_response(response)}"
    )
    if not response.get("success"):
        return _fail(
            f"闲鱼接口编辑失败：{response.get('error') or '未知错误'}",
            account_invalid=bool(response.get("account_invalid")),
            account_invalid_reason=response.get("account_invalid_reason") or "",
            punish_url=response.get("punish_url") or "",
            cookie=cookie,
        )
    res = response.get("res") if isinstance(response.get("res"), dict) else {}
    business_failure = _business_failure_message(res)
    if business_failure:
        return _fail(f"闲鱼接口编辑失败：{business_failure}", account_invalid=False, cookie=cookie)
    return {
        "success": True,
        "message": "商品编辑成功",
        "account_invalid": False,
        "cookies_str": cookie,
        "data": None,
    }


async def reshelf_seller_item(
    *,
    account_id: str,
    cookie: str,
    item_id: str,
    owner_id: int | None = None,
    proxy: str | None = None,
) -> dict[str, Any]:
    """鱼小铺商品重新上架（调用卖家后台编辑接口，不产生新商品）。

    与普通账号的重新上架链路思路一致：拉取卖家后台编辑详情，按编辑流程构造全量载荷，
    未改动的图片/视频/地址/运费/服务承诺直接复用平台快照，最后只把 ``itemStatus``
    置为 0（在售）。编辑接口本身只保存内容，不会恢复在售状态。

    Args:
        account_id: 闲鱼账号标识。
        cookie: 账号 Cookie。
        item_id: 需要重新上架的闲鱼商品ID。
        owner_id: 账号所属用户ID，令牌刷新回写使用。
        proxy: 可选的 HTTP 代理（后台任务的风控出口）。
    Returns:
        dict: {success, message, account_invalid, account_invalid_reason, punish_url, cookies_str}
    """
    item_id = _text(item_id)
    if not item_id:
        return _fail("缺少闲鱼商品ID，无法重新上架", account_invalid=False, cookie=cookie)

    cookie, snapshot, failure = await _fetch_edit_detail(
        account_id=account_id,
        cookie=cookie,
        item_id=item_id,
        owner_id=owner_id,
        is_fish_shop=True,
        proxy=proxy,
    )
    if failure:
        return failure

    item_data = map_edit_detail_to_form(snapshot or {})
    # 重新上架不修改视频：置空后由载荷构造器直接复用平台快照，
    # 避免回填时个别字段缺失导致全量覆盖提交把平台视频清空。
    item_data["videos"] = None
    # 售罄商品回填的库存是 0，按默认库存重新放量；多规格库存由各 SKU 提供，不在这里改
    if not item_data.get("sku_rows") and not as_int(item_data.get("quantity"), 0):
        item_data["quantity"] = RELIST_DEFAULT_QUANTITY
    try:
        payload, cookie = await build_item_payload(
            item_data,
            cookie,
            account_id,
            owner_id,
            static_root=STATIC_ROOT,
            snapshot=snapshot,
        )
    except DirectPublishError as exc:
        return _fail(str(exc), account_invalid=exc.account_invalid, cookie=cookie)

    payload["itemId"] = item_id
    # 编辑详情里的 itemStatus 是当前状态（已下架为 -2、售出下架为 1），必须显式置为 0（在售）
    payload["itemStatus"] = "0"
    # 抓包中 edit 的 itemCatDTO 不带 leafId，平台编辑详情也不返回该字段，为空时不提交
    cat_dto = payload.get("itemCatDTO")
    if isinstance(cat_dto, dict) and not _text(cat_dto.get("leafId")):
        cat_dto.pop("leafId", None)

    response = await _call_seller_api(
        account_id=account_id,
        cookie=cookie,
        owner_id=owner_id,
        api=EDIT_API,
        data={"inputJson": json.dumps(payload, ensure_ascii=False, separators=(",", ":"))},
        proxy=proxy,
    )
    cookie = response.get("cookies_str") or cookie
    # edit 响应体为空，成功结构未知：无论成败都打印完整返回，便于据实收紧判定
    logger.info(
        f"闲鱼商品重新上架（鱼小铺）接口完整返回: account_id={account_id}, item_id={item_id}, "
        f"response={_loggable_response(response)}"
    )
    if not response.get("success"):
        return _fail(
            f"闲鱼接口重新上架失败：{response.get('error') or '未知错误'}",
            account_invalid=bool(response.get("account_invalid")),
            account_invalid_reason=response.get("account_invalid_reason") or "",
            punish_url=response.get("punish_url") or "",
            cookie=cookie,
        )
    res = response.get("res") if isinstance(response.get("res"), dict) else {}
    business_failure = _business_failure_message(res)
    if business_failure:
        return _fail(f"闲鱼接口重新上架失败：{business_failure}", account_invalid=False, cookie=cookie)

    logger.info(f"闲鱼商品重新上架（鱼小铺）成功: account_id={account_id}, item_id={item_id}")
    return {
        "success": True,
        "message": "商品已重新上架",
        "account_invalid": False,
        "account_invalid_reason": "",
        "punish_url": "",
        "cookies_str": cookie,
        "data": None,
    }


__all__ = [
    "edit_seller_item",
    "fetch_item_platform_status",
    "fetch_seller_item_edit_detail",
    "reshelf_seller_item",
]
