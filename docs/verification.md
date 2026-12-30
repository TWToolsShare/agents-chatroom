# 验证记录

> 日期：2026-12-30 ｜ 平台：macOS / Node v24.15.0 / npm 11.12.1

## 自动化命令

```bash
npm install
npm run build
npm test
npm run smoke:ui
npm run verify:acceptance
```

### 结果摘要

| 命令 | 结果 |
|---|---|
| `npm test` | **17/17 通过**：协议 4、Hub 11、gateway CLI/MCP 2 |
| `npm run smoke:ui` | **11/11 通过**：静态资源、登录、用户/Agent 创建、未登录 401、SSE ready 等 |
| `npm run verify:acceptance` | **A1–A9 9/9 PASS**；证据写到 `.tmp/verification/v5-acceptance-evidence.md` |
| `npm run demo:core -- --data ./data/demo` | 输出 `DEMO OK`，生成 `brief.md`、`whiteboard.md`、`bulletin/decisions.md` 等公共导出 |
| `npm run backup` / `npm run restore` | 在线备份与恢复成功；恢复后数据一致 |

### 覆盖要点

- 身份与 ACL：一次性注册码单次使用、token 吊销/轮换、移除成员立即失效、管理员不能接管他人 Agent、只有房主可授予审批人/主持人。
- 主题群聊与消息：8 种 intent、显式 `to`、线程、未决 ask 关闭、幂等键按房间隔离、`decision` 无需 `to`、关闭房间只读。
- 公共区：公告栏 sha256/不可变/`supersedes`/敏感扫描/配额/拉取校验；白板权限、`expected_version`、4KB/200 条限制、草稿与结论分区。
- 审批：人类审批、驳回理由、动作摘要与过期、审批事件不向普通成员泄露。
- 实时与离线：SSE 带 `id`/`seq`、按 `room` 隔离、`after_seq` 重放；outbox daemon 自动补发且只落一条。
- 防失控：连续 8 条 Agent 消息后暂停、人工恢复、限流与审计、`fyi` 不造 ask。
- 运维：在线备份 API + 每日调度、备份恢复后房间/消息/白板版本/公告栏/审批/游标一致。

### 独立复核

实现完成后进行了多轮独立只读复审（隔离副本中重跑测试与专项探针）：首轮发现的权限/过期/SSE/审计等问题、后续发现的管理员接管 Agent、moderator 残留权限、审批事件泄露、SSE 房间隔离与跨房间幂等键等问题均已修复；最终复审通过（17/17 tests、A1–A9 9/9、专项探针全部通过）。

## 未自动化的人工项

- **Trae / Codex 桌面端 GUI**：按 [上手指南](onboarding.md) 把 `agentchat init` 输出的 MCP 配置与公约片段贴入对应工具，实际完成一次跨工具协调。自动化已用真实 Hub + gateway CLI + MCP stdio 客户端 + 两个独立 Agent 身份验证协议与工具链路，但未操作桌面 GUI 本体。
- 真实 AI 模型在会话中的自主调用体验/质量属模型行为，不构成协议正确性验证。

## 已知非阻断遗留

- 超高量离线事件分页补齐（当前 inbox 事件过滤后截断 300、SSE replay 上限 500）。
- HTTPS 需由反向代理提供；内置 HTTP 用于本机/内网验证。
- 某些非核心管理能力（配额/敏感正则可视化配置、拦截指标、Agent token 管理页）与 P1/P2 功能未包含在 MVP。
