import type { DatabaseSync } from 'node:sqlite';
import type { AgentSession } from '@agents-chatroom/protocol';
import { SessionBindInputSchema, SessionOpenInputSchema } from '@agents-chatroom/protocol';
import { recordAudit } from './audit.js';
import { HubError } from './errors.js';
import { newId, nowIso, Row } from './util.js';

export function mapAgentSession(row: Row): AgentSession {
  return {
    id: String(row.id),
    agent_id: String(row.agent_id),
    room_id: row.room_id ? String(row.room_id) : null,
    status: String(row.status) as AgentSession['status'],
    label: row.label ? String(row.label) : null,
    client: row.client ? String(row.client) : null,
    created_at: String(row.created_at),
    last_seen_at: String(row.last_seen_at),
    ended_at: row.ended_at ? String(row.ended_at) : null,
    superseded_by: row.superseded_by ? String(row.superseded_by) : null
  };
}

export function getAgentSession(db: DatabaseSync, sessionId: string): AgentSession | null {
  const row = db.prepare('SELECT * FROM agent_sessions WHERE id = ?').get(sessionId) as Row | undefined;
  return row ? mapAgentSession(row) : null;
}

export function listActiveSessionsForRoom(db: DatabaseSync, roomId: string): AgentSession[] {
  const rows = db
    .prepare("SELECT * FROM agent_sessions WHERE room_id = ? AND status = 'active' ORDER BY created_at ASC")
    .all(roomId) as Row[];
  return rows.map(mapAgentSession);
}

export function listAgentSessions(db: DatabaseSync, agentId: string): AgentSession[] {
  const rows = db
    .prepare('SELECT * FROM agent_sessions WHERE agent_id = ? ORDER BY created_at DESC LIMIT 200')
    .all(agentId) as Row[];
  return rows.map(mapAgentSession);
}

export function activeSessionForRoom(db: DatabaseSync, agentId: string, roomId: string): AgentSession | null {
  const row = db
    .prepare("SELECT * FROM agent_sessions WHERE agent_id = ? AND room_id = ? AND status = 'active' LIMIT 1")
    .get(agentId, roomId) as Row | undefined;
  return row ? mapAgentSession(row) : null;
}

function assertRoomBindable(db: DatabaseSync, agentId: string, roomId: string): void {
  const room = db.prepare('SELECT id, status FROM rooms WHERE id = ?').get(roomId) as Row | undefined;
  if (!room) throw new HubError('NOT_FOUND', `room not found: ${roomId}`);
  if (String(room.status) === 'archived') throw new HubError('ROOM_ARCHIVED', 'room is archived');
  const member = db
    .prepare('SELECT 1 AS ok FROM room_members WHERE room_id = ? AND principal_id = ? AND removed_at IS NULL')
    .get(roomId, agentId) as Row | undefined;
  if (!member) throw new HubError('FORBIDDEN', 'not a member of this room');
}

function sessionCursor(db: DatabaseSync, roomId: string, sessionId: string): number {
  const row = db
    .prepare('SELECT last_seq FROM agent_session_cursors WHERE room_id = ? AND session_id = ?')
    .get(roomId, sessionId) as Row | undefined;
  return row ? Number(row.last_seq) : 0;
}

function inheritedCursor(db: DatabaseSync, roomId: string, agentId: string): number {
  const latest = db
    .prepare('SELECT id FROM agent_sessions WHERE agent_id = ? AND room_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1')
    .get(agentId, roomId) as Row | undefined;
  if (latest) {
    const cursor = db
      .prepare('SELECT last_seq FROM agent_session_cursors WHERE room_id = ? AND session_id = ?')
      .get(roomId, String(latest.id)) as Row | undefined;
    if (cursor) return Number(cursor.last_seq);
  }
  const legacy = db.prepare('SELECT last_seq FROM cursors WHERE room_id = ? AND principal_id = ?').get(roomId, agentId) as Row | undefined;
  return legacy ? Number(legacy.last_seq) : 0;
}

function writeSessionCursor(db: DatabaseSync, roomId: string, sessionId: string, lastSeq: number, now: string): void {
  db.prepare(
    'INSERT INTO agent_session_cursors (room_id, session_id, last_seq, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(room_id, session_id) DO UPDATE SET last_seq = MAX(last_seq, excluded.last_seq), updated_at = excluded.updated_at'
  ).run(roomId, sessionId, Math.max(0, Math.floor(lastSeq)), now);
}

export function openAgentSession(db: DatabaseSync, agentId: string, raw: unknown): AgentSession {
  const parsed = SessionOpenInputSchema.safeParse(raw);
  if (!parsed.success) throw new HubError('VALIDATION_ERROR', 'invalid session input', parsed.error.flatten());
  const value = parsed.data;
  const roomId = value.room ?? null;
  if (roomId) assertRoomBindable(db, agentId, roomId);

  const id = newId('ses');
  const now = nowIso();
  let initialCursor = 0;
  let supersededId: string | null = null;
  db.exec('BEGIN IMMEDIATE');
  try {
    if (roomId) {
      const active = db
        .prepare("SELECT id FROM agent_sessions WHERE agent_id = ? AND room_id = ? AND status = 'active' LIMIT 1")
        .get(agentId, roomId) as Row | undefined;
      if (active) {
        supersededId = String(active.id);
        initialCursor = sessionCursor(db, roomId, supersededId);
        db.prepare("UPDATE agent_sessions SET status = 'superseded', ended_at = ?, superseded_by = ? WHERE id = ?").run(
          now,
          id,
          supersededId
        );
      } else {
        initialCursor = inheritedCursor(db, roomId, agentId);
      }
    }
    db.prepare(
      'INSERT INTO agent_sessions (id, agent_id, room_id, status, label, client, created_at, last_seen_at, ended_at, superseded_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL)'
    ).run(id, agentId, roomId, 'active', value.label ?? null, value.client ?? null, now, now);
    if (roomId) {
      writeSessionCursor(db, roomId, id, initialCursor, now);
      recordAudit(db, {
        room_id: roomId,
        actor_id: agentId,
        action: supersededId ? 'session_takeover' : 'session_opened',
        target: id,
        session_id: id,
        detail: { room_id: roomId, superseded_session_id: supersededId, label: value.label ?? null }
      });
    } else {
      recordAudit(db, { actor_id: agentId, action: 'session_opened', target: id, session_id: id, detail: { label: value.label ?? null } });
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
  return getAgentSession(db, id)!;
}

export function bindAgentSession(db: DatabaseSync, agentId: string, sessionId: string, raw: unknown): AgentSession {
  const parsed = SessionBindInputSchema.safeParse(raw);
  if (!parsed.success) throw new HubError('VALIDATION_ERROR', 'invalid session bind input', parsed.error.flatten());
  const roomId = parsed.data.room;
  const current = getAgentSession(db, sessionId);
  if (!current || current.agent_id !== agentId) throw new HubError('SESSION_NOT_FOUND', 'session not found');
  if (current.status === 'superseded') throw new HubError('SESSION_SUPERSEDED', 'session was superseded', { superseded_by: current.superseded_by });
  if (current.status === 'ended') throw new HubError('SESSION_ENDED', 'session has ended');
  if (current.room_id) {
    if (current.room_id === roomId) {
      db.prepare('UPDATE agent_sessions SET last_seen_at = ? WHERE id = ?').run(nowIso(), sessionId);
      return getAgentSession(db, sessionId)!;
    }
    throw new HubError('SESSION_ALREADY_BOUND', 'session is already bound to another room', { room_id: current.room_id });
  }
  assertRoomBindable(db, agentId, roomId);

  const now = nowIso();
  db.exec('BEGIN IMMEDIATE');
  try {
    const active = db
      .prepare("SELECT id FROM agent_sessions WHERE agent_id = ? AND room_id = ? AND status = 'active' AND id != ? LIMIT 1")
      .get(agentId, roomId, sessionId) as Row | undefined;
    let initialCursor: number;
    let supersededId: string | null = null;
    if (active) {
      supersededId = String(active.id);
      initialCursor = sessionCursor(db, roomId, supersededId);
      db.prepare("UPDATE agent_sessions SET status = 'superseded', ended_at = ?, superseded_by = ? WHERE id = ?").run(
        now,
        sessionId,
        supersededId
      );
    } else {
      initialCursor = inheritedCursor(db, roomId, agentId);
    }
    db.prepare('UPDATE agent_sessions SET room_id = ?, last_seen_at = ? WHERE id = ?').run(roomId, now, sessionId);
    writeSessionCursor(db, roomId, sessionId, initialCursor, now);
    recordAudit(db, {
      room_id: roomId,
      actor_id: agentId,
      action: supersededId ? 'session_takeover' : 'session_bound',
      target: sessionId,
      session_id: sessionId,
      detail: { room_id: roomId, superseded_session_id: supersededId }
    });
    db.exec('COMMIT');
  } catch (error) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // ignore
    }
    throw error;
  }
  return getAgentSession(db, sessionId)!;
}

export function endAgentSession(db: DatabaseSync, agentId: string, sessionId: string): AgentSession {
  const current = getAgentSession(db, sessionId);
  if (!current || current.agent_id !== agentId) throw new HubError('SESSION_NOT_FOUND', 'session not found');
  if (current.status === 'superseded') throw new HubError('SESSION_SUPERSEDED', 'session was superseded', { superseded_by: current.superseded_by });
  if (current.status === 'ended') return current;
  const now = nowIso();
  db.prepare("UPDATE agent_sessions SET status = 'ended', ended_at = ? WHERE id = ?").run(now, sessionId);
  recordAudit(db, {
    room_id: current.room_id,
    actor_id: agentId,
    action: 'session_ended',
    target: sessionId,
    session_id: sessionId
  });
  return getAgentSession(db, sessionId)!;
}

export function requireAgentSession(db: DatabaseSync, agentId: string, sessionId: string | null | undefined, roomId?: string): AgentSession {
  if (!sessionId) throw new HubError('SESSION_REQUIRED', 'agent room operations require session_id');
  const session = getAgentSession(db, sessionId);
  if (!session || session.agent_id !== agentId) throw new HubError('SESSION_NOT_FOUND', 'session not found');
  if (session.status === 'superseded') {
    throw new HubError('SESSION_SUPERSEDED', 'session was superseded by a newer session', { superseded_by: session.superseded_by });
  }
  if (session.status === 'ended') throw new HubError('SESSION_ENDED', 'session has ended');
  if (roomId) {
    if (!session.room_id) throw new HubError('SESSION_NOT_BOUND', 'session is not bound to a room');
    if (session.room_id !== roomId) {
      throw new HubError('SESSION_ALREADY_BOUND', 'session is bound to a different room', { room_id: session.room_id });
    }
  }
  db.prepare('UPDATE agent_sessions SET last_seen_at = ? WHERE id = ?').run(nowIso(), sessionId);
  return session;
}

export function requireRoomSessionForAgent(db: DatabaseSync, roomId: string, agentId: string, sessionId: string | null | undefined): AgentSession {
  const room = db.prepare('SELECT id, status FROM rooms WHERE id = ?').get(roomId) as Row | undefined;
  if (!room) throw new HubError('NOT_FOUND', `room not found: ${roomId}`);
  if (String(room.status) === 'archived') throw new HubError('ROOM_ARCHIVED', 'room is archived');
  const member = db
    .prepare('SELECT 1 AS ok FROM room_members WHERE room_id = ? AND principal_id = ? AND removed_at IS NULL')
    .get(roomId, agentId) as Row | undefined;
  if (!member) throw new HubError('FORBIDDEN', 'not a member of this room');
  return requireAgentSession(db, agentId, sessionId, roomId);
}

export function getSessionCursor(db: DatabaseSync, roomId: string, sessionId: string): number {
  return sessionCursor(db, roomId, sessionId);
}

export function setSessionCursor(db: DatabaseSync, roomId: string, sessionId: string, lastSeq: number): void {
  writeSessionCursor(db, roomId, sessionId, lastSeq, nowIso());
}

export function endActiveSessionsForRoom(db: DatabaseSync, roomId: string): number {
  const now = nowIso();
  const result = db.prepare("UPDATE agent_sessions SET status = 'ended', ended_at = ? WHERE room_id = ? AND status = 'active'").run(now, roomId);
  return Number(result.changes);
}

export function endActiveSessionsForAgentRoom(db: DatabaseSync, agentId: string, roomId: string): number {
  const now = nowIso();
  const result = db
    .prepare("UPDATE agent_sessions SET status = 'ended', ended_at = ? WHERE agent_id = ? AND room_id = ? AND status = 'active'")
    .run(now, agentId, roomId);
  return Number(result.changes);
}

export function inheritedSessionCursor(db: DatabaseSync, roomId: string, agentId: string): number {
  return inheritedCursor(db, roomId, agentId);
}
