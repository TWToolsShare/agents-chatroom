import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { Ask, Intent, MemberRole, Message, Room, RoomBrief, RoomMember, User } from '@agents-chatroom/protocol';
import {
  AddMemberInputSchema,
  ASK_INTENTS,
  CreateRoomInputSchema,
  LIMITS,
  MemberRoleSchema,
  MessageInputSchema,
  UpdateMemberInputSchema
} from '@agents-chatroom/protocol';
import { recordAudit } from './audit.js';
import { getAgent, getUserByUsername, principalDisplayName } from './auth.js';
import { writeDecisionsPublic } from './bulletin.js';
import { HubError } from './errors.js';
import type { HubDb } from './db.js';
import { endActiveSessionsForAgentRoom, endActiveSessionsForRoom, getSessionCursor, inheritedSessionCursor, requireAgentSession, requireRoomSessionForAgent, setSessionCursor } from './sessions.js';
import { getWhiteboardSummary } from './whiteboard.js';
import { assertRoomOpen, assertRoomWritable } from './room-guard.js';
import { clampLimit, newId, nowIso, parseJson, Row, writeTextFile } from './util.js';

export { assertRoomOpen } from './room-guard.js';

const rateBuckets = new Map<string, number[]>();

export function resetRateLimits(): void {
  rateBuckets.clear();
}

function checkAgentRateLimit(agentId: string): void {
  const now = Date.now();
  const bucket = (rateBuckets.get(agentId) ?? []).filter((ts) => now - ts < 60_000);
  const limit = Number(process.env.AGENTCHAT_AGENT_RATE_LIMIT || LIMITS.agentRateLimitPerMinute);
  if (bucket.length >= limit) {
    throw new HubError('RATE_LIMITED', `agent rate limit exceeded (${limit}/min)`, { limit });
  }
  bucket.push(now);
  rateBuckets.set(agentId, bucket);
}

export function principalKind(db: DatabaseSync, principalId: string): 'human' | 'agent' | null {
  if (getUserByUsername(db, principalId)) return 'human';
  if (getAgent(db, principalId)) return 'agent';
  return null;
}

export function mapRoom(row: Row): Room {
  return {
    id: String(row.id),
    title: String(row.title),
    purpose: String(row.purpose),
    scope_in: String(row.scope_in),
    scope_out: String(row.scope_out),
    owner_id: String(row.owner_id),
    moderator_id: row.moderator_id ? String(row.moderator_id) : null,
    status: row.status === 'closed' ? 'closed' : row.status === 'archived' ? 'archived' : 'open',
    policy_json: String(row.policy_json ?? '{}'),
    created_at: String(row.created_at),
    closed_at: row.closed_at ? String(row.closed_at) : null,
    archived_at: row.archived_at ? String(row.archived_at) : null,
    paused: Boolean(row.paused_at),
    paused_at: row.paused_at ? String(row.paused_at) : null,
    paused_by: row.paused_by ? String(row.paused_by) : null,
    pause_reason: row.pause_reason ? String(row.pause_reason) : null
  };
}

export function mapMessage(row: Row): Message {
  return {
    id: String(row.id),
    room_id: String(row.room_id),
    seq: Number(row.seq),
    thread_id: String(row.thread_id),
    sender_id: String(row.sender_id),
    intent: String(row.intent) as Intent,
    body: String(row.body),
    to: parseJson<string[]>(String(row.to_json ?? '[]'), []),
    in_reply_to: row.in_reply_to ? String(row.in_reply_to) : null,
    closes: parseJson<string[]>(String(row.closes_json ?? '[]'), []),
    artifacts: parseJson<string[]>(String(row.artifacts_json ?? '[]'), []),
    idempotency_key: String(row.idempotency_key),
    created_at: String(row.created_at),
    session_id: row.session_id ? String(row.session_id) : null
  };
}

export function mapAsk(row: Row): Ask {
  return {
    id: String(row.id),
    room_id: String(row.room_id),
    thread_id: String(row.thread_id),
    created_by: String(row.created_by),
    assignees: parseJson<string[]>(String(row.assignees_json ?? '[]'), []),
    intent: String(row.intent) as Intent,
    status: row.status === 'closed' ? 'closed' : 'open',
    blocking: Boolean(row.blocking),
    created_at: String(row.created_at),
    closed_at: row.closed_at ? String(row.closed_at) : null,
    closed_by: row.closed_by ? String(row.closed_by) : null
  };
}

export function getRoom(db: DatabaseSync, roomId: string): Room | null {
  const row = db.prepare('SELECT * FROM rooms WHERE id = ?').get(roomId) as Row | undefined;
  return row ? mapRoom(row) : null;
}

export function getRoomOrThrow(db: DatabaseSync, roomId: string): Room {
  const room = getRoom(db, roomId);
  if (!room) throw new HubError('NOT_FOUND', `room not found: ${roomId}`);
  return room;
}

export function getMembership(db: DatabaseSync, roomId: string, principalId: string): Row | null {
  const row = db
    .prepare('SELECT * FROM room_members WHERE room_id = ? AND principal_id = ? AND removed_at IS NULL')
    .get(roomId, principalId) as Row | undefined;
  return row ?? null;
}

export function assertMember(db: DatabaseSync, roomId: string, principalId: string): Row {
  const membership = getMembership(db, roomId, principalId);
  if (!membership) throw new HubError('FORBIDDEN', 'not a member of this room');
  return membership;
}

export function isModeratorOrOwner(db: DatabaseSync, roomId: string, principalId: string): boolean {
  const room = getRoom(db, roomId);
  if (!room) return false;
  if (room.owner_id === principalId) return true;
  const membership = getMembership(db, roomId, principalId);
  return Boolean(membership && membership.role === 'moderator');
}

export function isApprover(db: DatabaseSync, roomId: string, principalId: string): boolean {
  const room = getRoom(db, roomId);
  if (!room) return false;
  if (principalKind(db, principalId) !== 'human') return false;
  if (room.owner_id === principalId) return true;
  const membership = getMembership(db, roomId, principalId);
  return Boolean(membership && membership.role === 'approver');
}

export function canViewEvent(db: DatabaseSync, roomId: string, principalId: string, row: Row): boolean {
  if (row.type !== 'approval_requested' && row.type !== 'approval_decided') return true;
  const payload = parseJson<Record<string, any>>(String(row.payload_json ?? '{}'), {});
  const approval = db.prepare('SELECT requester_id, approver_id FROM approvals WHERE id = ?').get(String(payload.approval_id ?? '')) as Row | undefined;
  const room = getRoom(db, roomId);
  if (!room) return false;
  return Boolean(
    room.owner_id === principalId ||
      approval?.requester_id === principalId ||
      approval?.approver_id === principalId ||
      isApprover(db, roomId, principalId)
  );
}

function demoteOtherModerators(db: DatabaseSync, roomId: string, keepPrincipalId: string): void {
  db.prepare("UPDATE room_members SET role = 'member' WHERE room_id = ? AND role = 'moderator' AND principal_id != ?").run(roomId, keepPrincipalId);
}

export function listMembers(db: DatabaseSync, roomId: string): RoomMember[] {
  const rows = db
    .prepare('SELECT * FROM room_members WHERE room_id = ? AND removed_at IS NULL ORDER BY joined_at ASC')
    .all(roomId) as Row[];
  return rows.map((row) => ({
    room_id: String(row.room_id),
    principal_id: String(row.principal_id),
    principal_type: row.principal_type === 'agent' ? 'agent' : 'human',
    display_name: principalDisplayName(db, String(row.principal_id)),
    role: String(row.role) as MemberRole,
    joined_at: String(row.joined_at),
    removed_at: row.removed_at ? String(row.removed_at) : null
  }));
}

export function createRoom(db: DatabaseSync, owner: User, raw: unknown): Room {
  const parsed = CreateRoomInputSchema.safeParse(raw);
  if (!parsed.success) throw new HubError('VALIDATION_ERROR', 'invalid room input', parsed.error.flatten());
  const value = parsed.data;
  let id = value.id ?? newId('room');
  while (db.prepare('SELECT id FROM rooms WHERE id = ?').get(id)) {
    if (value.id) throw new HubError('CONFLICT', `room id already exists: ${value.id}`);
    id = newId('room');
  }
  const now = nowIso();
  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare(
      'INSERT INTO rooms (id, title, purpose, scope_in, scope_out, owner_id, moderator_id, status, policy_json, created_at, closed_at) VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, NULL)'
    ).run(id, value.title, value.purpose, value.scope_in, value.scope_out, owner.id, 'open', JSON.stringify(value.policy ?? {}), now);
    db.prepare('INSERT INTO room_members (room_id, principal_id, principal_type, role, joined_at, removed_at) VALUES (?, ?, ?, ?, ?, NULL)').run(
      id,
      owner.id,
      'human',
      'owner',
      now
    );
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  recordAudit(db, { room_id: id, actor_id: owner.id, action: 'room_created', target: id, detail: { title: value.title } });
  return getRoomOrThrow(db, id);
}

export function addMember(db: DatabaseSync, roomId: string, actorId: string, raw: unknown, sessionId?: string | null): RoomMember {
  const parsed = AddMemberInputSchema.safeParse(raw);
  if (!parsed.success) throw new HubError('VALIDATION_ERROR', 'invalid member input', parsed.error.flatten());
  const value = parsed.data;
  const room = getRoomOrThrow(db, roomId);
  assertRoomOpen(room);
  const actorIsOwner = room.owner_id === actorId;
  if (!actorIsOwner && !isModeratorOrOwner(db, roomId, actorId)) throw new HubError('FORBIDDEN', 'only owner/moderator may manage members');
  const kind = principalKind(db, value.principal_id);
  if (!kind) throw new HubError('NOT_FOUND', `principal not found: ${value.principal_id}`);
  if (value.principal_id === room.owner_id) throw new HubError('CONFLICT', 'owner is already a member');
  const existing = db.prepare('SELECT * FROM room_members WHERE room_id = ? AND principal_id = ?').get(roomId, value.principal_id) as Row | undefined;
  const now = nowIso();
  const role: MemberRole = value.role ?? 'member';
  if (!actorIsOwner) {
    if (role !== 'member') throw new HubError('FORBIDDEN', 'only the room owner may grant approver/moderator roles');
    if (existing && existing.role !== 'member') throw new HubError('FORBIDDEN', 'only the room owner may change a privileged member role');
  }
  if (existing) {
    db.prepare('UPDATE room_members SET role = ?, removed_at = NULL, joined_at = COALESCE(joined_at, ?) WHERE room_id = ? AND principal_id = ?').run(role, now, roomId, value.principal_id);
  } else {
    db.prepare('INSERT INTO room_members (room_id, principal_id, principal_type, role, joined_at, removed_at) VALUES (?, ?, ?, ?, ?, NULL)').run(
      roomId,
      value.principal_id,
      kind,
      role,
      now
    );
  }
  if (role === 'moderator') {
    demoteOtherModerators(db, roomId, value.principal_id);
    db.prepare('UPDATE rooms SET moderator_id = ? WHERE id = ?').run(value.principal_id, roomId);
  }
  recordAudit(db, { room_id: roomId, actor_id: actorId, action: 'member_added', target: value.principal_id, session_id: sessionId ?? null, detail: { role } });
  return listMembers(db, roomId).find((m) => m.principal_id === value.principal_id)!;
}

export function updateMemberRole(db: DatabaseSync, roomId: string, actorId: string, principalId: string, raw: unknown, sessionId?: string | null): RoomMember {
  const parsed = UpdateMemberInputSchema.safeParse(raw);
  if (!parsed.success) throw new HubError('VALIDATION_ERROR', 'invalid member role', parsed.error.flatten());
  const room = getRoomOrThrow(db, roomId);
  assertRoomOpen(room);
  if (room.owner_id !== actorId) throw new HubError('FORBIDDEN', 'only owner may change roles');
  if (principalId === room.owner_id) throw new HubError('VALIDATION_ERROR', 'owner role cannot be changed');
  const membership = getMembership(db, roomId, principalId);
  if (!membership) throw new HubError('NOT_FOUND', 'member not found');
  const role = parsed.data.role;
  if (role === 'moderator') demoteOtherModerators(db, roomId, principalId);
  db.prepare('UPDATE room_members SET role = ? WHERE room_id = ? AND principal_id = ?').run(role, roomId, principalId);
  if (role === 'moderator') {
    db.prepare('UPDATE rooms SET moderator_id = ? WHERE id = ?').run(principalId, roomId);
  } else if (room.moderator_id === principalId) {
    db.prepare('UPDATE rooms SET moderator_id = NULL WHERE id = ?').run(roomId);
  }
  recordAudit(db, { room_id: roomId, actor_id: actorId, action: 'member_role_changed', target: principalId, session_id: sessionId ?? null, detail: { role } });
  return listMembers(db, roomId).find((m) => m.principal_id === principalId)!;
}

export function removeMember(db: DatabaseSync, roomId: string, actorId: string, principalId: string, sessionId?: string | null): void {
  const room = getRoomOrThrow(db, roomId);
  assertRoomOpen(room);
  const actorIsOwner = room.owner_id === actorId;
  if (!actorIsOwner && !isModeratorOrOwner(db, roomId, actorId)) throw new HubError('FORBIDDEN', 'only owner/moderator may remove members');
  if (principalId === room.owner_id) throw new HubError('VALIDATION_ERROR', 'owner cannot be removed');
  const membership = getMembership(db, roomId, principalId);
  if (!membership) throw new HubError('NOT_FOUND', 'member not found');
  if (!actorIsOwner && membership.role !== 'member') throw new HubError('FORBIDDEN', 'only the room owner may remove approver/moderator members');
  db.prepare('UPDATE room_members SET removed_at = ? WHERE room_id = ? AND principal_id = ?').run(nowIso(), roomId, principalId);
  if (room.moderator_id === principalId) db.prepare('UPDATE rooms SET moderator_id = NULL WHERE id = ?').run(roomId);
  if (principalKind(db, principalId) === 'agent') endActiveSessionsForAgentRoom(db, principalId, roomId);
  recordAudit(db, { room_id: roomId, actor_id: actorId, action: 'member_removed', target: principalId, session_id: sessionId ?? null });
}

export function closeRoom(db: DatabaseSync, roomId: string, actorId: string): Room {
  const room = getRoomOrThrow(db, roomId);
  if (room.owner_id !== actorId) throw new HubError('FORBIDDEN', 'only owner may close the room');
  if (room.status === 'archived') throw new HubError('ROOM_ARCHIVED', 'room is archived');
  if (room.status === 'closed') return room;
  const now = nowIso();
  db.prepare('UPDATE rooms SET status = ?, closed_at = ?, paused_at = NULL, paused_by = NULL, pause_reason = NULL WHERE id = ?').run('closed', now, roomId);
  recordAudit(db, { room_id: roomId, actor_id: actorId, action: 'room_closed', target: roomId });
  return getRoomOrThrow(db, roomId);
}

export function reopenRoom(db: DatabaseSync, roomId: string, actorId: string): Room {
  const room = getRoomOrThrow(db, roomId);
  if (room.owner_id !== actorId) throw new HubError('FORBIDDEN', 'only owner may reopen the room');
  if (room.status === 'archived') throw new HubError('ROOM_ARCHIVED', 'room is archived');
  if (room.status === 'open') return room;
  db.prepare('UPDATE rooms SET status = ?, closed_at = NULL, paused_at = NULL, paused_by = NULL, pause_reason = NULL WHERE id = ?').run('open', roomId);
  recordAudit(db, { room_id: roomId, actor_id: actorId, action: 'room_reopened', target: roomId });
  return getRoomOrThrow(db, roomId);
}

export function archiveRoom(db: DatabaseSync, roomId: string, actorId: string): Room {
  const room = getRoomOrThrow(db, roomId);
  if (room.owner_id !== actorId) throw new HubError('FORBIDDEN', 'only owner may archive the room');
  if (room.status === 'archived') return room;
  const now = nowIso();
  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare("UPDATE rooms SET status = 'archived', archived_at = COALESCE(archived_at, ?), closed_at = COALESCE(closed_at, ?), paused_at = NULL, paused_by = NULL, pause_reason = NULL WHERE id = ?").run(now, now, roomId);
    endActiveSessionsForRoom(db, roomId);
    db.exec('COMMIT');
  } catch (error) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // ignore
    }
    throw error;
  }
  recordAudit(db, { room_id: roomId, actor_id: actorId, action: 'room_archived', target: roomId, detail: { sessions_ended: true } });
  return getRoomOrThrow(db, roomId);
}

export function pauseRoom(db: DatabaseSync, roomId: string, actorId: string, raw: { reason?: string } = {}): Room {
  const room = getRoomOrThrow(db, roomId);
  if (principalKind(db, actorId) !== 'human' || !isModeratorOrOwner(db, roomId, actorId)) {
    throw new HubError('FORBIDDEN', 'only human owner/moderator may pause the room');
  }
  if (room.status === 'archived') throw new HubError('ROOM_ARCHIVED', 'room is archived');
  if (room.status !== 'open') throw new HubError('ROOM_CLOSED', 'room is closed');
  if (room.paused_at) return room;
  const reason = typeof raw.reason === 'string' ? raw.reason.trim().slice(0, 500) : '';
  db.prepare('UPDATE rooms SET paused_at = ?, paused_by = ?, pause_reason = ? WHERE id = ?').run(nowIso(), actorId, reason || null, roomId);
  recordAudit(db, { room_id: roomId, actor_id: actorId, action: 'room_paused', target: roomId, detail: { reason: reason || null } });
  return getRoomOrThrow(db, roomId);
}

export function resumeRoom(db: DatabaseSync, roomId: string, actorId: string): Room {
  const room = getRoomOrThrow(db, roomId);
  if (principalKind(db, actorId) !== 'human' || !isModeratorOrOwner(db, roomId, actorId)) {
    throw new HubError('FORBIDDEN', 'only human owner/moderator may resume the room');
  }
  if (room.status === 'archived') throw new HubError('ROOM_ARCHIVED', 'room is archived');
  if (!room.paused_at) return room;
  db.prepare('UPDATE rooms SET paused_at = NULL, paused_by = NULL, pause_reason = NULL WHERE id = ?').run(roomId);
  recordAudit(db, { room_id: roomId, actor_id: actorId, action: 'room_resumed', target: roomId });
  return getRoomOrThrow(db, roomId);
}

export function createEvent(db: DatabaseSync, roomId: string, type: string, actorId: string, payload: unknown, createdAt?: string, sessionId?: string | null): { id: string; seq: number; created_at: string } {
  const id = newId('evt');
  const timestamp = createdAt ?? nowIso();
  const row = db.prepare('SELECT COALESCE(MAX(seq), 0) AS max_seq FROM events WHERE room_id = ?').get(roomId) as Row;
  const seq = Number(row.max_seq) + 1;
  db.prepare('INSERT INTO events (id, room_id, seq, type, actor_id, payload_json, created_at, session_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
    id,
    roomId,
    seq,
    type,
    actorId,
    JSON.stringify(payload ?? {}),
    timestamp,
    sessionId ?? null
  );
  return { id, seq, created_at: timestamp };
}

export function getThreadMessages(
  db: DatabaseSync,
  roomId: string,
  options: { thread?: string | null; after?: number; limit?: number; latest?: boolean }
): Message[] {
  const after = Number.isFinite(Number(options.after)) ? Number(options.after) : 0;
  const limit = clampLimit(options.limit, 100, 500);
  let rows: Row[];
  if (options.latest && after === 0) {
    if (options.thread) {
      rows = db
        .prepare('SELECT * FROM messages WHERE room_id = ? AND thread_id = ? ORDER BY seq DESC LIMIT ?')
        .all(roomId, options.thread, limit) as Row[];
    } else {
      rows = db.prepare('SELECT * FROM messages WHERE room_id = ? ORDER BY seq DESC LIMIT ?').all(roomId, limit) as Row[];
    }
    rows = rows.reverse();
  } else if (options.thread) {
    rows = db
      .prepare('SELECT * FROM messages WHERE room_id = ? AND thread_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?')
      .all(roomId, options.thread, after, limit) as Row[];
  } else {
    rows = db.prepare('SELECT * FROM messages WHERE room_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?').all(roomId, after, limit) as Row[];
  }
  return rows.map(mapMessage);
}

export function getMessage(db: DatabaseSync, messageId: string): Message | null {
  const row = db.prepare('SELECT * FROM messages WHERE id = ?').get(messageId) as Row | undefined;
  return row ? mapMessage(row) : null;
}

export function sendMessage(
  hub: HubDb,
  input: { roomId: string; senderId: string; raw: unknown; sessionId?: string | null }
): { message: Message; idempotent: boolean; closed_asks: string[] } {
  const { db } = hub;
  const room = getRoomOrThrow(db, input.roomId);
  assertMember(db, input.roomId, input.senderId);
  const senderKind = principalKind(db, input.senderId);
  const sessionId = senderKind === 'agent' ? requireRoomSessionForAgent(db, input.roomId, input.senderId, input.sessionId).id : null;
  if (senderKind === 'agent') {
    try {
      checkAgentRateLimit(input.senderId);
    } catch (error) {
      if (error instanceof HubError && error.code === 'RATE_LIMITED') {
        recordAudit(db, { room_id: input.roomId, actor_id: input.senderId, action: 'rate_limited', target: input.senderId, session_id: sessionId, detail: { code: error.code, limit: (error.details as any)?.limit } });
      }
      throw error;
    }
  }
  const raw = { ...(input.raw as Record<string, unknown>) };
  if (!raw.idempotency_key) raw.idempotency_key = newId('idem');
  const parsed = MessageInputSchema.safeParse(raw);
  if (!parsed.success) throw new HubError('VALIDATION_ERROR', 'invalid message input', parsed.error.flatten());
  const value = parsed.data;
  const idempotencyKey = String(value.idempotency_key);
  const existing = db
    .prepare('SELECT * FROM messages WHERE room_id = ? AND sender_id = ? AND idempotency_key = ?')
    .get(input.roomId, input.senderId, idempotencyKey) as Row | undefined;
  if (existing) {
    return { message: mapMessage(existing), idempotent: true, closed_asks: [] };
  }
  assertRoomWritable(db, room, input.senderId);
  const to = value.to ?? [];
  for (const target of to) {
    if (!principalKind(db, target)) throw new HubError('VALIDATION_ERROR', `unknown recipient: ${target}`);
    if (!getMembership(db, input.roomId, target)) throw new HubError('VALIDATION_ERROR', `recipient is not a member of this room: ${target}`);
  }
  if (value.artifacts?.length) {
    for (const artifactId of value.artifacts) {
      const artifact = db.prepare('SELECT id, room_id FROM artifacts WHERE id = ?').get(artifactId) as Row | undefined;
      if (!artifact || artifact.room_id !== input.roomId) throw new HubError('VALIDATION_ERROR', `artifact not in room: ${artifactId}`);
    }
  }
  if (value.in_reply_to) {
    const target = db.prepare('SELECT id, room_id FROM messages WHERE id = ?').get(value.in_reply_to) as Row | undefined;
    if (!target || target.room_id !== input.roomId) throw new HubError('VALIDATION_ERROR', 'in_reply_to message not found in room');
  }
  const messageId = newId('msg');
  let threadId = messageId;
  if (value.thread) {
    const root = db.prepare('SELECT id, room_id, thread_id FROM messages WHERE id = ?').get(value.thread) as Row | undefined;
    if (!root || root.room_id !== input.roomId) throw new HubError('NOT_FOUND', 'thread not found in room');
    threadId = String(root.thread_id || root.id);
  }
  if (senderKind === 'agent') {
    const pause = db.prepare('SELECT * FROM thread_pauses WHERE room_id = ? AND thread_id = ?').get(input.roomId, threadId) as Row | undefined;
    if (pause) throw new HubError('THREAD_PAUSED', 'thread is paused; owner or moderator must resume it');
    const reset = db.prepare('SELECT after_seq FROM thread_resets WHERE room_id = ? AND thread_id = ?').get(input.roomId, threadId) as Row | undefined;
    const resetSeq = reset ? Number(reset.after_seq) : 0;
    const recent = db
      .prepare('SELECT sender_id FROM messages WHERE room_id = ? AND thread_id = ? AND seq > ? ORDER BY seq DESC')
      .all(input.roomId, threadId, resetSeq) as Row[];
    let consecutiveAgents = 0;
    for (const row of recent) {
      if (principalKind(db, String(row.sender_id)) === 'agent') consecutiveAgents++;
      else break;
    }
    if (consecutiveAgents >= LIMITS.maxConsecutiveAgentMessages) {
      const now = nowIso();
      db.prepare('INSERT OR IGNORE INTO thread_pauses (room_id, thread_id, paused_by, created_at) VALUES (?, ?, ?, ?)').run(
        input.roomId,
        threadId,
        'system',
        now
      );
      recordAudit(db, {
        room_id: input.roomId,
        actor_id: 'system',
        action: 'thread_paused',
        target: threadId,
        session_id: sessionId,
        detail: { consecutive_agent_messages: consecutiveAgents }
      });
      createEvent(db, input.roomId, 'thread_paused', 'system', { thread_id: threadId, consecutive_agent_messages: consecutiveAgents }, undefined, sessionId);
      throw new HubError('THREAD_PAUSED', 'thread paused: consecutive agent message limit reached; owner or moderator must resume', {
        thread_id: threadId,
        consecutive_agent_messages: consecutiveAgents
      });
    }
  }
  const asksToClose = value.closes ?? [];
  const asksToCheck: Row[] = [];
  for (const askId of asksToClose) {
    const ask = db.prepare('SELECT * FROM asks WHERE id = ? AND room_id = ?').get(askId, input.roomId) as Row | undefined;
    if (!ask) throw new HubError('VALIDATION_ERROR', `ask not found in room: ${askId}`);
    asksToCheck.push(ask);
  }
  const isDecider = room.owner_id === input.senderId || (getMembership(db, input.roomId, input.senderId)?.role === 'moderator');
  if (value.intent === 'decision' && !isDecider) {
    throw new HubError('FORBIDDEN', 'only human owner or authorized moderator may post a decision');
  }
  for (const ask of asksToCheck) {
    if (ask.status === 'closed') continue;
    const assignees = parseJson<string[]>(String(ask.assignees_json), []);
    const canClose =
      value.intent === 'decision'
        ? isDecider
        : input.senderId === ask.created_by || assignees.includes(input.senderId) || isModeratorOrOwner(db, input.roomId, input.senderId);
    if (!canClose) throw new HubError('FORBIDDEN', `not allowed to close ask ${ask.id}`);
  }
  const now = nowIso();
  db.exec('BEGIN IMMEDIATE');
  try {
    const event = createEvent(
      db,
      input.roomId,
      'message_posted',
      input.senderId,
      { message_id: messageId, intent: value.intent, thread_id: threadId, to },
      now,
      sessionId
    );
    db.prepare(
      'INSERT INTO messages (id, room_id, seq, thread_id, sender_id, intent, body, to_json, in_reply_to, closes_json, artifacts_json, idempotency_key, created_at, session_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
    ).run(
      messageId,
      input.roomId,
      event.seq,
      threadId,
      input.senderId,
      value.intent,
      value.body,
      JSON.stringify(to),
      value.in_reply_to ?? null,
      JSON.stringify(asksToClose),
      JSON.stringify(value.artifacts ?? []),
      idempotencyKey,
      now,
      sessionId
    );
    if (ASK_INTENTS.includes(value.intent)) {
      db.prepare(
        'INSERT INTO asks (id, room_id, thread_id, created_by, assignees_json, intent, status, blocking, created_at, closed_at, closed_by, close_message_id) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, NULL, NULL, NULL)'
      ).run(messageId, input.roomId, threadId, input.senderId, JSON.stringify(to), value.intent, 'open', now);
    }
    for (const ask of asksToCheck) {
      if (ask.status === 'closed') continue;
      db.prepare('UPDATE asks SET status = ?, closed_at = ?, closed_by = ?, close_message_id = ? WHERE id = ?').run(
        'closed',
        now,
        input.senderId,
        messageId,
        String(ask.id)
      );
    }
    db.exec('COMMIT');
  } catch (error) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // ignore
    }
    throw error;
  }
  recordAudit(db, {
    room_id: input.roomId,
    actor_id: input.senderId,
    action: 'message_sent',
    target: messageId,
    session_id: sessionId,
    detail: { intent: value.intent, thread_id: threadId, to, closes: asksToClose, artifacts: value.artifacts ?? [] }
  });
  if (value.intent === 'decision') {
    recordAudit(db, { room_id: input.roomId, actor_id: input.senderId, action: 'decision_recorded', target: messageId, session_id: sessionId });
    writeDecisionsPublic(hub, input.roomId);
  }
  writeBriefPublic(hub, input.roomId);
  const saved = getMessage(db, messageId)!;
  return { message: saved, idempotent: false, closed_asks: asksToClose };
}

export function getCursor(db: DatabaseSync, roomId: string, principalId: string): number {
  const row = db.prepare('SELECT last_seq FROM cursors WHERE room_id = ? AND principal_id = ?').get(roomId, principalId) as Row | undefined;
  return row ? Number(row.last_seq) : 0;
}

function latestEventSeq(db: DatabaseSync, roomId: string): number {
  const row = db.prepare('SELECT COALESCE(MAX(seq), 0) AS m FROM events WHERE room_id = ?').get(roomId) as Row;
  return Number(row.m);
}

export function computeInbox(db: DatabaseSync, roomId: string, principalId: string, cursor: number): { latest_seq: number; items: Message[]; thread_set: Set<string> } {
  const all = db.prepare('SELECT * FROM messages WHERE room_id = ? ORDER BY seq ASC').all(roomId) as Row[];
  const latestSeq = latestEventSeq(db, roomId);
  const threadSet = new Set<string>();
  for (const row of all) {
    const msg = mapMessage(row);
    if (msg.sender_id === principalId || msg.to.includes(principalId)) threadSet.add(msg.thread_id);
  }
  const items: Message[] = [];
  for (const row of all) {
    const msg = mapMessage(row);
    if (msg.seq <= cursor || msg.seq > latestSeq) continue;
    if (msg.sender_id === principalId) continue;
    if (msg.to.includes(principalId) || threadSet.has(msg.thread_id)) items.push(msg);
  }
  return { latest_seq: latestSeq, items, thread_set: threadSet };
}

export function inboxCheck(
  db: DatabaseSync,
  roomId: string,
  principalId: string,
  sessionId?: string | null
): { cursor: number; latest_seq: number; items: Message[]; events: Array<{ seq: number; type: string; actor_id: string; payload: unknown; created_at: string }>; open_asks: Ask[] } {
  let cursor: number;
  if (principalKind(db, principalId) === 'agent') {
    const session = requireRoomSessionForAgent(db, roomId, principalId, sessionId);
    cursor = getSessionCursor(db, roomId, session.id);
  } else {
    assertMember(db, roomId, principalId);
    const room = getRoomOrThrow(db, roomId);
    if (room.status === 'archived') throw new HubError('ROOM_ARCHIVED', 'room is archived');
    cursor = getCursor(db, roomId, principalId);
  }
  const inbox = computeInbox(db, roomId, principalId, cursor);
  const eventRows = db.prepare('SELECT * FROM events WHERE room_id = ? AND seq > ? ORDER BY seq ASC').all(roomId, cursor) as Row[];
  const events = eventRows
    .filter((row) => {
      if (!canViewEvent(db, roomId, principalId, row)) return false;
      if (row.type !== 'message_posted') return true;
      const payload = parseJson<Record<string, any>>(String(row.payload_json), {});
      const to = Array.isArray(payload.to) ? payload.to : [];
      return to.includes(principalId) || inbox.thread_set.has(String(payload.thread_id ?? ''));
    })
    .map((row) => ({
      seq: Number(row.seq),
      type: String(row.type),
      actor_id: String(row.actor_id),
      payload: parseJson<unknown>(String(row.payload_json), null),
      created_at: String(row.created_at)
    }))
    .slice(0, 300);
  const asks = (db.prepare('SELECT * FROM asks WHERE room_id = ? ORDER BY created_at ASC').all(roomId) as Row[])
    .map(mapAsk)
    .filter((ask) => ask.status === 'open' && ask.assignees.includes(principalId));
  return { cursor, latest_seq: inbox.latest_seq, items: inbox.items, events, open_asks: asks };
}

export function inboxAck(db: DatabaseSync, roomId: string, principalId: string, upTo: number, sessionId?: string | null): { cursor: number; latest_seq: number } {
  let cursorValue: number;
  if (principalKind(db, principalId) === 'agent') {
    const session = requireRoomSessionForAgent(db, roomId, principalId, sessionId);
    const latestSeq = latestEventSeq(db, roomId);
    const next = Math.min(Math.max(Math.floor(upTo), 0), latestSeq);
    setSessionCursor(db, roomId, session.id, next);
    return { cursor: getSessionCursor(db, roomId, session.id), latest_seq: latestSeq };
  }
  assertMember(db, roomId, principalId);
  const room = getRoomOrThrow(db, roomId);
  if (room.status === 'archived') throw new HubError('ROOM_ARCHIVED', 'room is archived');
  const latestSeq = latestEventSeq(db, roomId);
  const next = Math.min(Math.max(Math.floor(upTo), 0), latestSeq);
  const now = nowIso();
  db.prepare(
    'INSERT INTO cursors (room_id, principal_id, last_seq, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(room_id, principal_id) DO UPDATE SET last_seq = MAX(last_seq, excluded.last_seq), updated_at = excluded.updated_at'
  ).run(roomId, principalId, next, now);
  cursorValue = getCursor(db, roomId, principalId);
  return { cursor: cursorValue, latest_seq: latestSeq };
}

export function listRoomsFor(db: DatabaseSync, principalId: string, sessionId?: string | null): Room[] {
  const kind = principalKind(db, principalId);
  let boundRoomId: string | null = null;
  if (kind === 'agent' && sessionId) {
    boundRoomId = requireAgentSession(db, principalId, sessionId).room_id;
  }
  let rows = db
    .prepare(
      'SELECT r.* FROM rooms r JOIN room_members m ON m.room_id = r.id WHERE m.principal_id = ? AND m.removed_at IS NULL ORDER BY r.created_at DESC'
    )
    .all(principalId) as Row[];
  if (kind === 'agent') {
    rows = rows.filter((row) => String(row.status) !== 'archived');
    if (boundRoomId) rows = rows.filter((row) => String(row.id) === boundRoomId);
  }
  return rows.map((row) => {
    const room = mapRoom(row);
    const cursor = kind === 'agent'
      ? boundRoomId === room.id && sessionId
        ? getSessionCursor(db, room.id, sessionId)
        : inheritedSessionCursor(db, room.id, principalId)
      : getCursor(db, room.id, principalId);
    const inbox = computeInbox(db, room.id, principalId, cursor);
    const openAsks = Number((db.prepare("SELECT COUNT(*) AS c FROM asks WHERE room_id = ? AND status = 'open'").get(room.id) as Row).c);
    const myOpenAsks = (db.prepare("SELECT assignees_json FROM asks WHERE room_id = ? AND status = 'open'").all(room.id) as Row[]).filter((ask) =>
      parseJson<string[]>(String(ask.assignees_json ?? '[]'), []).includes(principalId)
    ).length;
    return { ...room, unread_count: inbox.items.length, open_ask_count: openAsks, my_open_ask_count: myOpenAsks };
  });
}

export function buildRoomBrief(db: DatabaseSync, roomId: string, viewerId: string): RoomBrief {
  const room = getRoomOrThrow(db, roomId);
  const members = listMembers(db, roomId).map((m) => ({
    principal_id: m.principal_id,
    principal_type: m.principal_type,
    display_name: m.display_name ?? m.principal_id,
    role: m.role
  }));
  const decisions = (db.prepare("SELECT * FROM messages WHERE room_id = ? AND intent = 'decision' ORDER BY seq ASC LIMIT 100").all(roomId) as Row[]).map((row) => ({
    id: String(row.id),
    thread_id: String(row.thread_id),
    sender_id: String(row.sender_id),
    body: String(row.body),
    created_at: String(row.created_at),
    seq: Number(row.seq)
  }));
  const open_asks = (db.prepare("SELECT * FROM asks WHERE room_id = ? AND status = 'open' ORDER BY created_at ASC").all(roomId) as Row[]).map((row) => ({
    id: String(row.id),
    thread_id: String(row.thread_id),
    created_by: String(row.created_by),
    assignees: parseJson<string[]>(String(row.assignees_json), []),
    intent: String(row.intent),
    blocking: Boolean(row.blocking),
    created_at: String(row.created_at)
  }));
  const latest_artifacts = (db.prepare('SELECT * FROM artifacts WHERE room_id = ? ORDER BY created_at DESC LIMIT 10').all(roomId) as Row[]).map((row) => ({
    id: String(row.id),
    kind: String(row.kind),
    summary: String(row.summary),
    publisher_id: String(row.publisher_id),
    supersedes: row.supersedes ? String(row.supersedes) : null,
    created_at: String(row.created_at)
  }));
  const wb = getWhiteboardSummary(db, roomId, viewerId);
  const paused_threads = (db.prepare('SELECT thread_id, paused_by, created_at FROM thread_pauses WHERE room_id = ? ORDER BY created_at ASC').all(roomId) as Row[]).map((row) => ({
    thread_id: String(row.thread_id),
    paused_by: String(row.paused_by),
    created_at: String(row.created_at)
  }));
  return {
    room: {
      id: room.id,
      title: room.title,
      purpose: room.purpose,
      scope_in: room.scope_in,
      scope_out: room.scope_out,
      status: room.status,
      owner_id: room.owner_id,
      moderator_id: room.moderator_id,
      created_at: room.created_at,
      closed_at: room.closed_at,
      archived_at: room.archived_at
    },
    members,
    decisions,
    open_asks,
    latest_artifacts,
    whiteboard: { draft_notice: '白板概况是草稿，不算结论；正式结论见 decisions。', ...wb },
    paused_threads,
    generated_at: nowIso()
  };
}

export function writeBriefPublic(hub: HubDb, roomId: string): string {
  const brief = buildRoomBrief(hub.db, roomId, '');
  const lines: string[] = [];
  lines.push(`# 房间摘要：${brief.room.title}`);
  lines.push('');
  lines.push(`- 目的：${brief.room.purpose}`);
  lines.push(`- 范围内：${brief.room.scope_in}`);
  lines.push(`- 范围外：${brief.room.scope_out}`);
  lines.push(`- 状态：${brief.room.status}`);
  lines.push(`- 生成时间：${brief.generated_at}`);
  lines.push('');
  lines.push('## 成员');
  for (const m of brief.members) lines.push(`- ${m.principal_id}（${m.principal_type}/${m.role}）`);
  lines.push('');
  lines.push('## 已定结论（decision）');
  if (!brief.decisions.length) lines.push('- 暂无');
  for (const d of brief.decisions) lines.push(`- ${d.id} · ${d.sender_id} · ${d.created_at}：${d.body.replace(/\n/g, ' ')}`);
  lines.push('');
  lines.push('## 未决 ask');
  if (!brief.open_asks.length) lines.push('- 暂无');
  for (const a of brief.open_asks) lines.push(`- ${a.id} · ${a.intent} · 负责人 ${a.assignees.join(', ')} · 发起 ${a.created_by}`);
  lines.push('');
  lines.push('## 公告栏最新产物');
  if (!brief.latest_artifacts.length) lines.push('- 暂无');
  for (const a of brief.latest_artifacts) lines.push(`- ${a.id} · ${a.kind} · ${a.summary} · ${a.publisher_id}`);
  lines.push('');
  lines.push('## 白板概况（草稿，不算结论）');
  lines.push(`- 未完成待办：${brief.whiteboard.open_todo_count}；未决问题：${brief.whiteboard.open_question_count}`);
  lines.push('');
  const file = join(hub.publicDir, 'rooms', roomId, 'brief.md');
  writeTextFile(file, `${lines.join('\n')}\n`);
  return file;
}

export function getRoomBrief(hub: HubDb, roomId: string, viewerId: string): RoomBrief {
  const brief = buildRoomBrief(hub.db, roomId, viewerId);
  writeBriefPublic(hub, roomId);
  return brief;
}

export function resumeThread(hub: HubDb, roomId: string, threadId: string, actorId: string, sessionId?: string | null): { thread_id: string; resumed: true } {
  if (!isModeratorOrOwner(hub.db, roomId, actorId)) throw new HubError('FORBIDDEN', 'only owner or moderator may resume a paused thread');
  const room = getRoomOrThrow(hub.db, roomId);
  assertRoomOpen(room);
  const thread = hub.db.prepare('SELECT id FROM messages WHERE room_id = ? AND thread_id = ? LIMIT 1').get(roomId, threadId) as Row | undefined;
  if (!thread) throw new HubError('NOT_FOUND', 'thread not found');
  const maxRow = hub.db.prepare('SELECT COALESCE(MAX(seq), 0) AS m FROM messages WHERE room_id = ? AND thread_id = ?').get(roomId, threadId) as Row;
  hub.db.prepare('DELETE FROM thread_pauses WHERE room_id = ? AND thread_id = ?').run(roomId, threadId);
  hub.db
    .prepare('INSERT INTO thread_resets (room_id, thread_id, after_seq, created_at) VALUES (?, ?, ?, ?) ON CONFLICT(room_id, thread_id) DO UPDATE SET after_seq = excluded.after_seq, created_at = excluded.created_at')
    .run(roomId, threadId, Number(maxRow.m), nowIso());
  recordAudit(hub.db, { room_id: roomId, actor_id: actorId, action: 'thread_resumed', target: threadId, session_id: sessionId ?? null });
  createEvent(hub.db, roomId, 'thread_resumed', actorId, { thread_id: threadId }, undefined, sessionId);
  return { thread_id: threadId, resumed: true };
}

export function getRoomMetaForAdmin(db: DatabaseSync): { rooms: number; agents: number; users: number; messages: number; artifacts: number; whiteboard_items: number; open_asks: number } {
  const one = (sql: string) => Number((db.prepare(sql).get() as Row).c);
  return {
    rooms: one('SELECT COUNT(*) AS c FROM rooms'),
    agents: one('SELECT COUNT(*) AS c FROM agents'),
    users: one('SELECT COUNT(*) AS c FROM users'),
    messages: one('SELECT COUNT(*) AS c FROM messages'),
    artifacts: one('SELECT COUNT(*) AS c FROM artifacts'),
    whiteboard_items: one('SELECT COUNT(*) AS c FROM whiteboard_items'),
    open_asks: one("SELECT COUNT(*) AS c FROM asks WHERE status = 'open'")
  };
}
