"""团购券码票夹图渲染与商品信息读取（backend-web 与 websocket 共用）

从 backend-web 的券码服务中抽离，供订单自动发货链路（websocket）复用。
"""
from __future__ import annotations

import io
import json
import os
import tempfile
from functools import lru_cache
from typing import Any, Dict, List, Optional, Tuple

import aiohttp
import qrcode
from loguru import logger
from PIL import Image, ImageDraw, ImageFont
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from common.models import XYCatalogItem
from common.utils.net.safe_http import (
    pinned_aiohttp_session,
    read_aiohttp_limited,
    resolve_public_target,
)

# 票夹卡片尺寸与配色（参照票券样式：浅灰底 + 白色圆角卡片 + 虚线撕口）
_TICKET_SIZE = (900, 840)
_CARD_MARGIN = 20
_CARD_RADIUS = 30
_BG_COLOR = "#F2F4F7"
_TEXT_MAIN = "#1F2329"
_TEXT_SUB = "#8A8F99"
_TEXT_LIGHT = "#B4B9C1"
_PRICE_COLOR = "#E54D42"
_ACCENT_ORANGE = "#FF4B10"
_PILL_BORDER_COLOR = "#CCCCCC"
_DIVIDER_COLOR = "#DDE1E7"
_CARD_BORDER = "#ECEEF2"

# 中文字体候选路径：优先容器内常见字体，其次 Windows 字体（本地调试）
_CJK_FONT_PATHS = (
    os.environ.get("COUPON_TICKET_FONT", ""),
    "/usr/share/fonts/truetype/wqy/wqy-zenhei.ttc",
    "/usr/share/fonts/truetype/wqy/wqy-microhei.ttc",
    "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc",
    "/usr/share/fonts/truetype/noto/NotoSansCJK-Regular.ttc",
    "/usr/share/fonts/truetype/ipafont-gothic/ipagp.ttf",
    "/usr/share/fonts/truetype/arphic/uming.ttc",
    "C:/Windows/Fonts/msyh.ttc",
    "C:/Windows/Fonts/simhei.ttf",
    "C:/Windows/Fonts/simsun.ttc",
)
_LATIN_FONT_PATHS = (
    "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
    "C:/Windows/Fonts/arial.ttf",
)
# 粗体字体候选：券码展示用；容器缺粗体时回落常规字体
_BOLD_FONT_PATHS = (
    os.environ.get("COUPON_TICKET_FONT_BOLD", ""),
    "/usr/share/fonts/opentype/noto/NotoSansCJK-Bold.ttc",
    "/usr/share/fonts/truetype/noto/NotoSansCJK-Bold.ttc",
    "C:/Windows/Fonts/msyhbd.ttc",
    "C:/Windows/Fonts/arialbd.ttf",
)


@lru_cache(maxsize=32)
def _load_font(size: int) -> Tuple[Any, bool]:
    """加载字体，返回 (font, 是否支持中文)；无中文字体时降级为英文文案"""
    for path in _CJK_FONT_PATHS:
        if path and os.path.exists(path):
            try:
                return ImageFont.truetype(path, size), True
            except Exception:
                continue
    for path in _LATIN_FONT_PATHS:
        if path and os.path.exists(path):
            try:
                return ImageFont.truetype(path, size), False
            except Exception:
                continue
    return ImageFont.load_default(), False


@lru_cache(maxsize=32)
def _load_font_bold(size: int) -> Any:
    """加载粗体字体（券码展示用）；无粗体时回落常规字体"""
    for path in _BOLD_FONT_PATHS:
        if path and os.path.exists(path):
            try:
                return ImageFont.truetype(path, size)
            except Exception:
                continue
    return _load_font(size)[0]


def format_code_display(code: str) -> str:
    """券码展示格式：纯字母数字的券码每 4 位一组加空格（参照闲鱼票夹样式）

    已含 -、空格等分隔符的券码保持原样；二维码仍使用原始券码文本。
    """
    code = (code or "").strip()
    if not code or not code.isalnum():
        return code
    return " ".join(code[i:i + 4] for i in range(0, len(code), 4))


def _text_length(draw: ImageDraw.ImageDraw, text: str, font: Any) -> float:
    try:
        return draw.textlength(text, font=font)
    except Exception:
        bbox = draw.textbbox((0, 0), text, font=font)
        return bbox[2] - bbox[0]


def _draw_ink_top_text(
    draw: ImageDraw.ImageDraw,
    x: float,
    ink_top: float,
    text: str,
    font: Any,
    fill: str,
) -> float:
    """按字形墨迹顶部对齐绘制文本，返回文本末尾 x（用于混色拼接排版）"""
    try:
        bbox = font.getbbox(text)
        offset_y = bbox[1]
    except Exception:
        offset_y = 0
    draw.text((x, ink_top - offset_y), text, font=font, fill=fill)
    return x + _text_length(draw, text, font)


def _truncate_to_width(
    draw: ImageDraw.ImageDraw, text: str, font: Any, max_width: float
) -> str:
    """按像素宽度截断文本并补省略号"""
    text = text or ""
    if _text_length(draw, text, font) <= max_width:
        return text
    while text and _text_length(draw, text + "…", font) > max_width:
        text = text[:-1]
    return text + "…"


def _wrap_text(
    draw: ImageDraw.ImageDraw,
    text: str,
    font: Any,
    max_width: float,
    max_lines: int = 2,
) -> List[str]:
    """按像素宽度逐字符换行，超出最大行数时末行加省略号"""
    text = (text or "").strip()
    if not text:
        return []
    lines: List[str] = []
    current = ""
    for char in text:
        if char == "\n":
            lines.append(current)
            current = ""
            continue
        if _text_length(draw, current + char, font) <= max_width:
            current += char
        else:
            lines.append(current)
            current = char
            if len(lines) >= max_lines:
                break
    if current and len(lines) < max_lines:
        lines.append(current)

    if len(lines) >= max_lines:
        consumed = len("".join(lines))
        if consumed < len(text):
            last = lines[-1]
            while last and _text_length(draw, last + "…", font) > max_width:
                last = last[:-1]
            lines[-1] = last + "…"
    return lines


def _paste_thumbnail(
    canvas: Image.Image,
    draw: ImageDraw.ImageDraw,
    data: Optional[bytes],
    box: Tuple[int, int, int, int],
    cjk: bool,
    scale: int = 1,
) -> None:
    """粘贴商品缩略图（方形裁切 + 圆角），失败时绘制占位块"""
    x1, y1, x2, y2 = box
    width, height = x2 - x1, y2 - y1
    radius = 16 * scale
    if data:
        try:
            image = Image.open(io.BytesIO(data)).convert("RGB")
            side = min(image.size)
            left = (image.width - side) // 2
            top = (image.height - side) // 2
            image = image.crop((left, top, left + side, top + side)).resize(
                (width, height), Image.LANCZOS
            )
            mask = Image.new("L", (width, height), 0)
            ImageDraw.Draw(mask).rounded_rectangle(
                (0, 0, width - 1, height - 1), radius=radius, fill=255
            )
            canvas.paste(image, (x1, y1), mask)
            return
        except Exception as e:
            logger.warning(f"团购券码票夹图：商品缩略图处理失败，使用占位图: {e}")

    draw.rounded_rectangle(box, radius=radius, fill=_BG_COLOR)
    label = "券" if cjk else "GIFT"
    font_size = 28 * scale
    font, _ = _load_font(font_size)
    label_width = _text_length(draw, label, font)
    draw.text(
        (x1 + (width - label_width) / 2, y1 + (height - font_size) / 2),
        label,
        font=font,
        fill="#C2C7CF",
    )


def _draw_dashed_divider(
    draw: ImageDraw.ImageDraw, y: int, left: int, right: int, scale: int = 1
) -> None:
    """绘制撕口圆孔（固定 48 个均匀排布，背景色镂空，参照美团票夹）"""
    count = 48
    inset = 12 * scale
    start_x = left + inset
    end_x = right - inset
    pitch = (end_x - start_x) / (count - 1)
    radius = 4 * scale
    for index in range(count):
        cx = start_x + index * pitch
        draw.ellipse(
            (cx - radius, y - radius, cx + radius, y + radius),
            fill=_BG_COLOR,
        )


def _draw_side_notches(
    draw: ImageDraw.ImageDraw, y: int, width: int, margin: int, scale: int = 1
) -> None:
    """在卡片左右边缘绘制半圆撕口"""
    radius = 16 * scale
    draw.ellipse(
        (margin - radius, y - radius, margin + radius, y + radius), fill=_BG_COLOR
    )
    draw.ellipse(
        (width - margin - radius, y - radius, width - margin + radius, y + radius),
        fill=_BG_COLOR,
    )


# 券码平台简写 -> 中文展示名（图片上无 Logo 文字兜底时使用）
_PLATFORM_DISPLAY_LABELS = {
    "mt": "美团",
    "dp": "大众点评",
    "dy": "抖音",
}

# 券码平台简写 -> 二维码中心 Logo 图片（相对于本文件所在目录的 assets 子目录）
_PLATFORM_LOGO_FILES = {
    "mt": "meituan.png",
    "dp": "dianping.png",
    "dy": "douyin.png",
}
_LOGO_ASSET_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), "assets", "ticket_logos")


def _resolve_platform_logo_path(platform_name: str) -> Optional[str]:
    """按平台简写（mt/dp/dy）精确匹配内置 Logo 文件路径，未匹配或文件不存在返回 None"""
    key = (platform_name or "").strip()
    filename = _PLATFORM_LOGO_FILES.get(key)
    if not filename:
        return None
    path = os.path.join(_LOGO_ASSET_DIR, filename)
    return path if os.path.exists(path) else None


def _build_qr_image(
    code: str, target_size: int, logo_path: Optional[str] = None
) -> Image.Image:
    """生成整数倍放大的二维码，保证边缘清晰可扫；传入 logo_path 时在中心嵌入平台 Logo"""
    qr = qrcode.QRCode(
        version=None,
        error_correction=(
            qrcode.constants.ERROR_CORRECT_H if logo_path else qrcode.constants.ERROR_CORRECT_M
        ),
        box_size=1,
        border=2,
    )
    qr.add_data(code)
    qr.make(fit=True)
    modules = qr.modules_count + qr.border * 2
    unit = max(2, target_size // max(modules, 1))
    qr.box_size = unit
    image = qr.make_image(fill_color="#111111", back_color="#FFFFFF").convert("RGB")

    if logo_path:
        try:
            logo = Image.open(logo_path).convert("RGBA")
            # Logo 边长（含白色底托）控制在二维码总宽度的 21% 以内，远低于 H 级 30% 纠错上限
            total_side = int(image.width * 0.21)
            pad = max(6, int(total_side * 0.1))
            inner_side = max(16, total_side - pad * 2)
            radius = max(8, total_side // 5)

            # 用 4 倍超采样绘制圆角底托边缘抗锯齿，再缩小贴合
            oversample = 4
            tile_size = total_side * oversample
            tile = Image.new("L", (tile_size, tile_size), 0)
            ImageDraw.Draw(tile).rounded_rectangle(
                (0, 0, tile_size - 1, tile_size - 1),
                radius=radius * oversample,
                fill=255,
            )
            tile = tile.resize((total_side, total_side), Image.LANCZOS)
            backing = Image.new("RGB", (total_side, total_side), "#FFFFFF")
            left = (image.width - total_side) // 2
            top = (image.height - total_side) // 2
            image.paste(backing, (left, top), tile)

            logo = logo.resize((inner_side, inner_side), Image.LANCZOS)
            l_left = left + (total_side - inner_side) // 2
            l_top = top + (total_side - inner_side) // 2
            image.paste(logo, (l_left, l_top), logo)
        except Exception as e:
            logger.warning(f"团购券码票夹图：嵌入平台 Logo 失败，使用纯二维码: {e}")
    return image


def render_code_ticket_image(
    code: str,
    *,
    item_title: str = "",
    item_price: str = "",
    item_id: str = "",
    spec_text: str = "",
    platform_name: str = "",
    qr_content: str = "",
    thumbnail: Optional[bytes] = None,
    scale: int = 2,
) -> str:
    """把券码渲染成票夹样式图片，展示商品信息，返回临时文件路径（调用方负责删除）

    默认按 2 倍分辨率渲染（1800×1680），避免文字与二维码在聊天预览时发虚。
    多规格商品传入 spec_text（如「套餐：100代金券」），展示在价格下方右侧。
    传入 platform_name 平台简写（mt=美团、dp=大众点评、dy=抖音）时，在二维码中心嵌入对应平台 Logo。
    二维码编码 qr_content（抖音等二维码与券码不一致的平台传入），为空时编码 code；底部始终展示 code。
    """
    def S(value: float) -> int:
        return int(round(value * scale))

    base_width, base_height = _TICKET_SIZE
    width, height = S(base_width), S(base_height)
    canvas = Image.new("RGB", (width, height), _BG_COLOR)
    draw = ImageDraw.Draw(canvas)

    margin = S(_CARD_MARGIN)
    draw.rounded_rectangle(
        (margin, margin, width - margin, height - margin),
        radius=S(_CARD_RADIUS),
        fill="#FFFFFF",
        outline=_CARD_BORDER,
        width=max(1, S(1)),
    )

    font_title, cjk = _load_font(S(30))
    font_price, _ = _load_font(S(28))
    font_small, _ = _load_font(S(19))
    font_label_bold = _load_font_bold(S(34))
    font_small_action, _ = _load_font(S(26))
    font_code_plain = _load_font_bold(S(30))

    left = margin + S(32)
    right = width - margin - S(32)

    # 顶部：商品图 + 标题 + 价格
    thumbnail_box = (left, S(46), left + S(120), S(166))
    _paste_thumbnail(canvas, draw, thumbnail, thumbnail_box, cjk, scale=scale)

    # 先算价格/规格宽度，标题按剩余宽度换行，避免长价格（如多规格区间价）与标题重叠
    price_text = (item_price or "").strip()
    if price_text and not price_text.startswith("¥"):
        price_text = f"¥{price_text}"
    if not price_text:
        price_text = "¥--"
    price_width = _text_length(draw, price_text, font_price)

    # 多规格：规格文本展示在价格下方右侧，标题换行需同时避开价格与规格的宽度
    spec_text = (spec_text or "").strip()
    spec_width = _text_length(draw, spec_text, font_small) if spec_text else 0

    title_text = (item_title or "").strip()
    if not cjk:
        title_text = "GIFT VOUCHER"
    title_x = left + S(140)
    reserved_right = max(price_width, spec_width)
    title_max_width = max(right - title_x - reserved_right - S(16), S(100))
    title_lines = _wrap_text(draw, title_text, font_title, title_max_width, max_lines=2)
    for index, line in enumerate(title_lines):
        draw.text(
            (title_x, S(46) + index * S(38)),
            line,
            font=font_title,
            fill=_TEXT_MAIN,
        )

    draw.text(
        (right - price_width, S(46)), price_text, font=font_price, fill=_PRICE_COLOR
    )
    qty_text = "x1"
    qty_width = _text_length(draw, qty_text, font_small)
    if spec_text:
        # 规格行夹在价格与 x1 之间右对齐；超长截断避免越过左侧标题区
        spec_show = _truncate_to_width(draw, spec_text, font_small, right - title_x)
        draw.text(
            (right - _text_length(draw, spec_show, font_small), S(88)),
            spec_show,
            font=font_small,
            fill=_TEXT_SUB,
        )
        draw.text((right - qty_width, S(114)), qty_text, font=font_small, fill=_TEXT_SUB)
    else:
        draw.text((right - qty_width, S(86)), qty_text, font=font_small, fill=_TEXT_SUB)

    info_line1 = "团购券 · 扫码核销" if cjk else "GIFT VOUCHER · SCAN TO REDEEM"
    info_line2 = f"商品ID：{item_id}" if cjk else f"ITEM: {item_id}"
    draw.text((title_x, S(130)), info_line1, font=font_small, fill=_TEXT_SUB)
    draw.text(
        (title_x, S(160)),
        _truncate_to_width(draw, info_line2, font_small, right - title_x - S(150)),
        font=font_small,
        fill=_TEXT_SUB,
    )

    # 撕口 1
    divider_top = S(205)
    _draw_dashed_divider(draw, divider_top, left, right, scale=scale)
    _draw_side_notches(draw, divider_top, width, margin, scale=scale)

    # 中部：二维码（居中展示）；有平台 Logo 时嵌入二维码中心，未识别的平台名用文字胶囊兜底
    platform_text = (platform_name or "").strip()
    logo_path = _resolve_platform_logo_path(platform_text)
    qr_image = _build_qr_image((qr_content or "").strip() or code, S(340), logo_path=logo_path)
    qr_top = S(245)
    if platform_text and not logo_path:
        platform_text = _PLATFORM_DISPLAY_LABELS.get(platform_text, platform_text)
        font_platform = _load_font_bold(S(30))
        platform_text = _truncate_to_width(draw, platform_text, font_platform, S(360))
        platform_text_width = _text_length(draw, platform_text, font_platform)
        plat_pill_w = platform_text_width + S(56)
        plat_pill_h = S(52)
        plat_pill_left = (width - plat_pill_w) / 2
        plat_pill_top = S(212)
        draw.rounded_rectangle(
            (
                plat_pill_left,
                plat_pill_top,
                plat_pill_left + plat_pill_w,
                plat_pill_top + plat_pill_h,
            ),
            radius=S(26),
            fill=_PRICE_COLOR,
        )
        plat_bbox = font_platform.getbbox(platform_text)
        _draw_ink_top_text(
            draw,
            plat_pill_left + (plat_pill_w - platform_text_width) / 2,
            plat_pill_top + (plat_pill_h - (plat_bbox[3] - plat_bbox[1])) / 2,
            platform_text,
            font_platform,
            "#FFFFFF",
        )
        qr_top = S(274)
    canvas.paste(qr_image, ((width - qr_image.width) // 2, qr_top))

    # 撕口 2
    divider_bottom = S(620)
    _draw_dashed_divider(draw, divider_bottom, left, right, scale=scale)
    _draw_side_notches(draw, divider_bottom, width, margin, scale=scale)

    # 底部：左「待使用券码1张」(数字橙色、相对汉字垂直居中) + 明文券码；右「待使用」描边胶囊
    bottom_left = margin + S(20)
    label_top = S(655)
    label_bbox = font_label_bold.getbbox("待")
    label_center_y = label_top + (label_bbox[3] - label_bbox[1]) / 2

    if cjk:
        x_cursor = bottom_left
        for part, color in (
            ("待使用券码", _TEXT_MAIN),
            ("1", _ACCENT_ORANGE),
            ("张", _TEXT_MAIN),
        ):
            bbox = font_label_bold.getbbox(part)
            height = bbox[3] - bbox[1]
            draw.text(
                (x_cursor, label_center_y - height / 2 - bbox[1]),
                part,
                font=font_label_bold,
                fill=color,
            )
            x_cursor += _text_length(draw, part, font_label_bold)
    else:
        _draw_ink_top_text(
            draw, bottom_left, label_top, "COUPON CODE (1)", font_label_bold, _TEXT_MAIN
        )

    # 右上：待使用 描边胶囊（与左侧标题垂直居中对齐）
    if cjk:
        pill_text = "待使用"
        pill_font = font_small_action
    else:
        pill_text = "VALID"
        pill_font = font_small_action
    pill_text_width = _text_length(draw, pill_text, pill_font)
    pill_width = pill_text_width + S(44)
    pill_height = S(50)
    label_center = label_top + (label_bbox[3] - label_bbox[1]) / 2
    pill_left = right - pill_width
    pill_top = label_center - pill_height / 2
    draw.rounded_rectangle(
        (pill_left, pill_top, right, pill_top + pill_height),
        radius=pill_height / 2,
        outline=_PILL_BORDER_COLOR,
        width=max(1, S(2)),
    )
    pill_text_bbox = pill_font.getbbox(pill_text)
    _draw_ink_top_text(
        draw,
        pill_left + (pill_width - pill_text_width) / 2,
        label_center - (pill_text_bbox[3] - pill_text_bbox[1]) / 2,
        pill_text,
        pill_font,
        "#111111",
    )

    # 下方行：左圆点 + 明文券码（每 4 位分组，粗体）
    row_center_y = S(746)
    dot_radius = S(3.5)
    dot_x = bottom_left + dot_radius - S(2)
    draw.ellipse(
        (dot_x - dot_radius, row_center_y - dot_radius, dot_x + dot_radius, row_center_y + dot_radius),
        fill="#666666",
    )

    code_text = format_code_display(code) if cjk else (code or "").strip()
    code_max_width = right - (bottom_left + S(26))
    code_text = _truncate_to_width(draw, code_text, font_code_plain, code_max_width)
    code_bbox = font_code_plain.getbbox("0")
    code_height = code_bbox[3] - code_bbox[1]
    draw.text(
        (bottom_left + S(26), row_center_y - code_height / 2 - code_bbox[1]),
        code_text,
        font=font_code_plain,
        fill=_TEXT_MAIN,
    )

    fd, path = tempfile.mkstemp(prefix="group_buy_ticket_", suffix=".png")
    os.close(fd)
    canvas.save(path, "PNG")
    return path


def extract_item_image_url(metadata: Optional[dict]) -> str:
    """从本地商品 metadata.detail 中提取首图地址（兼容多种字段名）"""
    detail = _parse_item_detail(metadata)
    if not detail:
        return ""

    image_url = str(detail.get("image_url") or "")
    if not image_url and isinstance(detail.get("pic_info"), dict):
        pic_info = detail["pic_info"]
        for key in ("picUrl", "url", "imageUrl", "pic_url", "image_url"):
            if pic_info.get(key):
                image_url = str(pic_info[key])
                break
    # 阿里 CDN http 地址在 https 页面下会被拦截，统一转 https
    if image_url.startswith("http://") and "alicdn.com" in image_url:
        image_url = "https://" + image_url[len("http://"):]
    return image_url


def _parse_item_detail(metadata: Optional[dict]) -> dict:
    """解析商品 metadata.detail（兼容 JSON 字符串与 dict 两种存法）"""
    if not isinstance(metadata, dict):
        return {}
    detail = metadata.get("detail")
    if isinstance(detail, str):
        try:
            detail = json.loads(detail)
        except (json.JSONDecodeError, TypeError):
            detail = {}
    return detail if isinstance(detail, dict) else {}


def extract_item_skus(metadata: Optional[dict]) -> List[Dict[str, Any]]:
    """从商品 metadata.detail 提取 SKU 列表，每项含 specs（名/值对）与 price（元字符串）

    本地库存同步写入的键为 idle_item_sku_list，兼容 item_sku_list 别名。
    """
    detail = _parse_item_detail(metadata)
    skus = detail.get("idle_item_sku_list") or detail.get("item_sku_list") or []
    if not isinstance(skus, list):
        return []
    result: List[Dict[str, Any]] = []
    for sku in skus:
        if not isinstance(sku, dict):
            continue
        specs = [
            {"name": str(prop.get("name") or ""), "value": str(prop.get("value") or "")}
            for prop in (sku.get("specs") or [])
            if isinstance(prop, dict)
        ]
        result.append({"specs": specs, "price": str(sku.get("price") or "").strip()})
    return result


def resolve_sku_price(
    skus: List[Dict[str, Any]],
    spec_name: Optional[str],
    spec_value: Optional[str],
    fallback: str = "",
) -> str:
    """按规格名/值匹配 SKU 价格；未传规格或匹配不到时返回 fallback（商品价格/区间）"""
    name = (spec_name or "").strip()
    value = (spec_value or "").strip()
    if not name and not value:
        return fallback
    for sku in skus:
        for prop in sku.get("specs") or []:
            prop_name = str(prop.get("name") or "").strip()
            prop_value = str(prop.get("value") or "").strip()
            # 规格成对匹配：名字与值都一致（或只传了其中一项时按传入项匹配）
            if name and prop_name != name:
                continue
            if value and prop_value != value:
                continue
            if (name or value) and (prop_name or prop_value):
                price = str(sku.get("price") or "").strip()
                if price:
                    return price
                break
    return fallback


def format_spec_text(spec_name: Optional[str], spec_value: Optional[str]) -> str:
    """把规格名/值拼成票夹图展示文本，如「套餐：100代金券」；无规格返回空串"""
    name = (spec_name or "").strip()
    value = (spec_value or "").strip()
    if name and value:
        return f"{name}：{value}"
    return name or value


async def fetch_image_bytes(image_url: str) -> Optional[bytes]:
    """下载商品缩略图，失败时返回 None（票夹图使用占位块）"""
    if not image_url:
        return None
    try:
        # 商品图地址来自商品元数据（不可信外部输入）：解析并固定到公网 IP
        target = await resolve_public_target(image_url, "图片地址")
        async with pinned_aiohttp_session(
            target, timeout=aiohttp.ClientTimeout(total=8)
        ) as http:
            async with http.get(
                image_url, headers={"User-Agent": "Mozilla/5.0"}, allow_redirects=False
            ) as response:
                if response.status != 200:
                    logger.warning(f"团购券码票夹图：商品图下载失败 HTTP {response.status}")
                    return None
                try:
                    data = await read_aiohttp_limited(response, 8 * 1024 * 1024)
                except ValueError:
                    return None
                if not data:
                    return None
                return data
    except Exception as e:
        logger.warning(f"团购券码票夹图：商品图下载异常 {e}")
        return None


async def load_item_ticket_info(
    session: AsyncSession,
    account_pk: int,
    item_id: str,
    spec_name: Optional[str] = None,
    spec_value: Optional[str] = None,
) -> Dict[str, Any]:
    """读取票夹图所需的商品信息（标题、价格、首图、SKU 列表）

    多规格商品按规格匹配 SKU 价格：商品表 price 存的是最低~最高区间串，
    传入 spec_name/spec_value 时优先展示对应规格的价格，匹配不到回落区间价。
    """
    if not item_id:
        return {"title": "", "price": "", "thumbnail": None, "skus": []}
    row = (
        await session.execute(
            select(
                XYCatalogItem.title,
                XYCatalogItem.price,
                XYCatalogItem.metadata_json,
            ).where(
                XYCatalogItem.account_pk == account_pk,
                XYCatalogItem.item_id == item_id,
            )
        )
    ).first()
    if not row:
        return {"title": "", "price": "", "thumbnail": None, "skus": []}

    title, price, metadata = row
    skus = extract_item_skus(metadata)
    base_price = price or ""
    resolved_price = resolve_sku_price(skus, spec_name, spec_value, fallback=base_price)
    thumbnail = await fetch_image_bytes(extract_item_image_url(metadata))
    return {
        "title": title or "",
        "price": resolved_price,
        "thumbnail": thumbnail,
        "skus": skus,
    }
