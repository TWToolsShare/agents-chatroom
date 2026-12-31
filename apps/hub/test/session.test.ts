import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createHubServer, type HubInstance } from '../src/server.js';

const ADMIN_PASSWORD = 'session-test-admin-password';
const USER_PASSWORD = 'session-test-user-password';

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

async function setup() {
  const dataDir = mkdtempSync(join(tmpdir(), 'agents-chatroom-session-'));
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
  const admin = await req('POST', '/api/auth/login', null, { username: 'admin', password: ADMIN_PASSWORD });
  const adminToken = admin.data.token as string;
  for (const username of ['alice', 'bob']) {
    await req('POST', '/api/admin/users', adminToken, { username, password: USER_PASSWORD, display_name: username });
  }
  const aliceToken = (await req('POST', '/api/auth/login', null, { username: 'alice', password: USER_PASSWORD })).data.token as string;
  const bobToken = (await req('POST', '/api/auth/login', null, { username: 'bob', password: USER_PASSWORD })).data.token as string;
  const aliceAgent = await req('POST', '/api/agents', aliceToken, { display_name: 'Alice Codex', tool: 'codex' });
  const bobAgent = await req('POST', '/api/agents', bobToken, { display_name: 'Bob Trae', tool: 'trae' });
  const aliceAgentToken = (await req('POST', '/api/enroll', null, { code: aliceAgent.data.enroll_code })).data.token as string;
  const bobAgentToken = (await req('POST', '/api/enroll', null, { code: bobAgent.data.enroll_code })).data.token as string;
  const room = await req('POST', '/api/rooms', aliceToken, { id: 'room-a', title: 'A 群', purpose: '测试 A', scope_in: 'A', scope_out: 'B' });
  const roomId = room.data.room.id as string;
  await req('POST', `/api/rooms/${roomId}/members`, aliceToken, { principal_id: 'alice.codex' });
  await req('POST', `/api/rooms/${roomId}/members`, aliceToken, { principal_id: 'bob.trae' });
  return { hub, req, adminToken, aliceToken, bobToken, aliceAgentToken, bobAgentToken, roomId };
}

describe('Session model', () => {
  it('binds one room, isolates cursors, takes over same agent+room and rejects old session', async () => {
    const c = await setup();
    const s1 = (await c.req('POST', '/api/sessions', c.aliceAgentToken, { room: c.roomId, label: 's1' })).data.session;
    expect(s1.status).toBe('active');
    expect(s1.room_id).toBe(c.roomId);
    const missing = await c.req('POST', `/api/rooms/${c.roomId}/messages`, c.aliceAgentToken, { intent: 'fyi', to: ['bob.trae'], body: 'no session' });
    expect(missing.status).toBe(400);
    expect(missing.data.error.code).toBe('SESSION_REQUIRED');
    const sent = await c.req('POST', `/api/rooms/${c.roomId}/messages`, c.aliceAgentToken, { intent: 'ask', to: ['bob.trae'], body: '确认？' }, { 'x-agentchat-session': s1.id });
    expect(sent.status).toBe(201);
    const bobS = (await c.req('POST', '/api/sessions', c.bobAgentToken, { room: c.roomId })).data.session;
    const bobInbox = await c.req('GET', `/api/rooms/${c.roomId}/inbox`, c.bobAgentToken, undefined, { 'x-agentchat-session': bobS.id });
    expect(bobInbox.status).toBe(200);
    expect(bobInbox.data.items.length).toBeGreaterThan(0);
    await c.req('POST', `/api/rooms/${c.roomId}/inbox/ack`, c.bobAgentToken, { up_to: bobInbox.data.latest_seq }, { 'x-agentchat-session': bobS.id });

    const s2 = (await c.req('POST', '/api/sessions', c.aliceAgentToken, { room: c.roomId, label: 's2' })).data.session;
    expect(s2.id).not.toBe(s1.id);
    const oldList = await c.req('GET', '/api/sessions', c.aliceAgentToken);
    const old = oldList.data.sessions.find((item: any) => item.id === s1.id);
    expect(old.status).toBe('superseded');
    expect(old.superseded_by).toBe(s2.id);
    const oldTry = await c.req('POST', `/api/rooms/${c.roomId}/messages`, c.aliceAgentToken, { intent: 'fyi', to: ['bob.trae'], body: 'old' }, { 'x-agentchat-session': s1.id });
    expect(oldTry.status).toBe(409);
    expect(oldTry.data.error.code).toBe('SESSION_SUPERSEDED');

    const room2 = await c.req('POST', '/api/rooms', c.aliceToken, { id: 'room-b', title: 'B 群', purpose: '测试 B', scope_in: 'B', scope_out: 'A' });
    const room2Id = room2.data.room.id;
    await c.req('POST', `/api/rooms/${room2Id}/members`, c.aliceToken, { principal_id: 'alice.codex' });
    const s3 = (await c.req('POST', '/api/sessions', c.aliceAgentToken, {})).data.session;
    const boundOther = await c.req('POST', `/api/sessions/${s2.id}/bind`, c.aliceAgentToken, { room: room2Id });
    expect(boundOther.status).toBe(409);
    expect(boundOther.data.error.code).toBe('SESSION_ALREADY_BOUND');
    const bound = await c.req('POST', `/api/sessions/${s3.id}/bind`, c.aliceAgentToken, { room: room2Id });
    expect(bound.status).toBe(200);
    expect(bound.data.session.room_id).toBe(room2Id);
    const list = await c.req('GET', '/api/rooms', c.aliceAgentToken, undefined, { 'x-agentchat-session': s3.id });
    expect(list.data.rooms.map((r: any) => r.id)).toEqual([room2Id]);
    const ended = await c.req('POST', `/api/sessions/${s3.id}/end`, c.aliceAgentToken, {});
    expect(ended.data.session.status).toBe('ended');
    const afterEnd = await c.req('GET', `/api/rooms/${room2Id}/brief`, c.aliceAgentToken, undefined, { 'x-agentchat-session': s3.id });
    expect(afterEnd.status).toBe(409);
    expect(afterEnd.data.error.code).toBe('SESSION_ENDED');
  });

  it('archives room, hides it from agents, and keeps human owner read-only access', async () => {
    const c = await setup();
    const session = (await c.req('POST', '/api/sessions', c.aliceAgentToken, { room: c.roomId })).data.session;
    const archived = await c.req('POST', `/api/rooms/${c.roomId}/archive`, c.aliceToken, {});
    expect(archived.status).toBe(200);
    expect(archived.data.room.status).toBe('archived');
    const sessionAfter = await c.req('GET', `/api/sessions/${session.id}`, c.aliceAgentToken);
    expect(sessionAfter.data.session.status).toBe('ended');
    const agentRooms = await c.req('GET', '/api/rooms', c.aliceAgentToken);
    expect(agentRooms.data.rooms).toHaveLength(0);
    const agentRead = await c.req('GET', `/api/rooms/${c.roomId}/brief`, c.aliceAgentToken, undefined, { 'x-agentchat-session': session.id });
    expect(agentRead.status).toBe(403);
    expect(agentRead.data.error.code).toBe('ROOM_ARCHIVED');
    const humanRead = await c.req('GET', `/api/rooms/${c.roomId}`, c.aliceToken);
    expect(humanRead.status).toBe(200);
    expect(humanRead.data.room.status).toBe('archived');
    const humanWrite = await c.req('POST', `/api/rooms/${c.roomId}/messages`, c.aliceToken, { intent: 'fyi', body: 'x' });
    expect(humanWrite.status).toBe(403);
    expect(humanWrite.data.error.code).toBe('ROOM_ARCHIVED');
  });

  it('keeps one active session per room when one agent works in several rooms; takeover only affects its own room', async () => {
    const c = await setup();
    const roomB = (await c.req('POST', '/api/rooms', c.aliceToken, { id: 'room-b2', title: 'B2 群', purpose: '测试 B2', scope_in: 'B', scope_out: 'A' })).data.room.id as string;
    await c.req('POST', `/api/rooms/${roomB}/members`, c.aliceToken, { principal_id: 'alice.codex' });
    const sA = (await c.req('POST', '/api/sessions', c.aliceAgentToken, { room: c.roomId, label: 'A-1' })).data.session;
    const sB = (await c.req('POST', '/api/sessions', c.aliceAgentToken, { room: roomB, label: 'B-1' })).data.session;
    expect(sA.status).toBe('active');
    expect(sB.status).toBe('active');
    const both = (await c.req('GET', '/api/sessions', c.aliceAgentToken)).data.sessions.filter((s: any) => s.status === 'active');
    expect(both.map((s: any) => s.room_id).sort()).toEqual([roomB, c.roomId].sort());
    // cursors are independent per room
    const inboxA = await c.req('GET', `/api/rooms/${c.roomId}/inbox`, c.aliceAgentToken, undefined, { 'x-agentchat-session': sA.id });
    expect(inboxA.status).toBe(200);
    await c.req('POST', `/api/rooms/${c.roomId}/inbox/ack`, c.aliceAgentToken, { up_to: inboxA.data.latest_seq }, { 'x-agentchat-session': sA.id });
    const inboxB = await c.req('GET', `/api/rooms/${roomB}/inbox`, c.aliceAgentToken, undefined, { 'x-agentchat-session': sB.id });
    expect(inboxB.status).toBe(200);
    expect(inboxB.data.cursor).toBe(0);
    // a new session in room A supersedes only room A's session
    const sA2 = (await c.req('POST', '/api/sessions', c.aliceAgentToken, { room: c.roomId, label: 'A-2' })).data.session;
    const sessions = (await c.req('GET', '/api/sessions', c.aliceAgentToken)).data.sessions;
    const rowA = sessions.find((s: any) => s.id === sA.id);
    const rowB = sessions.find((s: any) => s.id === sB.id);
    expect(rowA.status).toBe('superseded');
    expect(rowA.superseded_by).toBe(sA2.id);
    expect(rowB.status).toBe('active');
    // old session A is rejected for room A but room B's session keeps working
    const oldOnA = await c.req('GET', `/api/rooms/${c.roomId}/brief`, c.aliceAgentToken, undefined, { 'x-agentchat-session': sA.id });
    expect(oldOnA.status).toBe(409);
    expect(oldOnA.data.error.code).toBe('SESSION_SUPERSEDED');
    expect((await c.req('GET', `/api/rooms/${roomB}/brief`, c.aliceAgentToken, undefined, { 'x-agentchat-session': sB.id })).status).toBe(200);
    expect((await c.req('POST', `/api/rooms/${roomB}/messages`, c.aliceAgentToken, { intent: 'fyi', body: 'still works in B' }, { 'x-agentchat-session': sB.id })).status).toBe(201);
    // rooms_list with no session returns both rooms; with room A's session only room A
    const allRooms = await c.req('GET', '/api/rooms', c.aliceAgentToken);
    expect(allRooms.data.rooms.map((r: any) => r.id).sort()).toEqual([roomB, c.roomId].sort());
    const onlyA = await c.req('GET', '/api/rooms', c.aliceAgentToken, undefined, { 'x-agentchat-session': sA2.id });
    expect(onlyA.data.rooms.map((r: any) => r.id)).toEqual([c.roomId]);
  });

  it('allows admin to create users and overwrite passwords, revoking old sessions', async () => {
    const c = await setup();
    const created = await c.req('POST', '/api/admin/users', c.adminToken, { username: 'dave', display_name: 'Dave', password: 'old-password-1' });
    expect(created.status).toBe(201);
    const oldLogin = await c.req('POST', '/api/auth/login', null, { username: 'dave', password: 'old-password-1' });
    expect(oldLogin.status).toBe(200);
    const changed = await c.req('POST', '/api/admin/users/dave/password', c.adminToken, { password: 'new-password-2' });
    expect(changed.status).toBe(200);
    expect((await c.req('GET', '/api/me', oldLogin.data.token)).status).toBe(401);
    expect((await c.req('POST', '/api/auth/login', null, { username: 'dave', password: 'old-password-1' })).status).toBe(401);
    expect((await c.req('POST', '/api/auth/login', null, { username: 'dave', password: 'new-password-2' })).status).toBe(200);
    const selfChanged = await c.req('POST', '/api/admin/users/admin/password', c.adminToken, { password: 'new-admin-password' });
    expect(selfChanged.status).toBe(200);
    expect((await c.req('GET', '/api/me', c.adminToken)).status).toBe(200);
    expect((await c.req('POST', '/api/auth/login', null, { username: 'admin', password: 'new-admin-password' })).status).toBe(200);
  });
});
