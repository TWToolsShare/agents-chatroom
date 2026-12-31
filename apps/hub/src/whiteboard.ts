import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { WhiteboardComment, WhiteboardItem, WhiteboardKind, WhiteboardPriority, WhiteboardRevision, WhiteboardStatus } from '@agents-chatroom/protocol';
import {
  LIMITS,
  WhiteboardAddInputSchema,
  WhiteboardCommentInputSchema,
  WhiteboardKindSchema,
  WhiteboardPrioritySchema,
  WhiteboardStatusSchema,
  WhiteboardUpdateInputSchema
} from '@agents-chatroom/protocol';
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
  priority?: string;
}

const TODO_STATUS_LABELS: Record<WhiteboardStatus, string> = {
  open: '待办',
  doing: '进行中',
  blocked: '阻塞',
  done: '已完成',
  dropped: '已取消'
};
const NON_TODO_STATUS_LABELS: Record<WhiteboardStatus, string> = {
  open: '开放',
  doing: '进行中',
  blocked: '阻塞',
  done: '已处理',
  dropped: '已取消'
};

export function mapWhiteboardItem(row: Row): WhiteboardItem {
  return {
    id: String(row.id),
    room_id: String(row.room_id),
    kind: String(row.kind) as WhiteboardKind,
    text: String(row.text),
    author_id: String(row.author_id),
    assignee_id: row.assignee_id ? String(row.assignee_id) : null,
    status: String(row.status) as WhiteboardStatus,
    priority: row.priority ? (String(row.priority) as WhiteboardPriority) : null,
    due_at: row.due_at ? String(row.due_at) : null,
    labels: parseJson<string[]>(String(row.labels_json ?? '[]'), []),
    comment_count: Number(row.comment_count ?? 0),
    version: Number(row.version),
    refs: parseJson<string[]>(String(row.refs_json ?? '[]'), []),
    created_at: String(row.created_at),
    updated_at: String(row.updated_at),
    session_id: row.session_id ? String(row.session_id) : null
  };
}

export function mapWhiteboardRevision(row: Row): WhiteboardRevision {
  return {
    item_id: String(row.item_id),
    version: Number(row.version),
    text: String(row.text),
    status: String(row.status) as WhiteboardStatus,
    assignee_id: row.assignee_id ? String(row.assignee_id) : null,
    priority: row.priority ? (String(row.priority) as WhiteboardPriority) : null,
    due_at: row.due_at ? String(row.due_at) : null,
    labels: parseJson<string[]>(String(row.labels_json ?? '[]'), []),
    refs: parseJson<string[]>(String(row.refs_json ?? '[]'), []),
    edited_by: String(row.edited_by),
    edited_at: String(row.edited_at),
    session_id: row.session_id ? String(row.session_id) : null
  };
}

export function mapWhiteboardComment(row: Row): WhiteboardComment {
  return {
    id: String(row.id),
    item_id: String(row.item_id),
    author_id: String(row.author_id),
    body: String(row.body),
    created_at: String(row.created_at),
    session_id: row.session_id ? String(row.session_id) : null
  };
}

function normalizeLabels(labels: string[] | undefined): string[] {
  const result: string[] = [];
  const seen = new Set<string>();
  for (const raw of labels ?? []) {
    const label = raw.trim();
    if (!label || seen.has(label)) continue;
    seen.add(label);
    result.push(label);
  }
  return result;
}

function normalizeDueAt(value: string | null | undefined): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  const timestamp = Date.parse(value);
  if (!Number.isFinite(timestamp)) throw new HubError('VALIDATION_ERROR', 'invalid due_at');
  return new Date(timestamp).toISOString();
}

function assertTrackingFields(kind: WhiteboardKind, priority: WhiteboardPriority | null | undefined, dueAt: string | null | undefined): void {
  if (kind !== 'todo' && priority != null) throw new HubError('VALIDATION_ERROR', 'priority is only allowed for todo items');
  if (kind !== 'todo' && dueAt != null) throw new HubError('VALIDATION_ERROR', 'due_at is only allowed for todo items');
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
  if (filter.priority) {
    const priority = WhiteboardPrioritySchema.safeParse(filter.priority);
    if (!priority.success) throw new HubError('VALIDATION_ERROR', 'invalid whiteboard priority filter');
    clauses.push('priority = ?');
    params.push(priority.data);
  }
  const rows = db
    .prepare(
      `SELECT whiteboard_items.*, (SELECT COUNT(*) FROM whiteboard_comments c WHERE c.item_id = whiteboard_items.id) AS comment_count FROM whiteboard_items WHERE ${clauses.join(' AND ')} ORDER BY CASE status WHEN 'open' THEN 0 WHEN 'doing' THEN 1 WHEN 'blocked' THEN 2 WHEN 'done' THEN 3 ELSE 4 END, created_at DESC`
    )
    .all(...params) as Row[];
  return rows.map(mapWhiteboardItem);
}

export function getWhiteboardItem(db: DatabaseSync, itemId: string): WhiteboardItem | null {
  const row = db
    .prepare('SELECT whiteboard_items.*, (SELECT COUNT(*) FROM whiteboard_comments c WHERE c.item_id = whiteboard_items.id) AS comment_count FROM whiteboard_items WHERE id = ?')
    .get(itemId) as Row | undefined;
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
  assertTrackingFields(value.kind, value.priority, value.due_at);
  const priority: WhiteboardPriority | null = value.kind === 'todo' ? (value.priority ?? 'medium') : null;
  const dueAt = value.kind === 'todo' ? (normalizeDueAt(value.due_at) ?? null) : null;
  const labels = normalizeLabels(value.labels);
  const active = Number(
    (
      hub.db
        .prepare("SELECT COUNT(*) AS c FROM whiteboard_items WHERE room_id = ? AND status IN ('open', 'doing', 'blocked')")
        .get(input.roomId) as Row
    ).c
  );
  if (active >= LIMITS.whiteboardMaxActivePerRoom) {
    throw new HubError('QUOTA_EXCEEDED', `whiteboard active item limit reached (${LIMITS.whiteboardMaxActivePerRoom}); archive or finish existing items first`);
  }
  const id = newId('wb');
  const now = nowIso();
  const refs = value.refs ?? [];
  const labelsJson = JSON.stringify(labels);
  const refsJson = JSON.stringify(refs);
  hub.db.exec('BEGIN IMMEDIATE');
  try {
    hub.db
      .prepare(
        'INSERT INTO whiteboard_items (id, room_id, kind, text, author_id, assignee_id, status, priority, due_at, labels_json, version, refs_json, created_at, updated_at, session_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)'
      )
      .run(
        id,
        input.roomId,
        value.kind,
        value.text,
        input.authorId,
        value.assignee ?? null,
        'open',
        priority,
        dueAt,
        labelsJson,
        refsJson,
        now,
        now,
        input.sessionId ?? null
      );
    hub.db
      .prepare(
        'INSERT INTO whiteboard_revisions (item_id, version, text, status, assignee_id, priority, due_at, labels_json, refs_json, edited_by, edited_at, session_id) VALUES (?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
      )
      .run(id, value.text, 'open', value.assignee ?? null, priority, dueAt, labelsJson, refsJson, input.authorId, now, input.sessionId ?? null);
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
    detail: { kind: value.kind, assignee: value.assignee ?? null, priority, due_at: dueAt, labels }
  });
  writeWhiteboardPublic(hub, input.roomId);
  return getWhiteboardItem(hub.db, id)!;
}

export function updateWhiteboardItem(
  hub: HubDb,
  input: { itemId: string; actorId: string; raw: unknown; sessionId?: string | null }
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
  const wantsText = value.text !== undefined;
  const wantsAssignee = value.assignee !== undefined;
  const wantsRefs = value.refs !== undefined;
  const wantsStatus = value.status !== undefined;
  const wantsPriority = value.priority !== undefined;
  const wantsDueAt = value.due_at !== undefined;
  const wantsLabels = value.labels !== undefined;
  if (value.status !== undefined && item.kind !== 'todo' && (value.status === 'doing' || value.status === 'blocked')) {
    throw new HubError('VALIDATION_ERROR', 'doing/blocked status is only allowed for todo items');
  }
  assertTrackingFields(item.kind, value.priority, value.due_at);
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
  const nextPriority: WhiteboardPriority | null = item.kind === 'todo' ? (value.priority === undefined ? (item.priority ?? 'medium') : (value.priority ?? 'medium')) : null;
  const nextDueAt = item.kind === 'todo' ? (value.due_at === undefined ? item.due_at : (normalizeDueAt(value.due_at) ?? null)) : null;
  const nextLabels = value.labels === undefined ? item.labels : normalizeLabels(value.labels);
  const nextVersion = item.version + 1;
  const now = nowIso();
  const refsJson = JSON.stringify(nextRefs);
  const labelsJson = JSON.stringify(nextLabels);
  hub.db.exec('BEGIN IMMEDIATE');
  try {
    const result = hub.db
      .prepare(
        'UPDATE whiteboard_items SET text = ?, status = ?, assignee_id = ?, priority = ?, due_at = ?, labels_json = ?, refs_json = ?, version = ?, updated_at = ? WHERE id = ? AND version = ?'
      )
      .run(nextText, nextStatus, nextAssignee, nextPriority, nextDueAt, labelsJson, refsJson, nextVersion, now, item.id, item.version);
    if (Number(result.changes) !== 1) {
      throw new HubError('VERSION_CONFLICT', 'whiteboard item changed concurrently', { latest: getWhiteboardItem(hub.db, item.id) });
    }
    hub.db
      .prepare(
        'INSERT INTO whiteboard_revisions (item_id, version, text, status, assignee_id, priority, due_at, labels_json, refs_json, edited_by, edited_at, session_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
      )
      .run(item.id, nextVersion, nextText, nextStatus, nextAssignee, nextPriority, nextDueAt, labelsJson, refsJson, input.actorId, now, input.sessionId ?? null);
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
        text: wantsText,
        status: wantsStatus,
        assignee: wantsAssignee,
        refs: wantsRefs,
        priority: wantsPriority,
        due_at: wantsDueAt,
        labels: wantsLabels
      }
    }
  });
  writeWhiteboardPublic(hub, item.room_id);
  return getWhiteboardItem(hub.db, item.id)!;
}

export function listWhiteboardRevisions(db: DatabaseSync, itemId: string): WhiteboardRevision[] {
  const rows = db.prepare('SELECT * FROM whiteboard_revisions WHERE item_id = ? ORDER BY version ASC').all(itemId) as Row[];
  return rows.map(mapWhiteboardRevision);
}

export function listWhiteboardComments(db: DatabaseSync, itemId: string): WhiteboardComment[] {
  const rows = db.prepare('SELECT * FROM whiteboard_comments WHERE item_id = ? ORDER BY created_at ASC, rowid ASC').all(itemId) as Row[];
  return rows.map(mapWhiteboardComment);
}

export function addWhiteboardComment(
  hub: HubDb,
  input: { itemId: string; actorId: string; raw: unknown; sessionId?: string | null }
): WhiteboardComment {
  const item = getWhiteboardItem(hub.db, input.itemId);
  if (!item) throw new HubError('NOT_FOUND', `whiteboard item not found: ${input.itemId}`);
  assertRoomWritableById(hub.db, item.room_id, input.actorId);
  const parsed = WhiteboardCommentInputSchema.safeParse(input.raw);
  if (!parsed.success) throw new HubError('VALIDATION_ERROR', 'invalid whiteboard comment', parsed.error.flatten());
  const body = parsed.data.body;
  const secret = secretContentReason(body);
  if (secret) {
    recordAudit(hub.db, {
      room_id: item.room_id,
      actor_id: input.actorId,
      action: 'whiteboard_blocked',
      target: item.id,
      session_id: input.sessionId ?? null,
      detail: { code: 'SECRET_BLOCKED', reason: secret }
    });
    throw new HubError('SECRET_BLOCKED', `whiteboard comment blocked (${secret})`);
  }
  const id = newId('wbc');
  const now = nowIso();
  let comment: WhiteboardComment;
  hub.db.exec('BEGIN IMMEDIATE');
  try {
    const count = Number(
      (hub.db.prepare('SELECT COUNT(*) AS c FROM whiteboard_comments WHERE item_id = ?').get(item.id) as Row).c
    );
    if (count >= LIMITS.whiteboardCommentsMaxPerItem) {
      throw new HubError('QUOTA_EXCEEDED', `whiteboard comment limit reached (${LIMITS.whiteboardCommentsMaxPerItem})`);
    }
    hub.db
      .prepare('INSERT INTO whiteboard_comments (id, item_id, author_id, body, created_at, session_id) VALUES (?, ?, ?, ?, ?, ?)')
      .run(id, item.id, input.actorId, body, now, input.sessionId ?? null);
    const row = hub.db.prepare('SELECT * FROM whiteboard_comments WHERE id = ?').get(id) as Row;
    comment = mapWhiteboardComment(row);
    hub.db.exec('COMMIT');
  } catch (error) {
    hub.db.exec('ROLLBACK');
    throw error;
  }
  recordAudit(hub.db, {
    room_id: item.room_id,
    actor_id: input.actorId,
    action: 'whiteboard_commented',
    target: item.id,
    session_id: input.sessionId ?? null,
    detail: { comment_id: id }
  });
  writeWhiteboardPublic(hub, item.room_id);
  return comment;
}

export function writeWhiteboardPublic(hub: HubDb, roomId: string): string {
  const room = hub.db.prepare('SELECT title FROM rooms WHERE id = ?').get(roomId) as Row | undefined;
  const items = listWhiteboard(hub.db, roomId);
  const comments = hub.db
    .prepare(
      'SELECT c.* FROM whiteboard_comments c JOIN whiteboard_items i ON i.id = c.item_id WHERE i.room_id = ? ORDER BY c.created_at ASC, c.rowid ASC'
    )
    .all(roomId) as Row[];
  const commentsByItem = new Map<string, WhiteboardComment[]>();
  for (const comment of comments.map(mapWhiteboardComment)) {
    const list = commentsByItem.get(comment.item_id) ?? [];
    list.push(comment);
    commentsByItem.set(comment.item_id, list);
  }
  const lines: string[] = [
    `# 白板快照：${room ? String(room.title) : roomId}`,
    '',
    '> 自动生成的只读快照；白板是结构化草稿，房间成员可协作编辑，**不算结论**、不提供文件写入口。',
    ''
  ];
  for (const kind of ['question', 'todo', 'note'] as const) {
    const group = items.filter((item) => item.kind === kind);
    if (!group.length) continue;
    lines.push(`## ${kind}`);
    for (const item of group) {
      const statusLabel = item.kind === 'todo' ? TODO_STATUS_LABELS[item.status] : NON_TODO_STATUS_LABELS[item.status];
      const details = [
        `[${statusLabel}]`,
        `${item.id}（v${item.version}）`,
        `作者 ${item.author_id}${item.assignee_id ? ` → ${item.assignee_id}` : ''}`
      ];
      if (item.priority) details.push(`优先级 ${item.priority}`);
      if (item.due_at) details.push(`截止 ${item.due_at}`);
      if (item.labels.length) details.push(`标签 ${item.labels.join(', ')}`);
      details.push(item.updated_at);
      lines.push(`- ${details.join(' · ')}`);
      lines.push(`  - ${item.text.replace(/\n/g, ' ')}`);
      if (item.refs.length) lines.push(`  - refs: ${item.refs.join(', ')}`);
      for (const comment of commentsByItem.get(item.id) ?? []) {
        lines.push(`  - 评论 ${comment.author_id} · ${comment.created_at}：${comment.body.replace(/\n/g, ' ')}`);
      }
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
    .prepare("SELECT kind, COUNT(*) AS c FROM whiteboard_items WHERE room_id = ? AND status IN ('open', 'doing', 'blocked') GROUP BY kind")
    .all(roomId) as Row[];
  const byKind = new Map(counts.map((row) => [String(row.kind), Number(row.c)]));
  const myTodos = db
    .prepare(
      "SELECT * FROM whiteboard_items WHERE room_id = ? AND kind = 'todo' AND status IN ('open', 'doing', 'blocked') AND assignee_id = ? ORDER BY created_at ASC LIMIT 10"
    )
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
