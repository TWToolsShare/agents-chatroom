# 协作白板 / 事项看板 0.4.0 最终核验证据

- 日期：2026-12-31
- 范围：B7-2 跨仓最终核验（协议 0.4.0）
- 关联文档：[升级到 0.4.0](../../upgrade-0.4.0.md)、[验证记录](../../verification.md)、[B3 浏览器走查](playwright-b3-2026-12-31.md)

## 最终门禁结果

| 命令 | 结果 |
|---|---|
| `diff hub/packages/protocol/src/index.ts gateway/packages/protocol/src/index.ts` | 源码一致（`PROTOCOL_VERSION = 0.4.0`）；协议测试文件亦一致 |
| `cd hub && npm test -- --run` | **32/32 通过**（protocol 4、hub 14、whiteboard 2、session 3、attention 9） |
| `cd hub && npm run smoke:ui` | **17 项通过**（白板/看板视图、评论/历史/冲突/UTC+8、视图持久化与草稿版本保护、只读刷新） |
| `cd gateway && npm test -- --run` | **37/37 通过**（protocol 4、gateway CLI/MCP 5、watch/auto-turn/隔离 28）；MCP stdio `tools/list` **20 工具**，auto-turn **14 个只读工具** |
| 独立 Playwright 真实浏览器回归（临时 Hub + Chromium，时区 `America/Los_Angeles`） | **53/53 通过**，无 pageerror / 非预期 console.error |

## 浏览器回归覆盖

- 白板/看板切换；待办四列（待办/进行中/阻塞/已完成）与已取消归档恢复；HTML5 拖拽与状态下拉。
- 新建待办 `priority/due_at/labels`、UTC+8 截止时间跨日转换（`2027-01-01T00:30` ↔ `2026-12-31T16:30:00.000Z`）。
- 详情编辑、评论、修订历史与字段差异；评论不增加条目版本；非待办仅 `open/done/dropped` 且无追踪字段。
- SSE 评论与外部更新保留未提交正文/负责人/评论草稿及编辑起始版本；过期草稿提交 `409 VERSION_CONFLICT` 提示并刷新最新版；拖拽冲突不移动本地卡片。
- 筛选（负责人/优先级/逾期/已取消）、刷新保持看板+筛选、390px 窄屏、关闭房间后当前页与其他成员页转只读。

## 原始日志

- `runtime/tmp/agents-chatroom-collaborative-whiteboard-kanban/b7-rev/hub-final.log`
- `runtime/tmp/agents-chatroom-collaborative-whiteboard-kanban/b7-rev/gateway-final.log`
- `runtime/tmp/agents-chatroom-collaborative-whiteboard-kanban/b7-rev/final-browser.log`
- `runtime/tmp/agents-chatroom-collaborative-whiteboard-kanban/b3-rev/rev-ui.mjs`（独立浏览器脚本；`rerun-b3-rev.log` 为 53/53 重审日志）

> `runtime/tmp/` 为不入库临时目录；按计划 CP-5 收尾时由用户确认是否清理。
