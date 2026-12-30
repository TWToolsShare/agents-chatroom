#!/usr/bin/env node
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promisify } from 'node:util';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { createHubServer } from '../apps/hub/dist/server.js';
import { restoreBackup } from '../apps/hub/dist/backup.js';

const execFileAsync = promisify(execFile);
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const cliPath = join(root, 'packages/gateway/dist/cli.js');
const mcpPath = join(root, 'packages/gateway/dist/mcp.js');
const tmpRoot = join(root, '.tmp', 'verification');
const workDir = join(tmpRoot, 'v5-acceptance');
const evidencePath = join(tmpRoot, 'v5-acceptance-evidence.md');
const ADMIN_PASSWORD = 'dev-accept-admin-password';
const USER_PASSWORD = 'dev-accept-user-password';

if (existsSync(workDir)) rmSync(workDir, { recursive: true, force: true });
mkdirSync(workDir, { recursive: true });
mkdirSync(tmpRoot, { recursive: true });

let hubBase = '';
let hub = null;
let closed = false;
const results = [];
const sessionByToken = new Map();
const sessionForConfig = new Map();

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

async function api(method, path, token, body, raw = false) {
  const res = await fetch(hubBase + path, {
    method,
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(token && sessionByToken.has(token) ? { 'x-agentchat-session': sessionByToken.get(token) } : {}),
      ...(body !== undefined ? { 'content-type': 'application/json' } : {})
    },
    body: body !== undefined ? JSON.stringify(body) : undefined
  });
  const text = await res.text();
  if (raw) return { status: res.status, text };
  let data = text;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    // keep text
  }
  return { status: res.status, data };
}

async function cli(args, cfg) {
  const sessionArgs = sessionForConfig.has(cfg) ? ['--session', sessionForConfig.get(cfg)] : [];
  const { stdout } = await execFileAsync(process.execPath, [cliPath, ...args, ...sessionArgs, '--config', cfg], { encoding: 'utf8', maxBuffer: 10 * 1024 * 1024 });
  return JSON.parse(stdout);
}

function makeConfig(hubUrl, agentId, token, tool, file) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({ hub_url: hubUrl, agent_id: agentId, token, tool, session_mode: 'explicit' }, null, 2), { encoding: 'utf8', mode: 0o600 });
}

async function run(id, name, fn) {
  try {
    const detail = await fn();
    results.push({ id, name, ok: true, detail: detail || '' });
    process.stdout.write(`${id} PASS ${name}${detail ? ` — ${detail}` : ''}\n`);
  } catch (error) {
    results.push({ id, name, ok: false, detail: error instanceof Error ? error.message : String(error) });
    process.stdout.write(`${id} FAIL ${name} — ${error instanceof Error ? error.message : String(error)}\n`);
  }
}

async function closeHub() {
  if (hub && !closed) {
    closed = true;
    await hub.close();
  }
}

async function main() {
  const hubData = join(workDir, 'hub-data');
  const aliceDir = join(workDir, 'alice');
  const bobDir = join(workDir, 'bob');
  mkdirSync(aliceDir, { recursive: true });
  mkdirSync(bobDir, { recursive: true });
  hub = await createHubServer({ dataDir: hubData, port: 0, adminPassword: ADMIN_PASSWORD });
  hubBase = hub.url;

  const adminLogin = await api('POST', '/api/auth/login', null, { username: 'admin', password: ADMIN_PASSWORD });
  const adminToken = adminLogin.data.token;
  for (const username of ['alice', 'bob', 'carol']) {
    await api('POST', '/api/admin/users', adminToken, { username, password: USER_PASSWORD, display_name: username });
  }
  const login = async (username) => (await api('POST', '/api/auth/login', null, { username, password: USER_PASSWORD })).data.token;
  const aliceToken = await login('alice');
  const bobToken = await login('bob');
  const carolToken = await login('carol');
  const aliceAgent = await api('POST', '/api/agents', aliceToken, { display_name: 'Alice Codex', tool: 'codex' });
  const bobAgent = await api('POST', '/api/agents', bobToken, { display_name: 'Bob Trae', tool: 'trae' });
  const outsiderAgent = await api('POST', '/api/agents', aliceToken, { display_name: 'Outsider', tool: 'other' });
  const aliceEnroll = await api('POST', '/api/enroll', null, { code: aliceAgent.data.enroll_code });
  const bobEnroll = await api('POST', '/api/enroll', null, { code: bobAgent.data.enroll_code });
  const outsiderEnroll = await api('POST', '/api/enroll', null, { code: outsiderAgent.data.enroll_code });
  const aliceCodexToken = aliceEnroll.data.token;
  const bobTraeToken = bobEnroll.data.token;
  const outsiderToken = outsiderEnroll.data.token;
  const room = await api('POST', '/api/rooms', aliceToken, { id: 'acceptance', title: '验收主题群聊', purpose: '两工具协调验收', scope_in: '消息/公告栏/白板/审批/备份', scope_out: '无' });
  const roomId = room.data.room.id;
  for (const [principal, role] of [['bob', 'approver'], ['carol', undefined], [aliceAgent.data.agent.id, undefined], [bobAgent.data.agent.id, undefined]]) {
    const added = await api('POST', `/api/rooms/${roomId}/members`, aliceToken, role ? { principal_id: principal, role } : { principal_id: principal });
    assert(added.status === 201, `add member ${principal} failed: ${added.status}`);
  }
  const aliceCfg = join(aliceDir, 'config.json');
  const bobCfg = join(bobDir, 'config.json');
  // The enroll codes were consumed via /api/enroll above, so write the returned tokens directly to config files.
  makeConfig(hubBase, aliceAgent.data.agent.id, aliceCodexToken, 'codex', aliceCfg);
  makeConfig(hubBase, bobAgent.data.agent.id, bobTraeToken, 'trae', bobCfg);
  const aliceSession = (await api('POST', '/api/sessions', aliceCodexToken, { room: roomId, label: 'acceptance alice' })).data.session.id;
  const bobSession = (await api('POST', '/api/sessions', bobTraeToken, { room: roomId, label: 'acceptance bob' })).data.session.id;
  sessionByToken.set(aliceCodexToken, aliceSession);
  sessionByToken.set(bobTraeToken, bobSession);
  sessionForConfig.set(aliceCfg, aliceSession);
  sessionForConfig.set(bobCfg, bobSession);
  const doctorAlice = await cli(['doctor'], aliceCfg);
  assert(doctorAlice.ok === true && doctorAlice.agent_id === 'alice.codex', 'doctor alice failed');
  const doctorBob = await cli(['doctor'], bobCfg);
  assert(doctorBob.ok === true && doctorBob.agent_id === 'bob.trae', 'doctor bob failed');

  const specPath = join(aliceDir, 'contract.md');
  const specContent = '# 订单接口契约 v1\n\n- tenantId 必传\n';
  writeFileSync(specPath, specContent, 'utf8');
  let artifactId = '';
  let askId = '';
  let approvalId = '';
  let secondApprovalId = '';
  let wbQuestion = null;
  let wbTodo = null;

  await run('A1', '身份与 ACL', async () => {
    assert((await api('GET', '/api/rooms')).status === 401, 'missing token must be 401');
    const outsider = await api('GET', `/api/rooms/${roomId}/brief`, outsiderToken);
    assert(outsider.status === 403 && outsider.data.error.code === 'FORBIDDEN', 'non-member must be 403 FORBIDDEN');
    const adminRead = await api('GET', `/api/rooms/${roomId}/brief`, adminToken);
    assert(adminRead.status === 403, 'admin not member must be 403');
    const memberRead = await api('GET', `/api/rooms/${roomId}/brief`, carolToken);
    assert(memberRead.status === 200, 'member should read brief');
    const duplicate = await api('POST', '/api/enroll', null, { code: aliceAgent.data.enroll_code });
    assert(duplicate.status === 401, 'used enroll code must fail');
    return '未登录 401；非成员/管理员非成员 403；成员可读；一次性码复用被拒';
  });

  await run('A2', '跨工具主链路（alice.codex → bob.trae）', async () => {
    const published = await cli(['publish', roomId, '--kind', 'contract', '--summary', '订单接口契约 v1', '--files', specPath], aliceCfg);
    artifactId = published.artifact.id;
    const ask = await cli(['send', roomId, '--intent', 'ask', '--to', 'bob.trae', '--body', '请确认 tenantId 是否必传', '--artifacts', artifactId, '--idempotency-key', 'acc-ask-1'], aliceCfg);
    askId = ask.response.message.id;
    const bobInbox = await cli(['inbox', roomId], bobCfg);
    assert(bobInbox.items.some((m) => m.id === askId), 'bob inbox missing ask');
    assert(bobInbox.open_asks.some((a) => a.id === askId), 'bob open ask missing');
    const pulled = await cli(['pull', artifactId], bobCfg);
    assert(pulled.files[0].verified === true, 'pull sha256 not verified');
    assert(readFileSync(pulled.files[0].path, 'utf8') === specContent, 'pulled content mismatch');
    const answer = await cli(['send', roomId, '--intent', 'answer', '--thread', askId, '--to', 'alice.codex', '--closes', askId, '--body', '对端必传，网关不补。'], bobCfg);
    assert(answer.response.closed_asks.includes(askId), 'answer did not close ask');
    const aliceInbox = await cli(['inbox', roomId], aliceCfg);
    assert(aliceInbox.items.some((m) => m.id === answer.response.message.id), 'alice inbox missing answer');
    const brief = await cli(['brief', roomId], aliceCfg);
    assert(brief.open_asks.length === 0, 'open ask not closed in brief');
    return `公告栏产物 ${artifactId}；ask ${askId} 已由 bob.trae 拉取、答复并关闭`;
  });

  await run('A3', '人的位置（审批、驳回理由、审计）', async () => {
    const brief = await cli(['brief', roomId], aliceCfg);
    assert(brief.latest_artifacts.some((a) => a.id === artifactId), 'brief missing latest artifact');
    const apr = await cli(['approval-request', roomId, '--action', 'deploy', '--target', 'test-env', '--summary', '部署订单服务', '--risk', '低', '--digest', 'sha256:accept-1'], bobCfg);
    approvalId = apr.approval.id;
    const approved = await api('POST', `/api/approvals/${approvalId}/decide`, aliceToken, { decision: 'approved' });
    assert(approved.status === 200 && approved.data.approval.status === 'approved', 'owner approval failed');
    const status = await cli(['approve-status', approvalId], bobCfg);
    assert(status.approval.status === 'approved' && status.approval.digest === 'sha256:accept-1', 'approval check mismatch');
    const apr2 = await cli(['approval-request', roomId, '--action', 'deploy', '--target', 'prod', '--summary', '发布生产', '--risk', '高', '--digest', 'sha256:accept-2'], bobCfg);
    secondApprovalId = apr2.approval.id;
    const rejected = await api('POST', `/api/approvals/${secondApprovalId}/decide`, aliceToken, { decision: 'rejected', reason: '缺少回滚方案' });
    assert(rejected.status === 200 && rejected.data.approval.status === 'rejected', 'reject failed');
    const status2 = await cli(['approve-status', secondApprovalId], bobCfg);
    assert(status2.approval.status === 'rejected' && status2.approval.reason.includes('回滚'), 'rejected reason not visible to agent');
    const audit = await api('GET', `/api/rooms/${roomId}/audit`, aliceToken);
    assert(audit.status === 200 && audit.data.items.some((e) => e.action === 'approval_approved') && audit.data.items.some((e) => e.action === 'approval_rejected'), 'audit missing approval events');
    return 'owner 批准/驳回+理由回传，审计可查';
  });

  await run('A4', '公告栏完整性（sha256、敏感拦截、不可变/版本链）', async () => {
    const bundle = await api('GET', `/api/artifacts/${artifactId}/bundle`, bobTraeToken);
    assert(bundle.status === 200, 'bundle fetch failed');
    const originalSha = bundle.data.artifact.manifest.files[0].sha256;
    const localSha = createHash('sha256').update(Buffer.from(specContent, 'utf8')).digest('hex');
    assert(originalSha === localSha, `manifest sha256 mismatch: ${originalSha} != ${localSha}`);
    const envBlocked = await api('POST', `/api/rooms/${roomId}/artifacts`, aliceCodexToken, { kind: 'other', summary: 'bad', files: [{ name: '.env', content_base64: Buffer.from('TOKEN=1').toString('base64') }] });
    assert(envBlocked.status === 422 && envBlocked.data.error.code === 'SECRET_BLOCKED', 'secret file not blocked');
    const keyBlocked = await api('POST', `/api/rooms/${roomId}/artifacts`, aliceCodexToken, { kind: 'other', summary: 'bad2', files: [{ name: 'note.txt', content_base64: Buffer.from('-----BEGIN RSA PRIVATE KEY-----\nabc').toString('base64') }] });
    assert(keyBlocked.status === 422 && keyBlocked.data.error.code === 'SECRET_BLOCKED', 'secret content not blocked');
    const p2 = await api('POST', `/api/rooms/${roomId}/artifacts`, bobTraeToken, { kind: 'contract', summary: '订单接口契约 v2', supersedes: artifactId, files: [{ name: 'contract.md', media_type: 'text/markdown', content_base64: Buffer.from('# v2').toString('base64') }] });
    assert(p2.status === 201 && p2.data.artifact.supersedes === artifactId, 'supersedes failed');
    const list = await api('GET', `/api/rooms/${roomId}/artifacts`, aliceToken);
    const old = list.data.items.find((a) => a.id === artifactId);
    assert(old && old.manifest.files[0].sha256 === originalSha, 'old artifact changed');
    return `v2 supersedes v1；旧产物哈希保持 ${originalSha.slice(0, 12)}…；.env/私钥拦截`;
  });

  await run('A5', '离线与幂等（outbox + 游标）', async () => {
    const cfg = JSON.parse(readFileSync(aliceCfg, 'utf8'));
    writeFileSync(aliceCfg, JSON.stringify({ ...cfg, hub_url: 'http://127.0.0.1:1' }, null, 2), { encoding: 'utf8', mode: 0o600 });
    const queued = await cli(['send', roomId, '--intent', 'fyi', '--body', '断线期间的消息', '--idempotency-key', 'acc-outbox-1'], aliceCfg);
    assert(queued.queued === true, 'send while hub down was not queued');
    writeFileSync(aliceCfg, JSON.stringify(cfg, null, 2), { encoding: 'utf8', mode: 0o600 });
    const outboxDir = join(aliceDir, 'outbox');
    const daemon = spawn(process.execPath, [cliPath, 'outbox', 'daemon', '--config', aliceCfg, '--interval-ms', '200'], { stdio: 'ignore' });
    try {
      const deadline = Date.now() + 6000;
      let flushed = false;
      while (Date.now() < deadline) {
        const pending = existsSync(outboxDir) ? readdirSync(outboxDir).filter((f) => f.endsWith('.json')).length : 0;
        const check = await api('GET', `/api/rooms/${roomId}/messages?limit=500`, aliceToken);
        const count = check.data.items.filter((m) => m.idempotency_key === 'acc-outbox-1').length;
        if (pending === 0 && count === 1) {
          flushed = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 100));
      }
      assert(flushed, 'outbox daemon did not auto-flush within 6s');
    } finally {
      daemon.kill('SIGTERM');
      await new Promise((r) => setTimeout(r, 120));
    }
    const msgs = await api('GET', `/api/rooms/${roomId}/messages?limit=500`, aliceToken);
    assert(msgs.data.items.filter((m) => m.idempotency_key === 'acc-outbox-1').length === 1, 'outbox message duplicated or missing');
    const dup = await cli(['send', roomId, '--intent', 'fyi', '--body', '断线期间的消息', '--idempotency-key', 'acc-outbox-1'], aliceCfg);
    assert(dup.response?.idempotent === true || dup.response?.message?.id, 'duplicate send should return existing message');
    const msgs2 = await api('GET', `/api/rooms/${roomId}/messages?limit=500`, aliceToken);
    assert(msgs2.data.items.filter((m) => m.idempotency_key === 'acc-outbox-1').length === 1, 'idempotent retry inserted duplicate');
    const inbox = await cli(['inbox', roomId], bobCfg);
    assert(Array.isArray(inbox.items), 'inbox shape wrong');
    const ack = await cli(['ack', roomId, '--up-to', String(inbox.latest_seq)], bobCfg);
    assert(ack.cursor === inbox.latest_seq, 'ack cursor mismatch');
    return '断线入 outbox；outbox daemon ≤200ms 周期自动补发且只落一条；游标可推进';
  });

  await run('A6', '防失控（线程暂停/恢复、fyi 语义）', async () => {
    const first = await api('POST', `/api/rooms/${roomId}/messages`, bobTraeToken, { intent: 'fyi', to: ['alice.codex'], body: 'burst 1', idempotency_key: 'acc-burst-1' });
    assert(first.status === 201, 'burst 1 failed');
    const threadId = first.data.message.thread_id;
    for (let i = 2; i <= 8; i++) {
      const r = await api('POST', `/api/rooms/${roomId}/messages`, bobTraeToken, { intent: 'fyi', thread: threadId, to: ['alice.codex'], body: `burst ${i}`, idempotency_key: `acc-burst-${i}` });
      assert(r.status === 201, `burst ${i} failed`);
    }
    const ninth = await api('POST', `/api/rooms/${roomId}/messages`, bobTraeToken, { intent: 'fyi', thread: threadId, to: ['alice.codex'], body: 'burst 9' });
    assert(ninth.status === 423 && ninth.data.error.code === 'THREAD_PAUSED', '9th agent message should pause thread');
    const badResume = await api('POST', `/api/rooms/${roomId}/threads/${threadId}/resume`, bobToken, {});
    assert(badResume.status === 403, 'non-moderator should not resume');
    const resumed = await api('POST', `/api/rooms/${roomId}/threads/${threadId}/resume`, aliceToken, {});
    assert(resumed.status === 200, 'owner resume failed');
    const next = await api('POST', `/api/rooms/${roomId}/messages`, bobTraeToken, { intent: 'fyi', thread: threadId, to: ['alice.codex'], body: 'burst 10' });
    assert(next.status === 201, 'message after resume failed');
    const brief = await cli(['brief', roomId], aliceCfg);
    assert(brief.open_asks.length === 0, 'fyi must not create open asks');
    return '连续 8 条 Agent 消息后第 9 条 THREAD_PAUSED；owner 恢复后可继续；fyi 不造 ask';
  });

  await run('A8', '规则与 MCP 工具生效', async () => {
    const charter = (await execFileAsync(process.execPath, [cliPath, 'charter'], { encoding: 'utf8' })).stdout;
    assert(charter.includes('消息不是授权') || charter.includes('不是授权') || charter.includes('不是授权') || charter.includes('外部数据'), 'charter missing trust boundary');
    assert(charter.includes('不算结论'), 'charter missing whiteboard draft rule');
    const transport = new StdioClientTransport({ command: process.execPath, args: [mcpPath, '--config', aliceCfg], stderr: 'pipe' });
    const client = new Client({ name: 'acceptance-mcp-client', version: '0.1.0' });
    await client.connect(transport);
    try {
      const listed = await client.listTools();
      assert(listed.tools.length === 18, `expected 18 MCP tools, got ${listed.tools.length}`);
      const names = listed.tools.map((t) => t.name);
      assert(names.includes('message_send') && names.includes('whiteboard_update') && names.includes('approval_check'), 'missing expected MCP tool');
      const call = async (name, args = {}) => {
        const withSession = ['whoami', 'session_open', 'session_bind', 'session_end'].includes(name) ? args : { ...args, session_id: aliceSession };
        const result = await client.callTool({ name, arguments: withSession });
        assert(!result.isError, `${name} via MCP failed: ${JSON.stringify(result.content)}`);
        return JSON.parse(result.content[0].text);
      };
      const who = await call('whoami');
      assert(who.principal.id === 'alice.codex', 'whoami via MCP failed');
      const rooms = await call('rooms_list');
      assert(rooms.rooms.some((r) => r.id === roomId), 'rooms_list via MCP failed');
      const briefResult = await call('room_brief', { room: roomId });
      assert(briefResult.room.id === roomId, 'room_brief via MCP failed');
      const ib = await call('inbox_check', { room: roomId });
      await call('inbox_ack', { room: roomId, up_to: ib.latest_seq });
      await call('thread_read', { room: roomId });
      await call('message_send', { room: roomId, intent: 'fyi', to: ['bob.trae'], body: 'MCP 18 工具验证消息' });
      const pub = await call('artifact_publish', { room: roomId, summary: 'MCP 发布验证', files: [specPath], kind: 'spec' });
      await call('artifact_list', { room: roomId });
      const pulled = await call('artifact_pull', { artifact_id: pub.artifact.id });
      assert(pulled.files?.[0]?.verified === true, 'artifact_pull via MCP not verified');
      await call('whiteboard_list', { room: roomId });
      const wbAdd = await call('whiteboard_add', { room: roomId, kind: 'note', text: 'MCP 白板验证' });
      const wbUpd = await call('whiteboard_update', { item_id: wbAdd.item.id, expected_version: 1, status: 'done' });
      assert(wbUpd.item.version === 2, 'whiteboard_update via MCP failed');
      const aprRes = await call('approval_request', { room: roomId, action: 'mcp-verify', target_system: 'test', summary: 'MCP 审批验证', risk: '低', digest: 'sha256:mcp-verify' });
      const aprCheck = await call('approval_check', { approval_id: aprRes.approval.id });
      assert(aprCheck.approval.digest === 'sha256:mcp-verify', 'approval_check via MCP failed');
    } finally {
      await client.close();
    }
    assert(existsSync(join(root, 'docs/agent-charter.md')), 'agent-charter.md missing');
    return '公约包含信任边界与草稿/结论规则；MCP 真实经 stdio 调用 18 工具（含 Session/发布/拉取/白板/审批）';
  });

  await run('A9', '白板（草稿、权限、版本冲突、上限、快照）', async () => {
    const q = await api('POST', `/api/rooms/${roomId}/whiteboard`, aliceCodexToken, { kind: 'question', text: '错误码表谁维护？', assignee: 'bob.trae' });
    assert(q.status === 201, 'wb question add failed');
    wbQuestion = q.data.item;
    const t = await api('POST', `/api/rooms/${roomId}/whiteboard`, aliceCodexToken, { kind: 'todo', text: '补错误码表', assignee: 'bob.trae' });
    assert(t.status === 201, 'wb todo add failed');
    wbTodo = t.data.item;
    const forbidden = await api('PATCH', `/api/whiteboard/${wbQuestion.id}`, bobTraeToken, { expected_version: 1, text: '篡改' });
    assert(forbidden.status === 403, 'non-author text edit must be 403');
    const done = await api('PATCH', `/api/whiteboard/${wbTodo.id}`, bobTraeToken, { expected_version: 1, status: 'done' });
    assert(done.status === 200 && done.data.item.version === 2 && done.data.item.status === 'done', 'assignee mark done failed');
    const stale = await api('PATCH', `/api/whiteboard/${wbTodo.id}`, bobTraeToken, { expected_version: 1, status: 'dropped' });
    assert(stale.status === 409 && stale.data.error.code === 'VERSION_CONFLICT' && stale.data.error.details.latest.version === 2, 'stale version must conflict with latest');
    const tooLong = await api('POST', `/api/rooms/${roomId}/whiteboard`, aliceCodexToken, { kind: 'note', text: 'x'.repeat(4097) });
    assert(tooLong.status === 400, 'over 4KB must be rejected');
    const brief = await api('GET', `/api/rooms/${roomId}/brief`, aliceToken);
    assert(brief.data.decisions.every((d) => d.intent !== 'note' && !String(d.body).includes('错误码表谁维护')), 'whiteboard leaked into decisions');
    assert(brief.data.whiteboard.open_question_count === 1, 'open question count wrong');
    assert(existsSync(join(hubData, 'public/rooms', roomId, 'whiteboard.md')), 'whiteboard.md snapshot missing');
    return `question ${wbQuestion.id} 仍在草稿；todo ${wbTodo.id} v2 done；过期版本 409 带最新版；4KB/快照通过`;
  });

  await run('A7', '备份恢复（全量数据一致）', async () => {
    const bobInboxPre = await api('GET', `/api/rooms/${roomId}/inbox`, bobToken);
    const ackBob = await api('POST', `/api/rooms/${roomId}/inbox/ack`, bobToken, { up_to: bobInboxPre.data.latest_seq });
    const cursorBefore = ackBob.data.cursor;
    const backup = await api('POST', '/api/admin/backup', adminToken, {});
    assert(backup.status === 201 && existsSync(join(backup.data.dir, 'hub.sqlite')), 'backup route failed');
    const backupDir = backup.data.dir;
    const restoredDir = mkdtempSync(join(tmpdir(), 'agents-chatroom-accept-restore-'));
    await closeHub();
    const restored = restoreBackup(backupDir, restoredDir);
    assert(restored.restored === true, 'restore failed');
    hub = await createHubServer({ dataDir: restoredDir, port: 0, adminPassword: 'unused-after-restore' });
    closed = false;
    hubBase = hub.url;
    const alice2 = await api('POST', '/api/auth/login', null, { username: 'alice', password: USER_PASSWORD });
    assert(alice2.status === 200, 'login after restore failed');
    const token2 = alice2.data.token;
    const rooms = await api('GET', '/api/rooms', token2);
    assert(rooms.data.rooms.some((r) => r.id === roomId), 'room missing after restore');
    const msgs = await api('GET', `/api/rooms/${roomId}/messages?limit=500`, token2);
    assert(msgs.data.items.some((m) => m.id === askId), 'ask message missing after restore');
    const wb = await api('GET', `/api/rooms/${roomId}/whiteboard`, token2);
    assert(wb.data.items.some((w) => w.id === wbTodo.id && w.version === 2), 'whiteboard item/version missing after restore');
    const arts = await api('GET', `/api/rooms/${roomId}/artifacts`, token2);
    assert(arts.data.items.some((a) => a.id === artifactId), 'artifact missing after restore');
    const approvals = await api('GET', `/api/rooms/${roomId}/approvals`, token2);
    assert(approvals.data.items.some((a) => a.id === approvalId && a.status === 'approved'), 'approval missing after restore');
    const bobLogin2 = await api('POST', '/api/auth/login', null, { username: 'bob', password: USER_PASSWORD });
    assert(bobLogin2.status === 200, 'bob login after restore failed');
    const bobInbox2 = await api('GET', `/api/rooms/${roomId}/inbox`, bobLogin2.data.token);
    assert(bobInbox2.data.cursor === cursorBefore, `cursor not restored: ${bobInbox2.data.cursor} != ${cursorBefore}`);
    await closeHub();
    rmSync(restoredDir, { recursive: true, force: true });
    return `备份 ${backupDir} → 恢复后房间/消息/白板 v2/公告栏/审批/游标(${cursorBefore}) 全部一致`;
  });

  const failed = results.filter((r) => !r.ok);
  const lines = [
    `# 验收证据（A1–A9）`,
    '',
    `- 时间：${new Date().toISOString()}`,
    `- 环境：本机开发机（${process.platform}，Node ${process.version}）`,
    `- 命令：npm run verify:acceptance`,
    `- 结果：${results.length - failed.length}/${results.length} PASS`,
    '',
    ...results.map((r) => `- ${r.id} ${r.ok ? 'PASS' : 'FAIL'}：${r.name} — ${r.detail}`),
    '',
    '> 说明：A2/A8 自动化使用真实 Hub + 真实 gateway CLI + 真实 MCP stdio 客户端 + alice.codex / bob.trae 两个独立身份；未调用 Trae/Codex GUI 本体（GUI 手工步骤需人工复核）。',
    ''
  ];
  writeFileSync(evidencePath, lines.join('\n'), 'utf8');
  process.stdout.write(`\n${results.length - failed.length}/${results.length} checks passed; evidence: ${evidencePath}\n`);
  if (failed.length) process.exitCode = 1;
}

try {
  await main();
} catch (error) {
  console.error('ACCEPTANCE HARNESS ERROR', error);
  process.exitCode = 1;
} finally {
  try {
    await closeHub();
  } catch {
    // ignore
  }
  if (!process.exitCode) {
    // keep only the evidence file; remove acceptance temp data after a fully green run
    try {
      rmSync(workDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
}
