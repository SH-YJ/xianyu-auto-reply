# Docker 部署手册（本地源码构建 → 替换线上容器）

适用场景：服务器已用 Docker 部署过本项目，数据库与 Redis 为**远程独立服务**（不是容器内 mysql/redis），本地修改了代码后，需要把改动部署到服务器并替换现有容器。

> 本文档**不使用** `build.sh`、`deploy_remote.sh`、`update.sh` 的默认流程，原因见「九、禁止事项」。

> **脚本化一键部署**：源码解压到 `/opt/xianyu-auto-reply/src` 后，可直接运行 `bash deploy_local_build.sh` —— 自动校验源码、生成 `docker-compose.localbuild.yml`（本地源码构建 + 远程 MySQL/Redis）、交互询问敏感字段加密、构建四个镜像并按依赖顺序启动，与本文档手工流程等价。`.env.remote` 与 `deploy_remote.sh` 共用。
>
> **日常更新**：改完代码后运行 `bash deploy_local_build.sh update [模块...]`（模块 = backend-web / websocket / scheduler / frontend，空格或逗号分隔，不带参数 = 全量）。滚动替换目标容器，不做全量 `down`、不删旧镜像、不停库；更新 backend-web 时自动重启 frontend 刷新 nginx 上游。

---

## 一、部署拓扑

| 服务 | 容器名 | 端口 | 说明 |
| --- | --- | --- | --- |
| backend-web | xianyu-backend-web | 8089 | 主 API，**启动时执行建表与字段迁移** |
| websocket | xianyu-websocket | 8090 | 账号连接、验证码、浏览器内核 |
| scheduler | xianyu-scheduler | 8091 | 定时任务、订单同步 |
| frontend | xianyu-frontend | 9000 → 80 | Nginx 静态页 + `/api` 反向代理；同时托管移动端 H5（`/m/`） |

> 移动端（`xianyu-mobile`，Expo Web）不是独立服务，产物由 `docker/frontend/Dockerfile` 的 `mobile-builder` 阶段构建后复制到 Nginx 的 `/m` 目录。改移动端代码只需重建 frontend 镜像。

- 编排文件：`docker-compose.remote.yml`（由 `deploy_remote.sh` 自动生成，**不要手改**）
- 环境变量：`.env.remote`
- Compose 项目名：`xianyu-auto-reply`
- 镜像仓库：`registry.cn-shanghai.aliyuncs.com/zhinian-software/xianyu-<服务>:latest`
- 数据挂载（宿主机相对路径）：

```
./xianyu_auto_reply/logs/backend_web
./xianyu_auto_reply/logs/websocket
./xianyu_auto_reply/logs/scheduler
./xianyu_auto_reply/static
./xianyu_auto_reply/backups
./xianyu_auto_reply/browser_data
```

数据库层不在容器内，`MYSQL_HOST` / `REDIS_HOST` 取自 `.env.remote`，**不要填 `localhost` / `127.0.0.1`**（容器内会指向容器自身）；若确实在宿主机，用 `host.docker.internal` 或宿主机内网 IP。

### 公网部署安全要点（必读）

1. **TLS 终止**：公网部署必须在最外层（云负载均衡 / CDN / 独立网关）终止 TLS（HTTPS）。容器内 Nginx 只监听 80 端口，不负责证书；直接把 80 暴露公网会以明文传输登录令牌。
2. **代理头信任前提**：后端识别客户端 IP（限流、审计）信任 `X-Forwarded-For` / `X-Real-IP` 的前提是「直连对端为回环或内网地址」（即请求确实经过你部署的 Nginx/代理转发）。整栈再套一层 CDN 或外部反代时，需在其出口覆盖这两个头，或在 Nginx 配置 `set_real_ip_from` / `real_ip_header`，否则所有用户会被识别为同一个代理 IP。
3. **端口暴露面**：`BACKEND_WEB_PORT`（8089）与 `SCHEDULER_PORT`（8091）默认发布在宿主机所有网卡。仅本机或局域网使用时，建议把 compose 中对应 `ports` 改绑为 `127.0.0.1:8089:8089` / `127.0.0.1:8091:8091`，让 9000 端口的前端反向代理成为唯一入口（WebSocket 服务 8090 已默认只绑回环）。

---

## 二、前置检查（服务器）

### 1. 定位现有部署目录

```bash
docker inspect xianyu-backend-web \
  --format '{{index .Config.Labels "com.docker.compose.project.working_dir"}}'
```

输出即部署目录（下文以 `/opt/xianyu-auto-reply` 为例）。顺便确认编排文件：

```bash
docker inspect xianyu-backend-web \
  --format '{{index .Config.Labels "com.docker.compose.project.config_files"}}'
```

### 2. 确认现状

```bash
cd /opt/xianyu-auto-reply
export COMPOSE_PROJECT_NAME=xianyu-auto-reply

ls -d .env.remote docker-compose.remote.yml
docker ps --format 'table {{.Names}}\t{{.Status}}\t{{.Image}}'
```

正常应只有 `xianyu-frontend / xianyu-backend-web / xianyu-websocket / xianyu-scheduler` 四个容器，**没有** `xianyu-mysql`、`xianyu-redis`。

### 3. 确认资源

```bash
df -h /var/lib/docker    # 构建建议预留 ≥ 15GB
free -h
docker system df
```

### 4. 确认基础镜像可拉取

```bash
docker pull python:3.11-slim
docker pull node:18-alpine
docker pull node:22-alpine   # 移动端 Expo Web 构建阶段使用，必须预拉
docker pull nginx:alpine
```

拉不动就先配镜像加速，或换源后 `docker tag` 回原名，再开始构建。

---

## 三、本地打包源码

在本地项目根目录（Windows PowerShell）执行。必须排除 `.venv`、`node_modules`、`dist`、`dist-web`、`.expo`、`__pycache__`，以及各服务的运行日志目录（`backend-web/logs`、`websocket/logs`、`scheduler/logs`、`promotion/backend/logs`），并排除 `backend-web/.env`（里面通常是本地开发库地址，带进镜像会污染线上）。`xianyu-mobile` 必须一起打包，否则 frontend 镜像构建会失败。

> 注意：不要用 `--exclude="*/logs"` 这种宽泛规则。源码里也有名为 `logs` 的目录（`frontend/src/api/logs/`），被误排除后前端构建会报 `Cannot find module '@/api/logs/...'`。日志目录请逐个按服务路径排除。

```powershell
tar -czf xianyu-src.tar.gz `
  --exclude="*/.venv" --exclude="*/node_modules" --exclude="*/dist" --exclude="*/dist-web" `
  --exclude="*/.expo" --exclude="*__pycache__*" --exclude="*.pyc" `
  --exclude="backend-web/logs" --exclude="websocket/logs" `
  --exclude="scheduler/logs" --exclude="promotion/backend/logs" `
  --exclude="backend-web/.env" `
  backend-web common launcher websocket scheduler frontend xianyu-mobile docker .dockerignore
```

> `xianyu-mobile/package-lock.json` 必须存在（Dockerfile 里用 `npm ci --legacy-peer-deps` 安装依赖）。

上传：

```powershell
scp xianyu-src.tar.gz <user>@<server>:/opt/xianyu-auto-reply/
```

服务器解压到独立子目录 `src/`，与 `.env.remote` 等文件隔离：

```bash
cd /opt/xianyu-auto-reply
rm -rf src && mkdir -p src
tar -xzf xianyu-src.tar.gz -C src
ls src   # 应包含 backend-web common launcher websocket scheduler frontend xianyu-mobile docker .dockerignore
```

> 构建上下文必须是包含 `common`、`frontend`、`xianyu-mobile`、`docker` 的**同一层目录**，各 Dockerfile 里 `COPY common /app/common`、`COPY xianyu-mobile/ .`、`COPY docker/frontend/nginx.conf` 都相对这个根目录。

---

## 四、新增构建覆盖文件

`.env.remote`、`docker-compose.remote.yml` 由脚本维护，不要写入 `build:`。单独建一个覆盖文件：

```bash
cd /opt/xianyu-auto-reply

cat > docker-compose.build.yml <<'EOF'
services:
  backend-web:
    build:
      context: ./src
      dockerfile: backend-web/Dockerfile
  websocket:
    build:
      context: ./src
      dockerfile: websocket/Dockerfile
  scheduler:
    build:
      context: ./src
      dockerfile: scheduler/Dockerfile
  frontend:
    build:
      context: ./src
      dockerfile: docker/frontend/Dockerfile
EOF
```

说明：

- 覆盖文件只增加 `build:`，`image:` 仍沿用 `.env.remote` 的 `IMAGE_REGISTRY` / `IMAGE_TAG`，构建产物会直接打成同名镜像，后续 `up -d` 无需改镜像名。
- `context: ./src` 中的 `.dockerignore` 已随源码带过去，会自动排除 `.env`、`.env.*`、`docker-compose.yml` 等。

---

## 五、备份旧镜像（回滚基线）

**构建前必须做**。镜像一旦被新构建覆盖，就没有回滚点。

```bash
for n in backend-web websocket scheduler frontend; do
  docker tag registry.cn-shanghai.aliyuncs.com/zhinian-software/xianyu-$n:latest xianyu-$n:rollback
done

docker images | grep -E 'xianyu-(backend-web|websocket|scheduler|frontend)'
```

> 若 `.env.remote` 里 `IMAGE_TAG` 不是 `latest`，把命令中的 `:latest` 换成实际值。

---

## 六、构建镜像

### 1. 只构建改动过的服务（推荐）

```bash
cd /opt/xianyu-auto-reply
export COMPOSE_PROJECT_NAME=xianyu-auto-reply

docker compose -f docker-compose.remote.yml -f docker-compose.build.yml --env-file .env.remote build backend-web websocket scheduler frontend
```

改动与服务的对应关系：

| 改动位置 | 需要重建的服务 |
| --- | --- |
| `backend-web/`、`common/` | backend-web |
| `websocket/`、`common/` | websocket |
| `scheduler/`、`common/` | scheduler |
| `frontend/` | frontend |
| `xianyu-mobile/` | frontend（Expo Web 产物打进 `/m`） |

`common/` 改动会同时影响三个 Python 服务，需一并重建。

**只改移动端时的标准流程（本文档对应的场景）：**

```bash
cd /opt/xianyu-auto-reply
export COMPOSE_PROJECT_NAME=xianyu-auto-reply
DC="docker compose -f docker-compose.remote.yml -f docker-compose.build.yml --env-file .env.remote"

# 1. 重新打包并解压源码（见第三章，需包含 xianyu-mobile）
# 2. 只重建前端（内部会先 npm ci 再 expo export，耗时主要在依赖安装）
$DC build frontend

# 3. 替换前端容器（后端无需重启）
$DC up -d --force-recreate frontend
```

> frontend 镜像构建包含两段：Vue 前端（Node 18）+ Expo Web 移动端（Node 22）。移动端构建内存占用约 2GB，若服务器内存紧张，先停掉 websocket/scheduler 或临时加 swap（见第十一章）。

### 2. 磁盘紧张时逐个构建

每构建一个立即清理悬空层，避免中间层叠加：

```bash
for svc in frontend backend-web websocket scheduler; do
  docker compose -f docker-compose.remote.yml -f docker-compose.build.yml \
    --env-file .env.remote build "$svc" || break
  docker image prune -f
done
```

### 3. 长任务建议放后台

Playwright 浏览器安装耗时较长，建议在 `tmux` / `nohup` 中执行：

```bash
tmux new -s build
# 执行构建命令，完成后 Ctrl+B 再按 D 脱离
tmux attach -t build
```

---

---

## 六·补充：敏感字段加密升级（本次更新一次性步骤）

本次升级起，数据库中的闲鱼 Cookie、登录密码、代理密码、分销秘钥、AI 的 API Key、AI 铺货的文案/图片接口密钥改为加密存储（`enc:v1:` 前缀密文），需要配置主密钥。**留空则不加密，系统照常运行**，可稍后补配。

> **新部署 / 重新运行 `deploy_remote.sh` 时会交互询问是否开启加密**：回答 `y` 会自动生成密钥并写入 `.env.remote`（部署机无 python3 时会提示手动生成后粘贴）。已有部署且**不重跑脚本**的，按下面第 1、2 步手工配置。

### 1. 生成密钥并写入 .env.remote

```bash
cd /opt/xianyu-auto-reply
KEY=$(python3 -c "from cryptography.fernet import Fernet; print(Fernet.generate_key().decode())")
echo "SECRET_ENCRYPTION_KEY=$KEY" >> .env.remote
```

> ⚠️ 备份 `.env.remote`：**更换或丢失密钥会导致已加密凭证无法解密**（Cookie 全部失效，需逐个重新登录闲鱼账号）。

### 2. 给现有 docker-compose.remote.yml 补透传行

三个 Python 服务（backend-web / websocket / scheduler）的 environment 需要透传该变量（在 `- MYSQL_DATABASE=...` 行后各补一行）：

```bash
cp docker-compose.remote.yml docker-compose.remote.yml.bak
sed -i '/- MYSQL_DATABASE=${MYSQL_DATABASE:-xianyu_data}/a\      - SECRET_ENCRYPTION_KEY=${SECRET_ENCRYPTION_KEY:-}' docker-compose.remote.yml
grep -c SECRET_ENCRYPTION_KEY docker-compose.remote.yml   # 应输出 3
```

> remote 编排文件规则上不手改；此处按生成器模板同步补一行，之后若重新运行 deploy_remote.sh 生成会自动带上，与手工补的内容一致。

### 3. 迁移与生效

配置密钥后，**backend-web 先启动**（见第七章顺序）：启动时自动把存量明文一次性加密（幂等，可重复执行）；日志中应出现：

```
✓ xy_users.secret_key 列宽已扩至 VARCHAR(400)
✓ 敏感字段存量加密完成: {'cookie': N, 'login_password': N, 'proxy_pass': N, 'secret_key': N, 'ai_api_key': N}
```

数据库核对（可选）：`SELECT LEFT(cookie, 7) FROM xy_accounts LIMIT 3;` 应全部为 `enc:v1:` 前缀。

### 4. 行为变化提示

- 账号列表/详情接口不再回传完整 Cookie 与登录密码，改为掩码 `••••••••（已配置，回显已脱敏）`
- 编辑账号弹窗凭证为三态语义：**不动（掩码原样保存）= 保留原值；清空后保存 = 删除；输入新值 = 覆盖**
- 未配置密钥时：以上接口同样掩码回显，但存储仍为明文

---

## 七、替换容器

```bash
docker compose -f docker-compose.remote.yml -f docker-compose.build.yml \
  --env-file .env.remote up -d --force-recreate backend-web
```

按依赖顺序操作，**backend-web 必须先起**（它负责建表与字段迁移）：

```bash
# 1. 后端
docker compose -f docker-compose.remote.yml -f docker-compose.build.yml \
  --env-file .env.remote up -d --force-recreate backend-web

until curl -sf http://127.0.0.1:8089/health >/dev/null; do echo waiting...; sleep 3; done

# 2. websocket / scheduler
docker compose -f docker-compose.remote.yml -f docker-compose.build.yml \
  --env-file .env.remote up -d --force-recreate websocket scheduler

# 3. 前端
docker compose -f docker-compose.remote.yml -f docker-compose.build.yml \
  --env-file .env.remote up -d --force-recreate frontend
```

全部四个服务都要换时，可一次执行：

```bash
docker compose -f docker-compose.remote.yml -f docker-compose.build.yml \
  --env-file .env.remote up -d --force-recreate
```

`depends_on: service_healthy` 会自动等待后端健康检查通过后再启动其余服务。

---

## 八、部署后验证

### 0. 敏感字段加密生效检查（本次升级）

```bash
docker logs xianyu-backend-web 2>&1 | grep -E "敏感字段|secret_key"
# 在任意能连上远程 MySQL 的终端执行（库名按 .env.remote 的 MYSQL_DATABASE 调整）
mysql -h <远程库地址> -u<user> -p -e "SELECT LEFT(cookie,7) FROM xianyu_data.xy_accounts LIMIT 3;"
```

### 1. 容器状态

```bash
docker compose -f docker-compose.remote.yml -f docker-compose.build.yml \
  --env-file .env.remote ps
```

四个容器均应为 `Up ... (healthy)`。

### 2. 数据库迁移

```bash
docker logs xianyu-backend-web 2>&1 | grep -E "检查字段迁移|添加字段|迁移失败" | tail -20
```

应看到新增字段（如 `cost_price`、`orders_full_synced_at`）的迁移记录，且无 `迁移失败`。

### 3. 健康接口

```bash
curl -f http://127.0.0.1:8089/health
curl -f http://127.0.0.1:8090/health
curl -f http://127.0.0.1:8091/health
curl -f http://127.0.0.1:9000/frontend-health
```

### 4. 镜像时间戳

确认线上跑的是新镜像：

```bash
docker inspect xianyu-backend-web --format '{{.Config.Image}} {{.State.StartedAt}}'
docker image ls | grep xianyu-
```

### 5. 页面验证

浏览器访问 `http://<服务器IP>:9000`，按 **Ctrl+F5** 强制刷新（前端资源带长缓存），重点检查：

- 仪表盘「今日利润」数值与账户筛选联动，近 30 天订单金额趋势同步切换
- 商品管理「成本价」列可显示、可行内编辑
- 订单管理「成本价」列可编辑，操作列在横向滚动时不再遮挡相邻列

### 6. 移动端 H5 验证（`/m/`）

```bash
# 200 且返回 HTML 说明 /m 产物已打进镜像
curl -sI http://127.0.0.1:9000/m/ | head -5
# 确认打包时间与本次构建一致（文件名带 hash）
docker exec xianyu-frontend sh -c 'ls -l /usr/share/nginx/html/m/index.html /usr/share/nginx/html/m/_expo/static/js/web/'
```

浏览器打开 `http://<服务器IP>:9000/m/`，手机端建议再验证：

- 能正常登录、消息页记住上次选择的账号并自动连接
- 底部 Tab：消息 / 团购券码 / 素材库 / 我的，中间凸起「发布商品」按钮
- 素材库可新建/编辑（类目按文案推荐）、左滑删除
- 若页面白屏：强制刷新；仍白屏则确认前端镜像是否为本次构建（`/m` 目录是否更新）

### 7. 前端 502 处理

后端重建后如果 `/api` 返回 502，重启前端即可（Nginx 启动时才解析上游域名）：

```bash
docker compose -f docker-compose.remote.yml --env-file .env.remote restart frontend
```

---

## 九、禁止事项

| 禁止操作 | 后果 |
| --- | --- |
| `bash build.sh reset` | 内部执行 `down --rmi local`，删除全部旧镜像，失去回滚能力 |
| 本地构建后再跑 `deploy_remote.sh` / `update.sh` | 第一步 `pull` 会用仓库镜像覆盖本地构建的 `:latest` |
| 修改 `docker-compose.remote.yml` 加 `build:` | 下次运行脚本会被覆盖，改动丢失 |
| 用 `docker-compose.yml` 启动 | 会额外拉起 `xianyu-mysql` / `xianyu-redis` 容器，与远程库方案冲突 |
| 忘记设置 `COMPOSE_PROJECT_NAME=xianyu-auto-reply` | 新建网络，容器与原有服务不在同一网络 |
| `docker system prune -a` | 删除未被容器引用的镜像，包括 rollback 标签 |

两套编排只能二选一：

- `docker-compose.yml`：本地源码构建 + 容器内 mysql/redis（命名卷存数据）
- `docker-compose.remote.yml`：远程 MySQL/Redis + 仓库镜像（宿主机目录存数据）

---

## 十、回滚

```bash
cd /opt/xianyu-auto-reply
export COMPOSE_PROJECT_NAME=xianyu-auto-reply

for n in backend-web websocket scheduler frontend; do
  docker tag xianyu-$n:rollback \
    registry.cn-shanghai.aliyuncs.com/zhinian-software/xianyu-$n:latest
done

docker compose -f docker-compose.remote.yml --env-file .env.remote \
  up -d --force-recreate backend-web

until curl -sf http://127.0.0.1:8089/health >/dev/null; do sleep 3; done

docker compose -f docker-compose.remote.yml --env-file .env.remote \
  up -d --force-recreate websocket scheduler frontend
docker compose -f docker-compose.remote.yml --env-file .env.remote restart frontend
```

说明：

- 新增字段均为可空或带默认值，旧版本代码读取不受影响，**回滚不需要删列**。
- 若已执行过 `docker image prune` 或删除了 `rollback` 标签，回滚只能靠仓库镜像：`docker compose -f docker-compose.remote.yml --env-file .env.remote pull` 后再 `up -d`。

---

## 十一、磁盘清理

### 安全清理（不影响运行与回滚）

```bash
docker builder prune -f      # 构建缓存，通常是最大占用
docker image prune -f        # 悬空中间层
docker system df             # 复核
```

### 定向清理旧镜像

```bash
# 当前容器实际引用的镜像
docker ps --format '{{.Image}}' | sort -u

# 全部镜像及大小
docker image ls --format '{{.Repository}}:{{.Tag}}\t{{.ID}}\t{{.Size}}' | sort -k3 -h -r
```

只删除「列表里存在、但未被任何容器引用」且确认不再需要的旧 tag：

```bash
docker rmi <旧镜像ID或tag>
```

### 内存（RAM）不足时

构建期间临时停掉无关容器：

```bash
docker stop xianyu-websocket xianyu-scheduler
# 构建完成后再启动
docker compose -f docker-compose.remote.yml --env-file .env.remote start
```

或临时加 swap：

```bash
fallocate -l 4G /swapfile && chmod 600 /swapfile && mkswap /swapfile && swapon /swapfile
```

---

## 十二、替代方案：本地构建镜像后传输

服务器资源实在不够时，可在本地（需 Docker Desktop）构建 linux/amd64 镜像，导出后上传：

```powershell
# 本地项目根目录
docker build --platform linux/amd64 -t xianyu-backend-web:local -f backend-web/Dockerfile .
docker build --platform linux/amd64 -t xianyu-frontend:local -f docker/frontend/Dockerfile .
docker save xianyu-backend-web:local -o backend-web.tar
docker save xianyu-frontend:local -o frontend.tar

scp backend-web.tar frontend.tar <user>@<server>:/opt/xianyu-auto-reply/
```

服务器：

```bash
docker load -i backend-web.tar
docker load -i frontend.tar
docker tag xianyu-backend-web:local registry.cn-shanghai.aliyuncs.com/zhinian-software/xianyu-backend-web:latest
docker tag xianyu-frontend:local    registry.cn-shanghai.aliyuncs.com/zhinian-software/xianyu-frontend:latest

docker compose -f docker-compose.remote.yml --env-file .env.remote \
  up -d --force-recreate backend-web
```

---

## 十三、脚本命令速查

```bash
cd /opt/xianyu-auto-reply
export COMPOSE_PROJECT_NAME=xianyu-auto-reply
DC="docker compose -f docker-compose.remote.yml -f docker-compose.build.yml --env-file .env.remote"

$DC build backend-web          # 构建
$DC up -d --force-recreate backend-web   # 替换
$DC ps                          # 状态
$DC logs -f backend-web         # 日志
docker logs -f xianyu-scheduler # 单容器日志
docker exec -it xianyu-backend-web bash   # 进容器
```

常用环境变量（`.env.remote`）：`MYSQL_HOST` / `MYSQL_PORT` / `MYSQL_DATABASE` / `MYSQL_USER` / `MYSQL_PASSWORD`、`REDIS_HOST` / `REDIS_PORT` / `REDIS_PASSWORD` / `REDIS_DB`、`FRONTEND_PORT` / `BACKEND_WEB_PORT` / `WEBSOCKET_PORT` / `SCHEDULER_PORT`、`IMAGE_REGISTRY` / `IMAGE_TAG`、`LOG_LEVEL` / `SQL_ECHO`。

连接池相关：三个服务峰值合计 2640（backend 800+60、websocket 800+150、scheduler 800+30），远程 MySQL 的 `max_connections` 建议不低于 4000。

---

## 十四、常见问题

| 现象 | 原因与处理 |
| --- | --- |
| 构建报 `failed to solve` / 拉取基础镜像超时 | 配镜像加速，或先 `docker pull` 再 `docker tag` 回官方名 |
| 容器启动即退出，日志报连不上 MySQL | `.env.remote` 的 `MYSQL_HOST` 写成了 `localhost`；远程库未授权部署机 IP；远程 `max_connections` 不足 |
| 报错 1129 `Host is blocked` | 远程 MySQL 连接错误次数超限，需管理员执行 `FLUSH HOSTS`，并持久设置 `max_connect_errors=100000` |
| `/api` 502 | 后端重建后前端未重启，Nginx 上游地址未重新解析 |
| 页面打开是旧版本 | 浏览器缓存，Ctrl+F5；或确认 `docker inspect` 里镜像启动时间已更新 |
| 数据「不见了」 | 混用了两套编排，数据目录不同（命名卷 vs `./xianyu_auto_reply`） |
| 端口被占用 | 旧的裸机进程或另一套 compose 仍在运行，`ss -lntp | grep -E '8089|8090|8091|9000'` |
| frontend 构建报 `COPY xianyu-mobile/package-lock.json: not found` | 打包源码时漏了 `xianyu-mobile`，或本地缺少 `package-lock.json`；按第三章重新打包 |
| frontend 构建在 `expo export` 阶段 OOM / 被系统 kill | 移动端构建需要约 2GB 内存：停掉 websocket/scheduler 或临时加 swap |
| `/m/` 返回 404 或仍为旧版本 | 前端镜像未重建（改移动端只 rebuild frontend），或浏览器缓存；用 `docker exec xianyu-frontend ls /usr/share/nginx/html/m` 确认产物 |
| 移动端页面请求 404（接口路径不带 `/api`） | 检查是否访问的是 `/m/`（带末尾斜杠）；`/m` 会 301 跳转，Nginx 已配置 SPA 回退 |
