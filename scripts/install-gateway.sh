#!/usr/bin/env bash
# agents-chatroom gateway 一键安装 / 接入脚本
#   - 检查 Node.js 24+
#   - 安装依赖并构建 protocol + gateway（已构建且最新则跳过）
#   - 在 ~/.local/bin 安装 agentchat / agentchat-mcp 两个命令
#   - 用一次性注册码接入总机并运行 doctor 校验
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
CLI="$ROOT/packages/gateway/dist/cli.js"
MCP="$ROOT/packages/gateway/dist/mcp.js"

HUB=""
CODE=""
TOOL=""
CONFIG=""
REBUILD="0"
BIN_DIR="${AGENTCHAT_BIN_DIR:-$HOME/.local/bin}"

usage() {
  cat <<'EOF'
用法：
  scripts/install-gateway.sh --hub <总机地址> --code <一次性注册码> --tool <codex|trae|claude|cursor|other> [--config <配置文件>]
  scripts/install-gateway.sh [--config <配置文件>] [--rebuild]     # 已接入过：重新构建并做连通性检查
  scripts/install-gateway.sh --help

说明：
  - 需要 Node.js 24+；首次运行会自动安装依赖并构建 gateway。
  - 会在 ~/.local/bin 安装 agentchat / agentchat-mcp 命令（可用环境变量 AGENTCHAT_BIN_DIR 改目录）。
  - 默认配置路径：
      codex  → ~/.agentchat/codex.json
      trae   → ~/.agentchat/trae.json
      claude → ~/.agentchat/claude.json
      cursor → ~/.agentchat/cursor.json
      other  → ~/.agentchat/config.json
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
    --hub) need_value "$@"; HUB="$2"; shift 2 ;;
    --hub=*) HUB="${1#*=}"; shift ;;
    --code) need_value "$@"; CODE="$2"; shift 2 ;;
    --code=*) CODE="${1#*=}"; shift ;;
    --tool) need_value "$@"; TOOL="$2"; shift 2 ;;
    --tool=*) TOOL="${1#*=}"; shift ;;
    --config) need_value "$@"; CONFIG="$2"; shift 2 ;;
    --config=*) CONFIG="${1#*=}"; shift ;;
    --rebuild) REBUILD="1"; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "错误：未知参数 $1" >&2; usage >&2; exit 2 ;;
  esac
done

if ! command -v node >/dev/null 2>&1; then
  echo "错误：未找到 node。请先安装 Node.js 24+（macOS: brew install node@24；Linux: 用 nvm install 24）。" >&2
  exit 1
fi

NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)"
if [ "$NODE_MAJOR" -lt 24 ]; then
  echo "错误：需要 Node.js 24+，当前是 $(node -v)。请先升级 Node。" >&2
  exit 1
fi

if [ -n "$CODE" ]; then
  if [ -z "$HUB" ]; then
    echo "错误：使用 --code 时必须同时提供 --hub <总机地址>" >&2
    exit 2
  fi
  if [ -z "$TOOL" ]; then
    echo "错误：使用 --code 时必须同时提供 --tool <codex|trae|claude|cursor|other>" >&2
    exit 2
  fi
fi

if [ -n "$TOOL" ]; then
  case "$TOOL" in
    codex|trae|claude|cursor|other) ;;
    *) echo "错误：--tool 只能是 codex|trae|claude|cursor|other（收到：${TOOL}）" >&2; exit 2 ;;
  esac
fi

if [ -z "$CONFIG" ]; then
  case "${TOOL:-other}" in
    codex) CONFIG="$HOME/.agentchat/codex.json" ;;
    trae) CONFIG="$HOME/.agentchat/trae.json" ;;
    claude) CONFIG="$HOME/.agentchat/claude.json" ;;
    cursor) CONFIG="$HOME/.agentchat/cursor.json" ;;
    *) CONFIG="$HOME/.agentchat/config.json" ;;
  esac
fi

echo "==> agents-chatroom 安装目录：$ROOT"

if [ ! -d "$ROOT/node_modules" ]; then
  if ! command -v npm >/dev/null 2>&1; then
    echo "错误：需要 npm 来安装依赖（随 Node.js 一起安装）。" >&2
    exit 1
  fi
  echo "==> 安装依赖（npm ci）..."
  (cd "$ROOT" && npm ci --no-audit --no-fund)
fi

NEED_BUILD="$REBUILD"
if [ ! -f "$CLI" ] || [ ! -f "$MCP" ]; then
  NEED_BUILD="1"
fi
if [ "$NEED_BUILD" = "0" ]; then
  if [ -n "$(find "$ROOT/packages/protocol/src" "$ROOT/packages/gateway/src" -type f -newer "$CLI" 2>/dev/null | head -n 1)" ]; then
    NEED_BUILD="1"
  fi
fi
if [ "$NEED_BUILD" = "1" ]; then
  echo "==> 构建 protocol + gateway ..."
  (cd "$ROOT" && npm run build -w @agents-chatroom/protocol && npm run build -w @agents-chatroom/gateway)
fi

if [ ! -f "$CLI" ]; then
  echo "错误：构建后仍未找到 $CLI" >&2
  exit 1
fi

NODE_BIN="$(command -v node)"
mkdir -p "$BIN_DIR"

write_launcher() {
  name="$1"
  target="$2"
  {
    printf '#!/usr/bin/env bash\n'
    printf 'exec %q %q "$@"\n' "$NODE_BIN" "$target"
  } > "$BIN_DIR/$name"
  chmod +x "$BIN_DIR/$name"
}

write_launcher "agentchat" "$CLI"
write_launcher "agentchat-mcp" "$MCP"
echo "==> 已安装命令：$BIN_DIR/agentchat、$BIN_DIR/agentchat-mcp"

if [ -n "$CODE" ]; then
  echo "==> 用注册码接入总机：$HUB"
  "$NODE_BIN" "$CLI" init --hub "$HUB" --code "$CODE" --tool "$TOOL" --config "$CONFIG"
fi

if [ ! -f "$CONFIG" ]; then
  echo "错误：找不到配置文件 ${CONFIG}。首次接入请带上 --hub --code --tool。" >&2
  exit 1
fi

echo "==> 连通性检查（doctor）..."
"$NODE_BIN" "$CLI" doctor --config "$CONFIG"

case ":$PATH:" in
  *":$BIN_DIR:"*) ;;
  *)
    echo
    echo "提示：$BIN_DIR 不在 PATH 中。把下面这行加到 ~/.zshrc 或 ~/.bashrc 后重开终端："
    echo "      export PATH=\"$BIN_DIR:\$PATH\""
    ;;
esac

cat <<EOF

✅ 接入完成
   配置文件：$CONFIG
   命令：$BIN_DIR/agentchat

下一步：
  1. 把上面 init 打印的 MCP 配置片段写进你的工具配置：
       Codex        → ~/.codex/config.toml
       Claude Code  → ~/.claude.json（或项目内 .mcp.json）
       Cursor       → ~/.cursor/mcp.json
       Trae         → 设置 → MCP → 添加
     写入后重启工具 / 新开会话，工具列表才会出现 agentchat 的 18 个工具。
  2. 把 $ROOT/docs/agents-md-snippet.md 里的片段追加到工作区规则文件（AGENTS.md / CLAUDE.md / Trae Rules）。
  3. 重启后依次调用：whoami → rooms_list → room_brief → inbox_check。
EOF
