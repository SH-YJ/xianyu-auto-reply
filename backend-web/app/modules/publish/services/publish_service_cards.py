"""
闲鱼发布页动态「服务」承诺卡片接口（mtop.idle.pc.backend.publish.service.cards.list）。

实测结论（2026-12-25 抓包 + 线上验证）：
- 每个商品/类目下发的服务项不同：卡券/虚拟类目常见「无法使用全额退」+「10分钟发货」
  （且 defaultEnable=true），实物类目常见「不符必赔/48小时发货/24小时发货/描述不符包邮退」
  （defaultEnable=false）。因此不能固定写死三项。
- 该接口为鱼小铺卖家后台专属：普通账号调用返回 FAIL_BIZ_IDLE_USER_UNAUTHORIZED。
- 请求体三个顶层字段 itemInfoJson / cpvList / param 缺一不可，且必须全部传 JSON 字符串
  （传原生 dict/list 会被网关判 PARAM_ILLEGAL::param exists blank）。
- itemInfoJson 必须含 itemCatDTO 和 itemTextDTO，itemTextDTO 里需带 richTextDesc 或 descPath，
  否则部分类目返回空 services。
"""
from __future__ import annotations

import json
from typing import Any

from loguru import logger

from app.modules.publish.services.xianyu_direct_payload import text as _text
from common.services.integrations.xianyu_mtop import mtop_call

SERVICE_CARDS_API = "mtop.idle.pc.backend.publish.service.cards.list"
SERVICE_CARDS_VERSION = "1.0"
SELLER_ORIGIN = "https://seller.goofish.com"
SELLER_REFERER = "https://seller.goofish.com/?site=COMMONPRO"
SELLER_EXTRA_PARAMS = {
    "idle_site_biz_code": "COMMONPRO",
    "spm_cnt": "a21107h.42829679.0.0",
}
SELLER_EXTRA_HEADERS = {
    "idle_site_biz_code": "COMMONPRO",
    "idle_user_group_member_id": "",
}
CATEGORY_PROPERTY_ID = "-10000"

# 新发布/素材库批量发布等未显式传 user_rights 时的兜底编码（保持历史行为，避免多余开关意外开启）
LEGACY_DEFAULT_PROTOCOL_CODES = (
    "FAST_DELIVERY_48_HOUR",
    "FAST_DELIVERY_24_HOUR",
    "NONCONFORMITY_FREE_REFUND",
)


class PublishServiceCardsError(RuntimeError):
    """动态服务卡片查询失败。"""

    def __init__(self, message: str, *, account_invalid: bool = False):
        super().__init__(message)
        self.account_invalid = account_invalid


def build_rich_text_desc(description: str) -> str:
    """构造富文本描述 JSON 字符串（供服务卡片接口识别正文内容）。"""
    lines = [line for line in (description or "").splitlines() if line.strip()]
    if not lines:
        lines = [""]
    children = [
        {
            "type": "Element",
            "children": [{"type": "Text", "text": line, "properties": {}}],
            "properties": {},
        }
        for line in lines
    ]
    return json.dumps(
        {"type": None, "children": children, "properties": {}},
        ensure_ascii=False,
        separators=(",", ":"),
    )


def build_service_item_info_json(item_data: dict[str, Any]) -> str:
    """把表单分类与正文转换成 service.cards.list 需要的 itemInfoJson 字符串。

    注意：itemTextDTO.title 仅用于服务识别，发布载荷仍按 build_item_text_dto 的规则取正文首行。
    """
    cat_id = _text(item_data.get("platform_category_id"))
    cat_name = _text(item_data.get("platform_category_name")) or _text(item_data.get("category"))
    channel_cat_id = _text(item_data.get("platform_channel_category_id"))
    description = _text(item_data.get("description"))
    item_info = {
        "itemCatDTO": {
            "catId": cat_id,
            "catName": cat_name,
            "channelCatId": channel_cat_id,
            "tbCatId": _text(item_data.get("platform_tb_category_id")),
        },
        "itemTextDTO": {
            "title": description,
            "desc": description,
            "titleDescSeparate": False,
            "richTextDesc": build_rich_text_desc(description),
        },
    }
    return json.dumps(item_info, ensure_ascii=False, separators=(",", ":"))


def build_service_cpv_list_json(
    item_data: dict[str, Any],
    card_list: list[dict[str, Any]] | None = None,
) -> str:
    """构造 cpvList 字符串：优先复用分类推荐返回的 cardList，缺失时按当前分类构造分类卡。"""
    if card_list:
        return json.dumps(
            [{"cardData": card} for card in card_list if isinstance(card, dict)],
            ensure_ascii=False,
            separators=(",", ":"),
        )
    cat_id = _text(item_data.get("platform_category_id"))
    cat_name = _text(item_data.get("platform_category_name")) or _text(item_data.get("category"))
    channel_cat_id = _text(item_data.get("platform_channel_category_id"))
    return json.dumps(
        [
            {
                "cardData": {
                    "propertyId": CATEGORY_PROPERTY_ID,
                    "propertyName": "分类",
                    "valuesList": [
                        {
                            "catId": cat_id,
                            "catName": cat_name,
                            "channelCatId": channel_cat_id,
                            "channelCatName": cat_name,
                            "isClicked": "1",
                        }
                    ],
                }
            }
        ],
        ensure_ascii=False,
        separators=(",", ":"),
    )


def _normalize_service_entry(raw: Any) -> dict[str, Any] | None:
    if not isinstance(raw, dict):
        return None
    code = _text(raw.get("code"))
    if not code:
        return None
    exclude_codes = [
        _text(code_item)
        for code_item in (raw.get("excludeServiceCodes") or [])
        if isinstance(code_item, str) and code_item.strip()
    ]
    default_enable = raw.get("defaultEnable")
    if isinstance(default_enable, str):
        default_enable = default_enable.strip().lower() in {"true", "1", "yes"}
    else:
        default_enable = bool(default_enable)
    return {
        "code": code,
        "name": _text(raw.get("name")) or code,
        "desc": _text(raw.get("desc")),
        "default_enable": default_enable,
        "force_chosen": raw.get("forceChosen") is True or str(raw.get("forceChosen")).lower() == "true",
        "exclude_service_codes": exclude_codes,
        "priority": raw.get("priority") if isinstance(raw.get("priority"), int) else 0,
    }


def _parse_service_cards_response(res: dict[str, Any] | None) -> dict[str, Any]:
    body = res if isinstance(res, dict) else {}
    ret = body.get("ret") if isinstance(body.get("ret"), list) else []
    ret_text = " ".join(str(item) for item in ret)
    data = body.get("data") if isinstance(body.get("data"), dict) else {}
    raw_services = data.get("services") if isinstance(data.get("services"), list) else []
    services = []
    seen = set()
    for entry in raw_services:
        normalized = _normalize_service_entry(entry)
        if normalized and normalized["code"] not in seen:
            seen.add(normalized["code"])
            services.append(normalized)
    services.sort(key=lambda item: item["priority"], reverse=True)
    return {
        "support_service": bool(data.get("supportService", bool(services))),
        "services": services,
        "service_card_sort": data.get("serviceCardSort") or [],
        "simple_service": data.get("simpleService"),
        "yhb_card": data.get("yhbCardV3VO"),
        "ret": ret_text,
    }


async def fetch_publish_service_cards(
    *,
    account_id: str,
    cookie: str,
    owner_id: int | None,
    item_data: dict[str, Any],
    card_list: list[dict[str, Any]] | None = None,
) -> tuple[dict[str, Any], str]:
    """调用 service.cards.list 获取当前分类可用的服务承诺列表。

    Args:
        card_list: 可选的分类推荐 cardList（cardData 列表），传入时直接作为 cpvList，
            避免发布前多请求一次分类推荐接口。

    Returns:
        tuple: ({support_service, services, ...}, 最新 cookie)

    Raises:
        PublishServiceCardsError: 分类缺失、接口失败或业务返回失败。
    """
    cat_id = _text(item_data.get("platform_category_id"))
    if not cat_id:
        raise PublishServiceCardsError("请先选择平台分类后再加载服务承诺")

    item_info_json = build_service_item_info_json(item_data)
    cpv_list_json = build_service_cpv_list_json(item_data, card_list=card_list)
    response = await mtop_call(
        account_id=account_id,
        cookies_str=cookie,
        api=SERVICE_CARDS_API,
        version=SERVICE_CARDS_VERSION,
        data={
            "itemInfoJson": item_info_json,
            "cpvList": cpv_list_json,
            "param": item_info_json,
        },
        owner_id=owner_id,
        extra_params=SELLER_EXTRA_PARAMS,
        origin=SELLER_ORIGIN,
        referer=SELLER_REFERER,
        extra_headers=SELLER_EXTRA_HEADERS,
    )
    new_cookie = response.get("cookies_str") or cookie
    if not response.get("success"):
        logger.warning(
            f"动态服务卡片接口请求失败: account_id={account_id}, cat_id={cat_id}, "
            f"error={response.get('error')}"
        )
        raise PublishServiceCardsError(
            f"获取服务承诺失败：{response.get('error') or '未知错误'}",
            account_invalid=bool(response.get("account_invalid")),
        )

    parsed = _parse_service_cards_response(response.get("res"))
    ret_text = parsed.get("ret") or ""
    if ret_text and "SUCCESS" not in ret_text:
        raise PublishServiceCardsError(f"获取服务承诺失败：{ret_text}")
    return parsed, new_cookie


def snapshot_service_defaults(snapshot: dict[str, Any] | None) -> dict[str, bool]:
    """从 editdetail 快照提取已开启的服务编码映射 {serviceCode: enable}。"""
    from app.modules.items.services.xianyu_item_snapshot import snapshot_user_rights

    protocols = snapshot_user_rights(snapshot) or []
    return {
        item["serviceCode"]: bool(item["enable"])
        for item in protocols
        if item.get("serviceCode")
    }


async def resolve_user_rights_protocols(
    *,
    account_id: str,
    cookie: str,
    owner_id: int | None,
    item_data: dict[str, Any],
    snapshot: dict[str, Any] | None = None,
) -> tuple[list[dict[str, Any]], str]:
    """解析要提交的 userRightsProtocols（鱼小铺新发布/编辑/卖同款共用）。

    规则：
    1. 优先调用平台 service.cards.list 获取当前分类下发的服务列表；
       - item_data['user_rights'] 显式传了的开关以用户选择为准；
       - 未传 user_rights 的开关：编辑场景取平台快照原值，新发布场景取 defaultEnable；
    2. 平台下发列表之外、但快照或 user_rights 里已有的服务编码原样保留，避免全量覆盖丢承诺；
    3. 接口查询失败/返回空列表时不静默关掉已有承诺：有 user_rights 用 user_rights，
       无 user_rights 但有快照用快照原值，都没有才回退历史默认三项全 False。
    """
    from app.modules.items.services.xianyu_item_snapshot import snapshot_user_rights

    snapshot_protocols = snapshot_user_rights(snapshot) or []
    snapshot_map = {p["serviceCode"]: p["enable"] for p in snapshot_protocols}

    raw_rights = item_data.get("user_rights")
    explicit_map = (
        {
            str(k).strip(): bool(v)
            for k, v in raw_rights.items()
            if isinstance(k, str) and k.strip()
        }
        if isinstance(raw_rights, dict)
        else {}
    )

    cat_id = _text(item_data.get("platform_category_id"))
    services: list[dict[str, Any]] = []
    if cat_id:
        try:
            parsed, new_cookie = await fetch_publish_service_cards(
                account_id=account_id,
                cookie=cookie,
                owner_id=owner_id,
                item_data=item_data,
            )
            cookie = new_cookie
            services = parsed.get("services") or []
        except Exception as exc:
            logger.warning(
                f"获取商品动态服务列表失败，回退快照/已选开关: account_id={account_id}, "
                f"item_id={_text((snapshot or {}).get('itemId'))}, error={exc}"
            )

    if not services:
        if explicit_map or snapshot_map:
            merged = dict(snapshot_map)
            merged.update(explicit_map)
            return _build_protocols_from_map(merged), cookie
        return _legacy_default_protocols(), cookie

    selected: dict[str, bool] = {}
    for service in services:
        code = service["code"]
        if code in explicit_map:
            enable = explicit_map[code]
        elif code in snapshot_map:
            enable = bool(snapshot_map[code])
        else:
            enable = bool(service["default_enable"])
        if service["force_chosen"]:
            enable = True
        selected[code] = enable

    # 下发列表之外的其他承诺（如快照中的 SKILL_PLAY_NO_MIND 或用户显式指定的项）原样保留
    for code, enable in snapshot_map.items():
        if code not in selected:
            selected[code] = bool(enable)
    for code, enable in explicit_map.items():
        if code not in selected:
            selected[code] = enable

    # excludeServiceCodes 互斥处理
    for service in services:
        code = service["code"]
        if not selected.get(code):
            continue
        for excluded in service["exclude_service_codes"]:
            if excluded in selected and excluded != code:
                selected[excluded] = False

    return (
        [{"enable": bool(enabled), "serviceCode": code} for code, enabled in selected.items()],
        cookie,
    )


def _build_protocols_from_map(mapping: dict[str, bool]) -> list[dict[str, Any]]:
    return [{"enable": bool(enable), "serviceCode": code} for code, enable in mapping.items()]


def _legacy_default_protocols() -> list[dict[str, Any]]:
    return [{"enable": False, "serviceCode": code} for code in LEGACY_DEFAULT_PROTOCOL_CODES]


__all__ = [
    "PublishServiceCardsError",
    "fetch_publish_service_cards",
    "resolve_user_rights_protocols",
    "snapshot_service_defaults",
]
