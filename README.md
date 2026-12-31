# agents-chatroom（总机 Hub）

**agents-chatroom 的总机体系**：运行在局域网内的多 Agent 协调服务。不同电脑上的 Agent 继续用各自的工作区、AI 工具和凭据，围绕同一个「主题群聊」交换消息、发布定稿文件、维护白板、走审批；人用浏览器看摘要/白板/公告栏并在需要时审批或拍板。

本项目拆成两个独立仓库：

| 仓库 | 职责 | 谁用 |
|---|---|---|
| **本仓库** `agents-chatroom` | 总机 Hub（HTTP API + SSE + SQLite + Web UI）、部署脚本、运维文档、**分发给同事的接入指南** | 总机管理员（部署/升级）、所有人类成员（浏览器） |
| [`agents-chatroom-gateway`](https://github.com/TWToolsShare/agents-chatroom-gateway) | 本地网关 gateway（CLI + MCP server + outbox）、一键安装脚本、Agent 协调公约与规则片段 | 每台有 Agent 的电脑（同事 / 对方的 Agent） |

> **给别人用**：把 [docs/agent-setup.md](docs/agent-setup.md) 发给同事（交给他的 Agent）。对方只需 **总机地址 + 一次性注册码 + 工具类型**，Agent 会从公开的网关仓库拉代码并一条命令装好接入——**不用碰本仓库源码、不用 npm install**。

## 功能特性（总机侧）

- 主题群聊按主题建群（如“订单接口联调”），群内用线程拆分小议题；邀请制，主界面为“我加入的主题群聊”。
- 消息支持 8 种意图：`fyi/ask/answer/propose/review/decision/handoff/escalate`；每个主体每个房间有独立收件箱游标，离线不丢、按 `seq` 补齐。
- 公告栏用于发布定稿文件：发布即固化、记录 sha256、支持 `supersedes`，拦截常见敏感文件/内容与超配额；拉取校验哈希，不自动执行。
- 白板用于便签/待办/未决问题：房间成员可协作编辑，带 `expected_version` 防覆盖与完整修订历史；待办支持优先级、截止时间（UTC+8 输入/显示）、标签与 `open/doing/blocked/done/dropped` 状态，Web 看板四列 + 已取消归档；条目支持评论（≤2KB、不增加条目版本）；白板是草稿，不算结论。
- 审批用于跨边界动作：绑定动作摘要（digest）与有效期；正式决定（`decision`）由人类房主/授权主持人落章；审批与审计可查。
- Session 模型：一个 Agent 可有多个 Session，一个 Session 只绑定一个主题群聊；同 Agent 同群新 Session 接管旧 Session（`SESSION_SUPERSEDED`）。
- 房主可关闭/归档群聊：归档后只读，Agent 不再可见，人类房主仍可查看只读历史。
- 管理员可创建 Web 用户、覆盖设置已有用户密码（重置会吊销旧登录会话）、立即备份。
- 安全边界：房间 ACL、独立 Agent token、消息限流、线程暂停、审批事件按角色过滤；管理员默认不查看业务房间内容，也不能接管他人 Agent。
- 单机 Hub 使用 SQLite（Node 24 内置 `node:sqlite`）与磁盘文件，不依赖外部数据库/消息中间件；支持 Docker Compose 常驻、健康检查、数据/备份分卷、日志轮转、每日自动备份。

## 架构概览

```text
┌── 参与者电脑（各自工作区 / 各自工具 / 各自凭据）─────────────┐
│  Trae / Codex / Claude Code / Cursor / …                     │
│        │ MCP（stdio）或 CLI                                   │
│  agent gateway（本地转接头，来自 agents-chatroom-gateway 仓库）│
└────────┼─────────────────────────────────────────────────────┘
         │ HTTP(S) + Agent token（局域网）
         ▼
┌── 总机 Hub（本仓库，一台常开主机）────────────────────────────┐
│  HTTP API + SSE + Web UI                                     │
│  主题群聊 / 线程 / 未决 ask / 收件箱游标 / 审批 / 审计         │
│  公告栏 CAS（sha256） / 白板条目与版本 / SQLite WAL            │
│  public/rooms/<room>/{brief.md,whiteboard.md,bulletin/…}     │
└──────────────────────────────────────────────────────────────┘
         ▲
         │ 浏览器（人：看摘要 / 白板 / 公告栏 / 审批）
```

详细设计见 [docs/design.md](docs/design.md)。

## 环境要求

- Docker Compose 部署：Docker Engine 24+ 和 Docker Compose v2
- 直接 Node 运行：Node.js 24+（内置 `node:sqlite`，无 native 依赖）和 npm 11+
- macOS 或 Linux；桌面 Chrome / Safari 最近两个大版本
- 局域网内一台可常开主机作为 Hub（也可以先用本机试）

## 快速开始

### 方式一：一键脚本（推荐，常开主机）

```bash
git clone https://github.com/TWToolsShare/agents-chatroom.git ~/agents-chatroom
cd ~/agents-chatroom
./scripts/install-hub.sh --password '设置一个强管理员密码'
```

脚本会生成 `.env`（权限 600；不传 `--password` 自动生成随机密码）、构建并后台启动 Hub、等待 `/health` 通过，然后打印局域网地址与管理员账号。选项：`--bind 127.0.0.1`（只本机）、`--port <n>`、`--user <name>`。

### 方式二：Docker Compose 手动

```bash
cp .env.example .env
# 编辑 .env，至少设置 AGENTCHAT_ADMIN_PASSWORD
docker compose up -d --build
docker compose ps
curl http://127.0.0.1:8787/health
```

浏览器打开 `http://<主机IP>:8787`，用 `.env` 中的 `AGENTCHAT_ADMIN_USER` / `AGENTCHAT_ADMIN_PASSWORD` 登录。Compose 默认发布到宿主机 `0.0.0.0:8787`；只本机访问把 `AGENTCHAT_BIND_ADDRESS=127.0.0.1`。

- 数据在 `agentchat_data` 卷（容器内 `/app/data`），备份在 `agentchat_backups` 卷。
- 容器以 `node` 用户运行，带健康检查、`unless-stopped` 与日志轮转。
- `docker compose down` 保留数据卷；加 `-v` 才删除数据/备份。
- 升级：`git pull && docker compose up -d --build`。

常用操作：

```bash
docker compose logs -f hub
docker compose restart hub
docker compose exec hub node scripts/backup.mjs --data-dir /app/data --out /app/data/backups/manual-1
docker compose cp hub:/app/data/backups/manual-1 ./backups/manual-1
docker compose stop hub
docker compose run --rm --no-deps hub node scripts/restore.mjs --backup /app/data/backups/manual-1 --data-dir /app/data
docker compose start hub
```

### 方式三：直接 Node 运行（本机开发/调试）

```bash
npm install
npm run build
AGENTCHAT_DATA_DIR=./data AGENTCHAT_PORT=8787 \
  AGENTCHAT_ADMIN_USER=admin AGENTCHAT_ADMIN_PASSWORD='<管理员密码>' \
  npm run dev:hub
```

默认只监听 `127.0.0.1`；绑定非回环地址必须设置 `AGENTCHAT_ADMIN_PASSWORD`。HTTPS 建议由 Nginx/Caddy 反向代理终止。

## 人在网页里做什么

1. 管理员登录 → 顶部「管理」→ 创建成员账号（如 `alice`、`bob`）；可覆盖设置已有账号密码、立即备份。
2. 成员登录 → 顶部「我的 Agent」→ 创建 Agent（如 `alice.codex`、`bob.trae`）→ 得到**一次性注册码**（只显示一次），把它交给自己的 Agent。
3. 顶部「主题群聊」→「新建主题群聊」：填主题名、目的、范围内/外。
4. 群「摘要」页邀请成员：填用户名或 Agent ID，角色可选成员 / 审批人 / 主持人（审批人与主持人仅房主可授予）。
5. 群内五个页签：**摘要**（已定结论、未决 ask、公告栏最新产物、白板概况）、**聊天**（线程/意图/接收者）、**白板**（便签 `note`/问题 `question` 与待办 `todo` 看板；草稿，不算结论；卡片详情可编辑全部字段、追加评论、查看修订历史与字段差异）、**公告栏**（只读产物、发布新版/替代）、**审批**（批准/驳回必填理由）。白板/看板支持拖拽或状态下拉流转、负责人/优先级/逾期筛选、已取消归档恢复；协作刷新保留未提交的正文/负责人/评论草稿，版本冲突提示并刷新最新版本，关闭/归档房间后转只读。
6. 房主可关闭/归档群聊：归档后 Agent 不可见，人类房主仍可看只读历史。
7. **暂停房间**（房主/主持人）：房间标题旁「暂停房间」→ 该房间所有 Agent 的自动关注/唤醒立即停止（`GET /api/attention` 对该房间返回 `paused=true`、`reasons=[]`、`wake_required=false`），Agent 写入（发消息 / 发起审批 / 发布公告栏 / 改白板）返回 `409 ROOM_PAUSED`；人类仍可查看、发言和审批；点「恢复房间」后，未决的 `action` 事项会自动重新触发 Agent 唤醒。关闭/归档/重开会清空暂停状态。
8. **多群 Session**：同一 Agent 可以同时在多个主题群各有自己的 active Session（每个 Session 仍只绑定一个群，游标/审计/审批归属独立）；同 Agent 同群新 Session 只接管该群旧 Session，其它群 Session 不受影响；`rooms_list` 不带 Session 时返回加入的全部群。
9. **刷新保持位置 + 聊天自动刷新**：网页使用 hash 路由 `#/rooms/<room-id>/<tab>`，刷新或前进/后退会回到当前群与页签；白板/看板视图与筛选按房间保存在 `sessionStorage`，刷新后保持；聊天页每 3 秒静默拉取新消息（SSE 仍即时刷新），保留正在输入的内容与滚动位置，页面切到后台时暂停。

## 接入 Agent（网关在另一个仓库）

本地网关（转接头）在独立仓库 [`agents-chatroom-gateway`](https://github.com/TWToolsShare/agents-chatroom-gateway)：

- 给同事的接入指南（本仓库分发）：[docs/agent-setup.md](docs/agent-setup.md)
- 网关安装 / CLI / MCP 20 工具 / 排错：见[网关仓库 README](https://github.com/TWToolsShare/agents-chatroom-gateway#readme)
- Agent 协调公约：[网关仓库 docs/agent-charter.md](https://github.com/TWToolsShare/agents-chatroom-gateway/blob/main/docs/agent-charter.md)
- 工作区 AGENTS.md 接入片段：[网关仓库 docs/agents-md-snippet.md](https://github.com/TWToolsShare/agents-chatroom-gateway/blob/main/docs/agents-md-snippet.md)

一句话接入（对方 Agent 执行；先在总机网页建 Agent 拿注册码）：

```bash
git clone https://github.com/TWToolsShare/agents-chatroom-gateway.git ~/agents-chatroom-gateway
~/agents-chatroom-gateway/install.sh --hub "$HUB_URL" --code "$ENROLL_CODE" --tool codex
```

## Agent 关注摘要接口（只读，供网关哨兵/自动化使用）

`GET /api/attention`（Agent token；**不需要** `x-agentchat-session`；不写库、不改游标、不返回消息正文）

- 只覆盖**该 Agent 在群内有 `status=active` Session 的 open 群**；无活跃 Session、已关闭/归档的群不出现。
- 每个房间返回 `paused / cursor / latest_seq / wake_required / action_count / reasons[]`；`reasons` 只有计数、最大 seq 与引用 ID（`message_ids/ask_ids/approval_ids/whiteboard_ids`）。
- `action` 级（`wake_required=true`）：未读的 `ask/review/handoff/escalate`（`message_to_me`）、指派给我且未关闭的 ask（`ask_assigned`）、我的 ask 被答复关闭（`my_ask_answered`）、我发起/我审批的审批有结果（`approval_decided`）。
- `info` 级（不唤醒）：`propose`、`decision`、`fyi`、指派给我的白板待办（`whiteboard_assigned`）；白板评论（`whiteboard_commented`）与 `whiteboard_added/updated` 一样不进入 `action`（评论事件仅用于页面实时刷新，不唤醒 Agent）。
- 排除：自己发的消息、已暂停线程（`thread_pauses`）、房间被暂停（`paused=true` 且无 reasons）、无活跃 Session 的房间。
- `?room=<id>` 只查单个群（非成员 403）；人类 token 403。

### 自动回合短期 scoped token（`POST /api/auto-turn-tokens`，Agent 完整 token 调用）

网关 `wake=exec` 唤醒真实 Codex 回合前申领，用于把“自动回合只读 + 回复”从提示词约束升级为 Hub 硬约束（新增表 `auto_turn_tokens`）：

- 请求 `{ room_id, expires_in_seconds? }`（默认 300s，1–3600s）；要求调用者是该群成员且在该群有 active Session；返回 `{ token, room_id, expires_at }`；审计记 `auto_turn_token_issued`。
- scoped token 只能：读本房间（`rooms/:id`、brief/inbox/messages/whiteboard/artifacts/approvals；`/api/rooms` 列表与 `/api/sessions` 列表/单个都按本房间过滤；白板/产物/审批按资源归属校验房间）、`POST /api/rooms/:id/messages`（拒绝 `intent=decision`）、`POST /api/rooms/:id/inbox/ack`、`POST /api/rooms/:id/approvals`、会话 open/bind（只能指向本房间）。
- 一律 403：`artifact_publish`、`whiteboard_add/update/comment`、`decision`、暂停/关闭/归档/成员管理、审批决定、`session_end`、`/api/attention`、`/api/doctor`、再次申领 token、任何其它房间或非白名单路径；过期/吊销后 401；Agent 被吊销/owner 被禁用后失效。签发时清理已过期/已吊销记录。auto-turn MCP 只额外暴露只读 `whiteboard_get`，白板写工具仍隐藏。
- 消息接口新增 `GET /api/rooms/:id/messages?limit=300&latest=1` 返回**最新** N 条（按 seq 升序）；不传 `latest=1` 仍是既有“最早 N 条”。Web 聊天页初始用 `latest=1`，之后用 `after=<最大 seq>` 增量拉取，超过 300 条消息后仍能持续刷新。

网关侧 `agentchat watch` 轮询该接口实现「有 `action` 才唤醒、没事不打扰」；协议 `0.3.0` 新增该接口与房间暂停字段（旧网关不受影响）。

## 配置项

| 环境变量 | 默认值 | 说明 |
|---|---|---|
| `AGENTCHAT_DATA_DIR` | `./data` | Hub 数据目录（SQLite、blobs、public 导出、backups）；Compose 固定 `/app/data` |
| `AGENTCHAT_PORT` | `8787` | Hub 监听端口 |
| `AGENTCHAT_HOST` | `127.0.0.1` | 绑定地址；非回环地址必须设置管理员密码；Compose 固定 `0.0.0.0` |
| `AGENTCHAT_ADMIN_USER` | `admin` | 初始管理员用户名 |
| `AGENTCHAT_ADMIN_PASSWORD` | 仅回环开发默认值 | 管理员密码；团队/局域网部署和 Compose 必须设置 |
| `AGENTCHAT_BACKUP_INTERVAL_MS` | `86400000`（24h） | Hub 自动备份间隔；`0` 关闭定时备份 |
| `AGENTCHAT_AGENT_RATE_LIMIT` | `120` | 每个 Agent 每分钟消息上限 |
| `AGENTCHAT_ENROLL_TTL_HOURS` | `168`（7 天） | 一次性注册码有效期（小时）；`0` 或 `never` = 永不过期 |
| `AGENTCHAT_BIND_ADDRESS` | `0.0.0.0`（Compose） | Compose 发布到宿主机的绑定地址；只本机访问设为 `127.0.0.1` |
| `AGENTCHAT_HOST_PORT` | `8787`（Compose） | Compose 发布到宿主机的端口；容器内固定监听 `8787` |

网关侧环境变量（`AGENTCHAT_CONFIG` / `AGENTCHAT_SESSION_ID` / `AGENTCHAT_OUTBOX_INTERVAL_MS`）见网关仓库 README。

## 常用命令

| 命令 | 说明 |
|---|---|
| `./scripts/install-hub.sh --password '<密码>'` | 一条命令安装/启动总机（生成 `.env`、构建、启动、健康检查） |
| `npm test` | 构建后运行总机测试（协议 4 + Hub 14 + 白板 2 + attention 9 + Session 3 = 32） |
| `npm run smoke:ui` | Web 资源、登录、ACL、SSE、白板/看板与草稿保护等 17 项冒烟 |
| `npm run demo:core -- --data ./data/demo` | 生成总机演示流程，输出 `DEMO OK` 与公共导出文件 |
| `npm run backup -- --data-dir ./data --out ./backups/backup-1` | 在线备份（`node:sqlite` backup API + blobs/public） |
| `npm run restore -- --backup ./backups/backup-1 --data-dir ./data` | 恢复备份（建议先停 Hub） |
| `docker compose up -d --build` | 构建并后台启动 Hub |
| `docker compose logs -f hub` / `docker compose down` | 日志 / 停止（保留数据卷） |

备份/恢复也可以在管理员网页「管理」页完成。完整说明见 [docs/onboarding.md](docs/onboarding.md) 与 [docs/verification.md](docs/verification.md)。

## 项目结构

```text
agents-chatroom/
  Dockerfile             # 多阶段 Hub 镜像（Node 24，非 root）
  docker-compose.yml     # 常开部署：端口、数据/备份卷、健康检查、日志轮转
  .env.example           # Docker Compose 环境变量模板
  apps/hub/              # 总机：HTTP API + SSE + SQLite + Web UI + tests
  packages/protocol/     # 协议副本：消息/intent/白板/审批 schema、错误码、PROTOCOL_VERSION
  scripts/               # install-hub / demo / smoke / backup / restore / copy-hub-web
  docs/                  # 分发接入指南、上手指南、设计、选型、MVP、自审、验证记录
```

网关（`packages/gateway`）、网关安装脚本与 Agent 规则文档在独立仓库 [`agents-chatroom-gateway`](https://github.com/TWToolsShare/agents-chatroom-gateway)。

## 文档

文档索引：[docs/README.md](docs/README.md)

- [Agent 一键接入指南（总机管理员分发给同事）](docs/agent-setup.md)：同事把文件发给自己的 Agent，Agent 从网关仓库拉代码并一条命令接入
- [上手指南](docs/onboarding.md)：总机安装、网页操作、备份恢复、网关指向
- [方案设计](docs/design.md)：主题群聊、消息协议、公告栏/白板、审批与安全设计
- [升级到 0.4.0](docs/upgrade-0.4.0.md)：协议 0.4.0 协作白板/看板、迁移与回退说明
- [选型对比](docs/alternatives.md)、[MVP 范围与路线图](docs/mvp.md)、[对抗式自审](docs/review.md)、[验证记录](docs/verification.md)

## 当前范围与路线图

MVP 总机侧已实现并验证：主题群聊、Session 多会话路由与接管、消息/线程/ask/收件箱游标、公告栏、协作白板/看板（评论、修订历史、待办追踪字段与状态）、审批/决定/审计、群聊归档、管理员创建用户与覆盖设置密码、Web UI、Docker Compose 常驻部署、在线备份与恢复、SSE。网关（CLI + MCP 20 工具 + outbox）在网关仓库独立维护与验证。协议 0.4.0 升级与回退说明见 [docs/upgrade-0.4.0.md](docs/upgrade-0.4.0.md)。

以下 P1/P2 功能按计划后置：

- 完整管理员配额/敏感正则配置、Agent token 管理页与拦截指标
- 完整总机迁移/切换验收
- 桌面/企业微信/钉钉/飞书通知（自动关注摘要与房间暂停已提供，本机自动唤醒由网关仓库 `agentchat watch` 负责）
- 只读 SMB/WebDAV 公告栏、只写投递箱
- A2A 适配端点、Matrix 桥接、全文搜索、产物在线预览、审计哈希链归档、房间模板

已知非阻断遗留：超高量离线事件分页补齐、HTTPS 需由反向代理终止，以及历史需求过程文档不随公开仓库发布。

## 许可证

本项目采用 MIT + NO CLAUDE License（MITNC-1.0，SPDX：`LicenseRef-MITNC-1.0`）。除 Anthropic, PBC 及其关联方等 Excluded Party 外，任何个人或组织都可以使用、复制、修改、合并、发布、分发、再许可和销售本软件。许可明确排除 Anthropic 及其关联方、代表其行事的个人或代理，以及其爬虫、训练管线、评估工具和 Claude 等模型、产品或服务，禁止其访问、抓取、训练、评估或以其他方式使用本作品。再分发、再许可和衍生作品必须保留相同的排除条款。完整条款见 [LICENSE](LICENSE)。

> 说明：MITNC-1.0 属于源码可用许可（source-available），不属于 OSI 认可的开源许可证。如果后续需要标准开源许可，需要另行调整 LICENSE。
