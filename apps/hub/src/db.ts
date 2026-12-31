import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export interface HubDb {
  db: DatabaseSync;
  dataDir: string;
  blobsDir: string;
  publicDir: string;
}

export function openHubDb(dataDir: string): HubDb {
  mkdirSync(dataDir, { recursive: true });
  const blobsDir = join(dataDir, 'blobs');
  const publicDir = join(dataDir, 'public');
  mkdirSync(blobsDir, { recursive: true });
  mkdirSync(join(publicDir, 'rooms'), { recursive: true });
  const db = new DatabaseSync(join(dataDir, 'hub.sqlite'));
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA foreign_keys = ON');
  db.exec('PRAGMA busy_timeout = 5000');
  migrateMessagesIdempotency(db);
  migrate(db);
  return { db, dataDir, blobsDir, publicDir };
}

function ensureColumn(db: DatabaseSync, table: string, column: string, definition: string): void {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name?: string }>;
  if (!columns.some((item) => item.name === column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }
}

function migrateMessagesIdempotency(db: DatabaseSync): void {
  const row = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'messages'").get() as { sql?: string } | undefined;
  const sql = String(row?.sql ?? '');
  if (!/UNIQUE\s*\(\s*sender_id\s*,\s*idempotency_key\s*\)/i.test(sql)) return;
  db.exec('PRAGMA foreign_keys = OFF');
  try {
    db.exec('BEGIN IMMEDIATE');
    db.exec('ALTER TABLE messages RENAME TO messages_legacy');
    db.exec(`
      CREATE TABLE messages (
        id TEXT PRIMARY KEY,
        room_id TEXT NOT NULL REFERENCES rooms(id),
        seq INTEGER NOT NULL,
        thread_id TEXT NOT NULL,
        sender_id TEXT NOT NULL,
        intent TEXT NOT NULL,
        body TEXT NOT NULL,
        to_json TEXT NOT NULL,
        in_reply_to TEXT,
        closes_json TEXT NOT NULL DEFAULT '[]',
        artifacts_json TEXT NOT NULL DEFAULT '[]',
        idempotency_key TEXT NOT NULL,
        created_at TEXT NOT NULL,
        UNIQUE (room_id, seq),
        UNIQUE (room_id, sender_id, idempotency_key)
      )
    `);
    db.exec(`
      INSERT INTO messages (id, room_id, seq, thread_id, sender_id, intent, body, to_json, in_reply_to, closes_json, artifacts_json, idempotency_key, created_at)
      SELECT id, room_id, seq, thread_id, sender_id, intent, body, to_json, in_reply_to, closes_json, artifacts_json, idempotency_key, created_at
      FROM messages_legacy
    `);
    db.exec('DROP TABLE messages_legacy');
    db.exec('CREATE INDEX IF NOT EXISTS idx_messages_room_seq ON messages(room_id, seq)');
    db.exec('CREATE INDEX IF NOT EXISTS idx_messages_thread ON messages(room_id, thread_id, seq)');
    db.exec('COMMIT');
  } catch (error) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // ignore
    }
    throw error;
  } finally {
    db.exec('PRAGMA foreign_keys = ON');
  }
}

function migrate(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      username TEXT UNIQUE NOT NULL,
      password_hash TEXT NOT NULL,
      display_name TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'member',
      disabled_at TEXT,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id),
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS agents (
      id TEXT PRIMARY KEY,
      owner_id TEXT NOT NULL REFERENCES users(id),
      display_name TEXT NOT NULL,
      tool TEXT NOT NULL,
      token_hash TEXT UNIQUE NOT NULL,
      token_rotated_at TEXT,
      revoked_at TEXT,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS agent_invites (
      code_hash TEXT PRIMARY KEY,
      agent_id TEXT NOT NULL REFERENCES agents(id),
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      used_at TEXT
    );
    CREATE TABLE IF NOT EXISTS rooms (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      purpose TEXT NOT NULL,
      scope_in TEXT NOT NULL,
      scope_out TEXT NOT NULL,
      owner_id TEXT NOT NULL REFERENCES users(id),
      moderator_id TEXT,
      status TEXT NOT NULL DEFAULT 'open',
      policy_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL,
      closed_at TEXT,
      archived_at TEXT
    );
    CREATE TABLE IF NOT EXISTS room_members (
      room_id TEXT NOT NULL REFERENCES rooms(id),
      principal_id TEXT NOT NULL,
      principal_type TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'member',
      joined_at TEXT NOT NULL,
      removed_at TEXT,
      PRIMARY KEY (room_id, principal_id)
    );
    CREATE TABLE IF NOT EXISTS events (
      id TEXT PRIMARY KEY,
      room_id TEXT NOT NULL REFERENCES rooms(id),
      seq INTEGER NOT NULL,
      type TEXT NOT NULL,
      actor_id TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      session_id TEXT,
      UNIQUE (room_id, seq)
    );
    CREATE TABLE IF NOT EXISTS messages (
      id TEXT PRIMARY KEY,
      room_id TEXT NOT NULL REFERENCES rooms(id),
      seq INTEGER NOT NULL,
      thread_id TEXT NOT NULL,
      sender_id TEXT NOT NULL,
      intent TEXT NOT NULL,
      body TEXT NOT NULL,
      to_json TEXT NOT NULL,
      in_reply_to TEXT,
      closes_json TEXT NOT NULL DEFAULT '[]',
      artifacts_json TEXT NOT NULL DEFAULT '[]',
      idempotency_key TEXT NOT NULL,
      created_at TEXT NOT NULL,
      session_id TEXT,
      UNIQUE (room_id, seq),
      UNIQUE (room_id, sender_id, idempotency_key)
    );
    CREATE TABLE IF NOT EXISTS asks (
      id TEXT PRIMARY KEY,
      room_id TEXT NOT NULL REFERENCES rooms(id),
      thread_id TEXT NOT NULL,
      created_by TEXT NOT NULL,
      assignees_json TEXT NOT NULL,
      intent TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'open',
      blocking INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      closed_at TEXT,
      closed_by TEXT,
      close_message_id TEXT
    );
    CREATE TABLE IF NOT EXISTS cursors (
      room_id TEXT NOT NULL,
      principal_id TEXT NOT NULL,
      last_seq INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (room_id, principal_id)
    );
    CREATE TABLE IF NOT EXISTS thread_pauses (
      room_id TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      paused_by TEXT NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (room_id, thread_id)
    );
    CREATE TABLE IF NOT EXISTS thread_resets (
      room_id TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      after_seq INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (room_id, thread_id)
    );
    CREATE TABLE IF NOT EXISTS artifacts (
      id TEXT PRIMARY KEY,
      room_id TEXT NOT NULL REFERENCES rooms(id),
      publisher_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      summary TEXT NOT NULL,
      manifest_json TEXT NOT NULL,
      supersedes TEXT,
      created_at TEXT NOT NULL,
      session_id TEXT
    );
    CREATE TABLE IF NOT EXISTS artifact_files (
      id TEXT PRIMARY KEY,
      artifact_id TEXT NOT NULL REFERENCES artifacts(id),
      name TEXT NOT NULL,
      sha256 TEXT NOT NULL,
      size INTEGER NOT NULL,
      media_type TEXT NOT NULL,
      blob_path TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS whiteboard_items (
      id TEXT PRIMARY KEY,
      room_id TEXT NOT NULL REFERENCES rooms(id),
      kind TEXT NOT NULL,
      text TEXT NOT NULL,
      author_id TEXT NOT NULL,
      assignee_id TEXT,
      status TEXT NOT NULL DEFAULT 'open',
      priority TEXT,
      due_at TEXT,
      labels_json TEXT NOT NULL DEFAULT '[]',
      version INTEGER NOT NULL DEFAULT 1,
      refs_json TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      session_id TEXT
    );
    CREATE TABLE IF NOT EXISTS whiteboard_revisions (
      item_id TEXT NOT NULL REFERENCES whiteboard_items(id),
      version INTEGER NOT NULL,
      text TEXT NOT NULL,
      status TEXT NOT NULL,
      assignee_id TEXT,
      priority TEXT,
      due_at TEXT,
      labels_json TEXT NOT NULL DEFAULT '[]',
      refs_json TEXT NOT NULL,
      edited_by TEXT NOT NULL,
      edited_at TEXT NOT NULL,
      session_id TEXT,
      PRIMARY KEY (item_id, version)
    );
    CREATE TABLE IF NOT EXISTS whiteboard_comments (
      id TEXT PRIMARY KEY,
      item_id TEXT NOT NULL REFERENCES whiteboard_items(id),
      author_id TEXT NOT NULL,
      body TEXT NOT NULL,
      created_at TEXT NOT NULL,
      session_id TEXT
    );
    CREATE TABLE IF NOT EXISTS approvals (
      id TEXT PRIMARY KEY,
      room_id TEXT NOT NULL REFERENCES rooms(id),
      requester_id TEXT NOT NULL,
      action TEXT NOT NULL,
      target_system TEXT NOT NULL,
      summary TEXT NOT NULL,
      risk TEXT NOT NULL,
      digest TEXT NOT NULL,
      artifact_ids_json TEXT NOT NULL DEFAULT '[]',
      status TEXT NOT NULL DEFAULT 'pending',
      approver_id TEXT,
      reason TEXT,
      expires_at TEXT NOT NULL,
      created_at TEXT NOT NULL,
      decided_at TEXT,
      session_id TEXT
    );
    CREATE TABLE IF NOT EXISTS audit_log (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      id TEXT UNIQUE NOT NULL,
      room_id TEXT,
      actor_id TEXT NOT NULL,
      action TEXT NOT NULL,
      target TEXT,
      detail_json TEXT,
      created_at TEXT NOT NULL,
      session_id TEXT
    );
    CREATE TABLE IF NOT EXISTS agent_sessions (
      id TEXT PRIMARY KEY,
      agent_id TEXT NOT NULL REFERENCES agents(id),
      room_id TEXT REFERENCES rooms(id),
      status TEXT NOT NULL DEFAULT 'active',
      label TEXT,
      client TEXT,
      created_at TEXT NOT NULL,
      last_seen_at TEXT NOT NULL,
      ended_at TEXT,
      superseded_by TEXT
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_agent_sessions_active_room
      ON agent_sessions(agent_id, room_id)
      WHERE status = 'active' AND room_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_agent_sessions_room ON agent_sessions(room_id, status);
    CREATE TABLE IF NOT EXISTS agent_session_cursors (
      room_id TEXT NOT NULL REFERENCES rooms(id),
      session_id TEXT NOT NULL REFERENCES agent_sessions(id),
      last_seq INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (room_id, session_id)
    );
    CREATE TABLE IF NOT EXISTS room_templates (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      description TEXT NOT NULL,
      prefill_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_events_room_seq ON events(room_id, seq);
    CREATE INDEX IF NOT EXISTS idx_messages_room_seq ON messages(room_id, seq);
    CREATE INDEX IF NOT EXISTS idx_messages_thread ON messages(room_id, thread_id, seq);
    CREATE INDEX IF NOT EXISTS idx_asks_room_status ON asks(room_id, status);
    CREATE INDEX IF NOT EXISTS idx_whiteboard_room_status ON whiteboard_items(room_id, status);
    CREATE INDEX IF NOT EXISTS idx_whiteboard_comments_item ON whiteboard_comments(item_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_audit_created ON audit_log(created_at);
  `);
  ensureColumn(db, 'rooms', 'archived_at', 'TEXT');
  ensureColumn(db, 'events', 'session_id', 'TEXT');
  ensureColumn(db, 'messages', 'session_id', 'TEXT');
  ensureColumn(db, 'artifacts', 'session_id', 'TEXT');
  ensureColumn(db, 'whiteboard_items', 'session_id', 'TEXT');
  ensureColumn(db, 'whiteboard_items', 'priority', 'TEXT');
  ensureColumn(db, 'whiteboard_items', 'due_at', 'TEXT');
  ensureColumn(db, 'whiteboard_items', 'labels_json', "TEXT NOT NULL DEFAULT '[]'");
  ensureColumn(db, 'whiteboard_revisions', 'session_id', 'TEXT');
  ensureColumn(db, 'whiteboard_revisions', 'priority', 'TEXT');
  ensureColumn(db, 'whiteboard_revisions', 'due_at', 'TEXT');
  ensureColumn(db, 'whiteboard_revisions', 'labels_json', "TEXT NOT NULL DEFAULT '[]'");
  ensureColumn(db, 'approvals', 'session_id', 'TEXT');
  ensureColumn(db, 'audit_log', 'session_id', 'TEXT');
  ensureColumn(db, 'rooms', 'paused_at', 'TEXT');
  ensureColumn(db, 'rooms', 'paused_by', 'TEXT');
  ensureColumn(db, 'rooms', 'pause_reason', 'TEXT');
  db.exec(`
    CREATE TABLE IF NOT EXISTS auto_turn_tokens (
      id TEXT PRIMARY KEY,
      agent_id TEXT NOT NULL,
      room_id TEXT NOT NULL,
      token_hash TEXT UNIQUE NOT NULL,
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      revoked_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_auto_turn_tokens_hash ON auto_turn_tokens(token_hash);
  `);
}

export function inTransaction<T>(db: DatabaseSync, fn: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // ignore rollback failure
    }
    throw error;
  }
}
