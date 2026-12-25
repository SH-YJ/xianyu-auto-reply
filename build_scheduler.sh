#!/bin/bash
# ==========================================
# 闲鱼自动回复系统 - 单独更新 Scheduler
# 兼容入口：等价于 bash build.sh update scheduler
# ==========================================
exec bash "$(cd "$(dirname "$0")" && pwd)/build.sh" update scheduler
