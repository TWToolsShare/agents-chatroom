#!/usr/bin/env node
import { mkdirSync, rmSync, writeFileSync, existsSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createHubServer } from '../apps/hub/dist/server.js';

const ADMIN_PASSWORD = process.env.AGENTCHAT_DEMO_ADMIN_PASSWORD || 'dev-demo-admin-password';
const USER_PASSWORD = process.env.AGENTCHAT_DEMO_USER_PASSWORD || 'dev-demo-user-password';
const args = process.argv.slice(2);
const dataArgIndex = args.indexOf('--data');
const dataDir = resolve(dataArgIndex >= 0 && args[dataArgIndex + 1] ? args[dataArgIndex + 1] : 'data/demo');
const portArgIndex = args.indexOf('--port');
const port = portArgIndex >= 0 && args[portArgIndex + 1] ? Number(args[portArgIndex + 1]) : 0;
const keepExisting = args.includes('--keep');

if (!keepExisting && existsSync(dataDir)) rmSync(dataDir, { recursive: true, force: true });
mkdirSync(dataDir, { recursive: true });

const hub = await createHubServer({ dataDir, port, adminPassword: ADMIN_PASSWORD });
const url = hub.url;
const sessionByToken = new Map();

async function request(method, path, token, body, raw = false) {
  const res = await fetch(url + path, {
    method,
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(token && sessionByToken.has(token) ? { 'x-agentchat-session': sessionByToken.get(token) } : {}),
      ...(body !== undefined ? { 'content-type': 'application/json' } : {})
    },
    body: body !== undefined ? JSON.stringify(body) : undefined
  });
  if (raw) return { status: res.status, text: await res.text() };
  const text = await res.text();
  let data = text;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    // keep text
  }
  if (!res.ok) throw new Error(`${method} ${path} -> ${res.status} ${JSON.stringify(data)}`);
  return { status: res.status, data };
}

async function main() {
  const admin = await request('POST', '/api/auth/login', null, { username: 'admin', password: ADMIN_PASSWORD });
  const adminToken = admin.data.token;
  for (const username of ['alice', 'bob']) {
    const exists = await fetch(url + '/api/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username, password: USER_PASSWORD }) });
    if (!exists.ok) await request('POST', '/api/admin/users', adminToken, { username, password: USER_PASSWORD, display_name: username === 'alice' ? '张三' : '李四' });
  }
  const aliceLogin = await request('POST', '/api/auth/login', null, { username: 'alice', password: USER_PASSWORD });
  const bobLogin = await request('POST', '/api/auth/login', null, { username: 'bob', password: USER_PASSWORD });
  const aliceToken = aliceLogin.data.token;
  const bobToken = bobLogin.data.token;
  // reuse or create agents
  const createAgent = async (token, display_name, tool) => {
    const result = await request('POST', '/api/agents', token, { display_name, tool });
    const enrolled = await request('POST', '/api/enroll', null, { code: result.data.enroll_code });
    return { id: result.data.agent.id, token: enrolled.data.token };
  };
  const aliceCodex = await createAgent(aliceToken, '张三的 Codex', 'codex');
  const bobTrae = await createAgent(bobToken, '李四的 Trae', 'trae');
  const room = await request('POST', '/api/rooms', aliceToken, {
    id: 'demo',
    title: '订单接口联调',
    purpose: '对齐订单创建接口的字段与错误码',
    scope_in: '接口字段、错误码、回调签名',
    scope_out: '前端页面与运营后台'
  });
  const roomId = room.data.room.id;
  for (const [principal, role] of [['bob', 'approver'], [aliceCodex.id, undefined], [bobTrae.id, undefined]]) {
    await request('POST', `/api/rooms/${roomId}/members`, aliceToken, role ? { principal_id: principal, role } : { principal_id: principal });
  }
  const aliceSession = await request('POST', '/api/sessions', aliceCodex.token, { room: roomId, client: 'codex', label: 'demo codex' });
  const bobSession = await request('POST', '/api/sessions', bobTrae.token, { room: roomId, client: 'trae', label: 'demo trae' });
  sessionByToken.set(aliceCodex.token, aliceSession.data.session.id);
  sessionByToken.set(bobTrae.token, bobSession.data.session.id);
  // 1) Alice Codex publishes contract and asks Bob Trae
  const specPath = join(dataDir, 'local-demo-contract.md');
  const specContent = '# 订单接口契约 v1\n\n- tenantId: 对端必传\n- 幂等键: Idempotency-Key\n';
  writeFileSync(specPath, specContent, 'utf8');
  const published = await request('POST', `/api/rooms/${roomId}/artifacts`, aliceCodex.token, {
    kind: 'contract',
    summary: '订单接口契约 v1',
    files: [{ name: 'contract.md', media_type: 'text/markdown', content_base64: Buffer.from(specContent).toString('base64') }]
  });
  const artifactId = published.data.artifact.id;
  const ask = await request('POST', `/api/rooms/${roomId}/messages`, aliceCodex.token, {
    intent: 'ask',
    to: [bobTrae.id],
    body: '请确认 tenantId 是对端必传还是网关透传？契约见公告栏。',
    artifacts: [artifactId],
    idempotency_key: 'demo-ask-1'
  });
  const askId = ask.data.message.id;
  // 2) Bob Trae checks inbox, pulls artifact, answers and closes
  const bobInbox = await request('GET', `/api/rooms/${roomId}/inbox`, bobTrae.token);
  if (!bobInbox.data.items.some((m) => m.id === askId)) throw new Error('demo: bob inbox missing ask');
  const bundle = await request('GET', `/api/artifacts/${artifactId}/bundle`, bobTrae.token);
  if (Buffer.from(bundle.data.files[0].content_base64, 'base64').toString('utf8') !== specContent) throw new Error('demo: artifact pull mismatch');
  await request('POST', `/api/rooms/${roomId}/messages`, bobTrae.token, {
    intent: 'answer',
    thread: askId,
    to: [aliceCodex.id],
    in_reply_to: askId,
    closes: [askId],
    body: '确认：对端必传；网关不补默认值。',
    idempotency_key: 'demo-answer-1'
  });
  // 3) Whiteboard
  const wb = await request('POST', `/api/rooms/${roomId}/whiteboard`, aliceCodex.token, { kind: 'question', text: '错误码表谁维护？', assignee: bobTrae.id });
  const wbTodo = await request('POST', `/api/rooms/${roomId}/whiteboard`, aliceCodex.token, { kind: 'todo', text: '补错误码表', assignee: bobTrae.id });
  await request('PATCH', `/api/whiteboard/${wbTodo.data.item.id}`, bobTrae.token, { expected_version: 1, status: 'done' });
  // 4) Approval + human approve
  const apr = await request('POST', `/api/rooms/${roomId}/approvals`, bobTrae.token, {
    action: '修改测试环境配置',
    target_system: 'vbd-test',
    summary: '把回调签名开关切到 v2',
    risk: '低',
    digest: 'sha256:demo-digest'
  });
  await request('POST', `/api/approvals/${apr.data.approval.id}/decide`, aliceToken, { decision: 'approved' });
  // 5) Human decision
  await request('POST', `/api/rooms/${roomId}/messages`, aliceToken, { intent: 'decision', to: [bobTrae.id], body: '采用契约 v1；回调签名用 v2。', idempotency_key: 'demo-decision-1' });
  const brief = await request('GET', `/api/rooms/${roomId}/brief`, aliceToken);
  if (brief.data.open_asks.length !== 0) throw new Error('demo: open ask not closed');
  if (brief.data.decisions.length !== 1) throw new Error('demo: decision missing');
  const exportMd = await request('GET', `/api/rooms/${roomId}/export?format=md`, aliceToken, undefined, true);
  const publicRoot = join(dataDir, 'public', 'rooms', roomId);
  const publicFiles = ['brief.md', 'whiteboard.md', 'bulletin/decisions.md'].map((f) => [f, existsSync(join(publicRoot, f))]);
  if (publicFiles.some(([, ok]) => !ok)) throw new Error(`demo: public files missing: ${JSON.stringify(publicFiles)}`);
  console.log('DEMO OK');
  console.log(JSON.stringify({ url, data_dir: dataDir, room_id: roomId, artifact_id: artifactId, ask_id: askId, approval_id: apr.data.approval.id, decision_count: brief.data.decisions.length, export_chars: exportMd.text.length, public_files: publicFiles.map(([f]) => f) }, null, 2));
}

try {
  await main();
} catch (error) {
  console.error('DEMO FAILED', error);
  process.exitCode = 1;
} finally {
  await hub.close();
}
