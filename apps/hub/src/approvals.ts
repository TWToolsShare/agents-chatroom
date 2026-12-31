import type { DatabaseSync } from 'node:sqlite';
import type { Approval, ApprovalStatus } from '@agents-chatroom/protocol';
import { ApprovalDecisionInputSchema, ApprovalRequestInputSchema, LIMITS } from '@agents-chatroom/protocol';
import { recordAudit } from './audit.js';
import { getRoomOrThrow, isApprover, assertMember } from './rooms.js';
import { assertRoomOpen, assertRoomWritable } from './room-guard.js';
import { HubError } from './errors.js';
import type { HubDb } from './db.js';
import { newId, nowIso, parseJson, Row } from './util.js';

export function mapApproval(row: Row): Approval {
  return {
    id: String(row.id),
    room_id: String(row.room_id),
    requester_id: String(row.requester_id),
    action: String(row.action),
    target_system: String(row.target_system),
    summary: String(row.summary),
    risk: String(row.risk),
    digest: String(row.digest),
    artifact_ids: parseJson<string[]>(String(row.artifact_ids_json ?? '[]'), []),
    status: String(row.status) as ApprovalStatus,
    approver_id: row.approver_id ? String(row.approver_id) : null,
    reason: row.reason ? String(row.reason) : null,
    expires_at: String(row.expires_at),
    created_at: String(row.created_at),
    decided_at: row.decided_at ? String(row.decided_at) : null,
    session_id: row.session_id ? String(row.session_id) : null
  };
}

function expireIfNeeded(db: DatabaseSync, row: Row): Row {
  if ((row.status === 'pending' || row.status === 'approved') && String(row.expires_at) < nowIso()) {
    const now = nowIso();
    const previous = String(row.status);
    db.prepare("UPDATE approvals SET status = 'expired', decided_at = COALESCE(decided_at, ?) WHERE id = ? AND status = ?").run(now, row.id, previous);
    recordAudit(db, { room_id: String(row.room_id), actor_id: 'system', action: 'approval_expired', target: String(row.id), detail: { previous_status: previous } });
    return db.prepare('SELECT * FROM approvals WHERE id = ?').get(row.id) as Row;
  }
  return row;
}

export function createApproval(hub: HubDb, input: { roomId: string; requesterId: string; raw: unknown; sessionId?: string | null }): Approval {
  const parsed = ApprovalRequestInputSchema.safeParse(input.raw);
  if (!parsed.success) throw new HubError('VALIDATION_ERROR', 'invalid approval request', parsed.error.flatten());
  const value = parsed.data;
  const room = getRoomOrThrow(hub.db, input.roomId);
  assertMember(hub.db, input.roomId, input.requesterId);
  assertRoomWritable(hub.db, room, input.requesterId);
  if (value.artifact_ids?.length) {
    for (const artifactId of value.artifact_ids) {
      const artifact = hub.db.prepare('SELECT id, room_id FROM artifacts WHERE id = ?').get(artifactId) as Row | undefined;
      if (!artifact || artifact.room_id !== input.roomId) throw new HubError('VALIDATION_ERROR', `artifact not in room: ${artifactId}`);
    }
  }
  const id = newId('apr');
  const now = nowIso();
  const ttl = value.expires_in_seconds ?? LIMITS.defaultApprovalTtlSeconds;
  const expiresAt = new Date(Date.now() + ttl * 1000).toISOString();
  hub.db
    .prepare(
      'INSERT INTO approvals (id, room_id, requester_id, action, target_system, summary, risk, digest, artifact_ids_json, status, approver_id, reason, expires_at, created_at, decided_at, session_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, NULL, ?)'
    )
    .run(
      id,
      input.roomId,
      input.requesterId,
      value.action,
      value.target_system,
      value.summary,
      value.risk,
      value.digest,
      JSON.stringify(value.artifact_ids ?? []),
      'pending',
      expiresAt,
      now,
      input.sessionId ?? null
    );
  recordAudit(hub.db, {
    room_id: input.roomId,
    actor_id: input.requesterId,
    action: 'approval_requested',
    target: id,
    session_id: input.sessionId ?? null,
    detail: { action: value.action, target_system: value.target_system, digest: value.digest, expires_at: expiresAt }
  });
  return getApproval(hub.db, id)!;
}

export function getApproval(db: DatabaseSync, approvalId: string): Approval | null {
  const row = db.prepare('SELECT * FROM approvals WHERE id = ?').get(approvalId) as Row | undefined;
  if (!row) return null;
  return mapApproval(expireIfNeeded(db, row));
}

export function listApprovals(db: DatabaseSync, roomId: string, status?: string): Approval[] {
  const rows = db.prepare('SELECT * FROM approvals WHERE room_id = ? ORDER BY created_at DESC').all(roomId) as Row[];
  const items = rows.map((row) => mapApproval(expireIfNeeded(db, row)));
  return status ? items.filter((item) => item.status === status) : items;
}

export function checkApproval(db: DatabaseSync, approvalId: string, actorId: string): Approval {
  const approval = getApproval(db, approvalId);
  if (!approval) throw new HubError('NOT_FOUND', `approval not found: ${approvalId}`);
  const room = getRoomOrThrow(db, approval.room_id);
  const allowed =
    approval.requester_id === actorId ||
    approval.approver_id === actorId ||
    room.owner_id === actorId ||
    isApprover(db, approval.room_id, actorId);
  if (!allowed) throw new HubError('FORBIDDEN', 'only requester, owner or assigned approver may view this approval');
  return approval;
}

export function decideApproval(hub: HubDb, input: { approvalId: string; actorId: string; raw: unknown; sessionId?: string | null }): Approval {
  const parsed = ApprovalDecisionInputSchema.safeParse(input.raw);
  if (!parsed.success) throw new HubError('VALIDATION_ERROR', 'invalid approval decision', parsed.error.flatten());
  const value = parsed.data;
  const approval = getApproval(hub.db, input.approvalId);
  if (!approval) throw new HubError('NOT_FOUND', `approval not found: ${input.approvalId}`);
  assertRoomOpen(getRoomOrThrow(hub.db, approval.room_id));
  if (!isApprover(hub.db, approval.room_id, input.actorId)) {
    throw new HubError('FORBIDDEN', 'only the room owner or an assigned human approver may decide');
  }
  if (approval.requester_id === input.actorId) throw new HubError('FORBIDDEN', 'requester cannot approve their own request');
  if (approval.status !== 'pending') {
    throw new HubError('CONFLICT', `approval is not pending (status=${approval.status})`);
  }
  const now = nowIso();
  const reason = value.reason?.trim() ?? null;
  hub.db
    .prepare('UPDATE approvals SET status = ?, approver_id = ?, reason = ?, decided_at = ? WHERE id = ? AND status = ?')
    .run(value.decision, input.actorId, reason, now, approval.id, 'pending');
  recordAudit(hub.db, {
    room_id: approval.room_id,
    actor_id: input.actorId,
    action: value.decision === 'approved' ? 'approval_approved' : 'approval_rejected',
    target: approval.id,
    session_id: input.sessionId ?? null,
    detail: { decision: value.decision, reason, digest: approval.digest, requester: approval.requester_id }
  });
  return getApproval(hub.db, approval.id)!;
}
