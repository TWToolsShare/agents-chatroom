import type { DatabaseSync } from 'node:sqlite';
import { LIMITS } from '@agents-chatroom/protocol';
import { newId, nowIso, parseJson, Row } from './util.js';

export interface AuditInput {
  room_id?: string | null;
  actor_id: string;
  action: string;
  target?: string | null;
  detail?: unknown;
  session_id?: string | null;
}

export function recordAudit(db: DatabaseSync, input: AuditInput): void {
  const id = newId('aud');
  const detail = input.detail === undefined ? null : JSON.stringify(input.detail);
  db.prepare(
    'INSERT INTO audit_log (id, room_id, actor_id, action, target, detail_json, created_at, session_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
  ).run(id, input.room_id ?? null, input.actor_id, input.action, input.target ?? null, detail, nowIso(), input.session_id ?? null);
}

export interface AuditFilter {
  room_id?: string;
  actor_id?: string;
  action?: string;
  from?: string;
  to?: string;
  limit?: number;
}

export function listAudit(db: DatabaseSync, filter: AuditFilter = {}): Row[] {
  const clauses: string[] = [];
  const params: any[] = [];
  if (filter.room_id) {
    clauses.push('room_id = ?');
    params.push(filter.room_id);
  }
  if (filter.actor_id) {
    clauses.push('actor_id = ?');
    params.push(filter.actor_id);
  }
  if (filter.action) {
    clauses.push('action = ?');
    params.push(filter.action);
  }
  if (filter.from) {
    clauses.push('created_at >= ?');
    params.push(filter.from);
  }
  if (filter.to) {
    clauses.push('created_at <= ?');
    params.push(filter.to);
  }
  const limit = Math.min(Math.max(Number(filter.limit) || 500, 1), 5000);
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  return db.prepare(`SELECT * FROM audit_log ${where} ORDER BY seq ASC LIMIT ?`).all(...params, limit) as Row[];
}

export function exportRoomTranscript(db: DatabaseSync, roomId: string, format: 'md' | 'jsonl'): string {
  const room = db.prepare('SELECT * FROM rooms WHERE id = ?').get(roomId) as Row | undefined;
  if (!room) throw new Error(`room not found: ${roomId}`);
  const members = db.prepare('SELECT * FROM room_members WHERE room_id = ? AND removed_at IS NULL ORDER BY joined_at ASC').all(roomId) as Row[];
  const messages = db.prepare('SELECT * FROM messages WHERE room_id = ? ORDER BY seq ASC LIMIT ?').all(roomId, LIMITS.maxExportEvents) as Row[];
  const asks = db.prepare('SELECT * FROM asks WHERE room_id = ? ORDER BY created_at ASC').all(roomId) as Row[];
  const artifacts = db.prepare('SELECT * FROM artifacts WHERE room_id = ? ORDER BY created_at ASC').all(roomId) as Row[];
  const whiteboard = db.prepare('SELECT * FROM whiteboard_items WHERE room_id = ? ORDER BY created_at ASC').all(roomId) as Row[];
  const whiteboardRevisions = db
    .prepare('SELECT r.* FROM whiteboard_revisions r JOIN whiteboard_items i ON i.id = r.item_id WHERE i.room_id = ? ORDER BY i.created_at ASC, r.version ASC')
    .all(roomId) as Row[];
  const whiteboardComments = db
    .prepare('SELECT c.* FROM whiteboard_comments c JOIN whiteboard_items i ON i.id = c.item_id WHERE i.room_id = ? ORDER BY c.created_at ASC, c.rowid ASC')
    .all(roomId) as Row[];
  const approvals = db.prepare('SELECT * FROM approvals WHERE room_id = ? ORDER BY created_at ASC').all(roomId) as Row[];
  const audit = db.prepare('SELECT * FROM audit_log WHERE room_id = ? ORDER BY seq ASC').all(roomId) as Row[];

  if (format === 'jsonl') {
    const lines: string[] = [];
    const push = (type: string, data: unknown) => lines.push(JSON.stringify({ type, data }));
    push('room', { ...room, policy_json: parseJson(String(room.policy_json ?? '{}'), {}) });
    members.forEach((m) => push('member', m));
    messages.forEach((m) =>
      push('message', {
        ...m,
        to: parseJson(String(m.to_json), []),
        closes: parseJson(String(m.closes_json), []),
        artifacts: parseJson(String(m.artifacts_json), [])
      })
    );
    asks.forEach((a) => push('ask', { ...a, assignees: parseJson(String(a.assignees_json), []) }));
    artifacts.forEach((a) => push('artifact', { ...a, manifest: parseJson(String(a.manifest_json), {}) }));
    whiteboard.forEach((w) =>
      push('whiteboard_item', {
        ...w,
        refs: parseJson(String(w.refs_json), []),
        labels: parseJson(String(w.labels_json ?? '[]'), [])
      })
    );
    whiteboardRevisions.forEach((r) =>
      push('whiteboard_revision', {
        ...r,
        refs: parseJson(String(r.refs_json), []),
        labels: parseJson(String(r.labels_json ?? '[]'), [])
      })
    );
    whiteboardComments.forEach((c) => push('whiteboard_comment', c));
    approvals.forEach((a) => push('approval', { ...a, artifact_ids: parseJson(String(a.artifact_ids_json), []) }));
    audit.forEach((a) => push('audit', { ...a, detail: parseJson(String(a.detail_json ?? 'null'), null) }));
    return `${lines.join('\n')}\n`;
  }

  const out: string[] = [];
  out.push(`# 主题群聊转录：${room.title}`);
  out.push('');
  out.push(`- Room ID: \`${room.id}\``);
  out.push(`- 状态: ${room.status}`);
  out.push(`- 目的: ${room.purpose}`);
  out.push(`- 范围（内）: ${room.scope_in}`);
  out.push(`- 范围（外）: ${room.scope_out}`);
  out.push(`- 导出时间: ${nowIso()}`);
  out.push('');
  out.push('## 成员');
  for (const m of members) out.push(`- ${m.principal_id}（${m.principal_type}/${m.role}）`);
  out.push('');
  out.push('## 消息与线程');
  for (const m of messages) {
    const to = parseJson<string[]>(String(m.to_json), []);
    out.push(`### [seq ${m.seq}] ${m.sender_id} → ${to.length ? to.join(', ') : '—'} · ${m.intent}`);
    out.push(`- id: \`${m.id}\` ｜ thread: \`${m.thread_id}\` ｜ time: ${m.created_at}`);
    const closes = parseJson<string[]>(String(m.closes_json), []);
    if (closes.length) out.push(`- closes: ${closes.join(', ')}`);
    out.push('');
    out.push(String(m.body));
    out.push('');
  }
  out.push('## 未决/已关闭 ask');
  for (const a of asks) {
    const assignees = parseJson<string[]>(String(a.assignees_json), []);
    out.push(`- ${a.id} · ${a.intent} · ${a.status} · 负责人 ${assignees.join(', ')} · 发起人 ${a.created_by} · ${a.created_at}`);
  }
  out.push('');
  out.push('## 公告栏产物');
  for (const a of artifacts) {
    out.push(`- ${a.id} · ${a.kind} · ${a.summary} · 发布者 ${a.publisher_id} · ${a.created_at}${a.supersedes ? ` · supersedes ${a.supersedes}` : ''}`);
  }
  out.push('');
  out.push('## 白板（草稿，不算结论）');
  for (const w of whiteboard) {
    const labels = parseJson<string[]>(String(w.labels_json ?? '[]'), []);
    const meta = [
      `[${w.kind}/${w.status}]`,
      `${w.id}（v${w.version}）`,
      `${w.author_id}${w.assignee_id ? ` → ${w.assignee_id}` : ''}`
    ];
    if (w.priority) meta.push(`优先级 ${w.priority}`);
    if (w.due_at) meta.push(`截止 ${w.due_at}`);
    if (labels.length) meta.push(`标签 ${labels.join(', ')}`);
    meta.push(String(w.text));
    out.push(`- ${meta.join(' · ')}`);
    for (const r of whiteboardRevisions.filter((row) => row.item_id === w.id)) {
      out.push(
        `  - 修订 v${r.version} · ${r.edited_by} · ${r.edited_at} · ${r.status} · ${r.priority ?? '无优先级'} · ${r.due_at ?? '无截止'} · 标签 ${parseJson<string[]>(String(r.labels_json ?? '[]'), []).join(', ') || '无'}`
      );
    }
    for (const c of whiteboardComments.filter((row) => row.item_id === w.id)) {
      out.push(`  - 评论 ${c.author_id} · ${c.created_at}：${String(c.body).replace(/\n/g, ' ')}`);
    }
  }
  out.push('');
  out.push('## 审批');
  for (const a of approvals) {
    out.push(`- ${a.id} · ${a.status} · ${a.action} → ${a.target_system} · requester ${a.requester_id} · approver ${a.approver_id ?? '—'} · digest ${a.digest}${a.reason ? ` · reason: ${a.reason}` : ''}`);
  }
  out.push('');
  out.push('## 审计事件');
  for (const a of audit) out.push(`- ${a.created_at} · ${a.actor_id} · ${a.action}${a.target ? ` · ${a.target}` : ''}`);
  out.push('');
  return out.join('\n');
}
