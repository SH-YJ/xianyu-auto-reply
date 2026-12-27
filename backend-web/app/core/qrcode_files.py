"""群二维码文件的读写与静态响应，兼容已有图片地址。"""
from __future__ import annotations

from dataclasses import dataclass
from hashlib import sha256
from io import BytesIO
import re
from os.path import normcase
from pathlib import Path
from tempfile import NamedTemporaryFile

from fastapi.staticfiles import StaticFiles
from PIL import Image
from starlette.concurrency import run_in_threadpool
from starlette.responses import Response
from starlette.types import Scope

from app.core.config import get_settings
from common.utils.media.local_image_upload import ImageUploadError, sniff_image_ext

STATIC_ROOT = Path(get_settings().static_dir).resolve()
QRCODE_DIR = STATIC_ROOT / "qrcode"
QRCODE_TYPES = ("wechat", "qq", "wechat_official", "telegram", "reward")
MAX_QRCODE_BYTES = 2 * 1024 * 1024
NO_STORE = {"Cache-Control": "no-store"}
_FORMATS = {".png": "PNG", ".jpg": "JPEG", ".gif": "GIF", ".webp": "WEBP", ".bmp": "BMP"}
_MEDIA_TYPES = {
    ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
    ".gif": "image/gif", ".webp": "image/webp", ".bmp": "image/bmp",
}
_STEMS = {kind: f"{kind.replace('_', '-')}-group" for kind in QRCODE_TYPES}
_ALIASES = {f"{stem}{ext}": kind for kind, stem in _STEMS.items() for ext in _MEDIA_TYPES}


@dataclass(frozen=True)
class QrcodeImage:
    """一次读取或上传的二维码快照，包含图片内容及其公开后缀。"""

    content: bytes
    extension: str

    def url(self, kind: str) -> str:
        """返回带内容版本的本站图片地址，参数为已校验的二维码类型。"""
        revision = sha256(self.content).hexdigest()[:24]
        return f"/static/qrcode/{_STEMS[kind]}{self.extension}?v={revision}"


def _current_path(kind: str) -> Path:
    """返回该类型的新图片位置，独立于上传格式。"""
    return QRCODE_DIR / ".current" / _STEMS[kind]


def _validate_image(content: bytes) -> str:
    """校验上传字节和可解码的图像，返回实际图片后缀。"""
    extension = sniff_image_ext(content)
    if extension is None:
        raise ImageUploadError("请上传有效的 PNG、JPEG、GIF、WEBP 或 BMP 图片")

    formats = [_FORMATS[extension]]
    try:
        with Image.open(BytesIO(content), formats=formats) as image:
            if Image.MAX_IMAGE_PIXELS is not None and image.width * image.height > Image.MAX_IMAGE_PIXELS:
                raise Image.DecompressionBombError("二维码图片像素过多")
            image.verify()
        # verify() 不会完整解码像素，截断的 JPEG 也可能通过该检查。
        with Image.open(BytesIO(content), formats=formats) as image:
            image.load()
    except (OSError, ValueError, SyntaxError, Image.DecompressionBombError) as exc:
        raise ImageUploadError("二维码图片损坏或尺寸过大") from exc
    return extension


def read_qrcode(kind: str, legacy_extension: str | None = None) -> QrcodeImage | None:
    """读取当前图片。没有换过图时，直链读取原文件，地址接口按原顺序查找。"""
    try:
        content = _current_path(kind).read_bytes()
    except FileNotFoundError:
        extensions = (legacy_extension,) if legacy_extension else _MEDIA_TYPES
        for extension in extensions:
            try:
                content = (QRCODE_DIR / f"{_STEMS[kind]}{extension}").read_bytes()
            except FileNotFoundError:
                continue
            return QrcodeImage(content, extension)
        return None
    extension = sniff_image_ext(content)
    if extension is None:
        raise ValueError("已保存的二维码格式无法识别")
    return QrcodeImage(content, extension)


def save_qrcode(kind: str, content: bytes) -> QrcodeImage:
    """校验并原子替换指定类型的二维码，写入失败时保留上一张图片。"""
    extension = _validate_image(content)
    target = _current_path(kind)
    target.parent.mkdir(parents=True, exist_ok=True)
    temp_path = None
    try:
        with NamedTemporaryFile(dir=target.parent, delete=False) as temp_file:
            temp_path = Path(temp_file.name)
            temp_file.write(content)
        temp_path.replace(target)
    finally:
        if temp_path is not None:
            temp_path.unlink(missing_ok=True)
    return QrcodeImage(content, extension)


class QrcodeStaticFiles(StaticFiles):
    """固定的群二维码链接始终读取当前图片，其他静态文件沿用原处理。

    额外保护：人脸验证截图等敏感子目录禁止匿名直读 —— 这些图片含生物特征，
    文件名可猜（含 account_id），若公开可读等于泄露全部账号的人脸信息。
    """

    # 需要登录才能访问的静态子目录（相对 STATIC_ROOT）
    PROTECTED_PREFIXES: tuple[tuple[str, ...], ...] = (
        ("uploads", "face"),
    )

    async def get_response(self, path: str, scope: Scope) -> Response:
        """使用 Starlette 归一化后的路径处理二维码链接，其他文件沿用原响应。"""
        parts = Path(normcase(path)).parts

        # 敏感目录：无有效登录态一律 404（不返回 403，避免暴露目录存在）
        if parts[:2] in self.PROTECTED_PREFIXES and not await _has_valid_bearer(scope, path):
            return Response(status_code=404, headers=NO_STORE)

        if parts[:2] == ("qrcode", ".current"):
            return Response(status_code=404, headers=NO_STORE)
        kind = _ALIASES.get(parts[1]) if len(parts) == 2 and parts[0] == "qrcode" else None
        if kind is None or scope["method"] not in ("GET", "HEAD"):
            return await super().get_response(path, scope)
        image = await run_in_threadpool(read_qrcode, kind, Path(parts[1]).suffix)
        if image is None:
            return Response(status_code=404, headers=NO_STORE)
        return Response(
            image.content if scope["method"] == "GET" else b"",
            media_type=_MEDIA_TYPES[sniff_image_ext(image.content) or image.extension],
            headers={**NO_STORE, "Content-Length": str(len(image.content)), "X-Content-Type-Options": "nosniff"},
        )


async def _has_valid_bearer(scope: Scope, path: str = "") -> bool:
    """判断静态请求是否携带有效登录令牌。

    浏览器 <img> 无法设置请求头，前端展示人脸截图时会带 ?token= 查询参数，
    因此同时接受 Authorization 头与 token 查询参数。

    鉴权口径与 HTTP 接口保持一致：校验令牌类型（拒绝 refresh）、用户状态、
    令牌版本、账号到期时间；人脸截图目录还会校验账号归属（超管豁免）。
    """
    from urllib.parse import parse_qs

    from sqlalchemy import select

    from app.core.security import decode_token
    from common.db.session import async_session_maker
    from common.models.user import User, UserStatus
    from common.models.xy_account import XYAccount
    from common.services.rbac.service import load_user_admin_context
    from common.utils.temporal.time_utils import get_beijing_now_naive

    token = ""
    for raw_name, raw_value in scope.get("headers") or []:
        if raw_name == b"authorization":
            value = raw_value.decode("latin-1", "ignore")
            if value.lower().startswith("bearer "):
                token = value[7:].strip()
            break

    if not token:
        qs = parse_qs(scope.get("query_string", b"").decode("latin-1", "ignore"))
        token = (qs.get("token") or [""])[0]

    if not token:
        return False

    try:
        payload = decode_token(token)
    except Exception:  # noqa: BLE001 - 任何解析失败都视为未登录
        return False
    if payload.get("type") == "refresh":
        return False
    sub = payload.get("sub")
    if not sub:
        return False

    try:
        user_id = int(sub)
        token_ver = int(payload.get("ver") or 0)
    except (TypeError, ValueError):
        return False

    try:
        async with async_session_maker() as session:
            user = await session.get(User, user_id)
            if not user or user.status != UserStatus.ACTIVE:
                return False
            if token_ver != int(getattr(user, "token_version", 0) or 0):
                return False
            # RBAC：回填超管身份（到期校验与账号归属校验依赖 is_admin）
            await load_user_admin_context(session, user)
            if user.expire_at is not None and not user.is_admin:
                if user.expire_at < get_beijing_now_naive():
                    return False

            # 人脸验证截图目录：校验路径中的 account_id 归属
            if Path(normcase(path)).parts[:2] == ("uploads", "face"):
                stem = Path(normcase(path)).stem
                # 实际文件名为 face_verify_{account_id}_{YYYYMMDD}_{HHMMSS}.jpg，
                # 时间戳本身含一个下划线，不能用 rsplit("_", 1) 截取。
                match = re.match(r"^face_verify_(?P<account_id>.+)_\d{8}_\d{6}$", stem)
                account = None
                if match:
                    account_id = match.group("account_id")
                    account = (await session.execute(
                        select(XYAccount).where(XYAccount.account_id == account_id)
                    )).scalars().first()
                if not user.is_admin and (
                    account is None or account.owner_id != user.id
                ):
                    return False
    except Exception:  # noqa: BLE001 - 查询失败一律视为未登录
        return False
    return True
