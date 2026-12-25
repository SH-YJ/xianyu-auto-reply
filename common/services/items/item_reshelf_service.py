"""闲鱼商品编辑服务（重新上架 / 改价）。

重新上架按账号类型分流：
- 普通账号：参照 pyxianyu 的 ``reshelf_item``，走个人版
  ``mtop.idle.pc.idleitem.editDetail`` / ``edit``，按详情原样回填后置为在售；
- 鱼小铺账号：走卖家后台 ``mtop.idle.pc.backend.idleitem.editdetail`` / ``edit``，
  载荷与商品编辑共用同一套构造器，只把 ``itemStatus`` 置为 0（在售）。

说明：
- 仅用于「同一商品重新上架 / 改价」，不用于发布新商品；
- 请求头与 spm 参数沿用对应发布链路抓包；
- 成功与否以 mtop 的 ret 与业务字段共同判定。
"""
from __future__ import annotations

import json
import uuid
from typing import Any

from loguru import logger

from common.services.backend_web_loader import load_backend_web_module
from common.services.integrations.xianyu_mtop import mtop_call
from common.services.accounts.account_capability_service import resolve_publish_capability_by_id

EDIT_DETAIL_API = "mtop.idle.pc.idleitem.editDetail"
EDIT_API = "mtop.idle.pc.idleitem.edit"
# 鱼小铺重新上架复用 backend-web 的编辑实现（common 层通过动态加载避免直接依赖 app 包）
SELLER_EDIT_SERVICE_MODULE = "common.services._shared_xianyu_item_edit_service"
SELLER_EDIT_SERVICE_PATH = "backend-web/app/modules/items/services/xianyu_item_edit.py"
PUBLISH_EXTRA_PARAMS = {
    "spm_cnt": "a21ybx.publish.0.0",
    "spm_pre": "a21ybx.publish.0.0",
}
# 平台成功时可能返回这些业务码，其余非空取值一律视为失败
_SUCCESS_CODES = {"", "0", "200", "success", "SUCCESS"}

# 编辑详情中可直接沿用的标量字段
_SCALAR_KEYS = (
    "attribute_biz_line",
    "bizcode",
    "bucketId",
    "canBargain",
    "defaultPrice",
    "errorTipsMsg",
    "freebies",
    "itemStatus",
    "itemTypeStr",
    "quantity",
    "scene",
    "simpleItem",
    "supportBargainPrice",
    "topics",
)
# 编辑详情中可直接沿用的对象字段
_OBJECT_KEYS = (
    "asyncSecurityInfo",
    "baseParams",
    "itemAddrDTO",
    "itemCatDTO",
    "itemGroupDTO",
    "itemPostFeeDTO",
    "itemPriceDTO",
    "itemTextDTO",
    "itemTopicParams",
    "yhbItemInfoDTO",
)
# 编辑详情中可直接沿用的列表字段
_LIST_KEYS = (
    "imageInfoDOList",
    "itemLabelExtList",
    "itemProperties",
    "itemSkuList",
    "userRightsProtocols",
)


def _text(value: Any) -> str:
    return str(value or "").strip()


def _as_bool(value: Any) -> bool:
    return str(value).strip().lower() in ("true", "1")


async def _detect_is_fish_shop(
    *,
    account_id: str,
    cookies_str: str,
    owner_id: int | None,
    proxy: str | None = None,
) -> tuple[bool, str]:
    """读取本地账号属性判定是否鱼小铺，本地未检测时实时探测一次；失败或异常时按普通账号处理。

    属性统一落库在 xy_accounts.account_type（登录时检测/账号管理页手动刷新，
    见 common/services/account_capability_service.py），与商品同步、改价的判定保持一致；
    检测失败只影响分流方式，不会让重新上架直接失败（普通账号链路对个人商品仍然有效）。

    Args:
        account_id: 闲鱼账号标识。
        cookies_str: 账号 Cookie。
        owner_id: 账号所属用户ID。
        proxy: 可选的 HTTP 代理（后台任务的风控出口）。
    Returns:
        tuple: (是否鱼小铺, 可能刷新后的 Cookie)。
    """
    try:
        capability = await resolve_publish_capability_by_id(
            account_id=account_id,
            cookie=cookies_str,
            owner_id=owner_id,
            proxy=proxy,
        )
    except Exception as exc:  # noqa: BLE001
        logger.warning(f"【{account_id}】重新上架-鱼小铺属性读取异常，按普通账号处理: {exc}")
        return False, cookies_str

    latest_cookie = capability.get("cookies_str") or cookies_str
    if not capability.get("success"):
        logger.warning(
            f"【{account_id}】重新上架-鱼小铺属性获取失败，按普通账号处理: "
            f"{capability.get('message') or '未知原因'}"
        )
        return False, latest_cookie
    return bool(capability.get("is_fish_shop")), latest_cookie


async def _reshelf_seller_item(
    *,
    account_id: str,
    cookies_str: str,
    item_id: str,
    owner_id: int | None,
    proxy: str | None = None,
) -> dict[str, Any]:
    """调用 backend-web 的鱼小铺重新上架实现。"""
    module = load_backend_web_module(
        module_name=SELLER_EDIT_SERVICE_MODULE,
        relative_path=SELLER_EDIT_SERVICE_PATH,
    )
    reshelf = getattr(module, "reshelf_seller_item", None)
    if reshelf is None:
        raise ImportError("backend-web 编辑服务缺少 reshelf_seller_item")
    return await reshelf(
        account_id=account_id,
        cookie=cookies_str,
        item_id=item_id,
        owner_id=owner_id,
        proxy=proxy,
    )


def _build_reshelf_payload(detail: dict[str, Any], item_id: str) -> dict[str, Any]:
    """把编辑详情转成重新上架提交载荷（对齐 pyxianyu build_reshelf_payload）。"""
    payload: dict[str, Any] = {}
    for key in _SCALAR_KEYS:
        if key in detail:
            payload[key] = detail[key]
    for key in _OBJECT_KEYS:
        if key in detail:
            payload[key] = detail[key]
    for key in _LIST_KEYS:
        if key in detail:
            payload[key] = detail[key]

    resolved_item_id = _text(detail.get("itemId") or detail.get("id") or item_id)
    payload["itemId"] = resolved_item_id
    payload["sourceId"] = _text(detail.get("sourceId")) or resolved_item_id or "editDetail"
    payload["uniqueCode"] = uuid.uuid4().hex
    payload["bizcode"] = _text(payload.get("bizcode")) or "pcMainPublish"
    payload["publishScene"] = _text(detail.get("publishScene")) or "pcMainPublish"

    payload.setdefault("quantity", "1")
    payload.setdefault("scene", "")
    payload.setdefault("itemTypeStr", "b")
    payload.setdefault("itemGroupDTO", {"groupId": ""})
    payload.setdefault("topics", [])
    payload.setdefault(
        "asyncSecurityInfo",
        {"securityStrategyHitResult": {"FORBIDDEN": [], "WARN": []}},
    )

    item_text = payload.get("itemTextDTO")
    if isinstance(item_text, dict):
        item_text = dict(item_text)
        desc = _text(item_text.get("desc"))
        title = _text(item_text.get("title"))
        if desc and not title:
            # 平台未返回独立标题时取正文第一行非空内容作为标题，并把该行从正文剔除，
            # 避免开启标题/正文分离后标题重复出现在正文里
            lines = desc.splitlines()
            for index, line in enumerate(lines):
                candidate = line.strip()
                if not candidate:
                    continue
                item_text["title"] = candidate[:30]
                rest = "\n".join(lines[index + 1 :]).strip()
                if rest:
                    item_text["desc"] = rest
                break
        elif desc and title:
            # 平台编辑详情会把标题作为 desc 首行返回，重新上架时剔除，避免正文重复出现标题
            first_line, _, rest = desc.partition("\n")
            if first_line.strip() == title and rest.strip():
                item_text["desc"] = rest.strip()
        # 编辑详情不返回 titleDescSeparate：不显式开启时平台会按 desc 首行识别标题，
        # 剔除标题行后重新上架，商品标题就会变成正文第一行（用户看到的「第二行」）。
        # 必须与发布/编辑载荷保持一致，让平台分别读取 title 与 desc。
        item_text["titleDescSeparate"] = True
        payload["itemTextDTO"] = item_text

    post_fee = payload.get("itemPostFeeDTO")
    if isinstance(post_fee, dict):
        post_fee = dict(post_fee)
        for key in ("canFreeShipping", "supportFreight", "onlyTakeSelf"):
            if key in post_fee:
                post_fee[key] = _as_bool(post_fee[key])
        payload["itemPostFeeDTO"] = post_fee

    protocols = payload.get("userRightsProtocols")
    if isinstance(protocols, list):
        normalized = []
        for protocol in protocols:
            if isinstance(protocol, dict) and "enable" in protocol:
                protocol = {**protocol, "enable": _as_bool(protocol["enable"])}
            normalized.append(protocol)
        payload["userRightsProtocols"] = normalized

    return payload


def _business_failure_message(res: dict[str, Any]) -> str:
    """识别 ret 成功但业务失败的情况。"""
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
            return message or "闲鱼返回重新上架失败"
    code = _text(data.get("code")) or _text(data.get("errorCode"))
    if code and code not in _SUCCESS_CODES:
        return message or f"闲鱼返回重新上架失败（code={code}）"
    return ""


def _response_failure(
    response: dict[str, Any], default_message: str, cookies_str: str
) -> dict[str, Any]:
    """把 mtop 失败返回转成统一结果。

    保留 account_invalid_reason 与 punish_url，调度端据此区分「登录态失效」
    与「风控/验证」：后者必须暂停自动上架并提示人工完成验证，不能继续重试。
    """
    return {
        "success": False,
        "message": response.get("error") or default_message,
        "account_invalid": bool(response.get("account_invalid")),
        "account_invalid_reason": response.get("account_invalid_reason") or "",
        "punish_url": response.get("punish_url") or "",
        "cookies_str": cookies_str,
    }


async def reshelf_item_from_xianyu(
    *,
    account_id: str,
    cookies_str: str,
    item_id: str,
    owner_id: int | None = None,
    proxy: str | None = None,
) -> dict[str, Any]:
    """调用闲鱼 PC 编辑接口把已下架商品重新上架（按账号类型分流）。

    Args:
        account_id: 闲鱼账号标识（用于令牌刷新回写与日志）。
        cookies_str: 账号 Cookie。
        item_id: 需要重新上架的闲鱼商品ID。
        owner_id: 账号所属用户ID。
        proxy: HTTP 代理地址（如 http://host:port），为空则直连。
    Returns:
        dict: {success, message, account_invalid, account_invalid_reason, punish_url, cookies_str}
    """
    item_id = _text(item_id)
    if not item_id:
        return {
            "success": False,
            "message": "缺少闲鱼商品ID，无法重新上架",
            "account_invalid": False,
            "cookies_str": cookies_str,
        }

    # 鱼小铺商品必须走卖家后台编辑接口：个人版接口不支持鱼小铺商品，
    # 误用会失败或丢失多规格/独立库存信息。检测失败时按普通账号处理（当前行为）。
    is_fish_shop, cookies_str = await _detect_is_fish_shop(
        account_id=account_id,
        cookies_str=cookies_str,
        owner_id=owner_id,
        proxy=proxy,
    )
    if is_fish_shop:
        try:
            return await _reshelf_seller_item(
                account_id=account_id,
                cookies_str=cookies_str,
                item_id=item_id,
                owner_id=owner_id,
                proxy=proxy,
            )
        except Exception as exc:  # noqa: BLE001
            logger.error(f"【{account_id}】商品 {item_id} 鱼小铺重新上架异常: {exc}")
            return {
                "success": False,
                "message": f"鱼小铺重新上架异常：{exc}",
                "account_invalid": False,
                "account_invalid_reason": "",
                "punish_url": "",
                "cookies_str": cookies_str,
            }

    detail_response = await mtop_call(
        account_id=account_id,
        cookies_str=cookies_str,
        api=EDIT_DETAIL_API,
        version="1.0",
        data={"itemId": item_id},
        owner_id=owner_id,
        proxy=proxy,
        extra_params=PUBLISH_EXTRA_PARAMS,
    )
    cookies_str = detail_response.get("cookies_str") or cookies_str
    if not detail_response.get("success"):
        message = detail_response.get("error") or "获取商品编辑详情失败"
        logger.warning(f"【{account_id}】商品 {item_id} 重新上架-获取编辑详情失败: {message}")
        return _response_failure(detail_response, "获取商品编辑详情失败", cookies_str)

    res = detail_response.get("res") if isinstance(detail_response.get("res"), dict) else {}
    detail = res.get("data") if isinstance(res.get("data"), dict) else {}
    if not detail:
        logger.warning(
            f"【{account_id}】商品 {item_id} 重新上架-编辑详情为空: "
            f"res={json.dumps(res, ensure_ascii=False, default=str)}"
        )
        return {
            "success": False,
            "message": "闲鱼未返回商品编辑详情，无法重新上架",
            "account_invalid": False,
            "cookies_str": cookies_str,
        }

    payload = _build_reshelf_payload(detail, item_id)
    # 编辑详情里的 itemStatus 是当前状态（已下架为 -2、售出下架为 1），原样提交
    # 平台只会保存编辑内容、不会恢复在售；重新上架必须显式置为 0（在售）。
    payload["itemStatus"] = "0"
    edit_response = await mtop_call(
        account_id=account_id,
        cookies_str=cookies_str,
        api=EDIT_API,
        version="1.0",
        data=payload,
        owner_id=owner_id,
        proxy=proxy,
        extra_params=PUBLISH_EXTRA_PARAMS,
    )
    cookies_str = edit_response.get("cookies_str") or cookies_str
    if not edit_response.get("success"):
        message = edit_response.get("error") or "重新上架请求失败"
        logger.warning(f"【{account_id}】商品 {item_id} 重新上架失败: {message}")
        return _response_failure(edit_response, "重新上架请求失败", cookies_str)

    edit_res = edit_response.get("res") if isinstance(edit_response.get("res"), dict) else {}
    business_failure = _business_failure_message(edit_res)
    if business_failure:
        logger.warning(f"【{account_id}】商品 {item_id} 重新上架被平台拒绝: {business_failure}")
        return {
            "success": False,
            "message": business_failure,
            "account_invalid": False,
            "cookies_str": cookies_str,
        }

    logger.info(f"【{account_id}】商品 {item_id} 重新上架成功")
    return {
        "success": True,
        "message": "商品已重新上架",
        "account_invalid": False,
        "cookies_str": cookies_str,
    }


async def update_personal_item_price(
    *,
    account_id: str,
    cookies_str: str,
    item_id: str,
    single: dict[str, Any] | None = None,
    sku_list: list[dict[str, Any]] | None = None,
    owner_id: int | None = None,
    proxy: str | None = None,
) -> dict[str, Any]:
    """用个人版编辑接口修改普通账号商品的价格与库存。

    个人版没有独立的改价接口，沿用「拉取编辑详情 → 修改价格/库存 → 全量提交」的链路，
    与重新上架使用同一套载荷构造，避免覆盖商品其它字段。

    Args:
        account_id: 闲鱼账号标识。
        cookies_str: 账号 Cookie。
        item_id: 闲鱼商品ID。
        single: 单规格 {"price": 元, "quantity": int}。
        sku_list: 多规格 [{"sku_id": str, "price": 元, "quantity": int}, ...]。
        owner_id: 账号所属用户ID。
        proxy: HTTP 代理地址（如 http://host:port），为空则直连。
    Returns:
        dict: {success, message, account_invalid, cookies_str}
    """
    item_id = _text(item_id)
    if not item_id:
        return {
            "success": False,
            "message": "缺少闲鱼商品ID，无法改价",
            "account_invalid": False,
            "cookies_str": cookies_str,
        }
    if bool(single) == bool(sku_list):
        return {
            "success": False,
            "message": "改价参数错误：单规格与多规格需二选一",
            "account_invalid": False,
            "cookies_str": cookies_str,
        }

    detail_response = await mtop_call(
        account_id=account_id,
        cookies_str=cookies_str,
        api=EDIT_DETAIL_API,
        version="1.0",
        data={"itemId": item_id},
        owner_id=owner_id,
        proxy=proxy,
        extra_params=PUBLISH_EXTRA_PARAMS,
    )
    cookies_str = detail_response.get("cookies_str") or cookies_str
    if not detail_response.get("success"):
        message = detail_response.get("error") or "获取商品编辑详情失败"
        logger.warning(f"【{account_id}】商品 {item_id} 改价-获取编辑详情失败: {message}")
        return {
            "success": False,
            "message": message,
            "account_invalid": bool(detail_response.get("account_invalid")),
            "cookies_str": cookies_str,
        }
    res = detail_response.get("res") if isinstance(detail_response.get("res"), dict) else {}
    detail = res.get("data") if isinstance(res.get("data"), dict) else {}
    if not detail:
        logger.warning(
            f"【{account_id}】商品 {item_id} 改价-编辑详情为空: "
            f"res={json.dumps(res, ensure_ascii=False, default=str)}"
        )
        return {
            "success": False,
            "message": "闲鱼未返回商品编辑详情，无法改价",
            "account_invalid": False,
            "cookies_str": cookies_str,
        }

    payload = _build_reshelf_payload(detail, item_id)
    if single:
        price_in_cent = str(round(float(single["price"]) * 100))
        price_dto = payload.get("itemPriceDTO")
        price_dto = dict(price_dto) if isinstance(price_dto, dict) else {}
        price_dto["priceInCent"] = price_in_cent
        # 划线价低于新售价时同步抬到新售价，避免平台以「原价低于售价」拒绝本次修改
        orig_price = _text(price_dto.get("origPriceInCent"))
        if orig_price.isdigit() and int(orig_price) < int(price_in_cent):
            price_dto["origPriceInCent"] = price_in_cent
        payload["itemPriceDTO"] = price_dto
        payload["quantity"] = str(int(single["quantity"]))
    else:
        price_map = {
            _text(sku.get("sku_id")): {
                "priceInCent": str(round(float(sku["price"]) * 100)),
                "quantity": str(int(sku["quantity"])),
            }
            for sku in (sku_list or [])
        }
        matched: set[str] = set()
        for sku in payload.get("itemSkuList") or []:
            if not isinstance(sku, dict):
                continue
            sku_id = _text(sku.get("skuId"))
            update = price_map.get(sku_id)
            if not update:
                continue
            sku["priceInCent"] = update["priceInCent"]
            sku["quantity"] = update["quantity"]
            matched.add(sku_id)
        missing = [sku_id for sku_id in price_map if sku_id not in matched]
        if missing:
            return {
                "success": False,
                "message": f"平台商品中未找到规格：{', '.join(missing)}",
                "account_invalid": False,
                "cookies_str": cookies_str,
            }

    edit_response = await mtop_call(
        account_id=account_id,
        cookies_str=cookies_str,
        api=EDIT_API,
        version="1.0",
        data=payload,
        owner_id=owner_id,
        proxy=proxy,
        extra_params=PUBLISH_EXTRA_PARAMS,
    )
    cookies_str = edit_response.get("cookies_str") or cookies_str
    if not edit_response.get("success"):
        message = edit_response.get("error") or "改价请求失败"
        logger.warning(f"【{account_id}】商品 {item_id} 改价失败: {message}")
        return {
            "success": False,
            "message": message,
            "account_invalid": bool(edit_response.get("account_invalid")),
            "cookies_str": cookies_str,
        }
    edit_res = edit_response.get("res") if isinstance(edit_response.get("res"), dict) else {}
    business_failure = _business_failure_message(edit_res)
    if business_failure:
        logger.warning(f"【{account_id}】商品 {item_id} 改价被平台拒绝: {business_failure}")
        return {
            "success": False,
            "message": business_failure,
            "account_invalid": False,
            "cookies_str": cookies_str,
        }

    logger.info(f"【{account_id}】商品 {item_id} 改价成功")
    return {
        "success": True,
        "message": "改价成功",
        "account_invalid": False,
        "cookies_str": cookies_str,
    }


__all__ = ["reshelf_item_from_xianyu", "update_personal_item_price"]
