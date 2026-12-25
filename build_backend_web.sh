#!/bin/bash
# ==========================================
# 闲鱼自动回复系统 - 单独更新 Backend-Web
# 兼容入口：等价于 bash build.sh update backend-web
# （构建该模块镜像并滚动替换；backend-web 更新后自动重启 frontend 刷新 nginx 上游）
# ==========================================
exec bash "$(cd "$(dirname "$0")" && pwd)/build.sh" update backend-web
