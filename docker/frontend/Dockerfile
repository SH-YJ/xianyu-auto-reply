# 前端 Dockerfile
# 闲鱼自动回复系统 - Vue/React前端
# 前端编译后为混淆压缩的JS，天然不含可读源码

# ====== 第一阶段：构建 ======
# 基础镜像走 docker.io 官方名（由 buildx 的 buildkitd 镜像加速配置拉取，见流水线 BUILDKIT 配置）
FROM node:18-alpine AS builder

# 配置国内镜像源
RUN npm config set registry https://registry.npmmirror.com

WORKDIR /app

# 复制依赖文件
COPY frontend/package.json frontend/package-lock.json ./

# 使用锁文件进行确定性安装
RUN npm ci --no-audit --no-fund

# 复制源代码
COPY frontend/ .

# 构建生产版本（前端API已使用相对路径/api/v1，通过nginx反向代理到后端）
# 限制 Node 堆上限，避免小内存服务器构建时 OOM
ARG NODE_MAX_OLD_SPACE_SIZE=1024
RUN NODE_OPTIONS="--max-old-space-size=${NODE_MAX_OLD_SPACE_SIZE}" npm run build

# ====== 阶段：移动端 Web 构建（Expo Web 导出，部署到 /m）======
# Expo SDK 57 要求 Node 20+，不能复用上面的 node:18 构建阶段
FROM node:22-alpine AS mobile-builder

# 显式依赖 builder 阶段：强制 BuildKit 串行构建（先 Web 后移动端），
# 避免两个 Node 构建同时跑把 2GB 内存服务器打爆
COPY --from=builder /app/dist/index.html /tmp/web-dist-built.html

RUN npm config set registry https://registry.npmmirror.com

WORKDIR /app

COPY xianyu-mobile/package.json xianyu-mobile/package-lock.json ./

# 移动端的 typescript 6 与 openapi-typescript 的 peer 声明冲突，使用 legacy-peer-deps 安装
RUN npm ci --legacy-peer-deps --no-audit --no-fund

COPY xianyu-mobile/ .

ENV EXPO_NO_TELEMETRY=1
ENV CI=1

# 产物资源路径带 /m 前缀（app.json: experiments.baseUrl）
ARG NODE_MAX_OLD_SPACE_SIZE=1024
RUN NODE_OPTIONS="--max-old-space-size=${NODE_MAX_OLD_SPACE_SIZE}" npx expo export --platform web --output-dir dist-web

# ====== 第二阶段：运行 ======
# 基础镜像走 docker.io 官方名（由 buildx 的 buildkitd 镜像加速配置拉取，见流水线 BUILDKIT 配置）
FROM nginx:alpine

# 配置国内镜像源
RUN sed -i 's|dl-cdn.alpinelinux.org|mirrors.aliyun.com|g' /etc/apk/repositories

# 复制nginx配置
COPY docker/frontend/nginx.conf /etc/nginx/conf.d/default.conf

# 复制构建产物（已混淆压缩，不含源码）
COPY --from=builder /app/dist /usr/share/nginx/html

# 复制移动端 Web 产物到子路径 /m
COPY --from=mobile-builder /app/dist-web /usr/share/nginx/html/m

# 暴露端口
EXPOSE 80

# 设置时区
ENV TZ=Asia/Shanghai

# 健康检查
HEALTHCHECK --interval=30s --timeout=10s --start-period=5s --retries=3 \
    CMD wget --no-verbose --tries=1 --spider http://localhost:80/ || exit 1

CMD ["nginx", "-g", "daemon off;"]
