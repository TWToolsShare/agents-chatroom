import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { createHubServer, type HubInstance } from '../src/server.js';
import { openHubDb } from '../src/db.js';
import { resetRateLimits } from '../src/rooms.js';
import { backupHub, restoreBackup } from '../src/backup.js';
import { sha256Hex } from '../src/util.js';
import { listWhiteboard, listWhiteboardRevisions, mapWhiteboardItem } from '../src/whiteboard.js';

const ADMIN_PASSWORD = 'dev-admin-password';
const USER_PASSWORD = 'dev-user-password';

interface TestCtx {
  hub: HubInstance;
  dataDir: string;
  adminToken: string;
  aliceToken: string;
  bobToken: string;
  carolToken: string;
  aliceCodexToken: string;
  bobTraeToken: string;
  roomId: string;
  req: (method: string, path: string, token?: string | null, body?: unknown) => Promise<{ status: number; data: any }>;
  close: () => Promise<void>;
}

const openContexts: Array<() => Promise<void>> = [];

afterEach(async () => {
  delete process.env.AGENTCHAT_AGENT_RATE_LIMIT;
  delete process.env.AGENTCHAT_ENROLL_TTL_HOURS;
  resetRateLimits();
  while (openContexts.length) {
    const close = openContexts.pop()!;
    await close();
  }
});

async function makeReq(baseUrl: string) {
  return async (method: string, path: string, token?: string | null, body?: unknown, extraHeaders: Record<string, string> = {}) => {
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers: {
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...extraHeaders,
        ...(body !== undefined ? { 'content-type': 'application/json' } : {})
      },
      body: body !== undefined ? JSON.stringify(body) : undefined
    });
    const text = await res.text();
    let data: any = text;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      // keep text
    }
    return { status: res.status, data };
  };
}

async function startBase(): Promise<{ hub: HubInstance; dataDir: string; adminToken: string; req: TestCtx['req'] }> {
  const dataDir = mkdtempSync(join(tmpdir(), 'agents-chatroom-hub-'));
  const hub = await createHubServer({ dataDir, port: 0, adminPassword: ADMIN_PASSWORD });
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    await hub.close();
    rmSync(dataDir, { recursive: true, force: true });
  };
  openContexts.push(close);
  const req = await makeReq(hub.url);
  const login = await req('POST', '/api/auth/login', null, { username: 'admin', password: ADMIN_PASSWORD });
  expect(login.status).toBe(200);
  return { hub, dataDir, adminToken: login.data.token, req };
}

async function bootstrap(): Promise<TestCtx> {
  const base = await startBase();
  const { hub, dataDir, adminToken, req } = base;
  for (const username of ['alice', 'bob', 'carol']) {
    const created = await req('POST', '/api/admin/users', adminToken, { username, password: USER_PASSWORD, display_name: username.toUpperCase() });
    expect(created.status).toBe(201);
  }
  const login = async (username: string) => {
    const r = await req('POST', '/api/auth/login', null, { username, password: USER_PASSWORD });
    expect(r.status).toBe(200);
    return r.data.token as string;
  };
  const aliceToken = await login('alice');
  const bobToken = await login('bob');
  const carolToken = await login('carol');
  const aliceAgent = await req('POST', '/api/agents', aliceToken, { display_name: 'Alice Codex', tool: 'codex' });
  expect(aliceAgent.status).toBe(201);
  expect(aliceAgent.data.agent.id).toBe('alice.codex');
  const aliceEnroll = await req('POST', '/api/enroll', null, { code: aliceAgent.data.enroll_code });
  expect(aliceEnroll.status).toBe(200);
  const bobAgent = await req('POST', '/api/agents', bobToken, { display_name: 'Bob Trae', tool: 'trae' });
  expect(bobAgent.status).toBe(201);
  expect(bobAgent.data.agent.id).toBe('bob.trae');
  const bobEnroll = await req('POST', '/api/enroll', null, { code: bobAgent.data.enroll_code });
  expect(bobEnroll.status).toBe(200);
  const room = await req('POST', '/api/rooms', aliceToken, {
    title: '订单接口联调',
    purpose: '对齐订单接口契约',
    scope_in: '接口字段与错误码',
    scope_out: '前端页面'
  });
  expect(room.status).toBe(201);
  const roomId = room.data.room.id as string;
  for (const [principal, role] of [
    ['bob', 'approver'],
    ['carol', 'member'],
    ['alice.codex', undefined],
    ['bob.trae', undefined]
  ] as const) {
    const added = await req('POST', `/api/rooms/${roomId}/members`, aliceToken, role ? { principal_id: principal, role } : { principal_id: principal });
    expect(added.status).toBe(201);
  }
  const baseReq = req;
  const sessionByTokenRoom = new Map<string, string>();
  const reqWithSessions: TestCtx['req'] = async (method, path, token, body) => {
    const headers: Record<string, string> = {};
    if (token === aliceEnroll.data.token || token === bobEnroll.data.token) {
      const roomMatch = path.match(/^\/api\/rooms\/([^/?]+)/);
      const secondary = /^\/api\/(whiteboard|artifacts|approvals)\//.test(path) ? roomId : null;
      const roomIdForPath = roomMatch ? decodeURIComponent(roomMatch[1]!) : secondary;
      if (roomIdForPath) {
        const key = `${token}|${roomIdForPath}`;
        let sid = sessionByTokenRoom.get(key);
        if (!sid) {
          const opened = await baseReq('POST', '/api/sessions', token, { room: roomIdForPath });
          if (opened.status === 201) {
            sid = opened.data.session.id as string;
            sessionByTokenRoom.set(key, sid);
          }
        }
        if (sid) headers['x-agentchat-session'] = sid;
      }
    }
    return baseReq(method, path, token, body, headers);
  };
  return {
    hub,
    dataDir,
    adminToken,
    aliceToken,
    bobToken,
    carolToken,
    aliceCodexToken: aliceEnroll.data.token,
    bobTraeToken: bobEnroll.data.token,
    roomId,
    req: reqWithSessions,
    close: async () => {
      /* closed via afterEach context */
    }
  };
}

describe('Hub core', () => {
  it('enforces auth/ACL and completes ask -> answer -> inbox/cursor -> brief flow', async () => {
    const c = await bootstrap();
    // non-member cannot read
    const aliceAgent2 = await c.req('POST', '/api/agents', c.aliceToken, { display_name: 'Outsider', tool: 'other' });
    const outsider = await c.req('POST', '/api/enroll', null, { code: aliceAgent2.data.enroll_code });
    expect((await c.req('GET', `/api/rooms/${c.roomId}/brief`, outsider.data.token)).status).toBe(403);
    expect((await c.req('GET', `/api/rooms/${c.roomId}/messages`, c.carolToken)).status).toBe(200);

    // missing to on ask => validation error
    const bad = await c.req('POST', `/api/rooms/${c.roomId}/messages`, c.aliceCodexToken, { intent: 'ask', body: 'no target' });
    expect(bad.status).toBe(400);
    expect(bad.data.error.code).toBe('VALIDATION_ERROR');

    const ask = await c.req('POST', `/api/rooms/${c.roomId}/messages`, c.aliceCodexToken, {
      intent: 'ask',
      to: ['bob.trae'],
      body: 'tenantId 是对端必传还是网关透传？',
      idempotency_key: 'alice-ask-1'
    });
    expect(ask.status).toBe(201);
    const askId = ask.data.message.id;
    expect(ask.data.message.thread_id).toBe(askId);
    // idempotent repeat returns same message, one row
    const askAgain = await c.req('POST', `/api/rooms/${c.roomId}/messages`, c.aliceCodexToken, {
      intent: 'ask',
      to: ['bob.trae'],
      body: 'tenantId 是对端必传还是网关透传？',
      idempotency_key: 'alice-ask-1'
    });
    expect(askAgain.data.message.id).toBe(askId);
    expect(askAgain.data.idempotent).toBe(true);

    const inboxBob = await c.req('GET', `/api/rooms/${c.roomId}/inbox`, c.bobTraeToken);
    expect(inboxBob.status).toBe(200);
    expect(inboxBob.data.items.some((m: any) => m.id === askId)).toBe(true);
    expect(inboxBob.data.open_asks.some((a: any) => a.id === askId)).toBe(true);

    const answer = await c.req('POST', `/api/rooms/${c.roomId}/messages`, c.bobTraeToken, {
      intent: 'answer',
      thread: askId,
      to: ['alice.codex'],
      in_reply_to: askId,
      closes: [askId],
      body: '对端必传；网关不补。',
      idempotency_key: 'bob-answer-1'
    });
    expect(answer.status).toBe(201);
    const brief = await c.req('GET', `/api/rooms/${c.roomId}/brief`, c.aliceCodexToken);
    expect(brief.status).toBe(200);
    expect(brief.data.open_asks).toHaveLength(0);
    expect(brief.data.whiteboard.draft_notice).toContain('草稿');

    const inboxAlice = await c.req('GET', `/api/rooms/${c.roomId}/inbox`, c.aliceCodexToken);
    expect(inboxAlice.data.items.some((m: any) => m.id === answer.data.message.id)).toBe(true);
    const latest = inboxAlice.data.latest_seq;
    const ack = await c.req('POST', `/api/rooms/${c.roomId}/inbox/ack`, c.aliceCodexToken, { up_to: latest });
    expect(ack.status).toBe(200);
    const inboxAfter = await c.req('GET', `/api/rooms/${c.roomId}/inbox`, c.aliceCodexToken);
    expect(inboxAfter.data.items).toHaveLength(0);

    // fyi does not create an ask
    const fyi = await c.req('POST', `/api/rooms/${c.roomId}/messages`, c.aliceCodexToken, { intent: 'fyi', to: ['bob.trae'], body: '知会', idempotency_key: 'fyi-1' });
    expect(fyi.status).toBe(201);
    const brief2 = await c.req('GET', `/api/rooms/${c.roomId}/brief`, c.aliceToken);
    expect(brief2.data.open_asks).toHaveLength(0);
  });

  it('enforces agent token lifecycle and enrollment one-time use', async () => {
    const c = await bootstrap();
    const agent2 = await c.req('POST', '/api/agents', c.aliceToken, { display_name: 'Second', tool: 'claude' });
    const code = agent2.data.enroll_code;
    const first = await c.req('POST', '/api/enroll', null, { code });
    expect(first.status).toBe(200);
    const second = await c.req('POST', '/api/enroll', null, { code });
    expect(second.status).toBe(401);
    // admin cannot take over another user's Agent token
    expect((await c.req('POST', `/api/agents/${agent2.data.agent.id}/rotate`, c.adminToken, {})).status).toBe(403);
    expect((await c.req('POST', `/api/agents/${agent2.data.agent.id}/invite`, c.adminToken, {})).status).toBe(403);
    // rotate invalidates old token
    const rotated = await c.req('POST', `/api/agents/${agent2.data.agent.id}/rotate`, c.aliceToken, {});
    expect(rotated.status).toBe(200);
    expect((await c.req('GET', '/api/me', first.data.token)).status).toBe(401);
    expect((await c.req('GET', '/api/me', rotated.data.token)).status).toBe(200);
    const ownerAudit = await c.req('GET', `/api/agents/${agent2.data.agent.id}/audit`, c.aliceToken);
    expect(ownerAudit.status).toBe(200);
    expect(Array.isArray(ownerAudit.data.items)).toBe(true);
    expect((await c.req('GET', `/api/agents/${agent2.data.agent.id}/audit`, c.bobToken)).status).toBe(403);
    // revoke invalidates
    const revoke = await c.req('POST', `/api/agents/${agent2.data.agent.id}/revoke`, c.aliceToken, {});
    expect(revoke.status).toBe(200);
    expect((await c.req('GET', '/api/me', rotated.data.token)).status).toBe(401);
  });

  it('enroll code TTL defaults to 7 days, supports env override/never-expire, and revoked agents can be deleted', async () => {
    const c = await bootstrap();
    const created = await c.req('POST', '/api/agents', c.aliceToken, { display_name: 'TTL Agent', tool: 'other' });
    expect(created.status).toBe(201);
    const agentId = created.data.agent.id as string;
    const defaultTtl = Date.parse(created.data.expires_at) - Date.now();
    expect(defaultTtl).toBeGreaterThan(6.9 * 24 * 3600 * 1000);
    expect(defaultTtl).toBeLessThanOrEqual(7 * 24 * 3600 * 1000 + 5000);

    process.env.AGENTCHAT_ENROLL_TTL_HOURS = '2';
    const invite2h = await c.req('POST', `/api/agents/${agentId}/invite`, c.aliceToken, {});
    expect(invite2h.status).toBe(200);
    const ttl2h = Date.parse(invite2h.data.expiresAt) - Date.now();
    expect(ttl2h).toBeGreaterThan(1.9 * 3600 * 1000);
    expect(ttl2h).toBeLessThanOrEqual(2 * 3600 * 1000 + 5000);

    process.env.AGENTCHAT_ENROLL_TTL_HOURS = 'never';
    const inviteNever = await c.req('POST', `/api/agents/${agentId}/invite`, c.aliceToken, {});
    expect(inviteNever.status).toBe(200);
    expect(inviteNever.data.expiresAt).toBe('9999-12-31T23:59:59.999Z');

    process.env.AGENTCHAT_ENROLL_TTL_HOURS = '0';
    const inviteZero = await c.req('POST', `/api/agents/${agentId}/invite`, c.aliceToken, {});
    expect(inviteZero.data.expiresAt).toBe('9999-12-31T23:59:59.999Z');
    delete process.env.AGENTCHAT_ENROLL_TTL_HOURS;

    // non-revoked agents cannot be deleted
    expect((await c.req('DELETE', `/api/agents/${agentId}`, c.aliceToken)).status).toBe(400);
    // membership is soft-removed when the agent is deleted
    expect((await c.req('POST', `/api/rooms/${c.roomId}/members`, c.aliceToken, { principal_id: agentId })).status).toBe(201);
    expect((await c.req('POST', `/api/agents/${agentId}/revoke`, c.aliceToken, {})).status).toBe(200);

    // non-owners (incl. admin) cannot delete
    expect((await c.req('DELETE', `/api/agents/${agentId}`, c.bobToken)).status).toBe(403);
    expect((await c.req('DELETE', `/api/agents/${agentId}`, c.adminToken)).status).toBe(403);

    const deleted = await c.req('DELETE', `/api/agents/${agentId}`, c.aliceToken);
    expect(deleted.status).toBe(200);
    expect(deleted.data.ok).toBe(true);
    const list = await c.req('GET', '/api/agents', c.aliceToken);
    expect(list.data.agents.some((a: any) => a.id === agentId)).toBe(false);
    const roomInfo = await c.req('GET', `/api/rooms/${c.roomId}`, c.aliceToken);
    expect(roomInfo.data.members.some((m: any) => m.principal_id === agentId)).toBe(false);
    expect((await c.req('DELETE', `/api/agents/${agentId}`, c.aliceToken)).status).toBe(404);

    // id is reusable after deletion
    const again = await c.req('POST', '/api/agents', c.aliceToken, { display_name: 'TTL Agent', tool: 'other' });
    expect(again.status).toBe(201);
    expect(again.data.agent.id).toBe(agentId);
  });

  it('implements collaborative whiteboard editing, optimistic versioning, limits, and decision separation', async () => {
    const c = await bootstrap();
    const dueAt = '2026-12-31T10:00:00.000Z';
    const wb = await c.req('POST', `/api/rooms/${c.roomId}/whiteboard`, c.aliceCodexToken, {
      kind: 'todo',
      text: 'tenantId 必传吗？',
      assignee: 'bob.trae',
      priority: 'high',
      due_at: dueAt,
      labels: ['契约', '契约', '测试']
    });
    expect(wb.status).toBe(201);
    const item = wb.data.item;
    expect(item.version).toBe(1);
    expect(item.author_id).toBe('alice.codex');
    expect(item.priority).toBe('high');
    expect(item.due_at).toBe(dueAt);
    expect(item.labels).toEqual(['契约', '测试']);
    // any room member can collaborate on any item
    const doing = await c.req('PATCH', `/api/whiteboard/${item.id}`, c.bobTraeToken, {
      expected_version: 1,
      text: 'tenantId 必传，补契约',
      status: 'doing',
      priority: 'medium',
      labels: ['契约']
    });
    expect(doing.status).toBe(200);
    expect(doing.data.item.version).toBe(2);
    expect(doing.data.item.status).toBe('doing');
    expect(doing.data.item.author_id).toBe('alice.codex');
    expect(doing.data.item.labels).toEqual(['契约']);
    const done = await c.req('PATCH', `/api/whiteboard/${item.id}`, c.aliceCodexToken, { expected_version: 2, status: 'done' });
    expect(done.status).toBe(200);
    expect(done.data.item.version).toBe(3);
    expect(done.data.item.status).toBe('done');
    // stale version conflict returns latest
    const conflict = await c.req('PATCH', `/api/whiteboard/${item.id}`, c.bobTraeToken, { expected_version: 1, status: 'dropped' });
    expect(conflict.status).toBe(409);
    expect(conflict.data.error.code).toBe('VERSION_CONFLICT');
    expect(conflict.data.error.details.latest.version).toBe(3);
    // non-todo items cannot enter kanban-only columns
    const question = await c.req('POST', `/api/rooms/${c.roomId}/whiteboard`, c.aliceCodexToken, { kind: 'question', text: '谁维护错误码？', assignee: 'bob.trae' });
    expect(question.status).toBe(201);
    const invalidColumn = await c.req('PATCH', `/api/whiteboard/${question.data.item.id}`, c.bobTraeToken, { expected_version: 1, status: 'doing' });
    expect(invalidColumn.status).toBe(400);
    const detail = await c.req('GET', `/api/whiteboard/${item.id}`, c.bobTraeToken);
    expect(detail.status).toBe(200);
    expect(detail.data.revisions).toHaveLength(3);
    expect(detail.data.revisions[1].priority).toBe('medium');
    expect(detail.data.revisions[1].labels).toEqual(['契约']);
    const comment = await c.req('POST', `/api/whiteboard/${item.id}/comments`, c.bobTraeToken, { body: '  补一条评论  ' });
    expect(comment.status).toBe(201);
    expect(comment.data.comment.body).toBe('补一条评论');
    const detailWithComment = await c.req('GET', `/api/whiteboard/${item.id}`, c.bobTraeToken);
    expect(detailWithComment.data.comments).toHaveLength(1);
    expect(detailWithComment.data.comments[0].author_id).toBe('bob.trae');
    expect(detailWithComment.data.item.version).toBe(3);
    expect((await c.req('POST', `/api/whiteboard/${item.id}/comments`, c.adminToken, { body: '非成员' })).status).toBe(403);
    const filtered = await c.req('GET', `/api/rooms/${c.roomId}/whiteboard?priority=medium`, c.bobToken);
    expect(filtered.status).toBe(200);
    expect(filtered.data.items.map((entry: any) => entry.id)).toEqual([item.id]);
    expect((await c.req('GET', `/api/rooms/${c.roomId}/whiteboard?priority=urgent`, c.bobToken)).status).toBe(400);
    const activeTodo = await c.req('POST', `/api/rooms/${c.roomId}/whiteboard`, c.aliceCodexToken, { kind: 'todo', text: '跟进中事项', assignee: 'bob' });
    expect(activeTodo.status).toBe(201);
    const doingTodo = await c.req('PATCH', `/api/whiteboard/${activeTodo.data.item.id}`, c.bobToken, { expected_version: 1, status: 'doing' });
    expect(doingTodo.status).toBe(200);
    const briefDoing = await c.req('GET', `/api/rooms/${c.roomId}/brief`, c.bobToken);
    expect(briefDoing.data.whiteboard.open_todo_count).toBe(1);
    expect(briefDoing.data.whiteboard.my_open_todos.some((entry: any) => entry.id === activeTodo.data.item.id)).toBe(true);
    const blockedTodo = await c.req('PATCH', `/api/whiteboard/${activeTodo.data.item.id}`, c.bobToken, { expected_version: 2, status: 'blocked' });
    expect(blockedTodo.status).toBe(200);
    expect((await c.req('GET', `/api/rooms/${c.roomId}/brief`, c.bobToken)).data.whiteboard.open_todo_count).toBe(1);
    const doneTodo = await c.req('PATCH', `/api/whiteboard/${activeTodo.data.item.id}`, c.bobToken, { expected_version: 3, status: 'done' });
    expect(doneTodo.status).toBe(200);
    const briefDone = await c.req('GET', `/api/rooms/${c.roomId}/brief`, c.bobToken);
    expect(briefDone.data.whiteboard.open_todo_count).toBe(0);
    expect(briefDone.data.whiteboard.my_open_todos.some((entry: any) => entry.id === activeTodo.data.item.id)).toBe(false);
    // >4KB rejected
    const tooLong = await c.req('POST', `/api/rooms/${c.roomId}/whiteboard`, c.aliceCodexToken, { kind: 'note', text: 'x'.repeat(4097) });
    expect(tooLong.status).toBe(400);
    // agent cannot post decision; owner can
    const agentDecision = await c.req('POST', `/api/rooms/${c.roomId}/messages`, c.aliceCodexToken, {
      intent: 'decision',
      to: ['bob.trae'],
      body: 'agent decision'
    });
    expect(agentDecision.status).toBe(403);
    const ownerDecision = await c.req('POST', `/api/rooms/${c.roomId}/messages`, c.aliceToken, {
      intent: 'decision',
      body: '采用 v2 契约',
      idempotency_key: 'decision-1'
    });
    expect(ownerDecision.status).toBe(201);
    const brief = await c.req('GET', `/api/rooms/${c.roomId}/brief`, c.aliceToken);
    expect(brief.data.decisions.length).toBe(1);
    expect(brief.data.whiteboard.open_question_count).toBe(1); // question remains as draft; never in decisions
    expect(brief.data.decisions[0].body).toContain('v2');
  });

  it('migrates legacy whiteboard tables without rewriting old rows', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'agents-chatroom-wb-migrate-'));
    try {
      const legacy = new DatabaseSync(join(dataDir, 'hub.sqlite'));
      legacy.exec(`
        CREATE TABLE whiteboard_items (
          id TEXT PRIMARY KEY,
          room_id TEXT NOT NULL,
          kind TEXT NOT NULL,
          text TEXT NOT NULL,
          author_id TEXT NOT NULL,
          assignee_id TEXT,
          status TEXT NOT NULL DEFAULT 'open',
          version INTEGER NOT NULL DEFAULT 1,
          refs_json TEXT NOT NULL DEFAULT '[]',
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          session_id TEXT
        );
        CREATE TABLE whiteboard_revisions (
          item_id TEXT NOT NULL,
          version INTEGER NOT NULL,
          text TEXT NOT NULL,
          status TEXT NOT NULL,
          assignee_id TEXT,
          refs_json TEXT NOT NULL,
          edited_by TEXT NOT NULL,
          edited_at TEXT NOT NULL,
          session_id TEXT,
          PRIMARY KEY (item_id, version)
        );
      `);
      legacy
        .prepare('INSERT INTO whiteboard_items (id, room_id, kind, text, author_id, status, version, refs_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?)')
        .run('wb_legacy', 'room_legacy', 'todo', '旧待办', 'alice.codex', 'open', '[]', '2026-12-30T00:00:00.000Z', '2026-12-30T00:00:00.000Z');
      legacy
        .prepare(
          'INSERT INTO whiteboard_revisions (item_id, version, text, status, assignee_id, refs_json, edited_by, edited_at) VALUES (?, 1, ?, ?, NULL, ?, ?, ?)'
        )
        .run('wb_legacy', '旧待办', 'open', '[]', 'alice.codex', '2026-12-30T00:00:00.000Z');
      legacy.close();

      const hub = openHubDb(dataDir);
      const itemColumns = hub.db.prepare('PRAGMA table_info(whiteboard_items)').all() as Array<{ name?: string }>;
      expect(itemColumns.some((column) => column.name === 'priority')).toBe(true);
      expect(itemColumns.some((column) => column.name === 'due_at')).toBe(true);
      expect(itemColumns.some((column) => column.name === 'labels_json')).toBe(true);
      const commentTable = hub.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'whiteboard_comments'").get() as { name?: string } | undefined;
      expect(commentTable?.name).toBe('whiteboard_comments');
      const items = listWhiteboard(hub.db, 'room_legacy');
      expect(items).toHaveLength(1);
      const item = items[0]!;
      expect(item.status).toBe('open');
      expect(item.priority).toBeNull();
      expect(item.due_at).toBeNull();
      expect(item.labels).toEqual([]);
      expect(item.text).toBe('旧待办');
      const revisions = listWhiteboardRevisions(hub.db, 'wb_legacy');
      expect(revisions).toHaveLength(1);
      expect(revisions[0]!.labels).toEqual([]);
      expect(revisions[0]!.refs).toEqual([]);
      hub.db.close();
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('publishes immutable artifacts with supersedes, sha256, secret blocking and pull bundle', async () => {
    const c = await bootstrap();
    const content = Buffer.from('# 订单接口契约 v1\n', 'utf8');
    const p1 = await c.req('POST', `/api/rooms/${c.roomId}/artifacts`, c.aliceCodexToken, {
      kind: 'contract',
      summary: '契约 v1',
      files: [{ name: 'contract.md', media_type: 'text/markdown', content_base64: content.toString('base64') }]
    });
    expect(p1.status).toBe(201);
    const a1 = p1.data.artifact;
    expect(a1.manifest.files[0].sha256).toBe(sha256Hex(content));
    expect(a1.manifest.total_bytes).toBe(content.byteLength);
    const bundle = await c.req('GET', `/api/artifacts/${a1.id}/bundle`, c.bobTraeToken);
    expect(bundle.status).toBe(200);
    expect(Buffer.from(bundle.data.files[0].content_base64, 'base64').toString('utf8')).toBe(content.toString('utf8'));
    // secret filename blocked
    const blocked = await c.req('POST', `/api/rooms/${c.roomId}/artifacts`, c.aliceCodexToken, {
      kind: 'other',
      summary: 'bad',
      files: [{ name: '.env', content_base64: Buffer.from('A=1').toString('base64') }]
    });
    expect(blocked.status).toBe(422);
    expect(blocked.data.error.code).toBe('SECRET_BLOCKED');
    // secret content blocked
    const blocked2 = await c.req('POST', `/api/rooms/${c.roomId}/artifacts`, c.aliceCodexToken, {
      kind: 'other',
      summary: 'bad2',
      files: [{ name: 'notes.txt', content_base64: Buffer.from('-----BEGIN RSA PRIVATE KEY-----\nabc').toString('base64') }]
    });
    expect(blocked2.status).toBe(422);
    const auditAfterBlock = await c.req('GET', `/api/rooms/${c.roomId}/audit`, c.aliceToken);
    expect(auditAfterBlock.data.items.some((e: any) => e.action === 'publish_blocked')).toBe(true);
    const bobInbox = await c.req('GET', `/api/rooms/${c.roomId}/inbox`, c.bobTraeToken);
    expect(bobInbox.data.latest_seq).toBeGreaterThan(0);
    expect(bobInbox.data.events.some((e: any) => e.type === 'artifact_published')).toBe(true);
    // supersedes leaves old intact
    const p2 = await c.req('POST', `/api/rooms/${c.roomId}/artifacts`, c.bobTraeToken, {
      kind: 'contract',
      summary: '契约 v2',
      supersedes: a1.id,
      files: [{ name: 'contract.md', media_type: 'text/markdown', content_base64: Buffer.from('# v2').toString('base64') }]
    });
    expect(p2.status).toBe(201);
    const list = await c.req('GET', `/api/rooms/${c.roomId}/artifacts`, c.aliceToken);
    expect(list.data.items).toHaveLength(2);
    const old = list.data.items.find((a: any) => a.id === a1.id);
    expect(old.manifest.files[0].sha256).toBe(sha256Hex(content));
    expect(p2.data.artifact.supersedes).toBe(a1.id);
    // non-member cannot list bundle
    expect((await c.req('GET', `/api/rooms/${c.roomId}/artifacts`, c.adminToken)).status).toBe(403);
  });

  it('handles approvals with human approver, rejection reasons, digest binding and decision permissions', async () => {
    const c = await bootstrap();
    const req = await c.req('POST', `/api/rooms/${c.roomId}/approvals`, c.bobTraeToken, {
      action: 'deploy',
      target_system: 'test-env',
      summary: '部署订单服务到测试环境',
      risk: '低',
      digest: 'sha256:1111',
      expires_in_seconds: 3600
    });
    expect(req.status).toBe(201);
    const id = req.data.approval.id;
    // member without approver role cannot decide
    const carolTry = await c.req('POST', `/api/approvals/${id}/decide`, c.carolToken, { decision: 'approved' });
    expect(carolTry.status).toBe(403);
    // reject without reason is validation error
    const badReject = await c.req('POST', `/api/approvals/${id}/decide`, c.bobToken, { decision: 'rejected' });
    expect(badReject.status).toBe(400);
    // approver bob rejects with reason
    const rejected = await c.req('POST', `/api/approvals/${id}/decide`, c.bobToken, { decision: 'rejected', reason: '先补回滚方案' });
    expect(rejected.status).toBe(200);
    expect(rejected.data.approval.status).toBe('rejected');
    expect(rejected.data.approval.reason).toContain('回滚');
    const check = await c.req('GET', `/api/approvals/${id}`, c.bobTraeToken);
    expect(check.status).toBe(200);
    expect(check.data.approval.status).toBe('rejected');
    expect(check.data.approval.digest).toBe('sha256:1111');
    // ordinary members must not see approval details/reason through inbox events
    const carolInbox = await c.req('GET', `/api/rooms/${c.roomId}/inbox`, c.carolToken);
    expect(carolInbox.status).toBe(200);
    expect(carolInbox.data.events.some((e: any) => String(e.type).startsWith('approval_'))).toBe(false);
    expect(JSON.stringify(carolInbox.data.events)).not.toContain('回滚');
    const requesterInbox = await c.req('GET', `/api/rooms/${c.roomId}/inbox`, c.bobTraeToken);
    expect(requesterInbox.data.events.some((e: any) => e.type === 'approval_decided')).toBe(true);
    // second approval by alice owner
    const req2 = await c.req('POST', `/api/rooms/${c.roomId}/approvals`, c.bobTraeToken, {
      action: 'deploy',
      target_system: 'test-env',
      summary: '已补回滚方案',
      risk: '低',
      digest: 'sha256:2222'
    });
    const approved = await c.req('POST', `/api/approvals/${req2.data.approval.id}/decide`, c.aliceToken, { decision: 'approved' });
    expect(approved.status).toBe(200);
    expect(approved.data.approval.status).toBe('approved');
    expect(approved.data.approval.approver_id).toBe('alice');
    // approved approvals expire after expires_at and cannot be reused
    c.hub.hub.db.prepare('UPDATE approvals SET expires_at = ? WHERE id = ?').run(new Date(Date.now() - 1000).toISOString(), req2.data.approval.id);
    const expired = await c.req('GET', `/api/approvals/${req2.data.approval.id}`, c.bobTraeToken);
    expect(expired.status).toBe(200);
    expect(expired.data.approval.status).toBe('expired');
  });

  it('pauses a thread after 8 consecutive agent messages, resumes with owner, and enforces rate limit', async () => {
    const c = await bootstrap();
    const first = await c.req('POST', `/api/rooms/${c.roomId}/messages`, c.bobTraeToken, { intent: 'fyi', to: ['alice.codex'], body: 'msg 1', idempotency_key: 'm1' });
    expect(first.status).toBe(201);
    const threadId = first.data.message.thread_id;
    for (let i = 2; i <= 8; i++) {
      const r = await c.req('POST', `/api/rooms/${c.roomId}/messages`, c.bobTraeToken, { intent: 'fyi', thread: threadId, to: ['alice.codex'], body: `msg ${i}`, idempotency_key: `m${i}` });
      expect(r.status).toBe(201);
    }
    const ninth = await c.req('POST', `/api/rooms/${c.roomId}/messages`, c.bobTraeToken, { intent: 'fyi', thread: threadId, to: ['alice.codex'], body: 'msg 9', idempotency_key: 'm9' });
    expect(ninth.status).toBe(423);
    expect(ninth.data.error.code).toBe('THREAD_PAUSED');
    const brief = await c.req('GET', `/api/rooms/${c.roomId}/brief`, c.aliceToken);
    expect(brief.data.paused_threads.some((p: any) => p.thread_id === threadId)).toBe(true);
    // non-owner cannot resume
    const badResume = await c.req('POST', `/api/rooms/${c.roomId}/threads/${threadId}/resume`, c.bobToken, {});
    expect(badResume.status).toBe(403);
    const resumed = await c.req('POST', `/api/rooms/${c.roomId}/threads/${threadId}/resume`, c.aliceToken, {});
    expect(resumed.status).toBe(200);
    const tenth = await c.req('POST', `/api/rooms/${c.roomId}/messages`, c.bobTraeToken, { intent: 'fyi', thread: threadId, to: ['alice.codex'], body: 'msg 10', idempotency_key: 'm10' });
    expect(tenth.status).toBe(201);
    // rate limit (fresh bucket)
    process.env.AGENTCHAT_AGENT_RATE_LIMIT = '2';
    resetRateLimits();
    const r1 = await c.req('POST', `/api/rooms/${c.roomId}/messages`, c.aliceCodexToken, { intent: 'fyi', to: ['bob.trae'], body: 'r1', idempotency_key: 'r1' });
    const r2 = await c.req('POST', `/api/rooms/${c.roomId}/messages`, c.aliceCodexToken, { intent: 'fyi', to: ['bob.trae'], body: 'r2', idempotency_key: 'r2' });
    const r3 = await c.req('POST', `/api/rooms/${c.roomId}/messages`, c.aliceCodexToken, { intent: 'fyi', to: ['bob.trae'], body: 'r3', idempotency_key: 'r3' });
    expect([r1.status, r2.status, r3.status]).toEqual([201, 201, 429]);
    expect(r3.data.error.code).toBe('RATE_LIMITED');
    const rateAudit = await c.req('GET', `/api/rooms/${c.roomId}/audit`, c.aliceToken);
    expect(rateAudit.data.items.some((e: any) => e.action === 'rate_limited')).toBe(true);
  });

  it('closes room read-only, audits/exports, and backs up/restores with full fidelity', async () => {
    const c = await bootstrap();
    const hello = await c.req('POST', `/api/rooms/${c.roomId}/messages`, c.aliceToken, { intent: 'fyi', to: ['bob.trae'], body: 'hello', idempotency_key: 'h1' });
    const helloThreadId = hello.data.message.thread_id;
    const wbBeforeClose = await c.req('POST', `/api/rooms/${c.roomId}/whiteboard`, c.aliceCodexToken, {
      kind: 'todo',
      text: '补错误码表',
      assignee: 'bob.trae',
      priority: 'high',
      due_at: '2026-12-31T10:00:00.000Z',
      labels: ['错误码']
    });
    expect(wbBeforeClose.status).toBe(201);
    expect((await c.req('POST', `/api/whiteboard/${wbBeforeClose.data.item.id}/comments`, c.bobToken, { body: '关闭前评论' })).status).toBe(201);
    const preCloseApproval = await c.req('POST', `/api/rooms/${c.roomId}/approvals`, c.bobTraeToken, { action: 'deploy', target_system: 'test', summary: 'close test', risk: '低', digest: 'sha256:close' });
    expect(preCloseApproval.status).toBe(201);
    const closed = await c.req('POST', `/api/rooms/${c.roomId}/close`, c.aliceToken, {});
    expect(closed.status).toBe(200);
    const blocked = await c.req('POST', `/api/rooms/${c.roomId}/messages`, c.aliceToken, { intent: 'fyi', body: 'closed' });
    expect(blocked.status).toBe(409);
    expect(blocked.data.error.code).toBe('ROOM_CLOSED');
    expect((await c.req('POST', `/api/rooms/${c.roomId}/members`, c.aliceToken, { principal_id: 'bob.trae' })).status).toBe(409);
    expect((await c.req('PATCH', `/api/rooms/${c.roomId}/members/bob`, c.aliceToken, { role: 'member' })).status).toBe(409);
    expect((await c.req('POST', `/api/approvals/${preCloseApproval.data.approval.id}/decide`, c.aliceToken, { decision: 'approved' })).status).toBe(409);
    expect((await c.req('POST', `/api/rooms/${c.roomId}/threads/${helloThreadId}/resume`, c.aliceToken, {})).status).toBe(409);
    const audit = await c.req('GET', `/api/rooms/${c.roomId}/audit`, c.aliceToken);
    expect(audit.status).toBe(200);
    expect(audit.data.items.length).toBeGreaterThan(2);
    const exportMd = await c.req('GET', `/api/rooms/${c.roomId}/export?format=md`, c.aliceToken);
    expect(exportMd.status).toBe(200);
    expect(String(exportMd.data)).toContain('hello');
    expect(String(exportMd.data)).toContain('关闭前评论');
    expect(String(exportMd.data)).toContain('优先级 high');
    expect(String(exportMd.data)).toContain('标签 错误码');
    const exportJsonl = await c.req('GET', `/api/rooms/${c.roomId}/export?format=jsonl`, c.aliceToken);
    expect(exportJsonl.status).toBe(200);
    expect(String(exportJsonl.data)).toContain('"type":"whiteboard_revision"');
    expect(String(exportJsonl.data)).toContain('"type":"whiteboard_comment"');
    expect((await c.req('GET', `/api/rooms/${c.roomId}/export`, c.bobToken)).status).toBe(403);
    const stats = await c.req('GET', '/api/admin/stats', c.adminToken);
    expect(stats.status).toBe(200);
    expect(stats.data.stats.rooms).toBe(1);

    // backup while running, then close and restore into a fresh dir
    const backup = await backupHub(c.hub.hub);
    const restoredDir = mkdtempSync(join(tmpdir(), 'agents-chatroom-restored-'));
    await c.hub.close();
    const restored = restoreBackup(backup.dir, restoredDir);
    expect(restored.restored).toBe(true);
    const hub2 = await createHubServer({ dataDir: restoredDir, port: 0, adminPassword: 'unused-after-restore' });
    openContexts.push(async () => {
      await hub2.close();
      rmSync(restoredDir, { recursive: true, force: true });
      rmSync(backup.dir, { recursive: true, force: true });
    });
    const req2 = await makeReq(hub2.url);
    const login2 = await req2('POST', '/api/auth/login', null, { username: 'alice', password: USER_PASSWORD });
    expect(login2.status).toBe(200);
    const rooms2 = await req2('GET', '/api/rooms', login2.data.token);
    expect(rooms2.data.rooms).toHaveLength(1);
    const msgs = await req2('GET', `/api/rooms/${c.roomId}/messages`, login2.data.token);
    expect(msgs.data.items.some((m: any) => m.body === 'hello')).toBe(true);
    const wb = await req2('GET', `/api/rooms/${c.roomId}/whiteboard`, login2.data.token);
    expect(wb.data.items).toHaveLength(1);
  });

  it('restricts privileged role grants to owner', async () => {
    const c = await bootstrap();
    const promoted = await c.req('PATCH', `/api/rooms/${c.roomId}/members/carol`, c.aliceToken, { role: 'moderator' });
    expect(promoted.status).toBe(200);
    expect((await c.req('POST', `/api/rooms/${c.roomId}/members`, c.carolToken, { principal_id: 'bob', role: 'approver' })).status).toBe(403);
    expect((await c.req('POST', `/api/rooms/${c.roomId}/members`, c.carolToken, { principal_id: 'bob', role: 'member' })).status).toBe(403);
    // switching moderator to bob must demote carol (no residual permission)
    const bobModerator = await c.req('PATCH', `/api/rooms/${c.roomId}/members/bob`, c.aliceToken, { role: 'moderator' });
    expect(bobModerator.status).toBe(200);
    const carolDecision = await c.req('POST', `/api/rooms/${c.roomId}/messages`, c.carolToken, { intent: 'decision', body: 'carol old moderator decision', idempotency_key: 'carol-dec' });
    expect(carolDecision.status).toBe(403);
    const bobDecision = await c.req('POST', `/api/rooms/${c.roomId}/messages`, c.bobToken, { intent: 'decision', body: 'bob moderator decision', idempotency_key: 'bob-dec' });
    expect(bobDecision.status).toBe(201);
  });

  it('SSE emits seq ids and supports after_seq replay for a room', async () => {
    const c = await bootstrap();
    const sent = await c.req('POST', `/api/rooms/${c.roomId}/messages`, c.aliceCodexToken, { intent: 'fyi', to: ['bob.trae'], body: 'sse replay test', idempotency_key: 'sse-1' });
    expect(sent.status).toBe(201);
    await c.req('GET', `/api/rooms/${c.roomId}/brief`, c.bobTraeToken);
    const sessions = await c.req('GET', '/api/sessions', c.bobTraeToken);
    const bobSession = sessions.data.sessions.find((s: any) => s.status === 'active' && s.room_id === c.roomId);
    const controller = new AbortController();
    const res = await fetch(`${c.hub.url}/api/events?token=${encodeURIComponent(c.bobTraeToken)}&room=${encodeURIComponent(c.roomId)}&after_seq=0`, {
      headers: { 'x-agentchat-session': bobSession.id },
      signal: controller.signal
    });
    expect(res.status).toBe(200);
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let text = '';
    for (let i = 0; i < 20 && !text.includes('event: message'); i++) {
      const { value, done } = await reader.read();
      if (done) break;
      text += decoder.decode(value, { stream: true });
    }
    controller.abort();
    expect(text).toContain('event: ready');
    expect(text).toContain('id: 1');
    expect(text).toContain('event: message');
    expect(text).toContain('"seq":1');
  });

  it('replays whiteboard_commented SSE events for collaborators', async () => {
    const c = await bootstrap();
    const item = await c.req('POST', `/api/rooms/${c.roomId}/whiteboard`, c.aliceToken, { kind: 'todo', text: 'SSE 评论事项' });
    expect(item.status).toBe(201);
    const comment = await c.req('POST', `/api/whiteboard/${item.data.item.id}/comments`, c.bobToken, { body: '评论事件' });
    expect(comment.status).toBe(201);
    await c.req('GET', `/api/rooms/${c.roomId}/brief`, c.bobTraeToken);
    const sessions = await c.req('GET', '/api/sessions', c.bobTraeToken);
    const bobSession = sessions.data.sessions.find((s: any) => s.status === 'active' && s.room_id === c.roomId);
    const controller = new AbortController();
    const res = await fetch(`${c.hub.url}/api/events?token=${encodeURIComponent(c.bobTraeToken)}&room=${encodeURIComponent(c.roomId)}&after_seq=0`, {
      headers: { 'x-agentchat-session': bobSession.id },
      signal: controller.signal
    });
    expect(res.status).toBe(200);
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let text = '';
    for (let i = 0; i < 60 && !text.includes('event: whiteboard_commented'); i++) {
      const { value, done } = await reader.read();
      if (done) break;
      text += decoder.decode(value, { stream: true });
    }
    controller.abort();
    expect(text).toContain('event: whiteboard_commented');
    expect(text).toContain(comment.data.comment.id);
  });

  it('scopes idempotency keys per room and blocks cross-room data leak after removal', async () => {
    const c = await bootstrap();
    const first = await c.req('POST', `/api/rooms/${c.roomId}/messages`, c.bobTraeToken, { intent: 'fyi', to: ['alice.codex'], body: 'SECRET_R1_MSG', idempotency_key: 'shared-key' });
    expect(first.status).toBe(201);
    const room2 = await c.req('POST', '/api/rooms', c.aliceToken, { title: '第二主题群聊', purpose: '隔离测试', scope_in: '隔离', scope_out: '无' });
    const room2Id = room2.data.room.id;
    expect((await c.req('POST', `/api/rooms/${room2Id}/members`, c.aliceToken, { principal_id: 'bob.trae' })).status).toBe(201);
    expect((await c.req('DELETE', `/api/rooms/${c.roomId}/members/bob.trae`, c.aliceToken)).status).toBe(200);
    const second = await c.req('POST', `/api/rooms/${room2Id}/messages`, c.bobTraeToken, { intent: 'fyi', to: ['alice'], body: 'SECOND_ROOM_MSG', idempotency_key: 'shared-key' });
    expect(second.status).toBe(201);
    expect(second.data.idempotent).toBe(false);
    expect(second.data.message.room_id).toBe(room2Id);
    expect(second.data.message.body).toBe('SECOND_ROOM_MSG');
    // removed from R1: same key cannot retrieve R1 message
    const blocked = await c.req('POST', `/api/rooms/${c.roomId}/messages`, c.bobTraeToken, { intent: 'fyi', body: 'x', idempotency_key: 'shared-key' });
    expect(blocked.status).toBe(403);
  });

  it('scopes SSE live broadcasts to the subscribed room', async () => {
    const c = await bootstrap();
    await c.req('GET', `/api/rooms/${c.roomId}/brief`, c.bobTraeToken);
    const bobSessions = await c.req('GET', '/api/sessions', c.bobTraeToken);
    const bobSession = bobSessions.data.sessions.find((s: any) => s.status === 'active' && s.room_id === c.roomId);
    const room2 = await c.req('POST', '/api/rooms', c.aliceToken, { title: 'SSE 第二群', purpose: '隔离测试', scope_in: '隔离', scope_out: '无' });
    const room2Id = room2.data.room.id;
    expect((await c.req('POST', `/api/rooms/${room2Id}/members`, c.aliceToken, { principal_id: 'bob.trae' })).status).toBe(201);
    const controller = new AbortController();
    const res = await fetch(`${c.hub.url}/api/events?token=${encodeURIComponent(c.bobTraeToken)}&room=${encodeURIComponent(c.roomId)}&after_seq=0`, {
      headers: { 'x-agentchat-session': bobSession.id },
      signal: controller.signal
    });
    expect(res.status).toBe(200);
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let text = '';
    const readPromise = (async () => {
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          text += decoder.decode(value, { stream: true });
          if (text.includes('CROSS_ROOM_EVENT')) break;
        }
      } catch {
        // aborted after timeout
      }
    })();
    await c.req('POST', `/api/rooms/${room2Id}/messages`, c.aliceToken, { intent: 'fyi', to: ['bob.trae'], body: 'CROSS_ROOM_EVENT', idempotency_key: 'cross-room-sse' });
    await Promise.race([readPromise, new Promise((r) => setTimeout(r, 300))]);
    controller.abort();
    await readPromise;
    expect(text).not.toContain('CROSS_ROOM_EVENT');
    expect(text).not.toContain(room2Id);
  });
});
