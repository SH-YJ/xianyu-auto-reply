#!/bin/bash
# ==========================================
# 闲鱼自动回复系统 - 单独更新 WebSocket
# 兼容入口：等价于 bash build.sh update websocket
# 注意：websocket 容器未挂载源码，代码改动后必须走构建（本脚本已包含）
# ==========================================
exec bash "$(cd "$(dirname "$0")" && pwd)/build.sh" update websocket
