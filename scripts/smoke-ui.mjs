#!/usr/bin/env node
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHubServer } from '../apps/hub/dist/server.js';

const ADMIN_PASSWORD = process.env.AGENTCHAT_SMOKE_ADMIN_PASSWORD || 'dev-smoke-admin-password';
const USER_PASSWORD = process.env.AGENTCHAT_SMOKE_USER_PASSWORD || 'dev-smoke-user-password';
const dataDir = mkdtempSync(join(tmpdir(), 'agents-chatroom-ui-'));
let hub;
try {
  hub = await createHubServer({ dataDir, port: 0, adminPassword: ADMIN_PASSWORD });
  const checks = [];
  const get = async (path, token) => fetch(hub.url + path, { headers: token ? { authorization: `Bearer ${token}` } : {} });
  const indexRes = await get('/');
  const index = await indexRes.text();
  checks.push(['GET / 200', indexRes.status === 200]);
  checks.push(['index 含标题', index.includes('agents-chatroom') && index.includes('app.js')]);
  const jsRes = await get('/app.js');
  const js = await jsRes.text();
  checks.push(['GET /app.js 200', jsRes.status === 200]);
  const markdownRes = await get('/markdown.js');
  const markdown = await markdownRes.text();
  checks.push(['GET /markdown.js 200', markdownRes.status === 200]);
  checks.push(['app.js 含主题群聊/白板/公告栏/审批', ['主题群聊', '白板', '公告栏', '审批'].every((s) => js.includes(s))]);
  checks.push([
    '内容展示接入安全 Markdown 渲染',
    js.includes("from './markdown.js'") &&
      js.includes('renderMarkdown(m.body)') &&
      js.includes('renderMarkdown(comment.body)') &&
      markdown.includes('hasMarkdownSyntax') &&
      markdown.includes('isSafeHref') &&
      markdown.includes('&lt;')
  ]);
  checks.push([
    'app.js 支持刷新后保持房间/页签（hash 路由）',
    js.includes('location.hash') && js.includes('#/rooms/') && js.includes("addEventListener('popstate'") && js.includes("addEventListener('hashchange'")
  ]);
  checks.push([
    'app.js 聊天页自动刷新（3 秒轮询 + 隐藏暂停 + 保留输入）',
    js.includes('startChatAutoRefresh') && js.includes('refreshChatSilently') && js.includes("addEventListener('visibilitychange'") && js.includes('chat-messages') && js.includes('3000')
  ]);
  checks.push([
    'app.js 白板/看板视图与拖拽/状态切换',
    ['whiteboardView', 'renderWhiteboardView', 'wb-board', 'data-wb-column', 'data-wb-status-select', 'wb-status-select'].every((s) => js.includes(s))
  ]);
  checks.push([
    'app.js 协作评论/历史/冲突与 UTC+8 截止时间',
    ['wb-comment-form', 'whiteboard_commented', '变更历史', 'VERSION_CONFLICT', 'isoToShanghaiInput', 'shanghaiInputToIso', 'refreshWhiteboardSilently'].every((s) => js.includes(s))
  ]);
  checks.push([
    'app.js 白板视图持久化/草稿版本保护/房间只读刷新',
    ['sessionStorage', 'saveWhiteboardUi', 'loadWhiteboardUi', 'wbDirty', 'wbVer', 'room_archived'].every((s) => js.includes(s))
  ]);
  const cssRes = await get('/style.css');
  checks.push(['GET /style.css 200', cssRes.status === 200]);
  const css = await cssRes.text();
  checks.push([
    'style.css 看板四列/拖拽/评论详情样式',
    ['.wb-board', '.wb-column', '.wb-column.drag-over', '.wb-card', '.wb-comment-form', '.wb-history'].every((s) => css.includes(s))
  ]);
  const unauth = await get('/api/rooms');
  checks.push(['未登录 /api/rooms → 401', unauth.status === 401]);
  const loginRes = await fetch(hub.url + '/api/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: 'admin', password: ADMIN_PASSWORD }) });
  const login = await loginRes.json();
  checks.push(['管理员登录', loginRes.status === 200 && Boolean(login.token)]);
  const token = login.token;
  const created = await fetch(hub.url + '/api/admin/users', { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ username: 'smokeuser', password: USER_PASSWORD, display_name: 'Smoke User' }) });
  checks.push(['管理员创建用户', created.status === 201]);
  const login2Res = await fetch(hub.url + '/api/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: 'smokeuser', password: USER_PASSWORD }) });
  const login2 = await login2Res.json();
  const rooms = await get('/api/rooms', login2.token);
  checks.push(['成员读取 /api/rooms', rooms.status === 200]);
  try {
    const sseController = new AbortController();
    const sseRes = await fetch(hub.url + '/api/events?token=' + encodeURIComponent(login2.token), { headers: { accept: 'text/event-stream' }, signal: sseController.signal });
    const reader = sseRes.body.getReader();
    const first = await reader.read();
    const firstText = first.value ? new TextDecoder().decode(first.value) : '';
    checks.push(['SSE /api/events ready', sseRes.status === 200 && firstText.includes('event: ready')]);
    sseController.abort();
  } catch (error) {
    checks.push(['SSE /api/events ready', false]);
  }
  const agent = await fetch(hub.url + '/api/agents', { method: 'POST', headers: { authorization: `Bearer ${login2.token}`, 'content-type': 'application/json' }, body: JSON.stringify({ display_name: 'Smoke Agent', tool: 'codex' }) });
  const agentJson = await agent.json();
  checks.push(['创建 Agent 返回一次性注册码', agent.status === 201 && Boolean(agentJson.enroll_code)]);
  const failed = checks.filter(([, ok]) => !ok);
  for (const [name, ok] of checks) process.stdout.write(`${ok ? 'PASS' : 'FAIL'} ${name}\n`);
  if (failed.length) {
    process.stderr.write(`UI smoke failed: ${failed.map(([n]) => n).join(', ')}\n`);
    process.exitCode = 1;
  } else {
    process.stdout.write(`UI SMOKE OK (${checks.length} checks)\n`);
  }
} finally {
  if (hub) await hub.close();
  rmSync(dataDir, { recursive: true, force: true });
}
