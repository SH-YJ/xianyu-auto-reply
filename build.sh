#!/bin/bash
# ==========================================
# 闲鱼自动回复系统 - 本地源码构建并部署脚本
# 从源码构建Docker镜像，无需从远程仓库拉取
# 用法: bash build.sh [start|update|reset|stop|restart|logs|status]
#   update [模块...] - 更新指定模块，模块间用空格或逗号分隔：
#     backend-web / websocket / scheduler / frontend / all
#     不带参数 = 全量更新（等价 update all）
# ==========================================

set -e

RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
CYAN='\033[0;36m'
NC='\033[0m'

WORK_DIR="$(cd "$(dirname "$0")" && pwd)"
COMPOSE_FILE="$WORK_DIR/docker-compose.yml"
ENV_FILE="$WORK_DIR/.env"

# 项目容器名前缀
PROJECT_NAME="xianyu-auto-reply"
# 本项目的容器名列表
CONTAINERS=(
    "xianyu-mysql"
    "xianyu-redis"
    "xianyu-websocket"
    "xianyu-backend-web"
    "xianyu-scheduler"
    "xianyu-frontend"
)

echo "=========================================="
echo "  闲鱼自动回复系统 - 本地源码构建"
echo "=========================================="
echo ""

# ========== 检查环境 ==========
if ! command -v docker &> /dev/null; then
    echo -e "${RED}错误: Docker 未安装${NC}"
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

export COMPOSE_PROJECT_NAME="$PROJECT_NAME"
DC_CMD="$DC -f $COMPOSE_FILE"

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
    echo -e "${YELLOW}[提示] 检测到服务器物理内存 <= 4GB，启用低内存模式（小连接池/单浏览器并发/串行构建，LOW_MEM=0 可关闭）${NC}"
fi

# 如果存在 .env 文件则使用
if [ -f "$ENV_FILE" ]; then
    DC_CMD="$DC -f $COMPOSE_FILE --env-file $ENV_FILE"
fi

echo "[信息] Docker: $(docker --version)"
echo "[信息] Compose: $DC"
echo "[信息] 项目目录: $WORK_DIR"
echo ""

# ========== 随机密钥生成工具 ==========
# 生成 32 位十六进制随机串（MySQL / Redis 密码）
gen_hex_secret() {
    local value=""
    if command -v openssl >/dev/null 2>&1; then
        value=$(openssl rand -hex 16 2>/dev/null || true)
    fi
    if [ -z "$value" ] && [ -r /dev/urandom ]; then
        value=$(od -An -N16 -tx1 /dev/urandom 2>/dev/null | tr -d ' \r\n' || true)
    fi
    if [ -z "$value" ] && command -v python3 >/dev/null 2>&1; then
        value=$(python3 -c "import secrets; print(secrets.token_hex(16))" 2>/dev/null || true)
    fi
    # 不使用基于时间戳的可预测兜底；全部不可用时由 ensure_secret_section 报错中止
    printf '%s' "$value"
}

# 生成 Fernet 兼容密钥（44 位 urlsafe base64，对应 32 字节随机数）
gen_fernet_key() {
    local value=""
    if command -v python3 >/dev/null 2>&1; then
        value=$(python3 -c "import base64,os; print(base64.urlsafe_b64encode(os.urandom(32)).decode())" 2>/dev/null || true)
    fi
    if [ -z "$value" ] && command -v openssl >/dev/null 2>&1; then
        value=$(openssl rand -base64 32 2>/dev/null | tr '+/' '-_' | tr -d '\n' || true)
    fi
    if [ -z "$value" ] && [ -r /dev/urandom ]; then
        value=$(head -c 32 /dev/urandom | base64 | tr '+/' '-_' | tr -d '\r\n' || true)
    fi
    value=$(printf '%s' "$value" | tr -d '\r\n' || true)
    printf '%s' "$value"
}

ensure_secret_section() {
    local name="$1"
    local value="$2"
    if [ -z "$value" ]; then
        echo -e "${RED}错误: 无法生成随机的 ${name}，请安装 openssl 或确保 /dev/urandom 可读${NC}"
        exit 1
    fi
}

# ========== 生成 .env（首次） ==========
generate_env() {
    if [ -f "$ENV_FILE" ]; then
        return
    fi
    local p_backend=40 p_ws=40 p_sched=20 p_overflow=20 p_sched_ov=10 p_redis=800 p_captcha=3 p_maxconn=500 p_redis_aof=yes
    if [ "$LOW_MEM_ACTIVE" = "1" ]; then
        p_backend=10; p_ws=10; p_sched=5; p_overflow=5; p_sched_ov=5
        p_redis=100; p_captcha=1; p_maxconn=200; p_redis_aof=no
    fi
    echo -e "${YELLOW}[提示] 首次构建，生成默认 .env 配置${NC}"
    MYSQL_ROOT_PASSWORD=$(gen_hex_secret || true)
    MYSQL_PASSWORD=$(gen_hex_secret || true)
    REDIS_PASSWORD=$(gen_hex_secret || true)
    SECRET_ENCRYPTION_KEY=$(gen_fernet_key || true)
    ADMIN_INITIAL_PASSWORD=$(gen_hex_secret || true)
    ensure_secret_section "MYSQL_ROOT_PASSWORD" "$MYSQL_ROOT_PASSWORD"
    ensure_secret_section "MYSQL_PASSWORD" "$MYSQL_PASSWORD"
    ensure_secret_section "REDIS_PASSWORD" "$REDIS_PASSWORD"
    ensure_secret_section "SECRET_ENCRYPTION_KEY" "$SECRET_ENCRYPTION_KEY"
    ensure_secret_section "ADMIN_INITIAL_PASSWORD" "$ADMIN_INITIAL_PASSWORD"
    if [ "${#SECRET_ENCRYPTION_KEY}" -ne 44 ]; then
        echo -e "${RED}错误: 生成的 SECRET_ENCRYPTION_KEY 格式无效（应为 44 位 urlsafe base64）${NC}"
        exit 1
    fi
    # .env 含数据库密码与加密主密钥，写入前收紧 umask（secrets 落盘瞬间即为 0600）
    ( umask 077; cat > "$ENV_FILE" << ENVEOF
# ==========================================
# 闲鱼自动回复系统 - 环境变量配置（本地构建）
# ==========================================

# MySQL数据库
# 以下密码为首次部署随机生成，请妥善备份本文件
MYSQL_ROOT_PASSWORD=${MYSQL_ROOT_PASSWORD}
MYSQL_DATABASE=xianyu_data
MYSQL_USER=xianyu
MYSQL_PASSWORD=${MYSQL_PASSWORD}
MYSQL_MAX_CONNECTIONS=${p_maxconn}

# 敏感字段加密主密钥（Fernet，44 位 urlsafe base64；用于加密闲鱼 Cookie / 登录密码 / 代理密码 / 分销秘钥 / AI密钥）
# 重要：务必妥善备份 SECRET_ENCRYPTION_KEY！丢失或更换将无法解密已加密的凭证（需逐个重新登录闲鱼账号）
SECRET_ENCRYPTION_KEY=${SECRET_ENCRYPTION_KEY}

# 默认管理员初始密码（仅在数据库首次创建 admin 用户时生效；请登录后立即修改）
ADMIN_INITIAL_PASSWORD=${ADMIN_INITIAL_PASSWORD}

# 数据库连接池（按各服务实际并发设默认值，峰值合计约 150，远低于 MySQL 最大连接数；
# 消息高峰需要更多连接时用环境变量按服务上调）
BACKEND_DB_POOL_SIZE=${p_backend}
BACKEND_DB_MAX_OVERFLOW=${p_overflow}
WEBSOCKET_DB_POOL_SIZE=${p_ws}
WEBSOCKET_DB_MAX_OVERFLOW=${p_overflow}
SCHEDULER_DB_POOL_SIZE=${p_sched}
SCHEDULER_DB_MAX_OVERFLOW=${p_sched_ov}
DB_POOL_TIMEOUT=30
DB_POOL_RECYCLE=1800
DB_POOL_PRE_PING=true
DB_POOL_USE_LIFO=true
DB_CONNECT_TIMEOUT=10

# Redis
REDIS_PASSWORD=${REDIS_PASSWORD}
REDIS_DB=0
# 低内存模式建议设 no（避免 AOF 重写 fork 导致内存翻倍）；默认由 LOW_MEM 控制
REDIS_APPENDONLY=${p_redis_aof}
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

# CORS 允许来源（逗号分隔；生产经 Nginx 同源代理无需跨域，不要在生产环境配置为 *）
CORS_ORIGINS=http://localhost:5173,http://127.0.0.1:5173

# 端口
FRONTEND_PORT=9000
BACKEND_WEB_PORT=8089
WEBSOCKET_PORT=8090
SCHEDULER_PORT=8091

# 日志级别
LOG_LEVEL=INFO

# Token过期时间（分钟）
ACCESS_TOKEN_EXPIRE_MINUTES=1440
REFRESH_TOKEN_EXPIRE_MINUTES=10080

# 定时任务间隔（秒）
REDELIVERY_INTERVAL=5
RATE_INTERVAL=20

# 验证码并发数
MAX_CAPTCHA_CONCURRENT=${p_captcha}
ENVEOF
    )
    chmod 600 "$ENV_FILE" 2>/dev/null || true
    echo -e "${GREEN}✓ 已生成 .env 文件，如需修改请编辑后重新运行${NC}"
    echo ""
    # 重新设置 DC_CMD 以包含 env-file
    DC_CMD="$DC -f $COMPOSE_FILE --env-file $ENV_FILE"
}

# ========== 停止并清理旧容器和镜像（仅 reset 全量重置时使用） ==========
clean_old() {
    echo -e "${YELLOW}[步骤 1/3] 停止并删除本项目旧容器...${NC}"
    $DC_CMD down 2>/dev/null || true

    # 删除可能残留的容器
    for c in "${CONTAINERS[@]}"; do
        if docker ps -a --format '{{.Names}}' | grep -q "^${c}$"; then
            echo "  删除残留容器: $c"
            docker rm -f "$c" 2>/dev/null || true
        fi
    done
    echo -e "${GREEN}✓ 旧容器已清理${NC}"
    echo ""

    echo -e "${YELLOW}[步骤 2/3] 删除本项目旧镜像...${NC}"
    # 只删除本compose文件构建的镜像，不影响其他项目
    $DC_CMD down --rmi local 2>/dev/null || true
    echo -e "${GREEN}✓ 旧镜像已清理${NC}"
    echo ""
}

# ========== 从源码构建镜像 ==========
build_images() {
    echo -e "${YELLOW}[步骤 3/3] 从源码构建镜像（可能需要较长时间）...${NC}"
    echo ""

    echo -e "${CYAN}>>> 构建 Backend-Web 镜像...${NC}"
    $DC_CMD build backend-web
    echo -e "${GREEN}✓ Backend-Web 镜像构建完成${NC}"
    echo ""

    echo -e "${CYAN}>>> 构建 WebSocket 镜像（含Playwright）...${NC}"
    $DC_CMD build websocket
    echo -e "${GREEN}✓ WebSocket 镜像构建完成${NC}"
    echo ""

    echo -e "${CYAN}>>> 构建 Scheduler 镜像（含Playwright）...${NC}"
    $DC_CMD build scheduler
    echo -e "${GREEN}✓ Scheduler 镜像构建完成${NC}"
    echo ""

    echo -e "${CYAN}>>> 构建 Frontend 镜像（Node编译+Nginx）...${NC}"
    $DC_CMD build frontend
    echo -e "${GREEN}✓ Frontend 镜像构建完成${NC}"
    echo ""

    echo -e "${GREEN}✓ 全部镜像构建完成！${NC}"
}

# ========== 启动服务 ==========
start_services() {
    echo -e "${YELLOW}启动所有服务...${NC}"
    $DC_CMD up -d
    echo ""
    echo "[信息] 等待服务启动..."
    sleep 15
    $DC_CMD ps
    echo ""
    echo -e "${GREEN}=========================================="
    echo "  部署完成！"
    echo "==========================================${NC}"
    echo ""
    echo "服务访问地址："
    echo "  前端:         http://localhost:9000"
    echo "  Backend-Web:  http://localhost:8089"
    echo "  WebSocket:    http://localhost:8090"
    echo "  Scheduler:    http://localhost:8091"
    echo ""
    echo "默认账号: admin（初始密码见首次启动日志，或通过 ADMIN_INITIAL_PASSWORD 指定）"
    echo ""
    echo "常用命令："
    echo "  查看日志: bash $0 logs"
    echo "  停止服务: bash $0 stop"
    echo "  重启服务: bash $0 restart"
    echo "  重新构建: bash $0 rebuild"
    echo "  全量重置: bash $0 reset（慎用，会中断服务并删除镜像）"
    echo "  服务状态: bash $0 status"
    echo ""
}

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

# ========== 更新指定模块（构建 + 滚动替换；不停库、不删镜像、不删数据） ==========
update_modules() {
    echo -e "${YELLOW}本次更新模块:$SELECTED${NC}"
    echo ""
    if [ "$LOW_MEM_ACTIVE" = "1" ]; then
        echo -e "${CYAN}>>> 低内存模式：逐个模块串行构建（避免多镜像并发构建 OOM）...${NC}"
        for m in $SELECTED; do
            echo -e "${CYAN}    构建模块: $m${NC}"
            $DC_CMD build "$m" || { echo -e "${RED}错误: 构建 $m 失败${NC}"; exit 1; }
        done
    else
        echo -e "${CYAN}>>> 构建镜像（利用缓存，仅重建变更层）...${NC}"
        $DC_CMD build $SELECTED
    fi
    echo -e "${GREEN}✓ 镜像构建完成${NC}"
    echo ""
    echo -e "${CYAN}>>> 滚动替换对应容器（其余服务不受影响）...${NC}"
    $DC_CMD up -d $SELECTED
    echo -e "${GREEN}✓ 容器已更新${NC}"
    echo ""

    # backend-web 重建后 IP 可能变化，前端 nginx 启动时已缓存旧地址，
    # 需重启 frontend 刷新解析，否则 /api 502（frontend 自身在更新列表时跳过）
    case " $SELECTED " in
        *" backend-web "*)
            case " $SELECTED " in
                *" frontend "*) ;;
                *)
                    echo -e "${YELLOW}[联动] 重启 frontend 刷新 nginx 上游解析...${NC}"
                    $DC_CMD restart frontend
                    ;;
            esac
            ;;
    esac

    echo ""
    echo "[信息] 等待服务就绪..."
    sleep 10
    $DC_CMD ps
    echo ""
    echo -e "${GREEN}✓ 更新完成！旧镜像已保留，可随时回滚${NC}"
    echo ""
    echo "查看单模块日志示例: $DC_CMD logs -f --tail=100$SELECTED"
    echo ""
}

print_usage() {
    echo "用法: bash $0 [start|update|reset|stop|restart|logs|status]"
    echo ""
    echo "  start    - 启动服务（镜像不存在时自动构建）（默认，安全操作）"
    echo "  update   - 更新指定模块并滚动替换（不停库、不删镜像、不删数据）"
    echo "             模块: backend-web / websocket / scheduler / frontend / all"
    echo "             示例: bash $0 update backend-web"
    echo "                   bash $0 update websocket,scheduler"
    echo "                   bash $0 update        （不带参数 = 全量更新）"
    echo "  rebuild  - 等同于 update 全量更新（保留旧名称兼容）"
    echo "  reset    - 全量重置：停止并删除本项目容器和镜像后重建（慎用）"
    echo "  stop     - 停止所有服务"
    echo "  restart  - 重启所有服务"
    echo "  logs     - 查看实时日志"
    echo "  status   - 查看服务状态"
}

# ========== 命令分发 ==========
# 默认 start：裸跑脚本绝不删除容器/镜像/数据（防误操作）
CMD="${1:-start}"
[ $# -gt 0 ] && shift

case "$CMD" in
    update|rebuild)
        # 更新：仅构建并滚动替换指定模块；rebuild 视为全量更新（保留兼容，不再删除镜像）
        generate_env
        if [ "$CMD" = "rebuild" ]; then
            echo -e "${YELLOW}[提示] rebuild 现等同于 update 全量更新（不停库、不删镜像；彻底重置请用 reset）${NC}"
            echo ""
        fi
        normalize_modules "$@"
        update_modules
        ;;
    reset)
        # 全量重置（慎用）：停止并删除本项目容器和镜像后从源码全量重建
        generate_env
        clean_old
        if [ "$LOW_MEM_ACTIVE" = "1" ]; then
            echo -e "${YELLOW}低内存模式：启动阶段将逐个构建镜像...${NC}"
            start_services
        else
            build_images
            start_services
        fi
        ;;
    start)
        generate_env
        echo -e "${YELLOW}启动服务...${NC}"
        if [ "$LOW_MEM_ACTIVE" = "1" ]; then
            for m in backend-web websocket scheduler frontend; do
                echo -e "${CYAN}>>> 低内存模式：逐个构建 $m...${NC}"
                $DC_CMD build "$m" || { echo -e "${RED}错误: 构建 $m 失败${NC}"; exit 1; }
            done
            $DC_CMD up -d --no-build
        else
            $DC_CMD up -d
        fi
        sleep 10
        $DC_CMD ps
        ;;
    stop)
        echo -e "${YELLOW}停止服务...${NC}"
        $DC_CMD down
        echo -e "${GREEN}✓ 服务已停止${NC}"
        ;;
    restart)
        echo -e "${YELLOW}重启服务...${NC}"
        $DC_CMD restart
        sleep 10
        $DC_CMD ps
        ;;
    logs)
        $DC_CMD logs -f --tail=100
        ;;
    status)
        $DC_CMD ps
        ;;
    help|-h|--help)
        print_usage
        ;;
    *)
        print_usage
        exit 1
        ;;
esac
