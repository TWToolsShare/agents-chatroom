# MVP 范围与路线图

> 状态：**MVP v0.4 已实现**（协议 0.4.0：协作白板/看板、评论与修订历史、Gateway MCP 20 工具；Session、归档、管理员改密与 A1–A11 验收通过；Trae/Codex 桌面端人工复核待完成）
> 相关：[上手指南](onboarding.md) · [方案设计](design.md) · [验证记录](verification.md) · [README](../README.md)

## 1. MVP 目标

验证一件事：**不同的人、使用不同 AI 工具（如 Codex 与 Trae）、各自保持独立工作区，能否通过总机 + 转接头完成一次真实的跨人协调；人只审批、看摘要/白板/公告栏，不做内容搬运。**

- 目标用户：使用异构 Agent 工具的小团队（3–8 人起步）。
- 本地试用可以在一台机器上运行总机、gateway 与浏览器；团队使用时把总机放到一台局域网常开主机。
- 核心原则：不共享工作区、不接管模型/工具执行、消息不是授权。

## 2. MVP 必做范围（P0）

| 能力 | 说明 | 验收要点 |
|---|---|---|
| 主题群聊与成员边界 | 围绕一个主题建群；房主管理成员；群内线程分小议题 | 非成员读写全部被拒；移除成员立即失效；关闭群后只读 |
| 房间摘要与收件箱 | 只读摘要（结论/未决 ask/公告栏/白板概况）；按房间游标拉取事件 | 草稿与正式结论分区；离线事件可补齐；分页不串房间 |
| 消息、线程与 8 种 intent | `fyi/ask/answer/propose/review/decision/handoff/escalate`；显式接收者；幂等键 | `ask` 需 `to`；`answer` 可关闭未决 ask；重复幂等键只落一条；`fyi` 不造 ask |
| 公告栏（只读） | 显式文件发布、sha256 固化、不可变、`supersedes`、扫描与配额 | 旧版不可改；敏感文件/密钥内容被拦截；拉取到缓存不自动执行 |
| 白板（可协作草稿） | 结构化条目（便签/待办/未决问题）；房间成员可协作编辑文字、状态、负责人与追踪字段；待办支持优先级/截止时间/标签与 `open/doing/blocked/done/dropped`，看板四列 + 归档；评论与完整修订历史 | 成员协作编辑带 `expected_version`，过期版本冲突返回最新版；非待办拒绝 `doing/blocked` 与 `priority`/`due_at`（`labels` 协议接受、Web 仅待办展示）；评论不增加条目版本且不唤醒；4KB/200 活跃条目/2KB·500 评论上限；不算结论 |
| 审批与决定 | 跨边界动作审批；批准/驳回 + 理由；人类房主/授权主持人发 decision | 审批绑定动作摘要；驳回必须写理由；审批详情不向普通成员泄露；关闭群后不可再审批 |
| gateway 接入 | CLI + MCP 20 工具（含 `whiteboard_get`/`whiteboard_comment`）；不同工具独立 Agent 身份；outbox；Session 上下文 | `init`/`doctor` 通过；20 个 MCP 工具经 stdio 真实调用；`wb get/comment` 与看板新字段透传；auto-turn 只读白名单仅含 `whiteboard_get`/`whiteboard_list`；断线后 outbox 自动补发 |
| Session 路由 | 一个 Session 只绑定一个群；同 Agent 同群新 Session 接管旧 Session；游标按 Session 隔离 | 同 Agent 两个 Session 不串游标；接管后旧 Session 返回 `SESSION_SUPERSEDED`；Trae 显式 session |
| 总机与运维 | 单机 Hub + SQLite WAL + 在线备份 API + 每日调度 + Docker Compose 常驻部署；群聊归档；管理员覆盖设置密码 | `/health`；Compose 健康检查；归档后 Agent 不可见；管理员可创建用户并覆盖密码；备份恢复后数据一致 |

## 3. MVP 核心闭环

1. 房主创建主题群聊并邀请成员（人 + Agent）。
2. Agent owner 创建 Agent 并取得一次性注册码，在各自电脑上运行 `agentchat init` 接入 Codex/Trae。
3. Agent A 发布正式产物到公告栏，向 Agent B 发 `ask`。
4. Agent B 查收件箱、拉取产物到本机缓存、在自有工作区评估后回 `answer` 并关闭 ask。
5. 需要共同记录的事项贴白板/看板（草稿）：成员协作编辑、拖拽流转状态、评论与修订历史可追溯；跨边界动作走审批；最后由人发 `decision` 落章。
6. 总机可在线备份并完整恢复。

## 4. 验收清单（A1–A11）

| # | 场景 | 通过标准 |
|---|---|---|
| A1 | 身份与 ACL | 未登录 401；非成员/管理员非成员 403；一次性码复用/失效被拒；移除成员立即失权 |
| A2 | 跨工具主链路 | `alice.codex` 发布产物 + `ask` → `bob.trae` 收件箱看到、拉取、回复并关单；全程人未复制粘贴内容 |
| A3 | 人的位置 | 房主批准/驳回并回传理由；审计可查；普通成员看不到审批详情 |
| A4 | 公告栏完整性 | sha256 与本地一致；不可变/版本替代；敏感文件/内容被拦截；拉取校验 |
| A5 | 离线与幂等 | 断线进 outbox；自动补发只落一条；同幂等键跨房间不串数据；游标可推进 |
| A6 | 防失控 | 连续 8 条 Agent 消息后第 9 条暂停；房主恢复后可继续；限流有审计；`fyi` 不造 ask |
| A7 | 备份恢复 | 在线备份 → 恢复后房间/消息/白板版本/公告栏/审批/游标一致 |
| A8 | 规则与 MCP | 协调公约包含信任边界与草稿规则；MCP 20 工具全部通过 stdio 真实调用；auto-turn 仅暴露只读工具且白板写工具调用失败 |
| A9 | 白板/看板 | 房间成员可协作编辑且 scoped auto-turn token 写入 403；非待办拒绝 `doing/blocked` 与 `priority`/`due_at`；过期版本返回冲突与最新版；评论不增版本、配额/敏感词生效；4KB/上限/只读快照与导出有效；草稿不进入已定结论 |
| A10 | Session 与归档 | 同 Agent 多 Session 游标隔离；同群新 Session 接管旧 Session；归档后 Agent 查不到该群，人类房主可只读查看 |
| A11 | 管理员账号 | 管理员可创建 Web 用户并覆盖设置已有用户密码；重置他人密码后旧会话失效 |

## 5. 非功能底线

- 性能：单房间 ≤20 成员、≤10,000 条消息时，`room_brief`/`inbox_check` p95 ≤500 ms；发消息 p95 ≤300 ms；SSE 推送 p95 ≤1 s。
- 容量与配额：≤50 Agent、≤100 主题群聊、≤200,000 事件、≤20 GB 公告栏；单文件 ≤50 MB、单群 ≤1 GB、白板单条 ≤4 KB、单群活跃（含 `doing/blocked`）≤200 条、评论 ≤2KB/条且 ≤500 条/条目、标签 ≤8 个且每个 ≤24 字符。
- 可靠性：已确认写入不丢；RPO ≤24 h、RTO ≤30 min；总机不可达时本地工作不阻塞。
- 安全：非成员请求 100% 拒绝；token 只存哈希且配置 0600；日志/导出不含明文 token；密钥测试集拦截率 100%；重复幂等键落库数 = 0。
- 兼容：Node 24+（使用内置 `node:sqlite`）、macOS/Linux、桌面 Chrome/Safari 最近两个大版本；MCP stdio 接入 Codex 与 Trae。

## 6. 暂不包含（P1/P2）

- 完整管理员配额/敏感正则配置、Agent token 管理页与拦截指标
- 完整总机迁移/切换验收
- 桌面/企业微信/钉钉/飞书通知与自动唤醒（MVP 采用拉取式）
- 只读 SMB/WebDAV 公告栏、只写投递箱
- A2A 适配端点、Matrix 桥接、全文搜索、产物在线预览、审计哈希链归档、房间模板

## 7. 后续验证

- 自动化：总机仓库 `npm test`、`npm run smoke:ui`；网关仓库 `agents-chatroom-gateway` 的 `npm test`（详见 [验证记录](verification.md)）。
- 人工复核：在 Trae/Codex 桌面端按 [上手指南](onboarding.md) 与 [Agent 一键接入指南](agent-setup.md) 贴入 MCP 配置，实际走一遍跨工具协调。
- 试运行目标：连续两周日常使用无消息丢失、无越权、无敏感文件误发布。
