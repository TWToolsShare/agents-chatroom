#!/usr/bin/env bash
# agents-chatroom Hub（总机）一键安装脚本（Docker Compose）
#   - 检查 Docker / Docker Compose
#   - 首次运行生成 .env（600）与随机管理员密码
#   - 构建并后台启动 Hub，等待 /health 通过，打印访问地址与管理员凭据
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
ENV_FILE="$ROOT/.env"

PASSWORD=""
ADMIN_USER=""
PORT=""
BIND=""

usage() {
  cat <<'EOF'
用法：
  scripts/install-hub.sh [--password <管理员密码>] [--user <管理员用户名>] [--port <宿主机端口>] [--bind <绑定地址>]

说明：
  - 用 Docker Compose 在这台机器上安装并启动总机（Hub）。
  - 首次运行会生成 .env（权限 600）；不传 --password 时自动生成随机管理员密码并打印。
  - 默认 --user admin、--port 8787、--bind 0.0.0.0（局域网可访问）；只本机访问用 --bind 127.0.0.1。
  - 已有 .env 时不会覆盖（后续改管理员密码请登录网页「管理」页）。
  - 机器需要 Docker Engine 24+ 和 Docker Compose v2。
EOF
}

need_value() {
  if [ "$#" -lt 2 ] || [ -z "${2:-}" ]; then
    echo "错误：参数 $1 缺少值" >&2
    exit 2
  fi
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --password) need_value "$@"; PASSWORD="$2"; shift 2 ;;
    --password=*) PASSWORD="${1#*=}"; shift ;;
    --user) need_value "$@"; ADMIN_USER="$2"; shift 2 ;;
    --user=*) ADMIN_USER="${1#*=}"; shift ;;
    --port) need_value "$@"; PORT="$2"; shift 2 ;;
    --port=*) PORT="${1#*=}"; shift ;;
    --bind) need_value "$@"; BIND="$2"; shift 2 ;;
    --bind=*) BIND="${1#*=}"; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "错误：未知参数 $1" >&2; usage >&2; exit 2 ;;
  esac
done

if [ -n "$PORT" ]; then
  case "$PORT" in
    ''|*[!0-9]*) echo "错误：--port 必须是数字" >&2; exit 2 ;;
  esac
fi
if [ -n "$BIND" ]; then
  case "$BIND" in
    *[!0-9a-fA-F.:]*) echo "错误：--bind 不是合法地址（如 0.0.0.0 / 127.0.0.1）" >&2; exit 2 ;;
  esac
fi

if ! command -v docker >/dev/null 2>&1; then
  echo "错误：未找到 docker。请先安装 Docker Engine 24+ / Docker Desktop。" >&2
  exit 1
fi
if ! docker info >/dev/null 2>&1; then
  echo "错误：Docker 未运行或当前用户没有权限（Docker Desktop 是否已启动？）。" >&2
  exit 1
fi
if ! docker compose version >/dev/null 2>&1; then
  echo "错误：需要 Docker Compose v2（docker compose version 失败）。" >&2
  exit 1
fi

if [ -f "$ENV_FILE" ]; then
  echo "==> 复用已有 .env（不覆盖；如需改管理员密码，登录网页「管理」页）"
else
  ADMIN_USER="${ADMIN_USER:-admin}"
  if [ -z "$PASSWORD" ]; then
    if command -v openssl >/dev/null 2>&1; then
      PASSWORD="$(openssl rand -hex 10)"
    else
      PASSWORD="$(LC_ALL=C tr -dc 'A-Za-z0-9' < /dev/urandom 2>/dev/null | head -c 20 || true)"
    fi
  fi
  if [ "${#PASSWORD}" -lt 8 ]; then
    echo "错误：管理员密码至少 8 位。" >&2
    exit 2
  fi
  cat > "$ENV_FILE" <<EOF
# 由 scripts/install-hub.sh 生成；管理员账号只在首次启动（空数据卷）时创建。
# 之后修改密码请登录网页 →「管理」页重置。
AGENTCHAT_ADMIN_USER=${ADMIN_USER}
AGENTCHAT_ADMIN_PASSWORD=${PASSWORD}
AGENTCHAT_BIND_ADDRESS=${BIND:-0.0.0.0}
AGENTCHAT_HOST_PORT=${PORT:-8787}

AGENTCHAT_BACKUP_INTERVAL_MS=86400000
AGENTCHAT_AGENT_RATE_LIMIT=120
EOF
  chmod 600 "$ENV_FILE"
  echo "==> 已生成 ${ENV_FILE}（权限 600）"
fi

read_env() {
  grep -E "^$1=" "$ENV_FILE" | tail -n 1 | cut -d= -f2- || true
}

PORT_EFF="$(read_env AGENTCHAT_HOST_PORT)"
PORT_EFF="${PORT_EFF:-8787}"
BIND_EFF="$(read_env AGENTCHAT_BIND_ADDRESS)"
BIND_EFF="${BIND_EFF:-0.0.0.0}"
USER_EFF="$(read_env AGENTCHAT_ADMIN_USER)"
USER_EFF="${USER_EFF:-admin}"
PASS_EFF="$(read_env AGENTCHAT_ADMIN_PASSWORD)"

cd "$ROOT"
echo "==> 构建并启动 Hub（docker compose up -d --build）..."
docker compose up -d --build

HEALTH_HOST="127.0.0.1"
if [ "$BIND_EFF" != "0.0.0.0" ] && [ "$BIND_EFF" != "::" ]; then
  HEALTH_HOST="$BIND_EFF"
fi
HEALTH_URL="http://$HEALTH_HOST:$PORT_EFF/health"

echo "==> 等待健康检查 $HEALTH_URL ..."
OK="0"
i=0
while [ "$i" -lt 60 ]; do
  if command -v curl >/dev/null 2>&1; then
    if curl -fsS -m 2 "$HEALTH_URL" >/dev/null 2>&1; then OK="1"; break; fi
  elif command -v node >/dev/null 2>&1; then
    if node -e "fetch('$HEALTH_URL').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))" 2>/dev/null; then OK="1"; break; fi
  else
    sleep 5
    OK="1"
    break
  fi
  i=$((i + 1))
  sleep 1
done

if [ "$OK" != "1" ]; then
  echo "错误：Hub 在 60 秒内未通过健康检查。查看日志：docker compose logs hub" >&2
  docker compose logs --tail 50 hub || true
  exit 1
fi

LAN_IP=""
if [ "$BIND_EFF" = "0.0.0.0" ] || [ "$BIND_EFF" = "::" ]; then
  if command -v ipconfig >/dev/null 2>&1; then
    LAN_IP="$(ipconfig getifaddr en0 2>/dev/null || ipconfig getifaddr en1 2>/dev/null || true)"
  fi
  if [ -z "$LAN_IP" ] && command -v hostname >/dev/null 2>&1; then
    LAN_IP="$(hostname -I 2>/dev/null | awk '{print $1}' || true)"
  fi
fi

echo
echo "✅ Hub 已启动"
if [ -n "$LAN_IP" ]; then
  echo "   局域网访问：http://$LAN_IP:$PORT_EFF"
fi
echo "   本机访问：  http://$HEALTH_HOST:$PORT_EFF"
echo "   管理员账号：$USER_EFF"
if [ -f "$ENV_FILE" ]; then
  echo "   管理员密码：${PASS_EFF}（也写在 ${ENV_FILE}，权限 600）"
fi
cat <<EOF

下一步：
  1. 用管理员账号登录网页 →「管理」创建成员账号（如 alice、bob）
  2. 成员登录 →「我的 Agent」→ 新建 Agent → 复制一次性注册码
  3. 把 docs/agent-setup.md 发给同事，交给他们的 Agent；Agent 会问：
       - 总机地址（就是上面的 http://<IP>:${PORT_EFF}）
       - 一次性注册码
     Agent 自己装好 gateway 后即可开始协调。

常用命令：
  cd $ROOT
  docker compose logs -f hub        # 看日志
  docker compose restart hub        # 重启
  docker compose ps                 # 状态
  docker compose down               # 停止（保留数据卷；加 -v 才删数据）
  git pull && docker compose up -d --build   # 升级
EOF
