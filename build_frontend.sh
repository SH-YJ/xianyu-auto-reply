#!/bin/bash
# ==========================================
# 闲鱼自动回复系统 - 单独更新 Frontend
# 兼容入口：等价于 bash build.sh update frontend
# 注意：frontend 镜像同时包含 Web 前端与移动端（/m），两端共用、一次更新
# ==========================================
exec bash "$(cd "$(dirname "$0")" && pwd)/build.sh" update frontend
