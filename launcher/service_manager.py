"""
服务进程管理模块

功能：
1. 启动4个子服务（backend-web、websocket、scheduler、前端静态服务）
2. 管理子进程生命周期
3. 生成各服务的.env配置文件
4. 前端使用带API代理功能的HTTP服务器托管dist静态文件
5. 支持开发模式（subprocess）和打包模式（standalone目录内subprocess）
"""
import base64
import functools
import http.server
import logging
import os
import secrets
import subprocess
import sys
import threading
import time
import urllib.request
import urllib.error
from pathlib import Path

from launcher.frontend_handler import FrontendHandler
from launcher.browser_setup import ensure_playwright_browser_path
from launcher.process_utils import kill_process_tree, kill_by_port, check_port
from launcher.frozen_detect import is_frozen
from typing import Optional

logger = logging.getLogger(__name__)


# 本地启动器生成 .env 时统一写入的 Redis 连接池参数。
_REDIS_POOL_ENV = (
    "REDIS_POOL_SIZE=800\n"
    "REDIS_SOCKET_TIMEOUT=5\n"
    "REDIS_SOCKET_CONNECT_TIMEOUT=3\n"
    "REDIS_SOCKET_KEEPALIVE=true\n"
    "REDIS_SOCKET_KEEPALIVE_IDLE=60\n"
    "REDIS_SOCKET_KEEPALIVE_INTERVAL=10\n"
    "REDIS_SOCKET_KEEPALIVE_COUNT=3\n"
    "REDIS_HEALTH_CHECK_INTERVAL=30\n"
    "REDIS_PROTOCOL=2\n"
    "REDIS_STARTUP_MAX_RETRIES=5\n"
    "REDIS_STARTUP_RETRY_BASE_DELAY=1\n"
    "REDIS_STARTUP_RETRY_CAP_DELAY=10\n"
)

# 本地启动器按服务写入数据库连接池参数，避免落到各服务不同的代码默认值
# 池大小按各服务实际并发设默认值（峰值合计约 150），放在服务块而非公共块，
# 避免与公共块重复定义同名键导致 dotenv 解析顺序歧义
_DB_POOL_COMMON_ENV = (
    "DB_POOL_TIMEOUT=30\n"
    "DB_POOL_RECYCLE=1800\n"
    "DB_POOL_PRE_PING=true\n"
    "DB_POOL_USE_LIFO=true\n"
    "DB_CONNECT_TIMEOUT=10\n"
)
_DB_POOL_SERVICE_ENV = {
    "backend-web": "DB_POOL_SIZE=40\nDB_MAX_OVERFLOW=20\n",
    "websocket": "DB_POOL_SIZE=40\nDB_MAX_OVERFLOW=20\n",
    "scheduler": "DB_POOL_SIZE=20\nDB_MAX_OVERFLOW=10\n",
}

# 各服务统一使用的敏感字段加密主密钥（Fernet 密钥）
_SECRET_ENCRYPTION_ENV = "SECRET_ENCRYPTION_KEY"
_SECRET_KEY_FILE_NAME = "secret_encryption.key"
_SECRET_KEY_SERVICES = ("backend-web", "websocket", "scheduler")

# 默认管理员初始密码：仅在该初始密码与数据库首次创建 admin 时生效
_ADMIN_INITIAL_PASSWORD_ENV = "ADMIN_INITIAL_PASSWORD"
_ADMIN_PASSWORD_FILE_NAME = "admin_initial_password.txt"
_ADMIN_PASSWORD_SERVICES = ("backend-web", "websocket", "scheduler")


def _read_env_value(env_path: Path, key: str) -> str:
    """读取 .env 文件中指定键的值，文件不存在或读取失败返回空串"""
    try:
        for raw_line in env_path.read_text(encoding="utf-8").splitlines():
            line = raw_line.strip()
            if not line or line.startswith("#"):
                continue
            if line.startswith("export "):
                line = line[len("export "):].strip()
            name, sep, value = line.partition("=")
            if not sep or name.strip() != key:
                continue
            value = value.strip()
            if len(value) >= 2 and value[0] == value[-1] and value[0] in ("'", '"'):
                value = value[1:-1]
            return value.strip()
    except OSError:
        pass
    return ""


def _parse_admin_password_file(password_path: Path) -> str:
    """解析管理员初始密码文件，支持 username=.../password=... 格式或纯文本"""
    try:
        content = password_path.read_text(encoding="utf-8")
    except OSError:
        return ""
    plain_candidate = ""
    for raw_line in content.splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#"):
            continue
        if line.startswith("export "):
            line = line[len("export "):].strip()
        name, sep, value = line.partition("=")
        if sep:
            if name.strip() == "password":
                value = value.strip()
                if len(value) >= 2 and value[0] == value[-1] and value[0] in ("'", '"'):
                    value = value[1:-1]
                return value.strip()
            continue
        if not plain_candidate:
            plain_candidate = line
    return plain_candidate


# 启动子进程时显式注入到进程环境的密钥相关变量：
# 后端 create_default_admin / secret_crypto 只读进程环境变量（get_settings 读 .env
# 的时机在启动自检之后），仅在 .env 落盘不够，必须在 Popen env 里带上。
_CHILD_SECRET_ENV_KEYS = (_SECRET_ENCRYPTION_ENV, _ADMIN_INITIAL_PASSWORD_ENV)


def _generate_fernet_key() -> str:
    """生成与 cryptography.fernet.Fernet 兼容的密钥（32 字节 urlsafe base64）"""
    return base64.urlsafe_b64encode(secrets.token_bytes(32)).decode("ascii")


class ServiceManager:
    """
    服务进程管理器
    
    负责启动、监控、停止4个子服务进程。
    支持两种模式：
    - 开发模式：用当前Python解释器subprocess启动各服务main.py
    - 打包模式：standalone目录中包含完整Python运行时，同样用subprocess启动
    """
    
    def __init__(self, project_root: Path):
        """
        初始化服务管理器
        
        Args:
            project_root: 项目根目录路径
        """
        self.project_root = project_root
        self._processes: dict[str, subprocess.Popen] = {}
        self._frontend_thread: Optional[threading.Thread] = None
        self._frontend_server = None
        self._stopped = False
        self._service_errors: dict[str, str] = {}
        self._log_handles: dict[str, object] = {}
    
    def _get_python_exe(self) -> str:
        """
        获取Python解释器路径
        
        打包后standalone目录中优先使用pythonw.exe（无窗口版本），
        避免启动子服务时弹出控制台窗口。
        开发模式使用当前解释器。
        
        Returns:
            Python解释器路径
        """
        if is_frozen():
            # Nuitka standalone模式下，优先使用pythonw.exe（无窗口版本）
            exe_dir = Path(sys.executable).parent
            for name in ("pythonw.exe", "python.exe", "python3.exe", "python"):
                candidate = exe_dir / name
                if candidate.exists():
                    return str(candidate)
            # 未找到嵌入式解释器，返回空字符串以便上层抛错
            return ""
        return sys.executable
    
    def _load_or_create_secret_encryption_key(self, config: dict) -> str:
        """
        获取各服务共用的敏感字段加密主密钥，并持久化到 data/secret_encryption.key

        优先级：
        1. config 中传入的 secret_encryption_key
        2. 已持久化的 data/secret_encryption.key
        3. 现有服务 .env 中的 SECRET_ENCRYPTION_KEY（升级兼容，避免旧密钥丢失）
        4. 新生成 Fernet 兼容密钥

        Args:
            config: 启动配置字典
        Returns:
            Fernet 兼容的主密钥字符串
        """
        data_dir = self.project_root / "data"
        key_path = data_dir / _SECRET_KEY_FILE_NAME

        configured_key = config.get("secret_encryption_key")
        configured_key = configured_key.strip() if isinstance(configured_key, str) else ""

        existing_file_key = ""
        try:
            if key_path.exists():
                existing_file_key = key_path.read_text(encoding="utf-8").strip()
        except OSError:
            existing_file_key = ""

        key = configured_key or existing_file_key
        if not key:
            for service_name in _SECRET_KEY_SERVICES:
                env_key = _read_env_value(
                    self.project_root / service_name / ".env", _SECRET_ENCRYPTION_ENV
                )
                if env_key:
                    key = env_key
                    break
        if not key:
            key = _generate_fernet_key()

        # 持久化密钥，保证各服务与后续重启使用同一主密钥
        if key != existing_file_key:
            try:
                data_dir.mkdir(parents=True, exist_ok=True)
                key_path.write_text(key + "\n", encoding="utf-8")
                try:
                    os.chmod(key_path, 0o600)
                except OSError:
                    pass
            except OSError:
                # 密钥文件写入失败不阻塞服务启动，本次仍使用解析出的密钥
                pass
        return key

    def _load_or_create_admin_initial_password(self, config: dict) -> str:
        """
        获取默认管理员初始密码，并持久化到 data/admin_initial_password.txt

        优先级：
        1. config 中传入的 admin_initial_password
        2. 已持久化的 data/admin_initial_password.txt
        3. 现有服务 .env 中的 ADMIN_INITIAL_PASSWORD
        4. 新生成随机密码

        注意：该密码仅在数据库中首次创建 admin 用户时生效；已有 admin 用户时不会被覆盖。

        Args:
            config: 启动配置字典
        Returns:
            管理员初始密码字符串
        """
        data_dir = self.project_root / "data"
        password_path = data_dir / _ADMIN_PASSWORD_FILE_NAME

        configured_password = config.get("admin_initial_password")
        configured_password = configured_password.strip() if isinstance(configured_password, str) else ""

        existing_file_password = _parse_admin_password_file(password_path)

        password = configured_password or existing_file_password
        if not password:
            for service_name in _ADMIN_PASSWORD_SERVICES:
                env_password = _read_env_value(
                    self.project_root / service_name / ".env", _ADMIN_INITIAL_PASSWORD_ENV
                )
                if env_password:
                    password = env_password
                    break
        if not password:
            password = secrets.token_urlsafe(12)

        # 持久化密码便于用户在首次登录时查看；文件内容已匹配则不重写
        if password != existing_file_password:
            try:
                data_dir.mkdir(parents=True, exist_ok=True)
                is_new_file = not password_path.exists()
                password_path.write_text(
                    "\n".join([
                        "username=admin",
                        f"password={password}",
                        "# 首次启动生成，请登录后立即修改密码并删除本文件",
                        "",
                    ]),
                    encoding="utf-8",
                )
                try:
                    os.chmod(password_path, 0o600)
                except OSError:
                    pass
                if is_new_file:
                    logger.info("管理员初始密码文件已创建: {}", password_path)
            except OSError:
                # 密码文件写入失败不阻塞服务启动，本次仍使用解析出的密码
                pass
        return password

    def generate_env_files(self, config: dict) -> None:
        """
        根据用户配置生成各服务的.env文件
        
        Args:
            config: 包含mysql和redis配置信息的字典
                - mysql_host, mysql_port, mysql_user, mysql_password, mysql_database
                - redis_host, redis_port, redis_password, redis_db
        """
        # 数据库备份目录：backend-web 与 scheduler 必须指向同一绝对路径，
        # 否则 scheduler 写入的备份文件 backend-web 无法读取下载（本地源码模式各服务 cwd 不同）
        backup_dir = (self.project_root / "backups").as_posix()
        internal_api_token = config.get("internal_api_token") or secrets.token_urlsafe(32)
        secret_encryption_key = self._load_or_create_secret_encryption_key(config)
        admin_initial_password = self._load_or_create_admin_initial_password(config)

        # backend-web .env
        backend_env = (
            f"ENVIRONMENT=production\n"
            f"LOG_LEVEL=INFO\n"
            f"MYSQL_HOST={config['mysql_host']}\n"
            f"MYSQL_PORT={config['mysql_port']}\n"
            f"MYSQL_USER={config['mysql_user']}\n"
            f"MYSQL_PASSWORD={config['mysql_password']}\n"
            f"MYSQL_DATABASE={config['mysql_database']}\n"
            f"{_DB_POOL_SERVICE_ENV['backend-web']}"
            f"{_DB_POOL_COMMON_ENV}"
            f"REDIS_HOST={config['redis_host']}\n"
            f"REDIS_PORT={config['redis_port']}\n"
            f"REDIS_PASSWORD={config['redis_password']}\n"
            f"REDIS_DB={config['redis_db']}\n"
            f"{_REDIS_POOL_ENV}"
            f"BACKEND_WEB_PORT=8089\n"
            # 启动器为本机使用：服务仅绑定回环地址，9000 端口前端代理成为唯一入口
            f"HOST=127.0.0.1\n"
            f"SQL_ECHO=false\n"
            f"JWT_ALGORITHM=HS256\n"
            f"ACCESS_TOKEN_EXPIRE_MINUTES=1440\n"
            f"REFRESH_TOKEN_EXPIRE_MINUTES=10080\n"
            f"INTERNAL_API_TOKEN={internal_api_token}\n"
            f"SECRET_ENCRYPTION_KEY={secret_encryption_key}\n"
            f"ADMIN_INITIAL_PASSWORD={admin_initial_password}\n"
            # 与前端页面实际使用的来源保持一致（前端通过 9000 端口代理访问后端，
            # 页面来源只会是 127.0.0.1 / localhost:9000，不会直连 8089）
            f"CORS_ORIGINS=http://127.0.0.1:9000,http://localhost:9000\n"
            f"WEBSOCKET_SERVICE_URL=http://127.0.0.1:8090\n"
            f"SCHEDULER_SERVICE_URL=http://127.0.0.1:8091\n"
            f"STATIC_DIR=static\n"
            f"BACKUP_DIR={backup_dir}\n"
            f"FRONTEND_PUBLIC_URL=http://127.0.0.1:9000\n"
            f"BACKEND_WEB_PUBLIC_URL=http://127.0.0.1:8089\n"
        )
        
        # websocket .env
        websocket_env = (
            f"ENVIRONMENT=production\n"
            f"LOG_LEVEL=INFO\n"
            f"MYSQL_HOST={config['mysql_host']}\n"
            f"MYSQL_PORT={config['mysql_port']}\n"
            f"MYSQL_USER={config['mysql_user']}\n"
            f"MYSQL_PASSWORD={config['mysql_password']}\n"
            f"MYSQL_DATABASE={config['mysql_database']}\n"
            f"{_DB_POOL_SERVICE_ENV['websocket']}"
            f"{_DB_POOL_COMMON_ENV}"
            f"REDIS_HOST={config['redis_host']}\n"
            f"REDIS_PORT={config['redis_port']}\n"
            f"REDIS_PASSWORD={config['redis_password']}\n"
            f"REDIS_DB={config['redis_db']}\n"
            f"{_REDIS_POOL_ENV}"
            f"WEBSOCKET_PORT=8090\n"
            f"HOST=127.0.0.1\n"
            f"SQL_ECHO=false\n"
            f"MAX_CAPTCHA_CONCURRENT=1\n"
            f"BROWSER_HEADLESS=true\n"
            f"TOKEN_REFRESH_INTERVAL=72000\n"
            f"TOKEN_RETRY_INTERVAL=7200\n"
            f"BACKEND_WEB_SERVICE_URL=http://127.0.0.1:8089\n"
            f"INTERNAL_API_TOKEN={internal_api_token}\n"
            f"SECRET_ENCRYPTION_KEY={secret_encryption_key}\n"
            f"ADMIN_INITIAL_PASSWORD={admin_initial_password}\n"
            f"STATIC_DIR=static\n"
        )
        
        # scheduler .env
        scheduler_env = (
            f"ENVIRONMENT=production\n"
            f"LOG_LEVEL=INFO\n"
            f"MYSQL_HOST={config['mysql_host']}\n"
            f"MYSQL_PORT={config['mysql_port']}\n"
            f"MYSQL_USER={config['mysql_user']}\n"
            f"MYSQL_PASSWORD={config['mysql_password']}\n"
            f"MYSQL_DATABASE={config['mysql_database']}\n"
            f"{_DB_POOL_SERVICE_ENV['scheduler']}"
            f"{_DB_POOL_COMMON_ENV}"
            f"REDIS_HOST={config['redis_host']}\n"
            f"REDIS_PORT={config['redis_port']}\n"
            f"REDIS_PASSWORD={config['redis_password']}\n"
            f"REDIS_DB={config['redis_db']}\n"
            f"{_REDIS_POOL_ENV}"
            f"SCHEDULER_PORT=8091\n"
            f"HOST=127.0.0.1\n"
            f"SQL_ECHO=false\n"
            f"REDELIVERY_INTERVAL=5\n"
            f"RATE_INTERVAL=20\n"
            f"WEBSOCKET_SERVICE_URL=http://127.0.0.1:8090\n"
            f"BACKEND_WEB_SERVICE_URL=http://127.0.0.1:8089\n"
            f"STATIC_DIR=static\n"
            f"BACKUP_DIR={backup_dir}\n"
            f"INTERNAL_API_TOKEN={internal_api_token}\n"
            f"SECRET_ENCRYPTION_KEY={secret_encryption_key}\n"
            f"ADMIN_INITIAL_PASSWORD={admin_initial_password}\n"
        )
        
        env_map = {
            "backend-web": backend_env,
            "websocket": websocket_env,
            "scheduler": scheduler_env,
        }
        
        for service_name, env_content in env_map.items():
            env_path = self.project_root / service_name / ".env"
            env_path.write_text(env_content, encoding="utf-8")
            # .env 含数据库/Redis 密码与加密主密钥，收紧为仅当前用户可读
            # （Windows 上 chmod 无意义，失败不影响功能）
            try:
                os.chmod(env_path, 0o600)
            except OSError:
                pass
    
    def start_python_service(self, name: str, service_dir: str) -> bool:
        """
        启动一个Python子服务
        
        开发模式：用Python解释器直接执行子服务的main.py
        打包模式：用编译后的exe调用service_runner --service xxx
        PYTHONPATH设为项目根目录以确保common模块可被导入。
        
        Args:
            name: 服务名称（用于日志和管理）
            service_dir: 服务目录名（相对于项目根目录）
        Returns:
            True启动成功，False启动失败
        """
        try:
            cwd = self.project_root / service_dir
            main_py = cwd / "main.py"
            main_pyc = cwd / "main.pyc"
            
            # 仅在开发模式下检查入口文件是否存在；
            # 打包模式由 service_runner 通过 import __pycache__ 自动加载
            entry_file = None
            if not is_frozen():
                if not main_py.exists() and not main_pyc.exists():
                    self._service_errors[name] = f"找不到 {main_py} 或 {main_pyc}"
                    return False
                # 确定实际的入口文件
                entry_file = main_py if main_py.exists() else main_pyc
            
            # 设置环境变量，确保能找到common模块
            env = os.environ.copy()
            env["PYTHONPATH"] = str(self.project_root)
            # 确保使用UTF-8编码
            env["PYTHONIOENCODING"] = "utf-8"
            # 注入敏感配置到子进程环境：后端首次建库读取 ADMIN_INITIAL_PASSWORD、
            # 敏感字段加密读取 SECRET_ENCRYPTION_KEY 均优先取进程环境变量；
            # 取值必须与写入 .env 的值一致，避免生成两份不同的值。
            for env_key in _CHILD_SECRET_ENV_KEYS:
                env_value = _read_env_value(cwd / ".env", env_key)
                if env_value:
                    env[env_key] = env_value
            browser_dir = ensure_playwright_browser_path()
            if browser_dir:
                env["PLAYWRIGHT_BROWSERS_PATH"] = str(browser_dir)
            
            # 创建日志目录
            logs_dir = cwd / "logs"
            logs_dir.mkdir(parents=True, exist_ok=True)
            
            # 创建静态文件目录
            static_dir = cwd / "static"
            static_dir.mkdir(parents=True, exist_ok=True)
            
            # 根据运行模式选择启动方式：
            # - 打包(frozen)模式：调用已编译的主exe，传入 --run-service 参数，避免依赖缺失与多开GUI
            # - 开发模式：使用当前Python解释器直接执行服务的 main.py/.pyc
            if is_frozen():
                # 直接调用已编译的主exe，传入 --run-service 参数
                # 同时通过环境变量传递以防argv丢失（双保险）
                cmd = [sys.executable, "--run-service", service_dir]
                env["XR_RUN_SERVICE"] = service_dir
            else:
                python_exe = self._get_python_exe()
                if not python_exe or not Path(python_exe).exists():
                    self._service_errors[name] = "未找到可用的 Python 解释器"
                    return False
                cmd = [python_exe, str(entry_file)]
            
            # 将子进程输出重定向到日志文件，避免GUI模式下句柄无效
            log_file = logs_dir / f"{name}.stdout.log"
            # append 模式：保留历史启动的日志，不再每次启动清空
            stdout_handle = open(str(log_file), "a", encoding="utf-8")
            
            # Windows下隐藏子进程窗口（防止弹出多余窗口）
            startupinfo = None
            creationflags = 0
            if sys.platform == "win32":
                creationflags = subprocess.CREATE_NO_WINDOW
                startupinfo = subprocess.STARTUPINFO()
                startupinfo.dwFlags |= subprocess.STARTF_USESHOWWINDOW
                startupinfo.wShowWindow = 0  # SW_HIDE

            process = subprocess.Popen(
                cmd,
                cwd=str(cwd),
                env=env,
                stdout=stdout_handle,
                stderr=subprocess.STDOUT,
                stdin=subprocess.DEVNULL,
                creationflags=creationflags,
                startupinfo=startupinfo,
            )
            
            # 等待短暂时间检查是否立即退出
            time.sleep(0.5)
            if process.poll() is not None:
                # 进程已退出，从日志文件读取错误信息
                stdout_handle.close()
                try:
                    error_output = log_file.read_text(encoding="utf-8", errors="replace")
                    self._service_errors[name] = error_output[:200] if error_output else "进程启动后立即退出"
                except Exception:
                    self._service_errors[name] = "进程启动后立即退出"
                return False
            
            # 保存文件句柄，进程停止时关闭
            self._log_handles[name] = stdout_handle
            
            self._processes[name] = process
            self._service_errors.pop(name, None)
            return True
        except Exception as e:
            self._service_errors[name] = str(e)
            return False
    
    def start_frontend_server(self, port: int = 9000) -> bool:
        """
        启动前端静态文件服务器
        
        使用内置HTTP服务器托管frontend/dist目录，
        并提供API代理功能将/api/和/static/请求转发到后端。
        
        Args:
            port: 前端服务端口号
        Returns:
            True启动成功，False启动失败
        """
        dist_dir = self.project_root / "frontend" / "dist"
        if not dist_dir.exists():
            self._service_errors["frontend"] = f"前端dist目录不存在: {dist_dir}"
            return False
        
        dist_dir_str = str(dist_dir)

        # 已存在旧前端服务时先关闭，避免重复启动导致端口占用/句柄泄漏
        if self._frontend_server is not None:
            old_server = self._frontend_server
            self._frontend_server = None
            try:
                old_server.server_close()
            except Exception:
                pass

        # 同步创建并绑定端口，端口被占用等错误可立即反馈给调用方
        try:
            handler = functools.partial(FrontendHandler, dist_dir=dist_dir_str)
            server = http.server.ThreadingHTTPServer(("0.0.0.0", port), handler)
        except OSError as e:
            self._service_errors["frontend"] = f"前端服务端口 {port} 启动失败: {e}"
            return False
        except Exception as e:
            self._service_errors["frontend"] = str(e)
            return False

        # ThreadingHTTPServer 默认 daemon_threads=False，设为 True 避免请求线程阻止退出
        server.daemon_threads = True
        self._frontend_server = server
        # 端口已成功绑定，清理上一次启动遗留的错误信息，避免误判本次失败
        self._service_errors.pop("frontend", None)

        def _serve():
            """在子线程中运行静态文件服务器"""
            try:
                server.serve_forever()
            except Exception as e:
                self._service_errors["frontend"] = str(e)
            finally:
                try:
                    server.server_close()
                except Exception:
                    pass

        try:
            self._frontend_thread = threading.Thread(target=_serve, daemon=True)
            self._frontend_thread.start()
        except Exception as e:
            self._service_errors["frontend"] = str(e)
            try:
                server.server_close()
            except Exception:
                pass
            if self._frontend_server is server:
                self._frontend_server = None
            self._frontend_thread = None
            return False
        # 等待服务器启动并确认线程存活
        time.sleep(0.3)
        thread_error = self._service_errors.get("frontend")
        if not self._frontend_thread.is_alive() or thread_error:
            self._service_errors["frontend"] = thread_error or "前端服务启动后立即退出"
            try:
                server.server_close()
            except Exception:
                pass
            if self._frontend_server is server:
                self._frontend_server = None
            self._frontend_thread = None
            return False

        self._service_errors.pop("frontend", None)
        return True
    
    def start_all(self, config: dict) -> dict[str, bool]:
        """
        启动所有服务
        
        Args:
            config: 数据库和Redis配置信息
        Returns:
            各服务启动状态字典
        """
        
        # 先生成.env配置文件
        self.generate_env_files(config)
        
        results = {}
        
        # 启动3个Python后端服务，按依赖顺序启动
        services = [
            ("backend-web", "backend-web", 8089),
            ("websocket", "websocket", 8090),
            ("scheduler", "scheduler", 8091),
        ]
        
        for name, service_dir, port in services:
            results[name] = self.start_python_service(name, service_dir)
            
            if not results[name]:
                # 启动失败，跳过等待
                continue
            
            # 等待服务健康检查通过（最多等待 30 秒）
            health_url = f"http://127.0.0.1:{port}/health"
            max_wait = 30
            waited = 0
            interval = 0.5
            
            while waited < max_wait:
                try:
                    req = urllib.request.Request(health_url, method='GET')
                    with urllib.request.urlopen(req, timeout=2) as resp:
                        if resp.status == 200:
                            break
                except (urllib.error.URLError, OSError):
                    pass
                time.sleep(interval)
                waited += interval
            
            if waited >= max_wait:
                # 超时但进程还在运行，记录警告但继续
                pass
        
        # 启动前端静态服务
        results["frontend"] = self.start_frontend_server(9000)
        
        return results
    
    def stop_all(self) -> None:
        """
        停止所有服务进程
        
        先尝试正常终止子进程，再通过端口杀进程确保彻底停止。
        """
        self._stopped = True
        
        # 停止前端服务器（在子线程中shutdown，避免阻塞）
        if self._frontend_server:
            t = threading.Thread(target=self._shutdown_frontend, daemon=True)
            t.start()
            t.join(timeout=1)  # 最多等1秒
        
        # 终止所有Python子进程（包括子进程树）
        for name, process in self._processes.items():
            kill_process_tree(process.pid)
        
        # 等待进程退出
        for name, process in self._processes.items():
            try:
                process.wait(timeout=3)
            except subprocess.TimeoutExpired:
                pass
        
        # 通过端口强杀残留进程，确保端口被释放
        for port in [8089, 8090, 8091, 9000]:
            kill_by_port(port)
        
        # 关闭日志文件句柄
        for name, handle in self._log_handles.items():
            try:
                handle.close()
            except Exception:
                pass
        self._log_handles.clear()
        
        self._processes.clear()
        self._stopped = False
    
    def _shutdown_frontend(self):
        """在子线程中关闭前端HTTP服务器，避免阻塞主流程"""
        server = self._frontend_server
        if server is None:
            return
        try:
            server.shutdown()
        except Exception:
            pass
        try:
            server.server_close()
        except Exception:
            pass
        self._frontend_server = None
    
    def get_status(self) -> dict[str, str]:
        """
        获取所有服务的运行状态
        
        纯端口检测，不依赖_processes字典，
        即使stop_all清空了_processes也能正确检测。
        
        Returns:
            各服务状态字典，值为 "运行中" 或 "已停止"
        """
        # 所有服务及其端口（固定列表，不依赖_processes）
        all_services = {
            "backend-web": 8089,
            "websocket": 8090,
            "scheduler": 8091,
            "frontend": 9000,
        }
        
        status = {}
        for name, port in all_services.items():
            status[name] = "运行中" if check_port(port) else "已停止"
        
        return status
    
    def get_errors(self) -> dict[str, str]:
        """
        获取各服务的错误信息
        
        Returns:
            服务名 -> 错误信息 的字典，无错误的服务不包含在内
        """
        return dict(self._service_errors)
