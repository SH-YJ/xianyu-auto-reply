# Backend-Web 服务 Dockerfile
# 单阶段构建，直接使用Python源码
#
# 体积优化说明：
#   1. 系统基础包层与 scheduler / websocket 保持完全一致，三个镜像可以复用同一层；
#   2. gcc / libc6-dev 只在 pip 安装期间存在，同层安装并卸载，不会残留在镜像里；
#   3. playwright 先用 --with-deps 装一轮系统依赖，patchright 复用这些依赖，
#      不再触发第二次 apt 安装；
#   4. 每层结束都清理 apt lists 与缓存，避免无谓残留。

# 基础镜像走 docker.io 官方名（由 buildx 的 buildkitd 镜像加速配置拉取，见流水线 BUILDKIT 配置）
FROM python:3.11-slim

ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright
ENV PIP_DISABLE_PIP_VERSION_CHECK=1
ENV PYTHONUNBUFFERED=1
# 限制 glibc malloc arena 数量，减少多线程下内存碎片驻留
ENV MALLOC_ARENA_MAX=2
ENV PYTHONPATH=/app
ENV TZ=Asia/Shanghai

# 配置国内镜像源
RUN sed -i 's|deb.debian.org|mirrors.aliyun.com|g' /etc/apt/sources.list.d/debian.sources 2>/dev/null || \
    sed -i 's|deb.debian.org|mirrors.aliyun.com|g' /etc/apt/sources.list 2>/dev/null || true
RUN pip config set global.index-url https://pypi.tuna.tsinghua.edu.cn/simple

WORKDIR /app

# 系统基础包：三个服务保持完全一致的命令，这层才能跨镜像复用
# libatomic1 是 playwright 自带 node 运行所需的库，必须显式安装：
# gcc 卸载时会被 --auto-remove 一并带走，导致 node 报 libatomic.so.1 缺失
RUN apt-get update && apt-get install -y --no-install-recommends \
        curl ca-certificates libatomic1 libstdc++6 \
        fonts-dejavu-core fonts-liberation \
    && update-ca-certificates \
    && rm -rf /var/lib/apt/lists/*

# 层缓存优化：先只复制依赖声明，安装依赖与浏览器——
# 源码改动不会触发 pip install / playwright install 这几个重层的重建
COPY backend-web/pyproject.toml /app/backend-web/pyproject.toml

# 从pyproject.toml提取依赖
RUN python -c "\
import tomllib; \
deps = tomllib.load(open('/app/backend-web/pyproject.toml','rb')).get('project',{}).get('dependencies',[]); \
open('/tmp/requirements.txt','w').write('\n'.join(deps))"

# 安装依赖：编译工具与安装动作放在同一层，装完立即卸载，镜像里不留 gcc 及其依赖
RUN apt-get update && apt-get install -y --no-install-recommends gcc libc6-dev \
    && pip install --no-cache-dir -r /tmp/requirements.txt \
    && apt-get purge -y --auto-remove gcc libc6-dev \
    && rm -rf /var/lib/apt/lists/* /root/.cache

# 浏览器：playwright 安装系统依赖，patchright 复用同一套依赖，避免第二次 apt
# 下载走 npmmirror 国内镜像（cdn.playwright.dev 在部分运营商线路下极慢），放在此处避免使其前层缓存失效
ENV PLAYWRIGHT_DOWNLOAD_HOST=https://cdn.npmmirror.com/binaries/playwright
RUN python -m playwright install --with-deps chromium \
    && python -m patchright install chromium \
    && rm -rf /var/lib/apt/lists/* /root/.cache/ms-playwright/.links

# 复制项目源码（代码改动只需重建从这里开始的层）
# jemalloc 内存分配器（放在末尾层：上方 pip/playwright 缓存层不失效，几秒装完）
# 专治 Python 多线程 + 大量 asyncio 任务下 glibc arena 内存碎片导致的 RSS 只涨不降
RUN apt-get update && apt-get install -y --no-install-recommends libjemalloc2 \
    && ln -sf "$(find /usr/lib -name 'libjemalloc.so.2' | head -1)" /usr/lib/libjemalloc.so.2 \
    && rm -rf /var/lib/apt/lists/*

# 通过 LD_PRELOAD 使用 jemalloc 替代默认 glibc malloc
ENV LD_PRELOAD=/usr/lib/libjemalloc.so.2
# 空闲页立即归还 OS（默认 decay 会保留高峰内存导致 RSS 居高不下）
ENV MALLOC_CONF=dirty_decay_ms:0,muzzy_decay_ms:0

COPY common /app/common
COPY backend-web /app/backend-web
COPY launcher /app/launcher

# 创建日志目录
RUN mkdir -p /app/backend-web/logs /app/static/uploads

# 暴露端口
EXPOSE 8089

# 启动服务
CMD ["python", "backend-web/main.py"]
