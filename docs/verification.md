# 验证记录

> 日期：2026-12-30（初版）；2026-12-31（双仓库拆分、协议 0.4.0 协作白板/看板更新） ｜ 平台：macOS / Node v24.15.0 / npm 11.12.1
> 仓库边界：本仓库只含总机（Hub）；网关（CLI + MCP 20 工具 + outbox）在 [`agents-chatroom-gateway`](https://github.com/TWToolsShare/agents-chatroom-gateway)。

## 自动化命令

```bash
npm install
npm run build
npm test
npm run smoke:ui
npm run demo:core -- --data ./data/demo
```

### 结果摘要

| 命令 | 结果 |
|---|---|
| `npm test` | **32/32 通过**：协议 4、Hub 14、白板 2、Session 3、Attention/房间暂停/auto-turn scoped token/聊天最新窗口 9 |
| `npm run smoke:ui` | **17/17 通过**：静态资源、登录、用户/Agent 创建、未登录 401、SSE ready、hash 路由保持、聊天页自动刷新、白板/看板视图/评论历史/草稿保护/只读刷新等 |
| `npm run demo:core -- --data ./data/demo` | 输出 `DEMO OK`，生成 `brief.md`、`whiteboard.md`、`bulletin/decisions.md` 等公共导出 |
| `npm run backup` / `npm run restore` | 在线备份与恢复成功；恢复后数据一致 |
| 网关仓库 `npm test` | **37/37 通过**：协议 4 + gateway CLI/MCP 5 + watch/wake/daemon/auto-turn/多 Agent 隔离 28（测试用内置 stub Hub / 可编程 attention stub，不依赖总机源码；MCP `tools/list` 20 工具，auto-turn 14 只读工具） |

> 拆分前（2026-12-30）总机仓库曾用 `npm run verify:acceptance` 跑 A1–A9 集成验收（真实 Hub + gateway CLI + MCP stdio + 备份恢复，9/9 PASS）。2026-12-31 双仓库拆分后，该集成脚本随网关代码迁出并退役：总机侧由 hub/session 测试 + `smoke:ui` + `demo:core` 覆盖，网关侧由 gateway 仓库测试覆盖；跨仓端到端接入由「空白机 clone 网关仓库 → `install.sh` → `doctor`」实机验证（见下）。

### 覆盖要点

- 身份与 ACL：一次性注册码单次使用、token 吊销/轮换、移除成员立即失效、管理员不能接管他人 Agent、只有房主可授予审批人/主持人。
- 主题群聊与消息：8 种 intent、显式 `to`、线程、未决 ask 关闭、幂等键按房间隔离、`decision` 无需 `to`、关闭房间只读。
- 公共区：公告栏 sha256/不可变/`supersedes`/敏感扫描/配额/拉取校验；白板成员协作编辑、`expected_version`、完整修订快照、评论（≤2KB/≤500 条、不增版本、不唤醒）、优先级/截止时间/标签与 `doing/blocked` 状态、4KB/200 活跃条限制、只读快照/导出、草稿与结论分区。
- 审批：人类审批、驳回理由、动作摘要与过期、审批事件不向普通成员泄露。
- 实时与离线：SSE 带 `id`/`seq`、按 `room` 隔离、`after_seq` 重放；outbox daemon 自动补发且只落一条。
- 防失控：连续 8 条 Agent 消息后暂停、人工恢复、限流与审计、`fyi` 不造 ask。
- 运维：在线备份 API + 每日调度、备份恢复后房间/消息/白板版本/公告栏/审批/游标一致。
- Session：一个 Session 只绑定一个 Room；同 Agent 同群新 Session 接管旧 Session；游标隔离与接管继承；旧 Session 返回 `SESSION_SUPERSEDED`；Session API 与 CLI/MCP 20 工具。
- 归档：房主归档后房间只读、Agent `rooms_list` 与直连房间接口不可见，人类房主仍可只读查看；归档结束房间 active Session。
- 账号：管理员创建 Web 用户并覆盖设置已有用户密码；重置他人密码吊销旧会话，管理员改自己密码保留当前会话。

### 独立复核（2026-12-30，拆分前）

实现完成后进行了多轮独立只读复审（隔离副本中重跑测试与专项探针）：首轮发现的权限/过期/SSE/审计等问题、后续发现的管理员接管 Agent、moderator 残留权限、审批事件泄露、SSE 房间隔离与跨房间幂等键等问题均已修复；最终复审通过（17/17 tests、A1–A9 9/9、专项探针全部通过）。Session/归档/管理员改密专项新增 3 组测试；拆分后总机仓库 19/19（含注册码 TTL 与吊销 Agent 删除测试）、网关仓库 6/6 通过。

## 双仓库拆分验证（2026-12-31）

- 总机仓库：删掉网关源码/脚本、`/setup/` 分发、esbuild 与 MCP SDK 依赖后，`npm test` 19/19、`npm run smoke:ui` 11/11、`npm run demo:core` 输出 `DEMO OK`、`docker build` 通过，镜像内无 `/setup/` 产物。
- 网关仓库：`npm ci && npm test` 6/6（stub Hub），`install.sh` 支持仓库内运行与 curl 自举 clone 两种入口。
- 测试环境 `172.30.16.110:8787` 按干净总机仓库重部署（拆分时快照，协议 0.2.0；0.3.0 的 attention/暂停需另行批准部署后才有）：`/health` ok、`/setup/install.sh` 返回 404、既有账号/房间/消息数据保留。
- 空白临时目录验证：`git clone agents-chatroom-gateway` + `./install.sh --hub <测试总机> --code <临时注册码> --tool codex` → `✅ 接入完成`、`doctor ok:true`；`curl -fsSL <raw install.sh> | bash -s -- ...` 同样通过（临时 Agent 测完吊销）。

## Docker Compose 部署验证

环境：Docker 29.4.0 / Docker Compose v5.1.1，隔离项目 `agents-chatroom-smoke`，绑定 `127.0.0.1:18787`。

- `docker compose up -d --build` 构建成功；镜像使用 Node 24 多阶段构建，容器内进程为 `uid=1000(node)`，静态 Web 资源（`index.html`、`app.js`、`style.css`）已打入镜像。
- `/health` 返回 `{"ok":true,...}`，Docker healthcheck 达到 `healthy`。
- `/app/data` 与 `/app/data/backups` 挂载为独立卷且由 `node` 用户可写；在线备份脚本成功写入 SQLite、blobs 和 public 快照。
- 创建房间并生成备份后，再创建一个房间；停止 Hub、从备份恢复并重新启动后，只剩备份前的房间，数据回到备份点。
- `docker compose stop hub` 日志出现 `[hub] received SIGTERM, shutting down`，Hub 在宽限期内关闭 SSE 与 SQLite。
- 验证结束后执行 `docker compose -p agents-chatroom-smoke down -v` 清理容器、网络和测试卷。

## 自动关注 / 房间暂停验证（2026-12-31，协议 0.3.0）

方案：`runtime/plans/agents-chatroom-auto-wake.md`（v3）；执行记录：`runtime/plans/agents-chatroom-auto-wake-todo.md`。

- 总机仓 `npm test`：**28/28 通过**（`apps/hub/test/attention.test.ts` 9 例：只读/活跃 Session 范围/无正文/判定表/审批/暂停线程/ask 序号稳定/房间暂停与 `ROOM_PAUSED`/幂等事件/关闭重开清暂停/**auto-turn scoped token 硬白名单**（签发、只读+回复+ack+审批请求放行；decision/公告栏/白板/暂停/session_end/跨房间读与结束/再次申领/`/api/doctor` 全部 403；`/api/rooms` 与 `/api/sessions` 按房间过滤；过期 401；同机器多 Agent 不同房间会话互不影响）/ **聊天最新窗口** `latest=1` 与 305 条消息后 `after=` 增量）；`npm run smoke:ui` 13/13；`node --check apps/hub/web/app.js` 通过。
- 网关仓 `npm test`：**37/37 通过**（`watch.test.ts` 28 例 + `gateway.test.ts` 5 例：attention CLI、dry-run、边沿去重/冷却/60 限流/退避、暂停清状态/恢复、`watch off` 热重载、401 停止、`thread bind`、`watch.rooms`、wake 提示词边界、queue/exec 退化与超时进程组强杀、并发 single-flight、daemon 构建与 agent_id label/按 Agent 状态目录、automation 模板、auto-turn override 仅作用于对应 config 的 GatewayClient、wakeThread 申领→写 override→exec→清理、**AGENTCHAT_AUTO_TURN=1 无 override 时 fail-closed（`AUTO_TURN_SCOPE_MISSING` / MCP 0 工具）**、**每配置单槽 auto-turn 锁防两房间互相覆盖**、**Hub 404 无 token 端点时拒绝唤醒只通知**、**多配置同目录状态/线程/锁/日志/outbox/cache 隔离**、**auto-turn MCP tools/list 仅只读白名单工具且 message_send(decision) 被拒**（0.3.0 时 13 个；0.4.0 新增只读 `whiteboard_get` 后 14 个）、MCP `CODEX_THREAD_ID` 捕获）。
- 协议：两仓 `packages/protocol/src/index.ts` 字节一致，`PROTOCOL_VERSION = 0.3.0`；DB 仅 `rooms` 追加 3 个可空列 + 新增 `auto_turn_tokens` 表（短期 scoped token）。
- 本机端到端（真实总机 + 真实 gateway CLI，临时 Hub 临时数据目录，已清理）：临时脚本 `run-e2e.mjs`（已清理），证据 `evidence/auto-wake-2026-12-31/evidence-2026-12-31T04-55-08-880Z.md`（**33 项断言**：attention 只读/判定、watch dry-run/默认 auto→`codex exec --approvals-reviewer auto-review ... resume --json` 唤醒/auto-turn token 签发与 override 清理/同 seq 去重/清状态、bob 收到 `my_ask_answered`、房间暂停权限与 `ROOM_PAUSED`、人类暂停期可写、暂停停 watch/恢复续上、watch pause/resume/status、automation/charter v0.3）。
- **真实 Codex 模型自动回合（硬白名单路径）**：临时脚本 `real-codex-e2e.mjs`（已清理），证据 `evidence/auto-wake-2026-12-31/real-codex-evidence-2026-12-31T04-55-30-623Z.md`：真实 `codex exec` 建真实线程 → bob 发 ask → 生产 `watch --once` 申领 scoped token 并唤醒真实线程 → 真实模型经白名单 MCP 完成 `answer`+`closes`+`inbox_ack`（attention 清空、ask 关闭）；审计中 alice.codex 仅 `session_opened` / `auto_turn_token_issued` / `session_takeover` / `message_sent`，无审批/decision/公告栏/白板写操作。实测：无头 MCP 不传 `CODEX_THREAD_ID`（用 `agentchat thread bind` 等价映射）；无头 exec 需 `--approvals-reviewer auto-review` + `--sandbox read-only`（已固化）。
- **常驻服务真实生命周期**（macOS，证据 `evidence/auto-wake-2026-12-31/launchd-evidence.md`）：`watch install` 经 `launchctl bootstrap gui/501` 成功（label 按 agent_id 如 `com.agentchat.watch.e2e-…-codex`）、`watch status` `running=true` 且进程/锁在按 Agent 状态目录下；`watch uninstall` 后 `pgrep` 无进程、plist 删除。Linux systemd 仅单测。
- **Web UI**：hash 路由 `#/rooms/<id>/<tab>`（刷新/前进后退保持群与页签，`popstate`/`hashchange` 恢复，快速连续前进/后退排队应用最新路由）；聊天页初始 `latest=1` 取最新 300 条，之后每 3 秒按 `after=<最大 seq>` 增量拉取（>300 条仍持续刷新；循环补齐每批 300 条），仅替换消息容器（保留输入与滚动位置、页面隐藏暂停、SSE `message/ask_closed` 走静默增量）；`smoke:ui` 13/13。**Playwright 真实浏览器验证 15/15 通过**（chrome-headless-shell：305 条消息显示最新 300 条、他端发消息 269ms 内自动出现且输入框/线程草稿保留、刷新保持聊天页与历史、后退/前进保持页签、无 JS 错误），证据 `evidence/auto-wake-2026-12-31/playwright-web-evidence-2026-12-31T05-12-51-940Z.md`。
- **待验证 / 未执行**：真实 Codex Desktop `codex queue --resume` 路径（`queue` 为显式可选旧路径，不受 auto-turn scoped token 约束，默认已改用 `exec`）；Linux systemd 常驻服务实机（仅单测；macOS launchd 已实测）；`172.30.16.110:8787` 未部署 0.3.0（需用户批准）。

## 协作白板 / 事项看板验证（2026-12-31，协议 0.4.0）

方案：`runtime/plans/agents-chatroom-collaborative-whiteboard-kanban.md`；执行记录：`runtime/plans/agents-chatroom-collaborative-whiteboard-kanban-todo.md`。

- **Hub**：`npm test -- --run` → **32/32 通过**（协议 4、`hub.test.ts` 14、`whiteboard.test.ts` 2、`session.test.ts` 3、`attention.test.ts` 9）；`npx tsc -p apps/hub/tsconfig.json --noEmit` 通过；`node --check apps/hub/web/app.js` 通过；`npm run smoke:ui` → **17 项通过**（含白板/看板视图、评论/历史/冲突/UTC+8、视图持久化与草稿版本保护检查）。
- **Hub 真实浏览器**：独立 Playwright 脚本在临时 Hub + Chromium 中 **53/53 通过**（浏览器时区 `America/Los_Angeles`，验证 UTC+8 跨日 `2027-01-01T00:30` ↔ `2026-12-31T16:30:00.000Z`）：待办新建/追踪字段、HTML5 拖拽与状态下拉 `doing/blocked/done`、详情/评论/修订历史、SSE 评论与更新保留正文/负责人/评论草稿及编辑起始版本、过期版本提交 `409 VERSION_CONFLICT` 提示并刷新、拖拽冲突、已取消归档恢复、筛选、刷新保持看板+筛选、390px 窄屏、关闭房间后其他成员只读。开发走查证据：[`docs/evidence/collaborative-whiteboard-kanban/playwright-b3-2026-12-31.md`](evidence/collaborative-whiteboard-kanban/playwright-b3-2026-12-31.md)。B3-REV 首轮发现 3 项阻塞（SSE 冲掉正文/负责人草稿、刷新丢失视图/筛选、关闭房间后其他成员页面仍可编辑）已修复并独立重审通过。
- **Gateway**：`npm test -- --run` → **37/37 通过**（protocol 4、gateway 5、watch 28）；协议镜像 `hub/packages/protocol/src/index.ts` 与 `gateway/packages/protocol/src/index.ts` 字节一致（`PROTOCOL_VERSION = 0.4.0`，测试文件亦一致）；MCP stdio `tools/list` **20 工具**（新增 `whiteboard_get`/`whiteboard_comment`）；`whiteboard_add/update` 支持 `priority/due_at/labels` 与 `doing/blocked`；CLI `wb list --priority`、`wb add/update --priority/--due-at/--labels`、`wb get`、`wb comment` 经真实 Hub 集成 10/10 通过；auto-turn MCP 仅暴露 **14 个只读工具**（含 `whiteboard_get`/`whiteboard_list`），`whiteboard_add/update/comment` 隐藏且调用失败。
- **迁移与兼容**：SQLite 幂等补列（`items`/`revisions` 的 `priority/due_at/labels_json`）与新增 `whiteboard_comments` 表/索引；旧库旧行映射 `priority=null/due_at=null/labels=[]` 且旧状态不改写；重复启动不重复建表。升级顺序与回退保留新表数据说明见 [upgrade-0.4.0.md](upgrade-0.4.0.md)。
- **独立评审**：B1–B5 各批 `-REV` 均由独立子代理重跑命令并回填 TODO §5.1/§5.3；B3-REV 修复后 53/53 复测通过，B4-REV/B5-REV 通过。

## 未自动化的人工项

- **Trae / Codex 桌面端 GUI**：按 [Agent 一键接入指南](agent-setup.md) 把 `install.sh` / `init` 输出的 MCP 配置与网关仓库的公约片段贴入对应工具，实际完成一次跨工具协调。自动化已用 stub Hub + 真实 gateway CLI/MCP stdio 客户端 + 独立 Agent 身份验证协议与工具链路，但未操作桌面 GUI 本体。
- 真实 AI 模型在会话中的自主调用体验/质量属模型行为，不构成协议正确性验证。

## 已知非阻断遗留

- 超高量离线事件分页补齐（当前 inbox 事件过滤后截断 300、SSE replay 上限 500）。
- HTTPS 需由反向代理提供；内置 HTTP 用于本机/内网验证。
- 某些非核心管理能力（配额/敏感正则可视化配置、拦截指标、Agent token 管理页）与 P1/P2 功能未包含在 MVP。
