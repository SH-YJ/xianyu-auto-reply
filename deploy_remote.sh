#!/bin/bash
# ==========================================
# 闲鱼自动回复系统 - 远程 MySQL/Redis 一键部署脚本
# 使用外部（远程）MySQL 和 Redis，仅启动应用服务（不内置 mysql/redis 容器）
# 自动生成 docker-compose.remote.yml 与 .env.remote 并拉取镜像启动
# 用法: bash deploy_remote.sh
# ==========================================

set -e

RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
CYAN='\033[0;36m'
NC='\033[0m'

WORK_DIR="$(cd "$(dirname "$0")" && pwd)"
COMPOSE_FILE="$WORK_DIR/docker-compose.remote.yml"
ENV_FILE="$WORK_DIR/.env.remote"

echo "=========================================="
echo "  闲鱼自动回复系统 - 远程 MySQL/Redis 部署"
echo "=========================================="
echo ""

# ========== 检查环境 ==========
if ! command -v docker &> /dev/null; then
    echo -e "${RED}错误: Docker 未安装，请先安装 Docker${NC}"
    echo "安装教程: https://docs.docker.com/get-docker/"
    exit 1
fi

if docker compose version &> /dev/null; then
    DC="docker compose"
elif command -v docker-compose &> /dev/null; then
    DC="docker-compose"
else
    echo -e "${RED}错误: Docker Compose 未安装${NC}"
    exit 1
fi

export COMPOSE_PROJECT_NAME=xianyu-auto-reply
read -r -a DC_BIN <<< "$DC"
DC_CMD=("${DC_BIN[@]}" -f "$COMPOSE_FILE" --env-file "$ENV_FILE")

echo -e "${CYAN}[信息] Docker: $(docker --version)${NC}"
echo -e "${CYAN}[信息] Compose: $DC${NC}"
echo -e "${CYAN}[信息] 项目目录: $WORK_DIR${NC}"
echo ""

# ========== 生成 .env.remote 配置文件 ==========
if [ ! -f "$ENV_FILE" ]; then
    echo -e "${YELLOW}[提示] 首次部署，生成默认配置文件 .env.remote${NC}"
    # .env.remote 含数据库/Redis 密码与加密主密钥，写入前收紧 umask
    ( umask 077; cat > "$ENV_FILE" << 'ENVEOF'
# ==========================================
# 闲鱼自动回复系统 - 远程 MySQL / Redis 环境变量配置
# ==========================================

# ========== 远程 MySQL 配置（必填，请改成你的远程数据库地址） ==========
# 注意：不要填 localhost / 127.0.0.1（容器内会指向容器自身）
# 远程库需提前创建好 MYSQL_DATABASE，并授权 MYSQL_USER 可从部署机 IP 远程访问
# 建议远程 MySQL 持久设置 max_connect_errors=100000；出现 1129 时需由管理员执行 FLUSH HOSTS
MYSQL_HOST=192.168.88.88
MYSQL_PORT=3306
MYSQL_DATABASE=xianyu_data
MYSQL_USER=xianyu
# 请填写远程 MySQL 的 xianyu 账号密码（不要使用弱口令）
MYSQL_PASSWORD=

# ========== 敏感字段加密主密钥 ==========
# 加密数据库中的闲鱼 Cookie / 登录密码 / 代理密码 / 分销秘钥；留空则首次启动时交互询问生成
# 生成：python3 -c "from cryptography.fernet import Fernet; print(Fernet.generate_key().decode())"
# 注意：更换或丢失密钥会导致已加密凭证无法解密（需逐个重新登录闲鱼账号），务必备份本文件
SECRET_ENCRYPTION_KEY=

# 默认管理员初始密码（仅数据库首次创建 admin 时生效；留空则部署时自动生成随机值）
ADMIN_INITIAL_PASSWORD=

# 数据库连接池配置（三个服务峰值合计 2640）
# 远程 MySQL 的 max_connections 必须大于该合计值并预留管理连接，建议不低于 4000
BACKEND_DB_POOL_SIZE=800
BACKEND_DB_MAX_OVERFLOW=60
WEBSOCKET_DB_POOL_SIZE=800
WEBSOCKET_DB_MAX_OVERFLOW=150
SCHEDULER_DB_POOL_SIZE=800
SCHEDULER_DB_MAX_OVERFLOW=30
DB_POOL_TIMEOUT=30
DB_POOL_RECYCLE=1800
DB_POOL_PRE_PING=true
DB_POOL_USE_LIFO=true
DB_CONNECT_TIMEOUT=10

# ========== 远程 Redis 配置（必填，请改成你的远程 Redis 地址） ==========
# 同样不要填 localhost / 127.0.0.1
REDIS_HOST=192.168.88.88
REDIS_PORT=6379
# 有密码时填写实际密码；无密码时保留 REDIS_PASSWORD= 空值即可
REDIS_PASSWORD=
REDIS_DB=0
REDIS_POOL_SIZE=800
REDIS_SOCKET_TIMEOUT=5
REDIS_SOCKET_CONNECT_TIMEOUT=3
REDIS_SOCKET_KEEPALIVE=true
REDIS_SOCKET_KEEPALIVE_IDLE=60
REDIS_SOCKET_KEEPALIVE_INTERVAL=10
REDIS_SOCKET_KEEPALIVE_COUNT=3
REDIS_HEALTH_CHECK_INTERVAL=30
REDIS_PROTOCOL=2
REDIS_STARTUP_MAX_RETRIES=5
REDIS_STARTUP_RETRY_BASE_DELAY=1
REDIS_STARTUP_RETRY_CAP_DELAY=10

# 说明：JWT 密钥由数据库统一托管（首次启动自动生成并持久化），无需在此配置

# CORS 允许来源（逗号分隔；生产经 Nginx 同源代理无需跨域，默认留空即可；
# 仅在前后端不同源部署时按需设置，例如：https://your-domain.com）
CORS_ORIGINS=

# 端口配置
FRONTEND_PORT=9000
BACKEND_WEB_PORT=8089
WEBSOCKET_PORT=8090
SCHEDULER_PORT=8091

# 镜像配置
IMAGE_REGISTRY=registry.cn-shanghai.aliyuncs.com/zhinian-software
IMAGE_TAG=latest

# 日志级别
LOG_LEVEL=INFO

# SQL 日志开关：true=打印每条执行的完整 SQL（便于排查）；默认 false，高并发生产环境建议保持关闭
SQL_ECHO=false

# IM Token 缓存基础 TTL 随机区间（小时）；之后追加 1~5 小时秒级随机偏移
TOKEN_CACHE_TTL_MIN_HOURS=5
TOKEN_CACHE_TTL_MAX_HOURS=10

# Token过期时间（分钟）
ACCESS_TOKEN_EXPIRE_MINUTES=1440
REFRESH_TOKEN_EXPIRE_MINUTES=10080

# 定时任务间隔（分钟）
REDELIVERY_INTERVAL=5
RATE_INTERVAL=20

# 验证码并发数
MAX_CAPTCHA_CONCURRENT=3

# WebSocket 启动时是否自动连接账号
AUTO_START_WEBSOCKET=true
# 滑块验证 DrissionPage 兜底引擎（主引擎失败后重试）：开关 / 超时秒 / 无头
CAPTCHA_DRISSIONPAGE_FALLBACK_ENABLED=false
CAPTCHA_DRISSIONPAGE_TIMEOUT=25
CAPTCHA_DRISSIONPAGE_HEADLESS=true

# 分销卡券上游服务基址（「分销卡券」页面提货 + 个人设置一键创建对接卡密秘钥共用此基址）
CARD_DOCK_BASE_URL=http://backend.zhinianboke.com
# 个人设置「对接卡密秘钥」一键创建密钥的鉴权 key（基址复用 CARD_DOCK_BASE_URL）
# 请填入你在上游卡券系统获得的鉴权 key（不要使用公开仓库中的示例值）
EXTERNAL_API_KEY=
# 外部系统调用 POST /api/v1/messages/send 的 API 密钥（内部接口令牌，与闲鱼官方接口无关）
# 留空 = 禁用该接口。配置后请使用足够长的随机串，例如：openssl rand -hex 32
API_SECRET_KEY=

# 前端公网访问地址（用于生成前端页面分享链接，留空则使用默认）
FRONTEND_PUBLIC_URL=
# 启动时是否自动启动 Goofish 定时采集任务
AUTO_START_CRAWL_JOBS=true
# 远程官方服务基址（仪表盘广告、系统公告 = 本地内容 + 远程官方内容）
REMOTE_OFFICIAL_BASE_URL=https://xy.zhinianboke.com
# 是否启用远程官方广告合并展示（官方服务器自身部署建议设为 false）
ENABLE_REMOTE_ADS=false
# 是否启用远程官方公告合并展示（官方服务器自身部署建议设为 false）
ENABLE_REMOTE_ANNOUNCEMENTS=false
# 是否启用远程官方弹窗公告合并展示（官方服务器自身部署建议设为 false）
ENABLE_REMOTE_POPUP_ANNOUNCEMENTS=false
ENVEOF
    )
    chmod 600 "$ENV_FILE" 2>/dev/null || true
    echo -e "${GREEN}✓ 已生成 .env.remote 文件${NC}"
    echo -e "${RED}[重要] 请先编辑 $ENV_FILE 填写远程 MYSQL_HOST / REDIS_HOST 等连接信息，${NC}"
    echo -e "${RED}       填写完成后重新运行 bash deploy_remote.sh${NC}"
    exit 0
fi


# 生成 32 位十六进制随机串：openssl rand -> /dev/urandom -> python secrets，全部不可用返回空
gen_hex_secret() {
    local value=""
    if command -v openssl >/dev/null 2>&1; then
        value=$(openssl rand -hex 16 2>/dev/null || true)
    fi
    if [ -z "$value" ] && [ -r /dev/urandom ]; then
        value=$(od -An -N16 -tx1 /dev/urandom 2>/dev/null | tr -d ' \n' || true)
    fi
    if [ -z "$value" ]; then
        if command -v python3 >/dev/null 2>&1; then
            value=$(python3 -c "import secrets; print(secrets.token_hex(16))" 2>/dev/null || true)
        elif command -v python >/dev/null 2>&1; then
            value=$(python -c "import secrets; print(secrets.token_hex(16))" 2>/dev/null || true)
        fi
    fi
    printf '%s' "$value"
}

# 确保管理员初始密码已生成写入环境文件（仅首次创建管理员时使用）
# 值为纯空白视为未配置（后端 strip 后为空）；存在重复行时去重为一行
ensure_admin_initial_password() {
    local pwd current
    pwd=$(gen_hex_secret)
    if [ -z "$pwd" ]; then
        echo -e "${RED}错误: 无法生成 ADMIN_INITIAL_PASSWORD 随机密码（需 openssl、/dev/urandom 或 python3 之一可用）${NC}"
        exit 1
    fi
    # 旧值（去掉行尾 CR）：非空白则保留用户配置，空白视为未配置覆盖；不存在则追加
    current=$(grep -E '^ADMIN_INITIAL_PASSWORD=' "$ENV_FILE" 2>/dev/null | tail -1 | cut -d'=' -f2- | tr -d '\r' || true)
    if [ -n "$(printf '%s' "$current" | tr -d '[:space:]')" ]; then
        return 0
    fi
    if [ -n "$current" ] || grep -qE '^ADMIN_INITIAL_PASSWORD=' "$ENV_FILE" 2>/dev/null; then
        # 原地替换单行（CRLF 行尾保留风格由 sed -i 处理，替换值不含分隔符敏感字符）
        if grep -qE '^ADMIN_INITIAL_PASSWORD=' "$ENV_FILE" 2>/dev/null; then
            sed -i "s|^ADMIN_INITIAL_PASSWORD=.*|ADMIN_INITIAL_PASSWORD=${pwd}|" "$ENV_FILE"
        else
            printf 'ADMIN_INITIAL_PASSWORD=%s\n' "$pwd" >> "$ENV_FILE"
        fi
    else
        printf 'ADMIN_INITIAL_PASSWORD=%s\n' "$pwd" >> "$ENV_FILE"
    fi
    chmod 600 "$ENV_FILE" 2>/dev/null || true
}

# ========== 敏感字段加密（交互询问，可选） ==========
# Fernet 密钥格式：44 个 base64 urlsafe 字符且以 = 结尾（纯正则校验，不把用户输入拼进代码）
is_valid_fernet_key() {
    printf '%s' "$1" | grep -qE '^[A-Za-z0-9_-]{43}=$'
}
# 管理员初始密码：空白/缺失时自动生成（用户已配置的非空值保留）
ensure_admin_initial_password
EXISTING_ENC_KEY=$(grep -E '^SECRET_ENCRYPTION_KEY=..' "$ENV_FILE" 2>/dev/null | head -1 | cut -d'=' -f2-)
if [ -n "$EXISTING_ENC_KEY" ]; then
    echo -e "${GREEN}[提示] 敏感字段加密已启用（SECRET_ENCRYPTION_KEY 已配置，跳过询问）${NC}"
else
    echo ""
    read -r -p "是否开启敏感字段加密（闲鱼Cookie/登录密码/代理密码/分销秘钥/AI密钥；不开启则明文存储）? [y/N]: " enable_enc
    case "$enable_enc" in
        [yY]|[yY][eE][sS])
            ENC_KEY=""
            PY_BIN=""
            if command -v python3 >/dev/null 2>&1; then PY_BIN=python3
            elif command -v python >/dev/null 2>&1; then PY_BIN=python
            fi
            if [ -n "$PY_BIN" ]; then
                ENC_KEY=$("$PY_BIN" -c "from cryptography.fernet import Fernet; print(Fernet.generate_key().decode())" 2>/dev/null || true)
            fi
            if [ -z "$ENC_KEY" ]; then
                echo -e "${YELLOW}[提示] 部署机没有 python3/cryptography，请手动生成密钥后粘贴：${NC}"
                echo '       python3 -c "from cryptography.fernet import Fernet; print(Fernet.generate_key().decode())"'
                read -r -p "粘贴密钥（直接回车 = 中止部署）: " ENC_KEY
                ENC_KEY=$(printf '%s' "$ENC_KEY" | tr -d '\n' | xargs 2>/dev/null || printf '%s' "$ENC_KEY")
            fi
            # 校验失败直接报错中止，绝不静默退回明文模式
            if [ -z "$ENC_KEY" ]; then
                echo -e "${RED}[错误] 未提供有效的 SECRET_ENCRYPTION_KEY，部署中止（请生成密钥后重试）${NC}"
                exit 1
            fi
            if ! is_valid_fernet_key "$ENC_KEY"; then
                echo -e "${RED}[错误] 粘贴的 SECRET_ENCRYPTION_KEY 格式无效（应为 44 位 urlsafe base64 且以 = 结尾），部署中止${NC}"
                exit 1
            fi
            # 仅在不存在任何 ADMIN_INITIAL_PASSWORD 行时写入；已存在（含空白值由 ensure_admin_initial_password 处理）不覆盖
            if ! grep -qE '^ADMIN_INITIAL_PASSWORD=' "$ENV_FILE"; then
                ensure_admin_initial_password
            fi
            # 覆盖空模板行：只有该行存在且值为空时，用新密钥原地替换（绝不覆盖非空密钥）
            if grep -qE '^SECRET_ENCRYPTION_KEY=[[:space:]]*$' "$ENV_FILE"; then
                sed -i "s|^SECRET_ENCRYPTION_KEY=[[:space:]]*$|SECRET_ENCRYPTION_KEY=${ENC_KEY}|" "$ENV_FILE"
                chmod 600 "$ENV_FILE" 2>/dev/null || true
                echo -e "${GREEN}[提示] 敏感字段加密已启用，密钥已写入 .env.remote；务必备份该文件（密钥丢失将无法解密已加密凭证）${NC}"
            elif grep -qE '^SECRET_ENCRYPTION_KEY=..' "$ENV_FILE"; then
                echo -e "${YELLOW}[提示] .env.remote 已存在 SECRET_ENCRYPTION_KEY 非空配置，保持原值不变${NC}"
            else
                printf 'SECRET_ENCRYPTION_KEY=%s\n' "$ENC_KEY" >> "$ENV_FILE"
                chmod 600 "$ENV_FILE" 2>/dev/null || true
                echo -e "${GREEN}[提示] 敏感字段加密已启用，密钥已写入 .env.remote；务必备份该文件（密钥丢失将无法解密已加密凭证）${NC}"
            fi
            ;;
        *)
            echo -e "${YELLOW}[提示] 跳过加密，敏感字段将明文存储（可随时在 .env.remote 配置 SECRET_ENCRYPTION_KEY 后重启生效）${NC}"
            ;;
    esac
fi

# ========== 生成 docker-compose.remote.yml（远程镜像 + 远程 MySQL/Redis） ==========
echo "[信息] 生成 docker-compose.remote.yml..."
cat > "$COMPOSE_FILE" << 'COMPOSEEOF'
# Docker Compose 配置文件 - 远程 MySQL / Redis 版
# 闲鱼自动回复系统 - 使用外部（远程）MySQL 和 Redis，仅启动应用服务
# 由 deploy_remote.sh 自动生成，请勿手动修改

services:
  # ====== 应用服务（远程镜像 + 远程 MySQL/Redis） ======

  # Backend-Web 服务
  backend-web:
    image: ${IMAGE_REGISTRY:-registry.cn-shanghai.aliyuncs.com/zhinian-software}/xianyu-backend-web:${IMAGE_TAG:-latest}
    container_name: xianyu-backend-web
    restart: unless-stopped
    environment:
      - ENVIRONMENT=production
      - MYSQL_HOST=${MYSQL_HOST}
      - MYSQL_PORT=${MYSQL_PORT:-3306}
      - MYSQL_USER=${MYSQL_USER:-xianyu}
      - MYSQL_PASSWORD=${MYSQL_PASSWORD:?请在.env.remote中设置MYSQL_PASSWORD}
      - MYSQL_DATABASE=${MYSQL_DATABASE:-xianyu_data}
      - SECRET_ENCRYPTION_KEY=${SECRET_ENCRYPTION_KEY:-}
      - ADMIN_INITIAL_PASSWORD=${ADMIN_INITIAL_PASSWORD:-}
      - DB_POOL_SIZE=${BACKEND_DB_POOL_SIZE:-800}
      - DB_MAX_OVERFLOW=${BACKEND_DB_MAX_OVERFLOW:-60}
      - DB_POOL_TIMEOUT=${DB_POOL_TIMEOUT:-30}
      - DB_POOL_RECYCLE=${DB_POOL_RECYCLE:-1800}
      - DB_POOL_PRE_PING=${DB_POOL_PRE_PING:-true}
      - DB_POOL_USE_LIFO=${DB_POOL_USE_LIFO:-true}
      - DB_CONNECT_TIMEOUT=${DB_CONNECT_TIMEOUT:-10}
      - REDIS_HOST=${REDIS_HOST}
      - REDIS_PORT=${REDIS_PORT:-6379}
      - REDIS_PASSWORD=${REDIS_PASSWORD:-}
      - REDIS_DB=${REDIS_DB:-0}
      - REDIS_POOL_SIZE=${REDIS_POOL_SIZE:-800}
      - REDIS_SOCKET_TIMEOUT=${REDIS_SOCKET_TIMEOUT:-5}
      - REDIS_SOCKET_CONNECT_TIMEOUT=${REDIS_SOCKET_CONNECT_TIMEOUT:-3}
      - REDIS_SOCKET_KEEPALIVE=${REDIS_SOCKET_KEEPALIVE:-true}
      - REDIS_SOCKET_KEEPALIVE_IDLE=${REDIS_SOCKET_KEEPALIVE_IDLE:-60}
      - REDIS_SOCKET_KEEPALIVE_INTERVAL=${REDIS_SOCKET_KEEPALIVE_INTERVAL:-10}
      - REDIS_SOCKET_KEEPALIVE_COUNT=${REDIS_SOCKET_KEEPALIVE_COUNT:-3}
      - REDIS_HEALTH_CHECK_INTERVAL=${REDIS_HEALTH_CHECK_INTERVAL:-30}
      - REDIS_PROTOCOL=${REDIS_PROTOCOL:-2}
      - REDIS_STARTUP_MAX_RETRIES=${REDIS_STARTUP_MAX_RETRIES:-5}
      - REDIS_STARTUP_RETRY_BASE_DELAY=${REDIS_STARTUP_RETRY_BASE_DELAY:-1}
      - REDIS_STARTUP_RETRY_CAP_DELAY=${REDIS_STARTUP_RETRY_CAP_DELAY:-10}
      - BACKEND_WEB_PORT=8089
      - HOST=0.0.0.0
      - JWT_ALGORITHM=HS256
      - ACCESS_TOKEN_EXPIRE_MINUTES=${ACCESS_TOKEN_EXPIRE_MINUTES:-1440}
      - REFRESH_TOKEN_EXPIRE_MINUTES=${REFRESH_TOKEN_EXPIRE_MINUTES:-10080}
      - INTERNAL_API_TOKEN=${INTERNAL_API_TOKEN:-}
      - CORS_ORIGINS=${CORS_ORIGINS:-}
      - WEBSOCKET_SERVICE_URL=http://websocket:8090
      - SCHEDULER_SERVICE_URL=http://scheduler:8091
      - FRONTEND_SERVICE_URL=${FRONTEND_SERVICE_URL:-http://frontend:80}
      - STATIC_DIR=/app/static
      - BACKUP_DIR=/app/backups
      - BACKEND_WEB_PUBLIC_URL=${BACKEND_WEB_PUBLIC_URL:-}
      - CARD_DOCK_BASE_URL=${CARD_DOCK_BASE_URL:-http://backend.zhinianboke.com}
      - EXTERNAL_API_KEY=${EXTERNAL_API_KEY:-}
      - API_SECRET_KEY=${API_SECRET_KEY:-}
      - FRONTEND_PUBLIC_URL=${FRONTEND_PUBLIC_URL:-}
      - AUTO_START_CRAWL_JOBS=${AUTO_START_CRAWL_JOBS:-true}
      - REMOTE_OFFICIAL_BASE_URL=${REMOTE_OFFICIAL_BASE_URL:-https://xy.zhinianboke.com}
      - ENABLE_REMOTE_ADS=${ENABLE_REMOTE_ADS:-true}
      - ENABLE_REMOTE_ANNOUNCEMENTS=${ENABLE_REMOTE_ANNOUNCEMENTS:-true}
      - ENABLE_REMOTE_POPUP_ANNOUNCEMENTS=${ENABLE_REMOTE_POPUP_ANNOUNCEMENTS:-true}
      - BROWSER_HEADLESS=true
      - LOG_LEVEL=${LOG_LEVEL:-INFO}
      - SQL_ECHO=${SQL_ECHO:-false}
      - TOKEN_CACHE_TTL_MIN_HOURS=${TOKEN_CACHE_TTL_MIN_HOURS:-5}
      - TOKEN_CACHE_TTL_MAX_HOURS=${TOKEN_CACHE_TTL_MAX_HOURS:-10}
      - TZ=Asia/Shanghai
    volumes:
      - ./xianyu_auto_reply/logs/backend_web:/app/backend-web/logs
      - ./xianyu_auto_reply/static:/app/static
      - ./xianyu_auto_reply/backups:/app/backups
    ports:
      - "${BACKEND_WEB_PORT:-8089}:8089"
    networks:
      - xianyu-network
    healthcheck:
      test: ["CMD", "curl", "-f", "http://localhost:8089/health"]
      interval: 30s
      timeout: 10s
      retries: 3
      start_period: 60s

  # WebSocket 服务
  websocket:
    image: ${IMAGE_REGISTRY:-registry.cn-shanghai.aliyuncs.com/zhinian-software}/xianyu-websocket:${IMAGE_TAG:-latest}
    container_name: xianyu-websocket
    restart: unless-stopped
    environment:
      - ENVIRONMENT=production
      - MYSQL_HOST=${MYSQL_HOST}
      - MYSQL_PORT=${MYSQL_PORT:-3306}
      - MYSQL_USER=${MYSQL_USER:-xianyu}
      - MYSQL_PASSWORD=${MYSQL_PASSWORD:?请在.env.remote中设置MYSQL_PASSWORD}
      - MYSQL_DATABASE=${MYSQL_DATABASE:-xianyu_data}
      - SECRET_ENCRYPTION_KEY=${SECRET_ENCRYPTION_KEY:-}
      - DB_POOL_SIZE=${WEBSOCKET_DB_POOL_SIZE:-800}
      - DB_MAX_OVERFLOW=${WEBSOCKET_DB_MAX_OVERFLOW:-150}
      - DB_POOL_TIMEOUT=${DB_POOL_TIMEOUT:-30}
      - DB_POOL_RECYCLE=${DB_POOL_RECYCLE:-1800}
      - DB_POOL_PRE_PING=${DB_POOL_PRE_PING:-true}
      - DB_POOL_USE_LIFO=${DB_POOL_USE_LIFO:-true}
      - DB_CONNECT_TIMEOUT=${DB_CONNECT_TIMEOUT:-10}
      - REDIS_HOST=${REDIS_HOST}
      - REDIS_PORT=${REDIS_PORT:-6379}
      - REDIS_PASSWORD=${REDIS_PASSWORD:-}
      - REDIS_DB=${REDIS_DB:-0}
      - REDIS_POOL_SIZE=${REDIS_POOL_SIZE:-800}
      - REDIS_SOCKET_TIMEOUT=${REDIS_SOCKET_TIMEOUT:-5}
      - REDIS_SOCKET_CONNECT_TIMEOUT=${REDIS_SOCKET_CONNECT_TIMEOUT:-3}
      - REDIS_SOCKET_KEEPALIVE=${REDIS_SOCKET_KEEPALIVE:-true}
      - REDIS_SOCKET_KEEPALIVE_IDLE=${REDIS_SOCKET_KEEPALIVE_IDLE:-60}
      - REDIS_SOCKET_KEEPALIVE_INTERVAL=${REDIS_SOCKET_KEEPALIVE_INTERVAL:-10}
      - REDIS_SOCKET_KEEPALIVE_COUNT=${REDIS_SOCKET_KEEPALIVE_COUNT:-3}
      - REDIS_HEALTH_CHECK_INTERVAL=${REDIS_HEALTH_CHECK_INTERVAL:-30}
      - REDIS_PROTOCOL=${REDIS_PROTOCOL:-2}
      - REDIS_STARTUP_MAX_RETRIES=${REDIS_STARTUP_MAX_RETRIES:-5}
      - REDIS_STARTUP_RETRY_BASE_DELAY=${REDIS_STARTUP_RETRY_BASE_DELAY:-1}
      - REDIS_STARTUP_RETRY_CAP_DELAY=${REDIS_STARTUP_RETRY_CAP_DELAY:-10}
      - WEBSOCKET_PORT=8090
      - HOST=0.0.0.0
      - MAX_CAPTCHA_CONCURRENT=${MAX_CAPTCHA_CONCURRENT:-3}
      - BROWSER_HEADLESS=true
      - AUTO_START_WEBSOCKET=${AUTO_START_WEBSOCKET:-true}
      - CAPTCHA_DRISSIONPAGE_FALLBACK_ENABLED=${CAPTCHA_DRISSIONPAGE_FALLBACK_ENABLED:-false}
      - CAPTCHA_DRISSIONPAGE_TIMEOUT=${CAPTCHA_DRISSIONPAGE_TIMEOUT:-25}
      - CAPTCHA_DRISSIONPAGE_HEADLESS=${CAPTCHA_DRISSIONPAGE_HEADLESS:-true}
      - BACKEND_WEB_SERVICE_URL=http://backend-web:8089
      - INTERNAL_API_TOKEN=${INTERNAL_API_TOKEN:-}
      - STATIC_DIR=/app/static
      - LOG_LEVEL=${LOG_LEVEL:-INFO}
      - SQL_ECHO=${SQL_ECHO:-false}
      - TOKEN_CACHE_TTL_MIN_HOURS=${TOKEN_CACHE_TTL_MIN_HOURS:-5}
      - TOKEN_CACHE_TTL_MAX_HOURS=${TOKEN_CACHE_TTL_MAX_HOURS:-10}
      - TZ=Asia/Shanghai
    volumes:
      - ./xianyu_auto_reply/logs/websocket:/app/websocket/logs
      - ./xianyu_auto_reply/static:/app/static
      - ./xianyu_auto_reply/browser_data:/app/browser_data
    ports:
      # 仅监听宿主机回环：websocket 只供 backend-web 内网调用，前端 WS 走 nginx 反代
      - "127.0.0.1:${WEBSOCKET_PORT:-8090}:8090"
    networks:
      - xianyu-network
    depends_on:
      backend-web:
        condition: service_healthy
    healthcheck:
      test: ["CMD", "curl", "-f", "http://localhost:8090/health"]
      interval: 30s
      timeout: 10s
      retries: 3
      start_period: 60s

  # Scheduler 服务
  scheduler:
    image: ${IMAGE_REGISTRY:-registry.cn-shanghai.aliyuncs.com/zhinian-software}/xianyu-scheduler:${IMAGE_TAG:-latest}
    container_name: xianyu-scheduler
    restart: unless-stopped
    environment:
      - ENVIRONMENT=production
      - MYSQL_HOST=${MYSQL_HOST}
      - MYSQL_PORT=${MYSQL_PORT:-3306}
      - MYSQL_USER=${MYSQL_USER:-xianyu}
      - MYSQL_PASSWORD=${MYSQL_PASSWORD:?请在.env.remote中设置MYSQL_PASSWORD}
      - MYSQL_DATABASE=${MYSQL_DATABASE:-xianyu_data}
      - SECRET_ENCRYPTION_KEY=${SECRET_ENCRYPTION_KEY:-}
      - DB_POOL_SIZE=${SCHEDULER_DB_POOL_SIZE:-800}
      - DB_MAX_OVERFLOW=${SCHEDULER_DB_MAX_OVERFLOW:-30}
      - DB_POOL_TIMEOUT=${DB_POOL_TIMEOUT:-30}
      - DB_POOL_RECYCLE=${DB_POOL_RECYCLE:-1800}
      - DB_POOL_PRE_PING=${DB_POOL_PRE_PING:-true}
      - DB_POOL_USE_LIFO=${DB_POOL_USE_LIFO:-true}
      - DB_CONNECT_TIMEOUT=${DB_CONNECT_TIMEOUT:-10}
      - REDIS_HOST=${REDIS_HOST}
      - REDIS_PORT=${REDIS_PORT:-6379}
      - REDIS_PASSWORD=${REDIS_PASSWORD:-}
      - REDIS_DB=${REDIS_DB:-0}
      - REDIS_POOL_SIZE=${REDIS_POOL_SIZE:-800}
      - REDIS_SOCKET_TIMEOUT=${REDIS_SOCKET_TIMEOUT:-5}
      - REDIS_SOCKET_CONNECT_TIMEOUT=${REDIS_SOCKET_CONNECT_TIMEOUT:-3}
      - REDIS_SOCKET_KEEPALIVE=${REDIS_SOCKET_KEEPALIVE:-true}
      - REDIS_SOCKET_KEEPALIVE_IDLE=${REDIS_SOCKET_KEEPALIVE_IDLE:-60}
      - REDIS_SOCKET_KEEPALIVE_INTERVAL=${REDIS_SOCKET_KEEPALIVE_INTERVAL:-10}
      - REDIS_SOCKET_KEEPALIVE_COUNT=${REDIS_SOCKET_KEEPALIVE_COUNT:-3}
      - REDIS_HEALTH_CHECK_INTERVAL=${REDIS_HEALTH_CHECK_INTERVAL:-30}
      - REDIS_PROTOCOL=${REDIS_PROTOCOL:-2}
      - REDIS_STARTUP_MAX_RETRIES=${REDIS_STARTUP_MAX_RETRIES:-5}
      - REDIS_STARTUP_RETRY_BASE_DELAY=${REDIS_STARTUP_RETRY_BASE_DELAY:-1}
      - REDIS_STARTUP_RETRY_CAP_DELAY=${REDIS_STARTUP_RETRY_CAP_DELAY:-10}
      - SCHEDULER_PORT=8091
      - HOST=0.0.0.0
      - REDELIVERY_INTERVAL=${REDELIVERY_INTERVAL:-5}
      - RATE_INTERVAL=${RATE_INTERVAL:-20}
      - WEBSOCKET_SERVICE_URL=http://websocket:8090
      - BACKEND_WEB_SERVICE_URL=http://backend-web:8089
      - INTERNAL_API_TOKEN=${INTERNAL_API_TOKEN:-}
      - STATIC_DIR=/app/static
      - BACKUP_DIR=/app/backups
      - LOG_LEVEL=${LOG_LEVEL:-INFO}
      - SQL_ECHO=${SQL_ECHO:-false}
      - TZ=Asia/Shanghai
    volumes:
      - ./xianyu_auto_reply/logs/scheduler:/app/scheduler/logs
      - ./xianyu_auto_reply/static:/app/static
      - ./xianyu_auto_reply/backups:/app/backups
    ports:
      - "${SCHEDULER_PORT:-8091}:8091"
    networks:
      - xianyu-network
    depends_on:
      websocket:
        condition: service_healthy
      backend-web:
        condition: service_healthy
    healthcheck:
      test: ["CMD", "curl", "-f", "http://localhost:8091/health"]
      interval: 30s
      timeout: 10s
      retries: 3
      start_period: 60s

  # 前端服务
  frontend:
    image: ${IMAGE_REGISTRY:-registry.cn-shanghai.aliyuncs.com/zhinian-software}/xianyu-frontend:${IMAGE_TAG:-latest}
    container_name: xianyu-frontend
    restart: unless-stopped
    environment:
      - TZ=Asia/Shanghai
    ports:
      - "${FRONTEND_PORT:-9000}:80"
    networks:
      - xianyu-network
    depends_on:
      backend-web:
        condition: service_healthy

networks:
  xianyu-network:
    driver: bridge
COMPOSEEOF
echo -e "${GREEN}✓ docker-compose.remote.yml 已生成${NC}"
echo ""

# ========== 校验远程连接配置 ==========
mysql_host=$(grep -E "^MYSQL_HOST=" "$ENV_FILE" 2>/dev/null | cut -d '=' -f2- | tr -d '\r' | xargs)
redis_host=$(grep -E "^REDIS_HOST=" "$ENV_FILE" 2>/dev/null | cut -d '=' -f2- | tr -d '\r' | xargs)

if [ -z "$mysql_host" ] || [ "$mysql_host" = "your-remote-mysql-host" ]; then
    echo -e "${RED}错误: 请先在 $ENV_FILE 中填写真实的 MYSQL_HOST（远程数据库地址）${NC}"
    exit 1
fi
if [ -z "$redis_host" ] || [ "$redis_host" = "your-remote-redis-host" ]; then
    echo -e "${RED}错误: 请先在 $ENV_FILE 中填写真实的 REDIS_HOST（远程 Redis 地址）${NC}"
    exit 1
fi

case "$mysql_host" in
    localhost|127.0.0.1)
        echo -e "${YELLOW}[警告] MYSQL_HOST=$mysql_host，容器内的 localhost 指向容器自身，${NC}"
        echo -e "${YELLOW}       若数据库在宿主机上，请改用 host.docker.internal 或宿主机内网 IP${NC}"
        ;;
esac
case "$redis_host" in
    localhost|127.0.0.1)
        echo -e "${YELLOW}[警告] REDIS_HOST=$redis_host，容器内的 localhost 指向容器自身，${NC}"
        echo -e "${YELLOW}       若 Redis 在宿主机上，请改用 host.docker.internal 或宿主机内网 IP${NC}"
        ;;
esac

echo -e "${CYAN}[信息] 远程 MySQL: $mysql_host${NC}"
echo -e "${CYAN}[信息] 远程 Redis: $redis_host${NC}"
echo ""

# ========== 创建挂载目录 ==========
mkdir -p \
    "$WORK_DIR/xianyu_auto_reply/logs/backend_web" \
    "$WORK_DIR/xianyu_auto_reply/logs/websocket" \
    "$WORK_DIR/xianyu_auto_reply/logs/scheduler" \
    "$WORK_DIR/xianyu_auto_reply/static" \
    "$WORK_DIR/xianyu_auto_reply/backups" \
    "$WORK_DIR/xianyu_auto_reply/browser_data"

# ========== 部署 ==========
echo -e "${YELLOW}步骤 1/3: 拉取最新镜像（旧容器保持运行，减少停机时间）...${NC}"
"${DC_CMD[@]}" pull
echo -e "${GREEN}✓ 镜像拉取完成${NC}"

echo ""
echo -e "${YELLOW}步骤 2/3: 停止旧容器（仅本项目）...${NC}"
"${DC_CMD[@]}" down 2>/dev/null || true
echo -e "${GREEN}✓ 旧容器已清理${NC}"

echo ""
echo -e "${YELLOW}步骤 3/3: 启动服务...${NC}"
"${DC_CMD[@]}" up -d
echo -e "${GREEN}✓ 服务已启动${NC}"

echo ""
echo "[信息] 等待服务启动..."
sleep 15
"${DC_CMD[@]}" ps

# 读取端口配置
frontend_port=$(grep -E "^FRONTEND_PORT=" "$ENV_FILE" 2>/dev/null | cut -d '=' -f2 | tr -d '\r' || echo "9000")
backend_web_port=$(grep -E "^BACKEND_WEB_PORT=" "$ENV_FILE" 2>/dev/null | cut -d '=' -f2 | tr -d '\r' || echo "8089")
websocket_port=$(grep -E "^WEBSOCKET_PORT=" "$ENV_FILE" 2>/dev/null | cut -d '=' -f2 | tr -d '\r' || echo "8090")
scheduler_port=$(grep -E "^SCHEDULER_PORT=" "$ENV_FILE" 2>/dev/null | cut -d '=' -f2 | tr -d '\r' || echo "8091")

frontend_port="${frontend_port:-9000}"
backend_web_port="${backend_web_port:-8089}"
websocket_port="${websocket_port:-8090}"
scheduler_port="${scheduler_port:-8091}"

echo ""
echo -e "${GREEN}=========================================="
echo "  部署完成！"
echo "==========================================${NC}"
echo ""
echo "服务访问地址："
echo "  前端:        http://服务器IP:${frontend_port}"
echo "  Backend-Web: http://服务器IP:${backend_web_port}"
echo "  WebSocket:   http://服务器IP:${websocket_port}"
echo "  Scheduler:   http://服务器IP:${scheduler_port}"
echo ""
echo "常用命令："
echo "  查看日志: ${DC_CMD[*]} logs -f"
echo "  停止服务: ${DC_CMD[*]} down"
echo "  重启服务: ${DC_CMD[*]} restart"
echo ""
