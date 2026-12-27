"""
共享配置基类

功能：
1. 从环境变量加载配置
2. 提供数据库连接URL
3. 提供Redis连接配置
4. 提供通用配置项
"""
from __future__ import annotations

from functools import lru_cache
from urllib.parse import quote_plus

from pydantic import Field, model_validator
from pydantic_settings import BaseSettings, SettingsConfigDict


class BaseConfig(BaseSettings):
    """
    所有服务的基础配置类
    
    包含数据库连接、Redis连接、日志级别等通用配置
    各服务可以继承此类并添加自己的特定配置
    """

    model_config = SettingsConfigDict(
        env_file=".env",
        env_file_encoding="utf-8",
        extra="ignore",
    )

    # 环境配置
    environment: str = Field(default="development")
    log_level: str = Field(default="INFO")

    # SQL 日志开关：开启后会在每条 SQL 执行前打印拼接好参数的完整 SQL。
    # 默认关闭：逐条回显 SQL 有性能与敏感信息泄露风险；开发排查时在 .env 中设为 true 即可。
    sql_echo: bool = Field(default=False)

    # 敏感字段加密主密钥（Fernet urlsafe base64）：
    # - 三个来源均可：真实环境变量 / 服务目录下的 .env（pydantic 自动读取）/ 代码内默认空
    # - 留空 = 敏感字段明文存储（与历史行为一致，不会导致启动失败）
    # - 供 common/utils/secret_crypto.py 使用；更换/丢失会导致已加密凭证无法解密
    secret_encryption_key: str = Field(default="")

    # 默认管理员（首次建库时创建的 admin）初始密码：
    # - 环境变量 ADMIN_INITIAL_PASSWORD 或服务目录下的 .env 均可；留空 = 随机生成并写入
    #   data/admin_initial_password.txt（日志只输出文件路径）
    # - 必须满足密码强度策略，否则记录 error 并改用随机密码
    admin_initial_password: str = Field(default="", repr=False)

    # 数据库配置
    mysql_host: str = Field(default="localhost")
    mysql_port: int = Field(default=3306)
    mysql_user: str = Field(default="root")
    mysql_password: str = Field(default="root")
    mysql_database: str = Field(default="xianyu_data")
    sync_driver: str = Field(default="mysql+pymysql")
    async_driver: str = Field(default="mysql+asyncmy")

    # 数据库连接池配置（账号数量较大或小内存服务器可通过环境变量调优）
    # 连接按需建立，pool_size 是常驻上限而非启动即占满；小内存机器建议设为 10~20。
    # 大账号量场景把 DB_POOL_SIZE 调大时，需同步确保 MySQL max_connections 大于所有服务连接峰值总和。
    db_pool_size: int = Field(default=800, ge=1)     # 连接池容量，连接按需建立；低内存模式自动钳制到 <=10
    db_max_overflow: int = Field(default=70, ge=0)   # 允许的溢出连接数（峰值 = pool_size + max_overflow）
    db_pool_timeout: int = Field(default=30)         # 从连接池获取连接的最长等待秒数
    db_pool_recycle: int = Field(default=1800)       # 连接回收时间（秒），防止 MySQL 主动断开陈旧连接
    db_pool_pre_ping: bool = Field(default=True)     # 取连接前 ping 一次，自动剔除失效连接
    db_pool_use_lifo: bool = Field(default=True)     # LIFO 复用最近使用的连接，便于空闲连接被回收，降低对远程库的常驻连接数
    db_connect_timeout: int = Field(default=10)      # 建立 TCP 连接的超时秒数，避免远程库不可达时无限阻塞
    
    # Redis配置（敏感信息请通过环境变量或.env文件配置）
    redis_host: str = Field(default="localhost")
    redis_port: int = Field(default=6379)
    redis_password: str = Field(default="", repr=False)
    redis_db: int = Field(default=0)
    redis_pool_size: int = Field(default=800, alias="REDIS_POOL_SIZE", ge=1)
    redis_socket_timeout: float = Field(
        default=5.0, alias="REDIS_SOCKET_TIMEOUT", gt=0
    )
    redis_socket_connect_timeout: float = Field(
        default=3.0, alias="REDIS_SOCKET_CONNECT_TIMEOUT", gt=0
    )
    redis_socket_keepalive: bool = Field(
        default=True, alias="REDIS_SOCKET_KEEPALIVE"
    )
    redis_socket_keepalive_idle: int = Field(
        default=60, alias="REDIS_SOCKET_KEEPALIVE_IDLE", ge=1
    )
    redis_socket_keepalive_interval: int = Field(
        default=10, alias="REDIS_SOCKET_KEEPALIVE_INTERVAL", ge=1
    )
    redis_socket_keepalive_count: int = Field(
        default=3, alias="REDIS_SOCKET_KEEPALIVE_COUNT", ge=1
    )
    redis_health_check_interval: int = Field(
        default=30, alias="REDIS_HEALTH_CHECK_INTERVAL", ge=0
    )
    redis_protocol: int = Field(default=2, alias="REDIS_PROTOCOL", ge=2, le=3)
    redis_startup_max_retries: int = Field(
        default=5, alias="REDIS_STARTUP_MAX_RETRIES", ge=0, le=20
    )
    redis_startup_retry_base_delay: float = Field(
        default=1.0, alias="REDIS_STARTUP_RETRY_BASE_DELAY", gt=0
    )
    redis_startup_retry_cap_delay: float = Field(
        default=10.0, alias="REDIS_STARTUP_RETRY_CAP_DELAY", gt=0
    )
    
    # JWT配置（用于安全模块）
    # 注意：jwt_secret_key 由数据库统一托管（backend-web 启动时自动生成并持久化），
    # 此处 default 留空（不内置任何可用于签名的默认密钥），运行期会被数据库中的值覆盖；
    # 请勿依赖环境变量配置该值。
    jwt_secret_key: str = Field(default="", repr=False)
    jwt_algorithm: str = Field(default="HS256")
    access_token_expire_minutes: int = Field(default=30)
    refresh_token_expire_minutes: int = Field(default=60 * 24 * 7)

    # 服务间调用 /internal 接口使用的共享令牌；留空时由启动流程从数据库自动加载或生成。
    internal_api_token: str = Field(default="", alias="INTERNAL_API_TOKEN", repr=False)

    # 服务监听地址：`::` 同时监听 IPv4 和 IPv6（dual-stack），
    # 适用于 Linux/macOS；如需仅监听 IPv4 可设为 0.0.0.0
    host: str = Field(default="::")

    # 服务地址配置
    websocket_service_url: str = Field(default="http://127.0.0.1:8001")

    # 数据库备份文件目录（Docker 环境通过共享卷挂载，本地回退到 backups）
    # 通过环境变量 BACKUP_DIR 配置，禁止写死 localhost / 绝对路径
    backup_dir: str = Field(default="backups", alias="BACKUP_DIR")

    # 静态文件目录（Docker 环境通过共享卷挂载，本地回退到 static）
    # 通过环境变量 STATIC_DIR 配置，禁止写死绝对路径
    static_dir: str = Field(default="static", alias="STATIC_DIR")

    # IM Token 缓存（xy_token_cache 表）的基础随机过期时间区间（小时）。
    # 基础 TTL 取值后还会追加 1~5 小时的秒级随机偏移，进一步分散到期时间。
    # 未配置时基础区间默认 5~10 小时；配置非法（<=0 或 min>max）时回退默认。
    token_cache_ttl_min_hours: float = Field(default=5.0, alias="TOKEN_CACHE_TTL_MIN_HOURS")
    token_cache_ttl_max_hours: float = Field(default=10.0, alias="TOKEN_CACHE_TTL_MAX_HOURS")

    # 浏览器/滑块全局并发上限（供 common/services/captcha/concurrency.py 的 BrowserSlotManager 读取；
    # 原先只定义在各服务的子 Config 中，BrowserSlotManager 从 BaseConfig 读取时拿不到，导致环境变量失效）
    max_captcha_concurrent: int = Field(default=3, alias="MAX_CAPTCHA_CONCURRENT", ge=1)

    # 滑块滑动方式由系统设置 captcha.slider_mode 管理，并在每次滑块任务前刷新。
    # 真实鼠标方式仅适用于有图形桌面的 Windows 环境。

    @model_validator(mode="after")
    def _apply_runtime_low_mem(self) -> "BaseConfig":
        """低内存机器自动收紧连接池、回收时间与浏览器并发（restart 即生效，无需改 .env）。"""
        from common.core.low_mem import apply_low_mem_to_settings

        return apply_low_mem_to_settings(self)

    @property
    def database_url(self) -> str:
        """同步数据库连接URL"""
        password = quote_plus(self.mysql_password)
        host = f"[{self.mysql_host}]" if ":" in self.mysql_host else self.mysql_host
        return f"{self.sync_driver}://{self.mysql_user}:{password}@{host}:{self.mysql_port}/{self.mysql_database}"

    @property
    def async_database_url(self) -> str:
        """异步数据库连接URL"""
        password = quote_plus(self.mysql_password)
        host = f"[{self.mysql_host}]" if ":" in self.mysql_host else self.mysql_host
        return f"{self.async_driver}://{self.mysql_user}:{password}@{host}:{self.mysql_port}/{self.mysql_database}"

    @property
    def redis_url(self) -> str:
        """Redis连接URL"""
        password = quote_plus(self.redis_password)
        host = f"[{self.redis_host}]" if ":" in self.redis_host else self.redis_host
        return f"redis://:{password}@{host}:{self.redis_port}/{self.redis_db}"


@lru_cache
def get_settings() -> BaseConfig:
    """返回缓存的配置实例"""
    return BaseConfig()
