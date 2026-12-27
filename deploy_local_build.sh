#!/bin/bash
# ==========================================
# 闲鱼自动回复系统 - 部署脚本（支持本地构建 / 拉取镜像 / 离线导入 三种模式）
# 使用远程 MySQL / Redis
# 三种模式（由 .env.remote 中的 DEPLOY_MODE 或环境变量 DEPLOY_MODE 决定）：
#   local（默认） - 服务器本地源码构建（源码解压到 ./src）
#   pull          - 不在服务器构建，直接拉取 IMAGE_REGISTRY 下已构建好的自定义镜像（配合云端 CI）
#   import        - 不在服务器构建，从离线镜像包导入（bash deploy_local_build.sh import 镜像包.tar.gz）
# 用法: bash deploy_local_build.sh [update|import|down|restart|logs|status]
#   update [模块...] - 更新指定模块（backend-web|websocket|scheduler|frontend，空格/逗号分隔）
#                      不带参数 = 全量更新；滚动替换，不删镜像、不删数据、不停其他服务
# ==========================================

set -e

RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
CYAN='\033[0;36m'
NC='\033[0m'

WORK_DIR="$(cd "$(dirname "$0")" && pwd)"
COMPOSE_FILE="$WORK_DIR/docker-compose.localbuild.yml"
ENV_FILE="$WORK_DIR/.env.remote"

echo "=========================================="
echo "  闲鱼自动回复系统 - 本地源码构建部署"
echo "=========================================="
echo ""

# ========== 检查环境 ==========
if ! command -v docker &> /dev/null; then
    echo -e "${RED}错误: Docker 未安装，请先安装 Docker${NC}"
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

# ========== 低内存模式检测（物理内存 <= 4GB（MemTotal） 自动开启，LOW_MEM=1 强制开启 / LOW_MEM=0 关闭） ==========
detect_low_mem() {
    local mode="${LOW_MEM:-auto}"
    [ "$mode" = "1" ] && return 0
    [ "$mode" = "0" ] && return 1
    local mem_mb
    mem_mb=$(awk '/MemTotal:/ {printf "%d", $2/1024}' /proc/meminfo 2>/dev/null || echo 8192)
    [ "${mem_mb:-8192}" -le 4096 ]
}
LOW_MEM_ACTIVE=0
if detect_low_mem; then
    LOW_MEM_ACTIVE=1
    export NODE_MAX_OLD_SPACE_SIZE=768
    # 仅检查并给出 swap 建议（不擅自修改系统分区）
    swap_mb=$(awk '/SwapTotal:/ {printf "%d", $2/1024}' /proc/meminfo 2>/dev/null || echo 0)
    if [ "${swap_mb:-0}" -lt 1024 ]; then
        echo -e "${YELLOW}[低内存建议] 当前 swap 仅 ${swap_mb:-0}MB，建议添加 2G swap 防构建/峰值 OOM："
        echo -e "  sudo fallocate -l 2G /swapfile && sudo chmod 600 /swapfile && sudo mkswap /swapfile && sudo swapon /swapfile"
        echo -e "  （并将 /swapfile none swap sw 0 0 追加到 /etc/fstab 持久化）${NC}"
    fi
    export HEALTH_START_PERIOD="${HEALTH_START_PERIOD:-180s}"
fi

echo -e "${CYAN}[信息] Docker: $(docker --version)${NC}"
echo -e "${CYAN}[信息] Compose: $DC${NC}"
echo -e "${CYAN}[信息] 项目目录: $WORK_DIR${NC}"
echo ""

# ========== 先读取命令与部署模式 ==========
CMD="${1:-update}"
[ $# -gt 0 ] && shift

get_env_value() {
    grep -E "^$1=" "$ENV_FILE" 2>/dev/null | tail -1 | cut -d '=' -f2- | tr -d '\r' | sed 's/^[[:space:]]*//;s/[[:space:]]*$//'
}

# 部署模式：环境变量优先于 .env.remote，默认 local（本地源码构建）
DEPLOY_MODE="${DEPLOY_MODE:-$(get_env_value DEPLOY_MODE)}"
DEPLOY_MODE="${DEPLOY_MODE:-local}"

# import 模式或显式导入命令不需要本地源码目录
if [ "$CMD" = "import" ]; then
    DEPLOY_MODE="import"
fi

if [ "$DEPLOY_MODE" = "local" ]; then
    if [ ! -f "$WORK_DIR/src/backend-web/Dockerfile" ] || [ ! -f "$WORK_DIR/src/websocket/Dockerfile" ] \
       || [ ! -f "$WORK_DIR/src/scheduler/Dockerfile" ] || [ ! -f "$WORK_DIR/src/docker/frontend/Dockerfile" ]; then
        echo -e "${RED}错误: 当前为本地构建模式(local)，但未找到 ./src 下的源码/Dockerfile${NC}"
        echo "请解压源码到 $WORK_DIR/src，或在 .env.remote 配置 DEPLOY_MODE=pull 使用拉取镜像模式"
        exit 1
    fi
    echo -e "${CYAN}[信息] 本地源码: $WORK_DIR/src${NC}"
else
    echo -e "${CYAN}[信息] 部署模式: $DEPLOY_MODE（服务器不执行源码构建）${NC}"
fi

# ========== 生成 .env.remote 配置文件 ==========
if [ ! -f "$ENV_FILE" ]; then
    p_backend=20 p_ws=20 p_sched=10 o_backend=20 o_ws=20 o_sched=10 p_redis=200 p_captcha=3
    if [ "$LOW_MEM_ACTIVE" = "1" ]; then
        echo -e "${YELLOW}[提示] 检测到服务器物理内存 <= 4GB，启用低内存默认配置（单浏览器并发/小连接池/串行构建，LOW_MEM=0 可关闭）${NC}"
        p_backend=10; p_ws=10; p_sched=5; o_backend=5; o_ws=5; o_sched=5
        p_redis=100; p_captcha=1
    fi
    echo -e "${YELLOW}[提示] 首次部署，生成默认配置文件 .env.remote${NC}"
    # .env.remote 含数据库/Redis 密码与加密主密钥，写入前收紧 umask
    ( umask 077; cat > "$ENV_FILE" << ENVEOF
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
# 加密数据库中的闲鱼 Cookie / 登录密码 / 代理密码 / 分销秘钥；留空则不加密（明文存储）
# 生成：python3 -c "from cryptography.fernet import Fernet; print(Fernet.generate_key().decode())"
# 注意：更换或丢失密钥会导致已加密凭证无法解密（需逐个重新登录闲鱼账号），务必备份本文件
SECRET_ENCRYPTION_KEY=

# 数据库连接池配置（三个服务峰值合计 2640）
# 远程 MySQL 的 max_connections 必须大于该合计值并预留管理连接，建议不低于 4000
BACKEND_DB_POOL_SIZE=${p_backend}
BACKEND_DB_MAX_OVERFLOW=${o_backend}
WEBSOCKET_DB_POOL_SIZE=${p_ws}
WEBSOCKET_DB_MAX_OVERFLOW=${o_ws}
SCHEDULER_DB_POOL_SIZE=${p_sched}
SCHEDULER_DB_MAX_OVERFLOW=${o_sched}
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
REDIS_POOL_SIZE=${p_redis}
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
# DEPLOY_MODE: local=服务器本地构建 / pull=只拉取预构建镜像（不在服务器编译） / import=离线导入
DEPLOY_MODE=local
# pull 模式下：填你自己的镜像仓库命名空间（例如 registry.cn-hangzhou.aliyuncs.com/你的命名空间 或 ghcr.io/你的用户名）
# 警告：pull 模式请勿留上游官方仓库 zhinian-software，否则拉下来的是上游官方版，不含本地定制功能
IMAGE_REGISTRY=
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
MAX_CAPTCHA_CONCURRENT=${p_captcha}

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
    echo -e "${RED}       填写完成后重新运行 bash deploy_local_build.sh${NC}"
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
    if grep -qE '^ADMIN_INITIAL_PASSWORD=' "$ENV_FILE" 2>/dev/null; then
        sed -i "s|^ADMIN_INITIAL_PASSWORD=.*|ADMIN_INITIAL_PASSWORD=${pwd}|" "$ENV_FILE"
    else
        printf 'ADMIN_INITIAL_PASSWORD=%s\n' "$pwd" >> "$ENV_FILE"
    fi
    chmod 600 "$ENV_FILE" 2>/dev/null || true
}

# 仅在会启动服务的子命令上确保密码存在；status/logs/down 等只读子命令不改写 .env.remote
case "$CMD" in
    update|import)
        ensure_admin_initial_password
        ;;
esac

# ========== 命令分发（CMD 已在上方提前读取） ==========

# ========== 敏感字段加密（仅本地构建 update 时交互询问，可选） ==========
# Fernet 密钥格式：44 个 base64 urlsafe 字符且以 = 结尾（纯正则校验，不把用户输入拼进代码）
is_valid_fernet_key() {
    printf '%s' "$1" | grep -qE '^[A-Za-z0-9_-]{43}=$'
}
if [ "$CMD" = "update" ] && [ "$DEPLOY_MODE" = "local" ]; then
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
fi  # CMD=update 才进入加密询问


# ========== 生成 docker-compose.localbuild.yml（本地源码构建 + 远程 MySQL/Redis） ==========
echo "[信息] 生成 docker-compose.localbuild.yml..."
cat > "$COMPOSE_FILE" << 'COMPOSEEOF'
# Docker Compose 配置文件 - 本地源码构建 + 远程 MySQL / Redis 版
# 闲鱼自动回复系统 - 使用外部（远程）MySQL 和 Redis，仅启动应用服务（镜像由本地 ./src 源码构建）
# 由 deploy_local_build.sh 自动生成，请勿手动修改

services:
  # ====== 应用服务（远程镜像 + 远程 MySQL/Redis） ======

  # Backend-Web 服务
  backend-web:
    image: xianyu-local/xianyu-backend-web:${IMAGE_TAG:-latest}
    build:
      context: ./src
      dockerfile: backend-web/Dockerfile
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
      - DB_POOL_SIZE=${BACKEND_DB_POOL_SIZE:-20}
      - DB_MAX_OVERFLOW=${BACKEND_DB_MAX_OVERFLOW:-20}
      - DB_POOL_TIMEOUT=${DB_POOL_TIMEOUT:-30}
      - DB_POOL_RECYCLE=${DB_POOL_RECYCLE:-1800}
      - DB_POOL_PRE_PING=${DB_POOL_PRE_PING:-true}
      - DB_POOL_USE_LIFO=${DB_POOL_USE_LIFO:-true}
      - DB_CONNECT_TIMEOUT=${DB_CONNECT_TIMEOUT:-10}
      - REDIS_HOST=${REDIS_HOST}
      - REDIS_PORT=${REDIS_PORT:-6379}
      - REDIS_PASSWORD=${REDIS_PASSWORD:-}
      - REDIS_DB=${REDIS_DB:-0}
      - REDIS_POOL_SIZE=${REDIS_POOL_SIZE:-200}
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
      start_period: ${HEALTH_START_PERIOD:-60s}

  # WebSocket 服务
  websocket:
    image: xianyu-local/xianyu-websocket:${IMAGE_TAG:-latest}
    build:
      context: ./src
      dockerfile: websocket/Dockerfile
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
      - DB_POOL_SIZE=${WEBSOCKET_DB_POOL_SIZE:-20}
      - DB_MAX_OVERFLOW=${WEBSOCKET_DB_MAX_OVERFLOW:-20}
      - DB_POOL_TIMEOUT=${DB_POOL_TIMEOUT:-30}
      - DB_POOL_RECYCLE=${DB_POOL_RECYCLE:-1800}
      - DB_POOL_PRE_PING=${DB_POOL_PRE_PING:-true}
      - DB_POOL_USE_LIFO=${DB_POOL_USE_LIFO:-true}
      - DB_CONNECT_TIMEOUT=${DB_CONNECT_TIMEOUT:-10}
      - REDIS_HOST=${REDIS_HOST}
      - REDIS_PORT=${REDIS_PORT:-6379}
      - REDIS_PASSWORD=${REDIS_PASSWORD:-}
      - REDIS_DB=${REDIS_DB:-0}
      - REDIS_POOL_SIZE=${REDIS_POOL_SIZE:-200}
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
      start_period: ${HEALTH_START_PERIOD:-60s}

  # Scheduler 服务
  scheduler:
    image: xianyu-local/xianyu-scheduler:${IMAGE_TAG:-latest}
    build:
      context: ./src
      dockerfile: scheduler/Dockerfile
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
      - DB_POOL_SIZE=${SCHEDULER_DB_POOL_SIZE:-10}
      - DB_MAX_OVERFLOW=${SCHEDULER_DB_MAX_OVERFLOW:-10}
      - DB_POOL_TIMEOUT=${DB_POOL_TIMEOUT:-30}
      - DB_POOL_RECYCLE=${DB_POOL_RECYCLE:-1800}
      - DB_POOL_PRE_PING=${DB_POOL_PRE_PING:-true}
      - DB_POOL_USE_LIFO=${DB_POOL_USE_LIFO:-true}
      - DB_CONNECT_TIMEOUT=${DB_CONNECT_TIMEOUT:-10}
      - REDIS_HOST=${REDIS_HOST}
      - REDIS_PORT=${REDIS_PORT:-6379}
      - REDIS_PASSWORD=${REDIS_PASSWORD:-}
      - REDIS_DB=${REDIS_DB:-0}
      - REDIS_POOL_SIZE=${REDIS_POOL_SIZE:-200}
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
      start_period: ${HEALTH_START_PERIOD:-60s}

  # 前端服务
  frontend:
    image: xianyu-local/xianyu-frontend:${IMAGE_TAG:-latest}
    build:
      context: ./src
      dockerfile: docker/frontend/Dockerfile
      args:
        NODE_MAX_OLD_SPACE_SIZE: ${NODE_MAX_OLD_SPACE_SIZE:-1024}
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

# 非本地构建模式：把 image 换成 IMAGE_REGISTRY 下的预构建镜像，并移除 build 段（确保绝不会在服务器触发构建）
if [ "$DEPLOY_MODE" != "local" ]; then
    REGISTRY_CLEAN="${IMAGE_REGISTRY:-$(get_env_value IMAGE_REGISTRY)}"
    REGISTRY_CLEAN="${REGISTRY_CLEAN%/}"
    if [ "$DEPLOY_MODE" = "import" ] || [ -z "$REGISTRY_CLEAN" ]; then
        REGISTRY_CLEAN="xianyu-local"
    fi

    IMAGE_TAG_CLEAN="${IMAGE_TAG:-$(get_env_value IMAGE_TAG)}"
    IMAGE_TAG_CLEAN="${IMAGE_TAG_CLEAN:-latest}"
    # 离线导入包内镜像固定使用 latest 标签，强制对齐防止找不到镜像
    if [ "$DEPLOY_MODE" = "import" ]; then
        IMAGE_TAG_CLEAN="latest"
    fi

    PY_CMD=""
    command -v python3 >/dev/null 2>&1 && PY_CMD="python3"
    [ -z "$PY_CMD" ] && command -v python >/dev/null 2>&1 && PY_CMD="python"

    if [ -n "$PY_CMD" ]; then
        "$PY_CMD" - "$COMPOSE_FILE" "$REGISTRY_CLEAN" "$IMAGE_TAG_CLEAN" << 'PYEOF'
import sys

compose_path, registry, tag = sys.argv[1], sys.argv[2], sys.argv[3]
with open(compose_path, encoding="utf-8") as f:
    lines = f.read().splitlines()

out = []
i = 0
service_image_prefix = {
    "backend-web": "xianyu-backend-web",
    "websocket": "xianyu-websocket",
    "scheduler": "xianyu-scheduler",
    "frontend": "xianyu-frontend",
}
current_svc = None
while i < len(lines):
    line = lines[i]
    stripped = line.strip()
    if line.startswith("  ") and not line.startswith("   ") and line.endswith(":") and not stripped.startswith("#"):
        name = stripped[:-1]
        current_svc = name if name in service_image_prefix else None

    if current_svc and stripped.startswith("image:"):
        out.append(f"    image: {registry}/{service_image_prefix[current_svc]}:{tag}")
        i += 1
        continue

    if current_svc and stripped == "build:":
        i += 1
        while i < len(lines):
            nxt = lines[i]
            if nxt.strip() == "":
                i += 1
                continue
            indent = len(nxt) - len(nxt.lstrip())
            if indent <= 4:
                break
            i += 1
        continue

    out.append(line)
    i += 1

with open(compose_path, "w", encoding="utf-8") as f:
    f.write("\n".join(out) + "\n")
PYEOF
    else
        # 服务器极精简无 python 时：用 awk 移除 build 块并替换镜像名
        awk -v reg="$REGISTRY_CLEAN" -v tag="$IMAGE_TAG_CLEAN" '
        /^  (backend-web|websocket|scheduler|frontend):$/ { in_app=1 }
        /^  [a-zA-Z-]+:$/ && !/^  (backend-web|websocket|scheduler|frontend):$/ { in_app=0 }
        in_app && /^    image:/ {
            svc=$1; sub(":$", "", svc); svcname=$0
            sub(/.*xianyu-/, "", svcname); sub(/:.*/, "", svcname)
            print "    image: " reg "/xianyu-" svcname ":" tag; next
        }
        in_app && /^    build:/ {
            skip=1; next
        }
        skip {
            if ($0 ~ /^      / || $0 ~ /^$/) next
            skip=0
        }
        { print }
        ' "$COMPOSE_FILE" > "$COMPOSE_FILE.tmp" && mv "$COMPOSE_FILE.tmp" "$COMPOSE_FILE"
    fi
fi

echo -e "${GREEN}✓ docker-compose.localbuild.yml 已生成（模式: $DEPLOY_MODE）${NC}"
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

if [ "$LOW_MEM_ACTIVE" = "1" ]; then
    captcha_cfg=$(grep -E "^MAX_CAPTCHA_CONCURRENT=" "$ENV_FILE" 2>/dev/null | cut -d '=' -f2 | tr -d '\r' | xargs || true)
    if [ -z "$captcha_cfg" ] || [ "$captcha_cfg" -gt 1 ] 2>/dev/null; then
        export MAX_CAPTCHA_CONCURRENT=1
        echo -e "${YELLOW}[低内存] 验证码浏览器并发已限制为 1（避免多个 Chromium 同时运行撑爆 2GB 内存）${NC}"
    fi
fi

echo -e "${CYAN}[信息] 远程 MySQL: $mysql_host${NC}"
echo -e "${CYAN}[信息] 远程 Redis: $redis_host${NC}"
if [ "$LOW_MEM_ACTIVE" = "1" ]; then
    low_pool_check=$(grep -E "^(BACKEND_DB_POOL_SIZE|WEBSOCKET_DB_POOL_SIZE|SCHEDULER_DB_POOL_SIZE)=" "$ENV_FILE" 2>/dev/null | cut -d "=" -f2 | awk '$1 > 50 {c++} END {print c+0}')
    if [ "${low_pool_check:-0}" -gt 0 ]; then
        echo -e "${YELLOW}[低内存] 提示：.env.remote 里仍有较大的连接池上限（>50）。连接按需创建不会立即占满，如遇到连接/内存压力可调小到 10~20。${NC}"
    fi
fi
echo ""

# ========== 创建挂载目录 ==========
mkdir -p \
    "$WORK_DIR/xianyu_auto_reply/logs/backend_web" \
    "$WORK_DIR/xianyu_auto_reply/logs/websocket" \
    "$WORK_DIR/xianyu_auto_reply/logs/scheduler" \
    "$WORK_DIR/xianyu_auto_reply/static" \
    "$WORK_DIR/xianyu_auto_reply/backups" \
    "$WORK_DIR/xianyu_auto_reply/browser_data"


# ========== 模块选择（单/多模块更新） ==========
ALL_MODULES="backend-web websocket scheduler frontend"

# 归一化模块参数：支持逗号/空格分隔、all 关键字；结果写入全局 SELECTED（按依赖顺序排列）
normalize_modules() {
    local raw arg m ordered
    raw="$*"
    raw="${raw//,/ }"
    SELECTED=""
    for arg in $raw; do
        case "$arg" in
            all)
                SELECTED=" $ALL_MODULES"
                return 0
                ;;
            backend-web|websocket|scheduler|frontend)
                case " $SELECTED " in
                    *" $arg "*) ;;  # 已存在则去重
                    *) SELECTED="$SELECTED $arg" ;;
                esac
                ;;
            *)
                echo -e "${RED}错误: 未知模块 \"$arg\"${NC}"
                echo "可用模块: $ALL_MODULES（all 表示全部）"
                exit 1
                ;;
        esac
    done
    if [ -z "$SELECTED" ]; then
        SELECTED=" $ALL_MODULES"   # 不带参数 = 全量更新
    fi
    # 按依赖顺序排列: backend-web → websocket → scheduler → frontend
    ordered=""
    for m in $ALL_MODULES; do
        case " $SELECTED " in
            *" $m "*) ordered="$ordered $m" ;;
        esac
    done
    SELECTED="$ordered"
}

# ========== 更新指定模块（构建 + 滚动替换；不删镜像、不删数据、不停其他服务） ==========
update_modules() {
    # pull 模式安全保护：默认上游官方仓库不含本地定制功能，禁止盲拉
    if [ "$DEPLOY_MODE" = "pull" ]; then
        local reg_check
        reg_check="${IMAGE_REGISTRY:-$(get_env_value IMAGE_REGISTRY)}"
        if echo "$reg_check" | grep -q "zhinian-software"; then
            echo -e "${RED}错误: pull 模式检测到 IMAGE_REGISTRY 仍是上游官方仓库 zhinian-software。${NC}"
            echo -e "${RED}       拉取上游官方镜像会丢失你本地的定制功能。请改成你自己的镜像仓库（云端构建推送的地址）${NC}"
            exit 1
        fi
        if [ -z "$reg_check" ]; then
            echo -e "${RED}错误: pull 模式需要先在 $ENV_FILE 中填写你自己的 IMAGE_REGISTRY（镜像仓库命名空间）${NC}"
            exit 1
        fi
    fi

    if [ "$DEPLOY_MODE" = "pull" ]; then
        echo -e "${YELLOW}步骤 1/3: 从镜像仓库拉取镜像（不在服务器构建）...${NC}"
        echo -e "${CYAN}本次更新模块:$SELECTED${NC}"
        "${DC_CMD[@]}" pull $SELECTED || { echo -e "${RED}错误: 拉取镜像失败${NC}"; exit 1; }
        echo -e "${GREEN}✓ 镜像拉取完成${NC}"
    else
        echo -e "${YELLOW}步骤 1/3: 构建镜像（建议在 tmux 中执行）...${NC}"
        echo -e "${CYAN}本次更新模块:$SELECTED${NC}"
        if [ "$LOW_MEM_ACTIVE" = "1" ]; then
            echo -e "${YELLOW}[低内存] 逐个模块串行构建（Node 堆上限 768MB），避免并发构建打满内存${NC}"
        fi
        for m in $SELECTED; do
            echo -e "${CYAN}  >>> 正在构建模块: $m${NC}"
            "${DC_CMD[@]}" build "$m" || { echo -e "${RED}错误: 构建 $m 失败${NC}"; exit 1; }
        done
        echo -e "${GREEN}✓ 镜像构建完成${NC}"
    fi

    echo ""
    echo -e "${YELLOW}步骤 2/3: 滚动替换对应容器（backend-web 先起并自动建表/字段迁移，其余服务不受影响）...${NC}"
    # pull 模式加 --no-build 兜底，彻底杜绝服务器端触发构建
    if [ "$DEPLOY_MODE" = "pull" ]; then
        "${DC_CMD[@]}" up -d --no-build $SELECTED
    else
        "${DC_CMD[@]}" up -d $SELECTED
    fi
    echo -e "${GREEN}✓ 容器已更新${NC}"

    # backend-web 重建后 IP 可能变化，前端 nginx 启动时已缓存旧地址，
    # 需重启 frontend 刷新解析，否则 /api 502（frontend 自身在更新列表时跳过）
    case " $SELECTED " in
        *" backend-web "*)
            case " $SELECTED " in
                *" frontend "*) ;;
                *)
                    echo -e "${YELLOW}[联动] 重启 frontend 刷新 nginx 上游解析...${NC}"
                    "${DC_CMD[@]}" restart frontend
                    ;;
            esac
            ;;
    esac

    echo ""
    echo -e "${YELLOW}步骤 3/3: 等待服务就绪...${NC}"
    sleep 15
    "${DC_CMD[@]}" ps

    frontend_port=$(get_env_value FRONTEND_PORT); frontend_port="${frontend_port:-9000}"
    backend_web_port=$(get_env_value BACKEND_WEB_PORT); backend_web_port="${backend_web_port:-8089}"
    websocket_port=$(get_env_value WEBSOCKET_PORT); websocket_port="${websocket_port:-8090}"
    scheduler_port=$(get_env_value SCHEDULER_PORT); scheduler_port="${scheduler_port:-8091}"

    echo ""
    echo -e "${GREEN}=========================================="
    echo "  更新完成！（模式: $DEPLOY_MODE）"
    echo "==========================================${NC}"
    echo ""
    echo "服务访问地址："
    echo "  前端:        http://服务器IP:${frontend_port}"
    echo "  Backend-Web: http://服务器IP:${backend_web_port}"
    echo "  WebSocket:   http://服务器IP:${websocket_port}"
    echo "  Scheduler:   http://服务器IP:${scheduler_port}"
    echo ""
    echo "常用命令："
    echo "  更新指定模块: bash $0 update backend-web[,websocket]（逗号或空格分隔多个模块）"
    echo "  全量更新:     bash $0 update"
    echo "  离线导入:     bash $0 import /path/to/xianyu-images.tar.gz"
    echo "  查看日志:     bash $0 logs"
    echo "  停止服务:     bash $0 down"
    echo "  重启服务:     bash $0 restart"
}

# ========== 离线导入镜像包（不在服务器构建） ==========
import_offline_images() {
    local pkg="${1:-}"
    if [ -z "$pkg" ] || [ ! -f "$pkg" ]; then
        echo -e "${RED}错误: 请指定存在的镜像压缩包路径，例如: bash $0 import xianyu-images-20261225.tar.gz${NC}"
        exit 1
    fi

    # 把导入的镜像 tag 与 .env.remote 的 IMAGE_TAG 对齐（离线包内为 latest，改 tag 保证一致）
    echo -e "${YELLOW}步骤 1/3: 导入离线镜像包（不在服务器构建）...${NC}"
    echo -e "${CYAN}正在读取: $pkg${NC}"
    case "$pkg" in
        *.gz|*.tgz) gzip -dc "$pkg" | docker load ;;
        *) docker load -i "$pkg" ;;
    esac || { echo -e "${RED}错误: 镜像导入失败${NC}"; exit 1; }
    echo -e "${GREEN}✓ 镜像导入完成${NC}"

    echo ""
    echo -e "${YELLOW}步骤 2/3: 滚动替换对应容器...${NC}"
    # 导入后按模块更新（跳过 build 与 pull）
    echo -e "${YELLOW}正在启动并替换容器...${NC}"
    "${DC_CMD[@]}" up -d --no-build
    echo -e "${GREEN}✓ 容器已更新${NC}"

    echo ""
    echo -e "${YELLOW}步骤 3/3: 重启 frontend 刷新 nginx 上游解析并等待就绪...${NC}"
    "${DC_CMD[@]}" restart frontend || true
    sleep 15
    "${DC_CMD[@]}" ps
    echo -e "${GREEN}✓ 离线部署完成！${NC}"
}

# ========== 命令分发 ==========
case "$CMD" in
    import)
        DEPLOY_MODE="import"
        export DEPLOY_MODE
        # 重新生成一次 compose 确保是纯 image 无 build 模式
        # （上方生成 compose 时已根据 CMD=import 设置 DEPLOY_MODE=import 处理）
        import_offline_images "${1:-}"
        ;;
    update)
        # 全量或按模块更新：只构建并滚动替换目标服务，不做全量 down
        normalize_modules "$@"
        update_modules
        ;;
    down|stop)
        echo -e "${YELLOW}停止服务...${NC}"
        "${DC_CMD[@]}" down
        echo -e "${GREEN}✓ 服务已停止${NC}"
        ;;
    restart)
        echo -e "${YELLOW}重启服务...${NC}"
        "${DC_CMD[@]}" restart
        sleep 10
        "${DC_CMD[@]}" ps
        ;;
    logs)
        "${DC_CMD[@]}" logs -f --tail=100
        ;;
    status|ps)
        "${DC_CMD[@]}" ps
        ;;
    help|-h|--help)
        echo "用法: bash $0 [update|import|down|restart|logs|status]"
        echo ""
        echo "  update [模块...] - 更新指定模块并滚动替换（默认，安全操作）"
        echo "                     模块: backend-web / websocket / scheduler / frontend / all"
        echo "                     不带参数 = 全量更新"
        echo "  import <tar.gz>  - 导入离线镜像压缩包并启动（服务器不构建、不拉仓库）"
        echo "  down    - 停止所有服务"
        echo "  restart - 重启所有服务"
        echo "  logs    - 查看实时日志"
        echo "  status  - 查看服务状态"
        echo ""
        echo "部署模式（.env.remote 中 DEPLOY_MODE 配置）："
        echo "  local（默认） - 服务器本地构建（需 ./src）"
        echo "  pull          - 只拉取 IMAGE_REGISTRY 的自定义预构建镜像（服务器不构建）"
        ;;
    *)
        echo "用法: bash $0 [update|down|restart|logs|status]"
        echo "  详细说明见: bash $0 help"
        exit 1
        ;;
esac
echo ""
