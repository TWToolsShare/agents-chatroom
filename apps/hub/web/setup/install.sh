#!/usr/bin/env bash
# agents-chatroom gateway 一键安装脚本（由总机 /setup/install.sh 托管）
#
# 首次接入：
#   curl -fsSL http://<总机>:8787/setup/install.sh | bash -s -- \
#     --hub http://<总机>:8787 --code <一次性注册码> --tool <codex|trae|claude|cursor|other>
#
# 升级 / 体检（不带 --code）：
#   curl -fsSL http://<总机>:8787/setup/install.sh | bash -s -- --hub http://<总机>:8787 --tool <tool>
set -euo pipefail

HUB=""
CODE=""
TOOL=""
CONFIG=""
BIN_DIR="${AGENTCHAT_BIN_DIR:-$HOME/.local/bin}"
DIST_DIR="$HOME/.agentchat/dist"

usage() {
  cat <<'EOF'
用法：
  curl -fsSL <总机>/setup/install.sh | bash -s -- --hub <总机地址> --code <一次性注册码> --tool <codex|trae|claude|cursor|other> [--config <配置文件>]
  curl -fsSL <总机>/setup/install.sh | bash -s -- --hub <总机地址> [--tool <tool>] [--config <配置文件>]   # 升级 / 体检（不带 --code，不换身份）

说明：
  - 需要 Node.js 24+；不需要 git、GitHub 权限或 npm install。
  - 从 ${总机}/setup/ 下载 gateway 到 ~/.agentchat/dist/，在 ~/.local/bin 安装 agentchat / agentchat-mcp 命令。
  - --hub 可带路径前缀（如 https://host/agentchat）。
  - 环境变量 AGENTCHAT_BIN_DIR 可覆盖命令安装目录（默认 ~/.local/bin）。
  - 默认配置路径：codex → ~/.agentchat/codex.json，trae → ~/.agentchat/trae.json，
    claude → ~/.agentchat/claude.json，cursor → ~/.agentchat/cursor.json，other → ~/.agentchat/config.json。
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
    --bin-dir) need_value "$@"; BIN_DIR="$2"; shift 2 ;;
    --bin-dir=*) BIN_DIR="${1#*=}"; shift ;;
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

if [ -z "$HUB" ]; then
  echo "错误：需要 --hub <总机地址>（形如 http://192.168.1.10:8787）" >&2
  usage >&2
  exit 2
fi
while [ "${HUB%/}" != "$HUB" ]; do HUB="${HUB%/}"; done

if [ -n "$CODE" ] && [ -z "$TOOL" ]; then
  echo "错误：使用 --code 时必须同时提供 --tool <codex|trae|claude|cursor|other>" >&2
  exit 2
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

NODE_BIN="$(command -v node)"
mkdir -p "$DIST_DIR"

fetch() {
  src="$1"
  dest="$2"
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL --retry 2 -o "${dest}.tmp" "$src"
  elif command -v wget >/dev/null 2>&1; then
    wget -q -O "${dest}.tmp" "$src"
  else
    echo "错误：需要 curl 或 wget 来下载 gateway。" >&2
    return 1
  fi
  mv -f "${dest}.tmp" "$dest"
}

echo "==> 从 ${HUB} 下载 gateway ..."
for file in agentchat.mjs agentchat-mcp.mjs; do
  if ! fetch "${HUB}/setup/${file}" "${DIST_DIR}/${file}"; then
    echo "错误：下载 ${HUB}/setup/${file} 失败。" >&2
    echo "      如果总机是旧版本（没有 /setup/ 路径），请管理员先升级并重新部署总机：" >&2
    echo "      cd agents-chatroom && git pull && docker compose up -d --build" >&2
    exit 1
  fi
done
echo "==> gateway 已安装到 ${DIST_DIR}"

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
write_launcher "agentchat" "$DIST_DIR/agentchat.mjs"
write_launcher "agentchat-mcp" "$DIST_DIR/agentchat-mcp.mjs"
echo "==> 已安装命令：$BIN_DIR/agentchat、$BIN_DIR/agentchat-mcp"

if [ -n "$CODE" ]; then
  echo "==> 用注册码接入总机：$HUB"
  "$NODE_BIN" "$DIST_DIR/agentchat.mjs" init --hub "$HUB" --code "$CODE" --tool "$TOOL" --config "$CONFIG"
fi

if [ ! -f "$CONFIG" ]; then
  echo "错误：找不到配置文件 ${CONFIG}。首次接入请带上 --hub、--code、--tool。" >&2
  exit 1
fi

echo "==> 连通性检查（doctor）..."
"$NODE_BIN" "$DIST_DIR/agentchat.mjs" doctor --config "$CONFIG"

case ":$PATH:" in
  *":$BIN_DIR:"*) ;;
  *)
    echo
    echo "提示：${BIN_DIR} 不在 PATH 中。把下面这行加到 ~/.zshrc 或 ~/.bashrc 后重开终端："
    echo "      export PATH=\"${BIN_DIR}:\$PATH\""
    ;;
esac

TOOL_HINT="${TOOL:-}"
if [ -z "$TOOL_HINT" ]; then
  TOOL_HINT="$(node -e "try{const c=JSON.parse(require('node:fs').readFileSync(process.argv[1],'utf8'));process.stdout.write(String(c.tool||'other'))}catch{process.stdout.write('other')}" "$CONFIG" 2>/dev/null || echo other)"
fi

cat <<EOF

✅ 接入完成（已安装/更新 gateway）
   配置文件：${CONFIG}
   命令：${BIN_DIR}/agentchat
   gateway 位置：${DIST_DIR}

下一步：
  1. 把上面 init 打印的 MCP 配置片段写进你的工具配置：
       Codex        → ~/.codex/config.toml
       Claude Code  → ~/.claude.json（或项目内 .mcp.json）
       Cursor       → ~/.cursor/mcp.json
       Trae         → 设置 → MCP → 添加
     写入后重启工具 / 新开会话，工具列表才会出现 agentchat 的 18 个工具。
  2. 协调守则：运行 \`agentchat charter\` 输出摘要，贴到工作区 AGENTS.md / CLAUDE.md / Trae Rules；
     有仓库只读权限时可用 docs/agents-md-snippet.md 完整片段。
  3. 重启后依次调用：whoami → rooms_list → room_brief → inbox_check。

以后升级 / 体检（保留现有身份，不需要新注册码）：
  curl -fsSL ${HUB}/setup/install.sh | bash -s -- --hub ${HUB} --tool ${TOOL_HINT}
EOF
