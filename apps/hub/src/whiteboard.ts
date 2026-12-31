import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { WhiteboardItem, WhiteboardKind, WhiteboardStatus } from '@agents-chatroom/protocol';
import { LIMITS, WhiteboardAddInputSchema, WhiteboardKindSchema, WhiteboardStatusSchema, WhiteboardUpdateInputSchema } from '@agents-chatroom/protocol';
import { recordAudit } from './audit.js';
import { getAgent, getUserByUsername } from './auth.js';
import { HubError } from './errors.js';
import type { HubDb } from './db.js';
import { assertRoomWritableById } from './room-guard.js';
import { newId, nowIso, parseJson, Row, secretContentReason, writeTextFile } from './util.js';

export interface WhiteboardFilter {
  kind?: string;
  status?: string;
  assignee?: string;
}

export function mapWhiteboardItem(row: Row): WhiteboardItem {
  return {
    id: String(row.id),
    room_id: String(row.room_id),
    kind: String(row.kind) as WhiteboardKind,
    text: String(row.text),
    author_id: String(row.author_id),
    assignee_id: row.assignee_id ? String(row.assignee_id) : null,
    status: String(row.status) as WhiteboardStatus,
    version: Number(row.version),
    refs: parseJson<string[]>(String(row.refs_json ?? '[]'), []),
    created_at: String(row.created_at),
    updated_at: String(row.updated_at),
    session_id: row.session_id ? String(row.session_id) : null
  };
}

function assertKnownPrincipal(db: DatabaseSync, principalId: string | null | undefined): void {
  if (!principalId) return;
  if (!getUserByUsername(db, principalId) && !getAgent(db, principalId)) {
    throw new HubError('VALIDATION_ERROR', `unknown assignee principal: ${principalId}`);
  }
}

export function listWhiteboard(db: DatabaseSync, roomId: string, filter: WhiteboardFilter = {}): WhiteboardItem[] {
  const clauses = ['room_id = ?'];
  const params: any[] = [roomId];
  if (filter.kind) {
    const kind = WhiteboardKindSchema.safeParse(filter.kind);
    if (!kind.success) throw new HubError('VALIDATION_ERROR', 'invalid whiteboard kind filter');
    clauses.push('kind = ?');
    params.push(kind.data);
  }
  if (filter.status) {
    const status = WhiteboardStatusSchema.safeParse(filter.status);
    if (!status.success) throw new HubError('VALIDATION_ERROR', 'invalid whiteboard status filter');
    clauses.push('status = ?');
    params.push(status.data);
  }
  if (filter.assignee) {
    clauses.push('assignee_id = ?');
    params.push(filter.assignee);
  }
  const rows = db
    .prepare(`SELECT * FROM whiteboard_items WHERE ${clauses.join(' AND ')} ORDER BY CASE status WHEN 'open' THEN 0 ELSE 1 END, created_at DESC`)
    .all(...params) as Row[];
  return rows.map(mapWhiteboardItem);
}

export function getWhiteboardItem(db: DatabaseSync, itemId: string): WhiteboardItem | null {
  const row = db.prepare('SELECT * FROM whiteboard_items WHERE id = ?').get(itemId) as Row | undefined;
  return row ? mapWhiteboardItem(row) : null;
}

export function addWhiteboardItem(
  hub: HubDb,
  input: { roomId: string; authorId: string; raw: unknown; sessionId?: string | null }
): WhiteboardItem {
  const parsed = WhiteboardAddInputSchema.safeParse(input.raw);
  if (!parsed.success) throw new HubError('VALIDATION_ERROR', 'invalid whiteboard item', parsed.error.flatten());
  const value = parsed.data;
  assertRoomWritableById(hub.db, input.roomId, input.authorId);
  const secret = secretContentReason(value.text);
  if (secret) {
    recordAudit(hub.db, { room_id: input.roomId, actor_id: input.authorId, action: 'whiteboard_blocked', target: null, detail: { code: 'SECRET_BLOCKED', reason: secret } });
    throw new HubError('SECRET_BLOCKED', `whiteboard text blocked (${secret})`);
  }
  assertKnownPrincipal(hub.db, value.assignee ?? null);
  const active = Number(
    (hub.db.prepare("SELECT COUNT(*) AS c FROM whiteboard_items WHERE room_id = ? AND status = 'open'").get(input.roomId) as Row).c
  );
  if (active >= LIMITS.whiteboardMaxActivePerRoom) {
    throw new HubError('QUOTA_EXCEEDED', `whiteboard active item limit reached (${LIMITS.whiteboardMaxActivePerRoom}); archive or finish existing items first`);
  }
  const id = newId('wb');
  const now = nowIso();
  const refs = value.refs ?? [];
  hub.db.exec('BEGIN IMMEDIATE');
  try {
    hub.db
      .prepare(
        'INSERT INTO whiteboard_items (id, room_id, kind, text, author_id, assignee_id, status, version, refs_json, created_at, updated_at, session_id) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)'
      )
      .run(id, input.roomId, value.kind, value.text, input.authorId, value.assignee ?? null, 'open', JSON.stringify(refs), now, now, input.sessionId ?? null);
    hub.db
      .prepare(
        'INSERT INTO whiteboard_revisions (item_id, version, text, status, assignee_id, refs_json, edited_by, edited_at, session_id) VALUES (?, 1, ?, ?, ?, ?, ?, ?, ?)'
      )
      .run(id, value.text, 'open', value.assignee ?? null, JSON.stringify(refs), input.authorId, now, input.sessionId ?? null);
    hub.db.exec('COMMIT');
  } catch (error) {
    hub.db.exec('ROLLBACK');
    throw error;
  }
  recordAudit(hub.db, {
    room_id: input.roomId,
    actor_id: input.authorId,
    action: 'whiteboard_added',
    target: id,
    session_id: input.sessionId ?? null,
    detail: { kind: value.kind, assignee: value.assignee ?? null }
  });
  writeWhiteboardPublic(hub, input.roomId);
  return getWhiteboardItem(hub.db, id)!;
}

export function updateWhiteboardItem(
  hub: HubDb,
  input: { itemId: string; actorId: string; raw: unknown; canGovern: boolean; sessionId?: string | null }
): WhiteboardItem {
  const item = getWhiteboardItem(hub.db, input.itemId);
  if (!item) throw new HubError('NOT_FOUND', `whiteboard item not found: ${input.itemId}`);
  assertRoomWritableById(hub.db, item.room_id, input.actorId);
  const parsed = WhiteboardUpdateInputSchema.safeParse(input.raw);
  if (!parsed.success) throw new HubError('VALIDATION_ERROR', 'invalid whiteboard update', parsed.error.flatten());
  const value = parsed.data;
  if (value.expected_version !== item.version) {
    throw new HubError('VERSION_CONFLICT', 'whiteboard item version conflict', { latest: item });
  }
  const isAuthor = input.actorId === item.author_id;
  const isAssignee = input.actorId === item.assignee_id;
  const govern = input.canGovern;
  const wantsText = value.text !== undefined;
  const wantsAssignee = value.assignee !== undefined;
  const wantsRefs = value.refs !== undefined;
  const wantsStatus = value.status !== undefined;
  if (wantsText && !isAuthor && !govern) {
    throw new HubError('FORBIDDEN', 'only the author or a moderator/owner may edit whiteboard text');
  }
  if (wantsAssignee && !isAuthor && !govern) {
    throw new HubError('FORBIDDEN', 'only the author or a moderator/owner may change assignee');
  }
  if (wantsRefs && !isAuthor && !govern) {
    throw new HubError('FORBIDDEN', 'only the author or a moderator/owner may change refs');
  }
  if (wantsStatus && !isAuthor && !govern) {
    const assigneeMayCompleteTodo = isAssignee && item.kind === 'todo' && item.status === 'open' && value.status === 'done';
    if (!assigneeMayCompleteTodo) {
      throw new HubError('FORBIDDEN', 'assignee may only mark their own open todo item as done');
    }
  }
  if (value.text !== undefined) {
    const secret = secretContentReason(value.text);
    if (secret) {
      recordAudit(hub.db, { room_id: item.room_id, actor_id: input.actorId, action: 'whiteboard_blocked', target: item.id, detail: { code: 'SECRET_BLOCKED', reason: secret } });
      throw new HubError('SECRET_BLOCKED', `whiteboard text blocked (${secret})`);
    }
  }
  assertKnownPrincipal(hub.db, value.assignee);
  const nextText = value.text ?? item.text;
  const nextStatus = value.status ?? item.status;
  const nextAssignee = value.assignee === undefined ? item.assignee_id : value.assignee;
  const nextRefs = value.refs ?? item.refs;
  const nextVersion = item.version + 1;
  const now = nowIso();
  hub.db.exec('BEGIN IMMEDIATE');
  try {
    const result = hub.db
      .prepare(
        'UPDATE whiteboard_items SET text = ?, status = ?, assignee_id = ?, refs_json = ?, version = ?, updated_at = ? WHERE id = ? AND version = ?'
      )
      .run(nextText, nextStatus, nextAssignee, JSON.stringify(nextRefs), nextVersion, now, item.id, item.version);
    if (Number(result.changes) !== 1) {
      throw new HubError('VERSION_CONFLICT', 'whiteboard item changed concurrently', { latest: getWhiteboardItem(hub.db, item.id) });
    }
    hub.db
      .prepare(
        'INSERT INTO whiteboard_revisions (item_id, version, text, status, assignee_id, refs_json, edited_by, edited_at, session_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
      )
      .run(item.id, nextVersion, nextText, nextStatus, nextAssignee, JSON.stringify(nextRefs), input.actorId, now, input.sessionId ?? null);
    hub.db.exec('COMMIT');
  } catch (error) {
    hub.db.exec('ROLLBACK');
    throw error;
  }
  recordAudit(hub.db, {
    room_id: item.room_id,
    actor_id: input.actorId,
    action: 'whiteboard_updated',
    target: item.id,
    session_id: input.sessionId ?? null,
    detail: {
      version: nextVersion,
      changed: {
        text: value.text !== undefined,
        status: value.status !== undefined,
        assignee: value.assignee !== undefined,
        refs: value.refs !== undefined
      }
    }
  });
  writeWhiteboardPublic(hub, item.room_id);
  return getWhiteboardItem(hub.db, item.id)!;
}

export function listWhiteboardRevisions(db: DatabaseSync, itemId: string): Row[] {
  return db.prepare('SELECT * FROM whiteboard_revisions WHERE item_id = ? ORDER BY version ASC').all(itemId) as Row[];
}

export function writeWhiteboardPublic(hub: HubDb, roomId: string): string {
  const room = hub.db.prepare('SELECT title FROM rooms WHERE id = ?').get(roomId) as Row | undefined;
  const items = listWhiteboard(hub.db, roomId);
  const lines: string[] = [
    `# 白板快照：${room ? String(room.title) : roomId}`,
    '',
    '> 自动生成的只读快照；白板是结构化草稿，**不算结论**、不提供文件写入口。',
    ''
  ];
  for (const kind of ['question', 'todo', 'note'] as const) {
    const group = items.filter((item) => item.kind === kind);
    if (!group.length) continue;
    lines.push(`## ${kind}`);
    for (const item of group) {
      lines.push(`- [${item.status}] ${item.id}（v${item.version}）· 作者 ${item.author_id}${item.assignee_id ? ` → ${item.assignee_id}` : ''} · ${item.updated_at}`);
      lines.push(`  - ${item.text.replace(/\n/g, ' ')}`);
      if (item.refs.length) lines.push(`  - refs: ${item.refs.join(', ')}`);
    }
    lines.push('');
  }
  const file = join(hub.publicDir, 'rooms', roomId, 'whiteboard.md');
  writeTextFile(file, `${lines.join('\n')}\n`);
  return file;
}

export function getWhiteboardSummary(
  db: DatabaseSync,
  roomId: string,
  principalId: string
): { open_todo_count: number; open_question_count: number; my_open_todos: Array<{ id: string; text: string; status: string; assignee_id: string | null; version: number }> } {
  const counts = db
    .prepare("SELECT kind, COUNT(*) AS c FROM whiteboard_items WHERE room_id = ? AND status = 'open' GROUP BY kind")
    .all(roomId) as Row[];
  const byKind = new Map(counts.map((row) => [String(row.kind), Number(row.c)]));
  const myTodos = db
    .prepare("SELECT * FROM whiteboard_items WHERE room_id = ? AND status = 'open' AND assignee_id = ? ORDER BY created_at ASC LIMIT 10")
    .all(roomId, principalId) as Row[];
  return {
    open_todo_count: byKind.get('todo') ?? 0,
    open_question_count: byKind.get('question') ?? 0,
    my_open_todos: myTodos.map((row) => ({
      id: String(row.id),
      text: String(row.text),
      status: String(row.status),
      assignee_id: row.assignee_id ? String(row.assignee_id) : null,
      version: Number(row.version)
    }))
  };
}
