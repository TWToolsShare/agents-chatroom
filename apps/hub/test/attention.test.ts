import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createHubServer } from '../src/server.js';

const ADMIN_PASSWORD = '{{SECRET_hubadminauto}}';
const USER_PASSWORD = '{{SECRET_hubuserauto}}';

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

async function setup() {
  const dataDir = mkdtempSync(join(tmpdir(), 'agents-chatroom-attention-'));
  const hub = await createHubServer({ dataDir, port: 0, adminPassword: ADMIN_PASSWORD });
  cleanups.push(async () => {
    await hub.close();
    rmSync(dataDir, { recursive: true, force: true });
  });
  const req = async (method: string, path: string, token?: string | null, body?: unknown, headers: Record<string, string> = {}) => {
    const res = await fetch(hub.url + path, {
      method,
      headers: {
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        ...headers
      },
      body: body !== undefined ? JSON.stringify(body) : undefined
    });
    const text = await res.text();
    let data: any = text;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      // text
    }
    return { status: res.status, data };
  };
  const adminToken = (await req('POST', '/api/auth/login', null, { username: 'admin', password: ADMIN_PASSWORD })).data.token as string;
  for (const username of ['alice', 'bob', 'carol']) {
    await req('POST', '/api/admin/users', adminToken, { username, password: USER_PASSWORD, display_name: username });
  }
  const aliceToken = (await req('POST', '/api/auth/login', null, { username: 'alice', password: USER_PASSWORD })).data.token as string;
  const bobToken = (await req('POST', '/api/auth/login', null, { username: 'bob', password: USER_PASSWORD })).data.token as string;
  const carolToken = (await req('POST', '/api/auth/login', null, { username: 'carol', password: USER_PASSWORD })).data.token as string;
  const aliceAgent = await req('POST', '/api/agents', aliceToken, { display_name: 'Alice Codex', tool: 'codex' });
  const bobAgent = await req('POST', '/api/agents', bobToken, { display_name: 'Bob Trae', tool: 'trae' });
  const aliceCodexToken = (await req('POST', '/api/enroll', null, { code: aliceAgent.data.enroll_code })).data.token as string;
  const bobTraeToken = (await req('POST', '/api/enroll', null, { code: bobAgent.data.enroll_code })).data.token as string;
  const room = await req('POST', '/api/rooms', aliceToken, { title: '订单接口联调', purpose: '对齐订单接口契约', scope_in: '接口字段', scope_out: '前端页面' });
  const roomId = room.data.room.id as string;
  await req('POST', `/api/rooms/${roomId}/members`, aliceToken, { principal_id: 'alice.codex' });
  await req('POST', `/api/rooms/${roomId}/members`, aliceToken, { principal_id: 'bob.trae' });
  await req('POST', `/api/rooms/${roomId}/members`, aliceToken, { principal_id: 'bob' });
  await req('POST', `/api/rooms/${roomId}/members`, aliceToken, { principal_id: 'carol' });

  const openSession = async (agentToken: string, room = roomId) => {
    const opened = await req('POST', '/api/sessions', agentToken, { room });
    expect(opened.status).toBe(201);
    return opened.data.session.id as string;
  };
  const agentReq = (method: string, path: string, agentToken: string, sessionId: string, body?: unknown) =>
    req(method, path, agentToken, body, { 'x-agentchat-session': sessionId });
  const attention = async (token: string, query = '') => {
    const res = await req('GET', `/api/attention${query}`, token);
    return res;
  };
  return { hub, dataDir, req, aliceToken, bobToken, carolToken, aliceCodexToken, bobTraeToken, roomId, openSession, agentReq, attention };
}

function kinds(reasons: any[]): string[] {
  return reasons.map((r) => `${r.kind}:${r.level}`).sort();
}

describe('Attention feed', () => {
  it('requires agent token, only covers rooms with active session, stays read-only and leaks no message body', async () => {
    const c = await setup();
    const bobSession = await c.openSession(c.bobTraeToken);
    const sent = await c.agentReq('POST', `/api/rooms/${c.roomId}/messages`, c.bobTraeToken, bobSession, {
      intent: 'ask',
      to: ['alice.codex'],
      body: '请确认接口字段-SECRET-BODY-123'
    });
    expect(sent.status).toBe(201);

    // no token -> 401, human token -> 403
    expect((await c.req('GET', '/api/attention')).status).toBe(401);
    expect((await c.attention(c.aliceToken)).status).toBe(403);

    // alice.codex has no active session yet -> room is not covered
    const beforeSession = await c.attention(c.aliceCodexToken);
    expect(beforeSession.status).toBe(200);
    expect(beforeSession.data.rooms).toEqual([]);
    expect(beforeSession.data.wake_required).toBe(false);

    const aliceSession = await c.openSession(c.aliceCodexToken);
    const sessionsBefore = (await c.req('GET', '/api/sessions', c.aliceCodexToken)).data.sessions.length;
    const inboxBefore = await c.agentReq('GET', `/api/rooms/${c.roomId}/inbox`, c.aliceCodexToken, aliceSession);
    expect(inboxBefore.data.cursor).toBe(0);

    const res = await c.attention(c.aliceCodexToken);
    expect(res.status).toBe(200);
    expect(res.data.protocol).toBe('0.4.0');
    expect(res.data.wake_required).toBe(true);
    expect(res.data.rooms).toHaveLength(1);
    const room = res.data.rooms[0];
    expect(room.room_id).toBe(c.roomId);
    expect(room.paused).toBe(false);
    expect(room.wake_required).toBe(true);
    expect(kinds(room.reasons)).toEqual(['ask_assigned:action', 'message_to_me:action']);
    // read-only: no cursor movement, no session creation, no message body in payload
    const inboxAfter = await c.agentReq('GET', `/api/rooms/${c.roomId}/inbox`, c.aliceCodexToken, aliceSession);
    expect(inboxAfter.data.cursor).toBe(0);
    const sessionsAfter = (await c.req('GET', '/api/sessions', c.aliceCodexToken)).data.sessions.length;
    expect(sessionsAfter).toBe(sessionsBefore);
    expect(JSON.stringify(res.data)).not.toContain('SECRET-BODY-123');

    // another room not joined -> 403 for ?room=
    const other = await c.req('POST', '/api/rooms', c.bobToken, { title: 'other', purpose: 'p', scope_in: 'a', scope_out: 'b' });
    const otherId = other.data.room.id as string;
    expect((await c.attention(c.aliceCodexToken, `?room=${otherId}`)).status).toBe(403);
    // joined room without active session -> filtered out for ?room=
    const filtered = await c.attention(c.aliceCodexToken, `?room=${c.roomId}`);
    expect(filtered.data.rooms).toHaveLength(1);
  });

  it('classifies ask/answer/fyi/propose/whiteboard and clears after ack + closes', async () => {
    const c = await setup();
    const aliceSession = await c.openSession(c.aliceCodexToken);
    const bobSession = await c.openSession(c.bobTraeToken);

    // ask to alice.codex
    const askMsg = await c.agentReq('POST', `/api/rooms/${c.roomId}/messages`, c.bobTraeToken, bobSession, {
      intent: 'ask',
      to: ['alice.codex'],
      body: 'Q1: 字段怎么定？'
    });
    expect(askMsg.status).toBe(201);
    const inbox1 = await c.agentReq('GET', `/api/rooms/${c.roomId}/inbox`, c.aliceCodexToken, aliceSession);
    const askId = inbox1.data.open_asks[0].id as string;
    expect(askId).toBeTruthy();
    let att = await c.attention(c.aliceCodexToken);
    expect(att.data.wake_required).toBe(true);
    expect(kinds(att.data.rooms[0].reasons)).toEqual(['ask_assigned:action', 'message_to_me:action']);

    // ack cursor only: open ask keeps wake_required = true
    await c.agentReq('POST', `/api/rooms/${c.roomId}/inbox/ack`, c.aliceCodexToken, aliceSession, { up_to: inbox1.data.latest_seq });
    att = await c.attention(c.aliceCodexToken);
    expect(att.data.wake_required).toBe(true);
    expect(kinds(att.data.rooms[0].reasons)).toEqual(['ask_assigned:action']);

    // answer + closes -> cleared for alice
    const answer = await c.agentReq('POST', `/api/rooms/${c.roomId}/messages`, c.aliceCodexToken, aliceSession, {
      intent: 'answer',
      to: ['bob.trae'],
      closes: [askId],
      body: 'A1'
    });
    expect(answer.status).toBe(201);
    att = await c.attention(c.aliceCodexToken);
    expect(att.data.wake_required).toBe(false);
    expect(att.data.rooms[0].wake_required).toBe(false);

    // bob gets my_ask_answered (action) after answering my ask
    // first clear bob's cursor for earlier messages
    const bobInbox1 = await c.agentReq('GET', `/api/rooms/${c.roomId}/inbox`, c.bobTraeToken, bobSession);
    await c.agentReq('POST', `/api/rooms/${c.roomId}/inbox/ack`, c.bobTraeToken, bobSession, { up_to: bobInbox1.data.latest_seq });
    const bobAtt0 = await c.attention(c.bobTraeToken);
    expect(bobAtt0.data.wake_required).toBe(false);

    // alice asks bob; bob answers closes -> alice sees my_ask_answered
    const askBob = await c.agentReq('POST', `/api/rooms/${c.roomId}/messages`, c.aliceCodexToken, aliceSession, {
      intent: 'ask',
      to: ['bob.trae'],
      body: 'Q2: 请确认'
    });
    const bobInbox2 = await c.agentReq('GET', `/api/rooms/${c.roomId}/inbox`, c.bobTraeToken, bobSession);
    const askBobId = bobInbox2.data.open_asks[0].id as string;
    expect(bobInbox2.data.open_asks[0].id).toBeTruthy();
    const bobAtt = await c.attention(c.bobTraeToken);
    expect(bobAtt.data.wake_required).toBe(true);
    await c.agentReq('POST', `/api/rooms/${c.roomId}/messages`, c.bobTraeToken, bobSession, {
      intent: 'answer',
      to: ['alice.codex'],
      closes: [askBobId],
      body: 'A2'
    });
    const aliceInbox2 = await c.agentReq('GET', `/api/rooms/${c.roomId}/inbox`, c.aliceCodexToken, aliceSession);
    await c.agentReq('POST', `/api/rooms/${c.roomId}/inbox/ack`, c.aliceCodexToken, aliceSession, { up_to: askBob.data?.message?.seq ?? aliceInbox2.data.latest_seq });
    att = await c.attention(c.aliceCodexToken);
    expect(kinds(att.data.rooms[0].reasons)).toEqual(['my_ask_answered:action']);
    expect(att.data.wake_required).toBe(true);
    await c.agentReq('POST', `/api/rooms/${c.roomId}/inbox/ack`, c.aliceCodexToken, aliceSession, { up_to: aliceInbox2.data.latest_seq });
    att = await c.attention(c.aliceCodexToken);
    expect(att.data.wake_required).toBe(false);

    // fyi / propose are info only -> no wake
    await c.agentReq('POST', `/api/rooms/${c.roomId}/messages`, c.bobTraeToken, bobSession, { intent: 'fyi', to: ['alice.codex'], body: 'FYI' });
    await c.agentReq('POST', `/api/rooms/${c.roomId}/messages`, c.bobTraeToken, bobSession, { intent: 'propose', to: ['alice.codex'], body: 'P1' });
    att = await c.attention(c.aliceCodexToken);
    expect(att.data.wake_required).toBe(false);
    expect(kinds(att.data.rooms[0].reasons)).toEqual(['fyi:info', 'propose:info']);
    const inbox3 = await c.agentReq('GET', `/api/rooms/${c.roomId}/inbox`, c.aliceCodexToken, aliceSession);
    await c.agentReq('POST', `/api/rooms/${c.roomId}/inbox/ack`, c.aliceCodexToken, aliceSession, { up_to: inbox3.data.latest_seq });

    // whiteboard assigned -> info only
    const wb = await c.agentReq('POST', `/api/rooms/${c.roomId}/whiteboard`, c.bobTraeToken, bobSession, {
      kind: 'todo',
      text: '整理字段表',
      assignee: 'alice.codex'
    });
    expect(wb.status).toBe(201);
    att = await c.attention(c.aliceCodexToken);
    expect(att.data.wake_required).toBe(false);
    expect(kinds(att.data.rooms[0].reasons)).toEqual(['whiteboard_assigned:info']);
    const doing = await c.agentReq('PATCH', `/api/whiteboard/${wb.data.item.id}`, c.aliceCodexToken, aliceSession, { expected_version: 1, status: 'doing' });
    expect(doing.status).toBe(200);
    att = await c.attention(c.aliceCodexToken);
    expect(kinds(att.data.rooms[0].reasons)).toEqual(['whiteboard_assigned:info']);
    const done = await c.agentReq('PATCH', `/api/whiteboard/${wb.data.item.id}`, c.aliceCodexToken, aliceSession, { expected_version: 2, status: 'done' });
    expect(done.status).toBe(200);
    att = await c.attention(c.aliceCodexToken);
    expect(kinds(att.data.rooms[0].reasons)).toEqual([]);
  });

  it('reports approval_decided to the requester and clears after ack', async () => {
    const c = await setup();
    const aliceSession = await c.openSession(c.aliceCodexToken);
    const bobSession = await c.openSession(c.bobTraeToken);
    const approval = await c.agentReq('POST', `/api/rooms/${c.roomId}/approvals`, c.aliceCodexToken, aliceSession, {
      action: 'deploy',
      target_system: 'test-env',
      summary: '部署测试环境',
      risk: '低',
      digest: 'sha256:abc'
    });
    expect(approval.status).toBe(201);
    const approvalId = approval.data.approval.id as string;
    const decided = await c.req('POST', `/api/approvals/${approvalId}/decide`, c.aliceToken, { decision: 'approved' });
    expect(decided.status).toBe(200);

    const att = await c.attention(c.aliceCodexToken);
    expect(att.data.wake_required).toBe(true);
    const approvalReason = att.data.rooms[0].reasons.find((r: any) => r.kind === 'approval_decided');
    expect(approvalReason.level).toBe('action');
    expect(approvalReason.approval_ids).toContain(approvalId);
    // bob is not requester/approver -> no approval reason
    const bobAtt = await c.attention(c.bobTraeToken);
    expect(bobAtt.data.rooms[0].reasons.some((r: any) => r.kind === 'approval_decided')).toBe(false);
    // ack clears
    const inbox = await c.agentReq('GET', `/api/rooms/${c.roomId}/inbox`, c.aliceCodexToken, aliceSession);
    await c.agentReq('POST', `/api/rooms/${c.roomId}/inbox/ack`, c.aliceCodexToken, aliceSession, { up_to: inbox.data.latest_seq });
    const after = await c.attention(c.aliceCodexToken);
    expect(after.data.wake_required).toBe(false);
    expect(after.data.rooms[0].reasons.some((r: any) => r.kind === 'approval_decided')).toBe(false);
  });

  it('keeps ask_assigned.latest_seq stable when unrelated messages arrive (no spurious re-wake)', async () => {
    const c = await setup();
    const aliceSession = await c.openSession(c.aliceCodexToken);
    const bobSession = await c.openSession(c.bobTraeToken);
    await c.agentReq('POST', `/api/rooms/${c.roomId}/messages`, c.bobTraeToken, bobSession, {
      intent: 'ask',
      to: ['alice.codex'],
      body: 'Q-stable'
    });
    const inbox = await c.agentReq('GET', `/api/rooms/${c.roomId}/inbox`, c.aliceCodexToken, aliceSession);
    expect(inbox.data.open_asks).toHaveLength(1);
    await c.agentReq('POST', `/api/rooms/${c.roomId}/inbox/ack`, c.aliceCodexToken, aliceSession, { up_to: inbox.data.latest_seq });
    const before = await c.attention(c.aliceCodexToken);
    const askBefore = before.data.rooms[0].reasons.find((r: any) => r.kind === 'ask_assigned');
    expect(askBefore.level).toBe('action');
    expect(before.data.wake_required).toBe(true);
    // unrelated message in another thread not addressed to alice.codex raises room latest_seq
    const unrelated = await c.agentReq('POST', `/api/rooms/${c.roomId}/messages`, c.bobTraeToken, bobSession, {
      intent: 'fyi',
      to: ['bob.trae'],
      body: 'unrelated chatter'
    });
    expect(unrelated.status).toBe(201);
    const after = await c.attention(c.aliceCodexToken);
    const askAfter = after.data.rooms[0].reasons.find((r: any) => r.kind === 'ask_assigned');
    expect(after.data.rooms[0].latest_seq).toBeGreaterThan(before.data.rooms[0].latest_seq);
    expect(askAfter.latest_seq).toBe(askBefore.latest_seq);
    expect(after.data.rooms[0].reasons.map((r: any) => r.kind)).toEqual(['ask_assigned']);
  });

  it('excludes paused threads and ended sessions', async () => {
    const c = await setup();
    const aliceSession = await c.openSession(c.aliceCodexToken);
    const bobSession = await c.openSession(c.bobTraeToken);
    // create a thread and push it over the consecutive-agent-message limit
    const root = await c.agentReq('POST', `/api/rooms/${c.roomId}/messages`, c.bobTraeToken, bobSession, { intent: 'fyi', body: 'root' });
    const threadId = root.data.message.thread_id as string;
    let paused = false;
    for (let i = 0; i < 12; i++) {
      const res = await c.agentReq('POST', `/api/rooms/${c.roomId}/messages`, c.bobTraeToken, bobSession, { intent: 'fyi', thread: threadId, body: `burst-${i}` });
      if (res.status !== 201) {
        expect(res.status).toBe(423);
        expect(res.data.error.code).toBe('THREAD_PAUSED');
        paused = true;
        break;
      }
    }
    expect(paused).toBe(true);
    const att = await c.attention(c.aliceCodexToken);
    // all unread items live in the paused thread -> excluded
    expect(att.data.rooms[0].reasons).toEqual([]);
    expect(att.data.wake_required).toBe(false);

    // end session -> room disappears from attention
    await c.req('POST', `/api/sessions/${aliceSession}/end`, c.aliceCodexToken, {});
    const afterEnd = await c.attention(c.aliceCodexToken);
    expect(afterEnd.data.rooms).toEqual([]);
  });
});

describe('Room pause', () => {
  it('lets human owner/moderator pause and resume; blocks agent writes with ROOM_PAUSED; humans still write; attention reports paused', async () => {
    const c = await setup();
    const aliceSession = await c.openSession(c.aliceCodexToken);
    const bobSession = await c.openSession(c.bobTraeToken);
    // bob.trae asks alice.codex -> action pending
    await c.agentReq('POST', `/api/rooms/${c.roomId}/messages`, c.bobTraeToken, bobSession, { intent: 'ask', to: ['alice.codex'], body: 'Q1' });
    let att = await c.attention(c.aliceCodexToken);
    expect(att.data.wake_required).toBe(true);

    // permissions: agent 403, plain human member 403
    expect((await c.req('POST', `/api/rooms/${c.roomId}/pause`, c.bobTraeToken, {})).status).toBe(403);
    expect((await c.req('POST', `/api/rooms/${c.roomId}/pause`, c.bobToken, {})).status).toBe(403);
    expect((await c.req('POST', `/api/rooms/${c.roomId}/resume`, c.bobToken, {})).status).toBe(403);

    const paused = await c.req('POST', `/api/rooms/${c.roomId}/pause`, c.aliceToken, { reason: '人要看一眼' });
    expect(paused.status).toBe(200);
    expect(paused.data.room.paused).toBe(true);
    expect(paused.data.room.paused_by).toBe('alice');
    expect(paused.data.room.pause_reason).toBe('人要看一眼');
    // idempotent
    expect((await c.req('POST', `/api/rooms/${c.roomId}/pause`, c.aliceToken, {})).status).toBe(200);
    // audit + room detail show pause
    const detail = await c.req('GET', `/api/rooms/${c.roomId}`, c.aliceToken);
    expect(detail.data.room.paused).toBe(true);
    const audit = await c.req('GET', `/api/rooms/${c.roomId}/audit`, c.aliceToken);
    expect(audit.data.items.filter((i: any) => i.action === 'room_paused')).toHaveLength(1);

    // attention: paused, no reasons, no wake
    att = await c.attention(c.aliceCodexToken);
    expect(att.data.wake_required).toBe(false);
    expect(att.data.rooms[0].paused).toBe(true);
    expect(att.data.rooms[0].reasons).toEqual([]);
    expect(att.data.rooms[0].action_count).toBe(0);

    // agent writes rejected with ROOM_PAUSED
    const blockedMsg = await c.agentReq('POST', `/api/rooms/${c.roomId}/messages`, c.bobTraeToken, bobSession, { intent: 'fyi', body: 'hi' });
    expect(blockedMsg.status).toBe(409);
    expect(blockedMsg.data.error.code).toBe('ROOM_PAUSED');
    const blockedApproval = await c.agentReq('POST', `/api/rooms/${c.roomId}/approvals`, c.aliceCodexToken, aliceSession, {
      action: 'deploy', target_system: 'test', summary: 's', risk: '低', digest: 'sha256:x'
    });
    expect(blockedApproval.status).toBe(409);
    expect(blockedApproval.data.error.code).toBe('ROOM_PAUSED');
    const blockedWb = await c.agentReq('POST', `/api/rooms/${c.roomId}/whiteboard`, c.bobTraeToken, bobSession, { kind: 'note', text: 'x' });
    expect(blockedWb.status).toBe(409);
    expect(blockedWb.data.error.code).toBe('ROOM_PAUSED');
    const blockedArtifact = await c.agentReq('POST', `/api/rooms/${c.roomId}/artifacts`, c.bobTraeToken, bobSession, {
      kind: 'other', summary: 's', files: [{ name: 'a.txt', media_type: 'text/plain', content_base64: Buffer.from('hello').toString('base64') }]
    });
    expect(blockedArtifact.status).toBe(409);
    expect(blockedArtifact.data.error.code).toBe('ROOM_PAUSED');

    // agent reads still work
    const inbox = await c.agentReq('GET', `/api/rooms/${c.roomId}/inbox`, c.aliceCodexToken, aliceSession);
    expect(inbox.status).toBe(200);
    expect((await c.agentReq('POST', `/api/rooms/${c.roomId}/inbox/ack`, c.aliceCodexToken, aliceSession, { up_to: inbox.data.latest_seq })).status).toBe(200);

    // human can still write while paused
    const humanMsg = await c.req('POST', `/api/rooms/${c.roomId}/messages`, c.aliceToken, { intent: 'fyi', body: '人类发言' });
    expect(humanMsg.status).toBe(201);
    const humanWb = await c.req('POST', `/api/rooms/${c.roomId}/whiteboard`, c.aliceToken, { kind: 'note', text: '人类便签' });
    expect(humanWb.status).toBe(201);

    // resume: pending action (ask still open) re-enters attention
    const resumed = await c.req('POST', `/api/rooms/${c.roomId}/resume`, c.aliceToken, {});
    expect(resumed.status).toBe(200);
    expect(resumed.data.room.paused).toBe(false);
    expect((await c.req('POST', `/api/rooms/${c.roomId}/resume`, c.aliceToken, {})).status).toBe(200);
    const audit2 = await c.req('GET', `/api/rooms/${c.roomId}/audit`, c.aliceToken);
    expect(audit2.data.items.filter((i: any) => i.action === 'room_resumed')).toHaveLength(1);
    att = await c.attention(c.aliceCodexToken);
    expect(att.data.rooms[0].paused).toBe(false);
    expect(att.data.wake_required).toBe(true);
    expect(kinds(att.data.rooms[0].reasons)).toContain('ask_assigned:action');
    // agent writes work again
    const afterResume = await c.agentReq('POST', `/api/rooms/${c.roomId}/messages`, c.bobTraeToken, bobSession, { intent: 'fyi', body: 'again' });
    expect(afterResume.status).toBe(201);
  });

  it('moderator can pause/resume, and closing/reopening clears pause state', async () => {
    const c = await setup();
    await c.openSession(c.aliceCodexToken);
    const mod = await c.req('PATCH', `/api/rooms/${c.roomId}/members/bob`, c.aliceToken, { role: 'moderator' });
    expect(mod.status).toBe(200);
    const paused = await c.req('POST', `/api/rooms/${c.roomId}/pause`, c.bobToken, {});
    expect(paused.status).toBe(200);
    expect(paused.data.room.paused).toBe(true);
    expect((await c.req('POST', `/api/rooms/${c.roomId}/resume`, c.bobToken, {})).status).toBe(200);

    // close clears pause; reopen comes back unpaused
    expect((await c.req('POST', `/api/rooms/${c.roomId}/pause`, c.aliceToken, { reason: 'r' })).data.room.paused).toBe(true);
    const closed = await c.req('POST', `/api/rooms/${c.roomId}/close`, c.aliceToken, {});
    expect(closed.status).toBe(200);
    expect(closed.data.room.paused).toBe(false);
    expect(closed.data.room.paused_at).toBeNull();
    // closed room is not in attention
    const whileClosed = await c.attention(c.aliceCodexToken);
    expect(whileClosed.data.rooms).toEqual([]);
    const reopened = await c.req('POST', `/api/rooms/${c.roomId}/reopen`, c.aliceToken, {});
    expect(reopened.status).toBe(200);
    expect(reopened.data.room.paused).toBe(false);
    const afterReopen = await c.attention(c.aliceCodexToken);
    expect(afterReopen.data.rooms).toHaveLength(1);
    expect(afterReopen.data.rooms[0].paused).toBe(false);
  });
});

describe('Auto-turn scoped token (hard whitelist)', () => {
  it('issues a room-scoped short-lived token and enforces the write/tool whitelist at the Hub', async () => {
    const c = await setup();
    const aliceSession = await c.openSession(c.aliceCodexToken);
    const bobSession = await c.openSession(c.bobTraeToken);
    // human cannot mint, agent without active session cannot mint
    expect((await c.req('POST', '/api/auto-turn-tokens', c.aliceToken, { room_id: c.roomId })).status).toBe(403);
    const other = await c.req('POST', '/api/rooms', c.aliceToken, { title: '第二群', purpose: 'p', scope_in: 'a', scope_out: 'b' });
    const otherRoom = other.data.room.id as string;
    await c.req('POST', `/api/rooms/${otherRoom}/members`, c.aliceToken, { principal_id: 'alice.codex' });
    expect((await c.req('POST', '/api/auto-turn-tokens', c.aliceCodexToken, { room_id: otherRoom })).status).toBe(403); // no active session there

    const issued = await c.req('POST', '/api/auto-turn-tokens', c.aliceCodexToken, { room_id: c.roomId, expires_in_seconds: 300 });
    expect(issued.status).toBe(201);
    expect(issued.data.room_id).toBe(c.roomId);
    const scoped = issued.data.token as string;
    expect(scoped).not.toBe(c.aliceCodexToken);
    const asScoped = (method: string, path: string, body?: unknown, session?: string) =>
      c.req(method, path, scoped, body, session ? { 'x-agentchat-session': session } : {});

    // reads inside the scoped room are allowed
    expect((await asScoped('GET', `/api/rooms/${c.roomId}/brief`, undefined, aliceSession)).status).toBe(200);
    expect((await asScoped('GET', `/api/rooms/${c.roomId}/inbox`, undefined, aliceSession)).status).toBe(200);
    expect((await asScoped('GET', '/api/sessions')).status).toBe(200);
    expect((await asScoped('GET', '/api/doctor')).status).toBe(403);
    expect((await asScoped('POST', `/api/sessions/${aliceSession}/end`)).status).toBe(403);
    // allowed writes: reply messages, ask, approval request, inbox ack
    expect((await asScoped('POST', `/api/rooms/${c.roomId}/messages`, { intent: 'fyi', body: 'scoped fyi' }, aliceSession)).status).toBe(201);
    const ask = await asScoped('POST', `/api/rooms/${c.roomId}/messages`, { intent: 'ask', to: ['bob.trae'], body: 'scoped ask' }, aliceSession);
    expect(ask.status).toBe(201);
    const inbox = await asScoped('GET', `/api/rooms/${c.roomId}/inbox`, undefined, aliceSession);
    expect((await asScoped('POST', `/api/rooms/${c.roomId}/inbox/ack`, { up_to: inbox.data.latest_seq }, aliceSession)).status).toBe(200);
    expect((await asScoped('POST', `/api/rooms/${c.roomId}/approvals`, { action: 'deploy', target_system: 'test', summary: 's', risk: '低', digest: 'sha256:x' }, aliceSession)).status).toBe(201);

    // forbidden writes / tools
    const decision = await asScoped('POST', `/api/rooms/${c.roomId}/messages`, { intent: 'decision', body: 'not allowed' }, aliceSession);
    expect(decision.status).toBe(403);
    expect(decision.data.error.code).toBe('FORBIDDEN');
    const wbAdd = await asScoped('POST', `/api/rooms/${c.roomId}/whiteboard`, { kind: 'note', text: 'nope' }, aliceSession);
    expect(wbAdd.status).toBe(403);
    const artifact = await asScoped('POST', `/api/rooms/${c.roomId}/artifacts`, {
      kind: 'other', summary: 's', files: [{ name: 'a.txt', media_type: 'text/plain', content_base64: Buffer.from('x').toString('base64') }]
    }, aliceSession);
    expect(artifact.status).toBe(403);
    // create a whiteboard item with the full token, then confirm PATCH is denied for scoped token
    const wbByFull = await c.agentReq('POST', `/api/rooms/${c.roomId}/whiteboard`, c.aliceCodexToken, aliceSession, { kind: 'note', text: 'by full' });
    expect(wbByFull.status).toBe(201);
    expect((await asScoped('PATCH', `/api/whiteboard/${wbByFull.data.item.id}`, { expected_version: 1, text: 'hack' })).status).toBe(403);
    expect((await asScoped('POST', `/api/whiteboard/${wbByFull.data.item.id}/comments`, { body: 'hack' })).status).toBe(403);
    expect((await asScoped('GET', `/api/whiteboard/${wbByFull.data.item.id}`, undefined, aliceSession)).status).toBe(200);
    expect((await asScoped('POST', `/api/rooms/${c.roomId}/pause`, {})).status).toBe(403);
    expect((await asScoped('POST', `/api/rooms/${c.roomId}/archive`, {})).status).toBe(403);
    expect((await asScoped('POST', '/api/auto-turn-tokens', { room_id: c.roomId })).status).toBe(403);
    expect((await asScoped('GET', '/api/attention')).status).toBe(403);
    expect((await asScoped('GET', '/api/admin/users')).status).toBe(403);
    // cannot reach another room even if the agent is a member with an active session there
    const otherSession = await c.openSession(c.aliceCodexToken, otherRoom);
    expect((await asScoped('GET', `/api/rooms/${otherRoom}/brief`, undefined, otherSession)).status).toBe(403);
    const crossMsg = await asScoped('POST', `/api/rooms/${otherRoom}/messages`, { intent: 'fyi', body: 'cross' }, otherSession);
    expect(crossMsg.status).toBe(403);
    const scopedRooms = await asScoped('GET', '/api/rooms');
    expect(scopedRooms.status).toBe(200);
    expect(scopedRooms.data.rooms.map((r: any) => r.id)).toEqual([c.roomId]);
    const scopedSessions = await asScoped('GET', '/api/sessions');
    expect(scopedSessions.data.sessions.every((s: any) => s.room_id === c.roomId || s.room_id === null)).toBe(true);
    expect((await asScoped('GET', `/api/sessions/${otherSession}`)).status).toBe(403);
    expect((await asScoped('POST', `/api/sessions/${otherSession}/end`)).status).toBe(403);
    // session bind/open to another room denied for scoped token
    const openOther = await asScoped('POST', '/api/sessions', { room: otherRoom });
    expect(openOther.status).toBe(403);
    // audit records token issuance
    const audit = await c.req('GET', `/api/rooms/${c.roomId}/audit`, c.aliceToken);
    expect(audit.data.items.some((i: any) => i.action === 'auto_turn_token_issued')).toBe(true);

    // expiry: short-lived token is rejected after it expires
    const short = await c.req('POST', '/api/auto-turn-tokens', c.aliceCodexToken, { room_id: c.roomId, expires_in_seconds: 1 });
    expect(short.status).toBe(201);
    expect((await c.req('GET', '/api/me', short.data.token)).status).toBe(200);
    await new Promise((resolve) => setTimeout(resolve, 1150));
    expect((await c.req('GET', '/api/me', short.data.token)).status).toBe(401);
  });
});

describe('Chat latest window', () => {
  it('returns newest messages with latest=1 and supports incremental after= refresh beyond 300 messages', async () => {
    const c = await setup();
    for (let i = 1; i <= 305; i++) {
      const res = await c.req('POST', `/api/rooms/${c.roomId}/messages`, c.aliceToken, { intent: 'fyi', body: `m-${i}` });
      expect(res.status).toBe(201);
    }
    const oldest = await c.req('GET', `/api/rooms/${c.roomId}/messages?limit=300`, c.aliceToken);
    expect(oldest.data.items).toHaveLength(300);
    expect(oldest.data.items[0].body).toBe('m-1');
    expect(oldest.data.items[299].body).toBe('m-300');
    const latest = await c.req('GET', `/api/rooms/${c.roomId}/messages?limit=300&latest=1`, c.aliceToken);
    expect(latest.data.items).toHaveLength(300);
    expect(latest.data.items[0].body).toBe('m-6');
    expect(latest.data.items[299].body).toBe('m-305');
    const afterSeq = latest.data.items[299].seq;
    await c.req('POST', `/api/rooms/${c.roomId}/messages`, c.aliceToken, { intent: 'fyi', body: 'm-306' });
    const inc = await c.req('GET', `/api/rooms/${c.roomId}/messages?after=${afterSeq}&limit=300`, c.aliceToken);
    expect(inc.data.items.map((m: any) => m.body)).toEqual(['m-306']);
  });
});
