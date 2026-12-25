#!/bin/bash
# ==========================================
# 闲鱼自动回复系统 - 离线镜像打包脚本（在任意有 Docker 的机器上运行，不在目标小内存服务器构建）
#
# 用法（在项目源码根目录执行）：
#   bash scripts/pack_offline_images.sh                 # 打包全部 4 个镜像（linux/amd64）
#   bash scripts/pack_offline_images.sh backend-web frontend   # 只打包指定模块
#
# 输出：
#   dist-images/xianyu-images-<日期>.tar.gz
#   把该压缩包上传到服务器后，在服务器执行（服务器完全不构建）：
#     bash deploy_local_build.sh import dist-images/xianyu-images-xxxx.tar.gz
# ==========================================

set -e

RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
CYAN='\033[0;36m'
NC='\033[0m'

WORK_DIR="$(cd "$(dirname "$0")/.." && pwd)"
OUT_DIR="${OUT_DIR:-$WORK_DIR/dist-images}"
PLATFORM="${PLATFORM:-linux/amd64}"

if ! command -v docker >/dev/null 2>&1; then
    echo -e "${RED}错误: 当前机器未安装 Docker，无法打包镜像${NC}"
    exit 1
fi

for sub in backend-web websocket scheduler docker/frontend; do
    if [ ! -f "$WORK_DIR/$sub/Dockerfile" ]; then
        echo -e "${RED}错误: 未在 $WORK_DIR 找到完整源码（缺少 $sub/Dockerfile）。请把整个项目源码目录完整拷贝到打包机后再执行${NC}"
        exit 1
    fi
done

MODULES="${*:-backend-web websocket scheduler frontend}"
MODULES=$(echo "$MODULES" | tr ',' ' ')

mkdir -p "$OUT_DIR"
IMAGES=""
ORDERED="backend-web websocket scheduler frontend"

echo -e "${CYAN}=========================================="
echo "  离线镜像打包（构建平台: $PLATFORM）"
echo -e "==========================================${NC}"

# 低内存打包机保护：<=4GB 时串行构建（本来就按顺序循环构建），限制 Node 堆
export NODE_MAX_OLD_SPACE_SIZE="${NODE_MAX_OLD_SPACE_SIZE:-768}"

for m in $ORDERED; do
    case " $MODULES " in
        *" $m "*) ;;
        *) continue ;;
    esac

    case "$m" in
        backend-web)  DOCKERFILE="backend-web/Dockerfile" ;;
        websocket)    DOCKERFILE="websocket/Dockerfile" ;;
        scheduler)    DOCKERFILE="scheduler/Dockerfile" ;;
        frontend)     DOCKERFILE="docker/frontend/Dockerfile" ;;
    esac

    IMAGE_NAME="xianyu-local/xianyu-$m:latest"
    echo -e "${YELLOW}>>> 构建 $m ($IMAGE_NAME) ...${NC}"
    docker build \
        --platform "$PLATFORM" \
        -f "$WORK_DIR/$DOCKERFILE" \
        -t "$IMAGE_NAME" \
        --build-arg NODE_MAX_OLD_SPACE_SIZE="$NODE_MAX_OLD_SPACE_SIZE" \
        "$WORK_DIR"
    IMAGES="$IMAGES $IMAGE_NAME"
done

STAMP="$(date +%Y%m%d-%H%M)"
OUT_FILE="$OUT_DIR/xianyu-images-$STAMP.tar.gz"

echo ""
echo -e "${YELLOW}>>> 正在导出并压缩镜像到 $OUT_FILE（首次压缩约几分钟）...${NC}"
# shellcheck disable=SC2086
docker save $IMAGES | gzip > "$OUT_FILE"

echo ""
echo -e "${GREEN}✓ 打包完成！文件位置：${NC}"
ls -lh "$OUT_FILE"
echo ""
echo "上传到服务器后执行（以下两条任选其一）："
echo "  1) 若已同步 deploy_local_build.sh 到服务器："
echo "     bash deploy_local_build.sh import $(basename "$OUT_FILE")"
echo "  2) 手动导入并切换为离线模式："
echo "     gzip -dc $(basename "$OUT_FILE") | docker load"
