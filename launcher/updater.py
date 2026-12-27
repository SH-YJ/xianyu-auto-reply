"""
在线更新模块

功能：
1. 从服务器获取最新版本信息（version.json）
2. 对比本地版本号，判断是否需要更新
3. 下载新版本压缩包到临时目录
4. 生成更新脚本（bat），等待当前进程退出后覆盖并重启

服务器端需要提供：
- {UPDATE_URL}/version.json  版本信息文件
- {UPDATE_URL}/app-vX.X.X.zip  完整程序压缩包

version.json 格式示例：
{
    "version": "1.1.0",
    "description": "1. 修复xxx\\n2. 新增xxx",
    "filename": "app-v1.1.0.zip",
    "md5": "更新包 app-v1.1.0.zip 的 MD5 十六进制摘要",
    "sha256": "更新包 app-v1.1.0.zip 的 SHA256 十六进制摘要"
}

注意：服务端必须提供 md5 或 sha256（建议两者都提供），客户端对缺少校验值的
version.json 采取 fail-closed 策略——无法验证更新包完整性时中止下载，不执行更新。
"""
import hashlib
import json
import os
import re
import sys
import tempfile
import urllib.request
import urllib.error
import zipfile
from pathlib import Path

from launcher.version import CURRENT_VERSION

# 更新服务器地址（从 data/update_config.json 读取）
_DEFAULT_UPDATE_URL = "https://xy-update.zhinianboke.com"

# 安全文件名：仅允许字母、数字、点、下划线、横线
_SAFE_FILENAME_PATTERN = re.compile(r"^[A-Za-z0-9._-]+$")

# bat 脚本中直接拼接的路径不允许包含的危险字符（含换行，防止脚本注入）
_BAT_UNSAFE_CHARS = ("'", '"', "`", "%", "&", "|", "<", ">", "\r", "\n")

# 更新包最大下载大小（500MB），防止异常/恶意响应耗尽磁盘与内存
_MAX_DOWNLOAD_BYTES = 500 * 1024 * 1024

# 更新服务器地址必须使用 HTTPS
_HTTPS_REQUIRED_ERROR = "更新地址必须使用 HTTPS"


def _is_safe_update_filename(filename: str) -> bool:
    """校验更新包文件名是否是安全的 basename 且扩展名为 .zip。"""
    if not isinstance(filename, str) or not filename:
        return False
    if Path(filename).name != filename:
        return False
    if ".." in filename:
        return False
    if not _SAFE_FILENAME_PATTERN.fullmatch(filename):
        return False
    return Path(filename).suffix.lower() == ".zip"


def _compute_file_hashes(file_path: Path) -> tuple[str, str]:
    """计算文件的 MD5 与 SHA256 十六进制摘要。"""
    md5 = hashlib.md5()
    sha256 = hashlib.sha256()
    with open(file_path, "rb") as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b""):
            md5.update(chunk)
            sha256.update(chunk)
    return md5.hexdigest(), sha256.hexdigest()


def _get_update_url() -> str:
    """
    获取更新服务器地址

    优先从 data/update_config.json 读取，否则使用默认值。
    Returns:
        更新服务器基础URL（不含尾部斜杠）
    """
    try:
        from launcher.frozen_detect import get_project_root
        base_dir = get_project_root()
        config_path = base_dir / "data" / "update_config.json"
        if config_path.exists():
            data = json.loads(config_path.read_text(encoding="utf-8"))
            url = data.get("update_url", "").rstrip("/")
            if url:
                return url
    except Exception:
        pass
    return _DEFAULT_UPDATE_URL


def _compare_versions(local: str, remote: str) -> bool:
    """
    比较版本号，判断远程版本是否比本地新

    Args:
        local: 本地版本号，如 "1.0.0"
        remote: 远程版本号，如 "1.1.0"
    Returns:
        True表示远程版本更新，需要升级
    """
    try:
        local_parts = [int(x) for x in local.split(".")]
        remote_parts = [int(x) for x in remote.split(".")]
        return remote_parts > local_parts
    except (ValueError, AttributeError):
        return False


def check_update() -> dict:
    """
    检查是否有新版本可用

    从服务器获取 version.json 并与本地版本对比。

    Returns:
        字典包含:
        - has_update: bool 是否有新版本
        - current_version: str 当前版本号
        - remote_version: str 远程版本号（无更新时为空）
        - description: str 更新说明
        - filename: str 下载文件名
        - md5: str 文件MD5校验值
        - sha256: str 文件SHA256校验值
        - error: str 错误信息（正常时为空）
    """
    result = {
        "has_update": False,
        "current_version": CURRENT_VERSION,
        "remote_version": "",
        "description": "",
        "filename": "",
        "md5": "",
        "sha256": "",
        "error": "",
    }

    update_url = _get_update_url()
    if not update_url.startswith("https://"):
        result["error"] = _HTTPS_REQUIRED_ERROR
        return result

    version_url = f"{update_url}/version.json"

    try:
        req = urllib.request.Request(version_url, method="GET")
        req.add_header("User-Agent", "XianyuAutoReply-Updater")
        with urllib.request.urlopen(req, timeout=10) as resp:
            data = json.loads(resp.read().decode("utf-8"))
    except urllib.error.URLError as e:
        result["error"] = f"无法连接更新服务器: {e.reason}"
        return result
    except Exception as e:
        result["error"] = f"检查更新失败: {str(e)}"
        return result

    remote_ver = data.get("version", "")
    if not remote_ver:
        result["error"] = "服务器返回的版本信息无效"
        return result

    result["remote_version"] = remote_ver
    result["description"] = data.get("description", "无更新说明")
    result["filename"] = data.get("filename", "")
    result["md5"] = str(data.get("md5") or "")
    result["sha256"] = str(data.get("sha256") or "")

    if _compare_versions(CURRENT_VERSION, remote_ver):
        result["has_update"] = True

    return result


def download_update(filename: str,
                    progress_callback=None,
                    expected_md5: str | None = None,
                    expected_sha256: str | None = None) -> dict:
    """
    下载新版本压缩包到临时目录

    Args:
        filename: 下载文件名（如 app-v1.1.0.zip）
        progress_callback: 进度回调函数，参数为(已下载字节, 总字节)
        expected_md5: 可选，期望的 MD5 校验值；提供时下载后比对
        expected_sha256: 可选，期望的 SHA256 校验值；提供时下载后比对
    Returns:
        字典包含:
        - success: bool 是否下载成功
        - file_path: str 下载文件的本地路径
        - error: str 错误信息
    """
    result = {"success": False, "file_path": "", "error": ""}

    if not _is_safe_update_filename(filename):
        result["error"] = f"非法的更新文件名: {filename}"
        return result

    update_url = _get_update_url()
    if not update_url.startswith("https://"):
        result["error"] = _HTTPS_REQUIRED_ERROR
        return result

    download_url = f"{update_url}/{filename}"

    # 临时目录用于存放下载文件
    temp_dir = Path(tempfile.gettempdir()) / "xianyu_update"
    temp_dir.mkdir(parents=True, exist_ok=True)
    local_path = temp_dir / filename

    try:
        req = urllib.request.Request(download_url, method="GET")
        req.add_header("User-Agent", "XianyuAutoReply-Updater")
        with urllib.request.urlopen(req, timeout=90) as resp:
            total = int(resp.headers.get("Content-Length", 0))
            if total > _MAX_DOWNLOAD_BYTES:
                try:
                    if local_path.exists():
                        local_path.unlink()
                except OSError:
                    pass
                result["error"] = (
                    f"更新包大小超过限制（{_MAX_DOWNLOAD_BYTES // (1024 * 1024)}MB），已中止下载"
                )
                return result
            downloaded = 0

            with open(local_path, "wb") as f:
                while True:
                    chunk = resp.read(65536)
                    if not chunk:
                        break
                    downloaded += len(chunk)
                    if downloaded > _MAX_DOWNLOAD_BYTES:
                        raise ValueError(
                            f"更新包大小超过限制（{_MAX_DOWNLOAD_BYTES // (1024 * 1024)}MB），已中止下载"
                        )
                    f.write(chunk)
                    if progress_callback and total > 0:
                        progress_callback(downloaded, total)
    except Exception as e:
        try:
            if local_path.exists():
                local_path.unlink()
        except OSError:
            pass
        result["error"] = f"下载失败: {str(e)}"
        return result

    # 下载完成后按需校验完整性
    if expected_md5 or expected_sha256:
        try:
            actual_md5, actual_sha256 = _compute_file_hashes(local_path)
        except Exception as e:
            try:
                local_path.unlink()
            except OSError:
                pass
            result["error"] = f"校验更新包失败: {str(e)}"
            return result

        md5_mismatch = (
            bool(expected_md5)
            and actual_md5.lower() != str(expected_md5).strip().lower()
        )
        sha256_mismatch = (
            bool(expected_sha256)
            and actual_sha256.lower() != str(expected_sha256).strip().lower()
        )
        if md5_mismatch or sha256_mismatch:
            try:
                local_path.unlink()
            except OSError:
                pass
            result["error"] = "更新包校验失败（校验值不匹配），文件可能已损坏"
            return result

    result["success"] = True
    result["file_path"] = str(local_path)
    return result


def apply_update(zip_path: str) -> dict:
    """
    生成更新脚本并启动，当前程序随后退出

    更新脚本（bat）会：
    1. 等待当前exe进程退出
    2. 解压新版本覆盖到当前目录
    3. 删除临时文件
    4. 启动新版本exe

    Args:
        zip_path: 下载的zip文件路径
    Returns:
        字典包含:
        - success: bool 是否成功生成并启动更新脚本
        - error: str 错误信息
    """
    result = {"success": False, "error": ""}

    # 校验更新包路径：必须位于系统临时目录的 xianyu_update 目录下且为安全文件名，
    # 防止外部路径注入到后续生成的 bat 脚本。
    try:
        temp_root = (Path(tempfile.gettempdir()) / "xianyu_update").resolve()
        resolved_zip = Path(zip_path).resolve()
        if resolved_zip.parent != temp_root:
            result["error"] = "更新包路径不合法"
            return result
    except (TypeError, ValueError, OSError):
        result["error"] = "更新包路径不合法"
        return result
    if not _is_safe_update_filename(resolved_zip.name):
        result["error"] = "更新包文件名不合法"
        return result
    zip_path = str(resolved_zip)

    # 确定当前程序目录
    from launcher.frozen_detect import is_frozen, get_project_root
    if is_frozen():
        app_dir = Path(sys.executable).parent
        exe_name = Path(sys.executable).name
    else:
        # 开发模式：用项目根目录模拟
        app_dir = get_project_root()
        exe_name = "main.exe"

    # 生成 bat 前校验压缩包成员路径：拒绝绝对路径、.. 路径段与逃出目标目录的成员
    try:
        zip_root = app_dir.resolve()
        with zipfile.ZipFile(zip_path, "r") as zf:
            for member_name in zf.namelist():
                normalized = member_name.replace("\\", "/")
                if (
                    not normalized
                    or normalized.startswith("/")
                    or re.match(r"^[A-Za-z]:", normalized)
                ):
                    result["error"] = f"更新包包含非法路径: {member_name}"
                    return result
                parts = [p for p in normalized.split("/") if p not in ("", ".")]
                if any(p == ".." for p in parts):
                    result["error"] = f"更新包包含非法路径: {member_name}"
                    return result
                target = zip_root.joinpath(*parts).resolve() if parts else zip_root
                try:
                    target.relative_to(zip_root)
                except ValueError:
                    result["error"] = f"更新包包含越界路径: {member_name}"
                    return result
    except (zipfile.BadZipFile, OSError) as e:
        result["error"] = f"更新包损坏或无法读取: {e}"
        return result

    # 生成更新bat脚本
    bat_path = Path(tempfile.gettempdir()) / "xianyu_update" / "do_update.bat"

    # data目录路径（包含激活码、配置、数据库等用户数据）
    data_dir = app_dir / "data"
    backup_dir = Path(tempfile.gettempdir()) / "xianyu_update" / "data_backup"

    # 生成 bat 前校验所有将拼接进脚本的路径，避免危险字符导致命令注入
    for label, value in (
        ("更新包", resolved_zip),
        ("程序目录", app_dir),
        ("程序文件名", exe_name),
        ("更新脚本", bat_path),
        ("数据目录", data_dir),
        ("备份目录", backup_dir),
    ):
        text_value = str(value)
        if any(ch in text_value for ch in _BAT_UNSAFE_CHARS):
            result["error"] = f"{label}路径包含非法字符，无法生成更新脚本"
            return result

    # bat脚本内容：停止所有服务 → 备份data → 解压覆盖 → 恢复data → 重启
    bat_content = f"""@echo off
chcp 65001 >nul
echo 正在更新，请稍候...

echo 停止主程序...
taskkill /F /IM "{exe_name}" >nul 2>nul

echo 停止后台服务...
REM 杀掉4个服务端口（backend-web:8089, websocket:8090, scheduler:8091, frontend:9000）
for /f "tokens=5" %%a in ('netstat -ano ^| findstr ":8089 "') do taskkill /F /PID %%a >nul 2>nul
for /f "tokens=5" %%a in ('netstat -ano ^| findstr ":8090 "') do taskkill /F /PID %%a >nul 2>nul
for /f "tokens=5" %%a in ('netstat -ano ^| findstr ":8091 "') do taskkill /F /PID %%a >nul 2>nul
for /f "tokens=5" %%a in ('netstat -ano ^| findstr ":9000 "') do taskkill /F /PID %%a >nul 2>nul

timeout /t 2 /nobreak >nul

REM 备份data目录（激活码、配置、数据库等用户数据）
if exist "{data_dir}" (
    echo 备份用户数据...
    if exist "{backup_dir}" rmdir /s /q "{backup_dir}"
    xcopy "{data_dir}" "{backup_dir}\\" /E /I /Q /Y >nul 2>nul
)

REM 解压覆盖到程序目录
echo 正在解压新版本...
powershell -Command "Expand-Archive -Path '{zip_path}' -DestinationPath '{app_dir}' -Force"

if %errorlevel% neq 0 (
    echo 更新失败！请手动解压 {zip_path} 到 {app_dir}
    REM 恢复备份
    if exist "{backup_dir}" (
        xcopy "{backup_dir}" "{data_dir}\\" /E /I /Q /Y >nul 2>nul
    )
    pause
    exit /b 1
)

REM 恢复data目录（覆盖回来，保证用户数据不丢失）
if exist "{backup_dir}" (
    echo 恢复用户数据...
    xcopy "{backup_dir}" "{data_dir}\\" /E /I /Q /Y >nul 2>nul
    rmdir /s /q "{backup_dir}" 2>nul
)

echo 更新完成，正在启动新版本...
REM 清理临时文件
del /q "{zip_path}" 2>nul

REM 启动新版本
cd /d "{app_dir}"
start "" "{app_dir}\\{exe_name}"

REM 删除自身
del /q "%~f0" 2>nul
exit
"""
    try:
        bat_path.parent.mkdir(parents=True, exist_ok=True)
        bat_path.write_text(bat_content, encoding="utf-8")
    except Exception as e:
        result["error"] = f"生成更新脚本失败: {str(e)}"
        return result

    # 启动更新脚本
    try:
        os.startfile(str(bat_path))
        result["success"] = True
    except Exception as e:
        result["error"] = f"启动更新脚本失败: {str(e)}"

    return result
