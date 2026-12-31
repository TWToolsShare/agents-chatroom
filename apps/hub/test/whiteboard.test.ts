import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { openHubDb, type HubDb } from '../src/db.js';
import { HubError } from '../src/errors.js';
import {
  addWhiteboardComment,
  addWhiteboardItem,
  listWhiteboard,
  listWhiteboardComments,
  listWhiteboardRevisions,
  updateWhiteboardItem
} from '../src/whiteboard.js';

const NOW = '2026-12-30T00:00:00.000Z';
const contexts: Array<{ hub: HubDb; dataDir: string }> = [];

afterEach(() => {
  while (contexts.length) {
    const context = contexts.pop()!;
    try {
      context.hub.db.close();
    } catch {
      // ignore
    }
    rmSync(context.dataDir, { recursive: true, force: true });
  }
});

function setup(): HubDb {
  const dataDir = mkdtempSync(join(tmpdir(), 'agents-chatroom-wb-'));
  const hub = openHubDb(dataDir);
  contexts.push({ hub, dataDir });
  hub.db
    .prepare('INSERT INTO users (id, username, password_hash, display_name, role, created_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run('alice', 'alice', 'hash', 'Alice', 'member', NOW);
  hub.db
    .prepare('INSERT INTO users (id, username, password_hash, display_name, role, created_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run('bob', 'bob', 'hash', 'Bob', 'member', NOW);
  hub.db
    .prepare('INSERT INTO agents (id, owner_id, display_name, tool, token_hash, created_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run('alice.codex', 'alice', 'Alice Codex', 'codex', 'agent-token-hash', NOW);
  hub.db
    .prepare(
      'INSERT INTO rooms (id, title, purpose, scope_in, scope_out, owner_id, status, policy_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
    )
    .run('room1', '测试房间', '测试', '测试', '无', 'alice', 'open', '{}', NOW);
  return hub;
}

function expectHubError(fn: () => unknown, code: string): void {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(HubError);
    expect((error as HubError).code).toBe(code);
    return;
  }
  throw new Error(`expected HubError ${code}`);
}

describe('whiteboard domain service', () => {
  it('normalizes tracking fields, defaults todo priority, and filters by priority', () => {
    const hub = setup();
    const plain = addWhiteboardItem(hub, { roomId: 'room1', authorId: 'alice', raw: { kind: 'todo', text: '普通待办' } });
    expect(plain.priority).toBe('medium');
    expect(plain.due_at).toBeNull();
    expect(plain.labels).toEqual([]);

    const tracked = addWhiteboardItem(hub, {
      roomId: 'room1',
      authorId: 'alice',
      raw: {
        kind: 'todo',
        text: '高优待办',
        priority: 'high',
        due_at: '2026-12-31T18:00:00+08:00',
        labels: [' 契约 ', '契约', '测试']
      }
    });
    expect(tracked.priority).toBe('high');
    expect(tracked.due_at).toBe('2026-12-31T10:00:00.000Z');
    expect(tracked.labels).toEqual(['契约', '测试']);

    const notes = addWhiteboardItem(hub, { roomId: 'room1', authorId: 'alice', raw: { kind: 'note', text: '便签' } });
    expect(notes.priority).toBeNull();
    expect(listWhiteboard(hub.db, 'room1', { priority: 'high' }).map((item) => item.id)).toEqual([tracked.id]);
    expectHubError(() => listWhiteboard(hub.db, 'room1', { priority: 'urgent' }), 'VALIDATION_ERROR');

    expectHubError(
      () => updateWhiteboardItem(hub, { itemId: notes.id, actorId: 'bob', raw: { expected_version: 1, priority: 'high' } }),
      'VALIDATION_ERROR'
    );
    expectHubError(
      () => updateWhiteboardItem(hub, { itemId: notes.id, actorId: 'bob', raw: { expected_version: 1, status: 'doing' } }),
      'VALIDATION_ERROR'
    );

    const resetPriority = updateWhiteboardItem(hub, { itemId: tracked.id, actorId: 'bob', raw: { expected_version: 1, priority: null } });
    expect(resetPriority.priority).toBe('medium');
    expect(resetPriority.version).toBe(2);
    expect(listWhiteboardRevisions(hub.db, tracked.id)).toHaveLength(2);
  });

  it('appends comments without bumping item version and enforces secret, quota, snapshot, and room rules', () => {
    const hub = setup();
    const item = addWhiteboardItem(hub, { roomId: 'room1', authorId: 'alice', raw: { kind: 'todo', text: '评论测试' } });
    const first = addWhiteboardComment(hub, { itemId: item.id, actorId: 'bob', raw: { body: '  补充说明  ' } });
    expect(first.body).toBe('补充说明');
    addWhiteboardComment(hub, { itemId: item.id, actorId: 'alice', raw: { body: '第二条' } });
    expect(listWhiteboardComments(hub.db, item.id).map((comment) => comment.body)).toEqual(['补充说明', '第二条']);
    expect(listWhiteboard(hub.db, 'room1').find((entry) => entry.id === item.id)?.comment_count).toBe(2);
    expect((hub.db.prepare('SELECT version FROM whiteboard_items WHERE id = ?').get(item.id) as { version: number }).version).toBe(1);
    const snapshot = readFileSync(join(hub.publicDir, 'rooms', 'room1', 'whiteboard.md'), 'utf8');
    expect(snapshot).toContain('评论 bob ·');
    expect(snapshot).toContain('补充说明');

    expectHubError(
      () => addWhiteboardComment(hub, { itemId: item.id, actorId: 'alice', raw: { body: `sk-${'a'.repeat(24)}` } }),
      'SECRET_BLOCKED'
    );
    const blocked = hub.db.prepare("SELECT * FROM audit_log WHERE action = 'whiteboard_blocked' ORDER BY seq DESC LIMIT 1").get() as { target?: string };
    expect(blocked.target).toBe(item.id);

    hub.db.prepare('UPDATE rooms SET status = ? WHERE id = ?').run('closed', 'room1');
    expectHubError(() => addWhiteboardComment(hub, { itemId: item.id, actorId: 'alice', raw: { body: '关闭后写入' } }), 'ROOM_CLOSED');
    hub.db.prepare('UPDATE rooms SET status = ?, paused_at = ? WHERE id = ?').run('open', NOW, 'room1');
    expectHubError(() => addWhiteboardComment(hub, { itemId: item.id, actorId: 'alice.codex', raw: { body: '暂停后 Agent 写入' } }), 'ROOM_PAUSED');
    expect(addWhiteboardComment(hub, { itemId: item.id, actorId: 'alice', raw: { body: '暂停时人类可写' } }).author_id).toBe('alice');
    hub.db.prepare('UPDATE rooms SET paused_at = NULL WHERE id = ?').run('room1');

    const insert = hub.db.prepare('INSERT INTO whiteboard_comments (id, item_id, author_id, body, created_at) VALUES (?, ?, ?, ?, ?)');
    hub.db.exec('BEGIN IMMEDIATE');
    for (let index = 0; index < 500; index++) {
      insert.run(`bulk_${index}`, item.id, 'alice', `批量评论 ${index}`, NOW);
    }
    hub.db.exec('COMMIT');
    expectHubError(() => addWhiteboardComment(hub, { itemId: item.id, actorId: 'bob', raw: { body: '超限' } }), 'QUOTA_EXCEEDED');
  });
});
