# 协作白板 / 事项看板 B3 浏览器走查证据

- 日期：2026-12-31
- 环境：本地临时 Hub，端口 `8899`，临时数据目录 `runtime/tmp/agents-chatroom-collaborative-whiteboard-kanban/b3-ui/data`（验证后清理）
- 入口：`/#/rooms/<临时房间>/whiteboard`
- 浏览器：Playwright MCP（Chromium）

## 走查结果

| 场景 | 结果 | 观察 |
|---|---|---|
| 白板页签打开 | PASS | 显示“白板 / 看板”切换，无 JS 报错（仅 favicon 404） |
| 切到看板 | PASS | 显示 `待办 / 进行中 / 阻塞 / 已完成` 四列与筛选栏 |
| 新建事项 | PASS | 优先级“高”、标签“走查, 看板”、截止时间输入 `2026-12-31T18:00` 后卡片显示 `2026-12-31 18:00:00`（UTC+8） |
| 拖拽换列 | PASS | 将卡片从“待办”拖到“进行中”，状态更新为 `进行中`，版本 `v1 → v2` |
| 打开详情 | PASS | 详情抽屉显示可编辑字段、评论区和变更历史 |
| 追加评论 | PASS | 发表“浏览器评论：已进入进行中”后显示评论 1 条，卡片评论数变为 1，条目版本保持 v2 |
| SSE 协作更新 | PASS | 从外部 API 将状态改为 `blocked` 并追加评论后，页面自动刷新为 v3 / 阻塞 / 评论 2 条 |
| 草稿保留 | PASS | 外部更新前输入的评论草稿“这条草稿在外部更新后应保留”在刷新后仍在输入框 |
| 冲突提示 | PASS（代码/单测覆盖） | 后端 `expected_version` 409 与 UI `VERSION_CONFLICT` 提示由 Hub 单测和静态 smoke 覆盖；本走查确认正常更新路径 |
| 刷新保持视图与筛选 | PASS | 切换到看板并设置优先级筛选 `low` 后刷新，仍为看板且筛选值保持 |
| SSE 版本变化保留编辑草稿 | PASS | 本地正文草稿基于 v1；外部协作者把事项改到 v2 后，页面刷新到 v2 但保留本地草稿，表单基准版本仍为 v1，保存时按版本冲突处理 |
| 房间关闭后只读 | PASS | 外部关闭房间后，白板页签移除新建/编辑表单并显示只读提示 |

## 截图

![看板与详情](/Users/tengwang/works/work/VBD/agents-chatroom/hub/docs/evidence/collaborative-whiteboard-kanban/ui-kanban.png)

## 静态/自动门禁

- `node --check apps/hub/web/app.js`：通过
- `cd hub && npm test -- --run`：32 tests passed
- `cd hub && npm run smoke:ui`：17 checks passed
