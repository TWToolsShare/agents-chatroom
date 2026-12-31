import type { DatabaseSync } from 'node:sqlite';
import type { Agent, Principal, User } from '@agents-chatroom/protocol';
import { hashPassword, newId, nowIso, parseJson, randomToken, Row, sha256Hex, verifyPassword } from './util.js';

export interface AuthContext {
  principal: Principal;
  user?: User;
  agent?: Agent;
  isAdmin: boolean;
  scope?: 'auto_turn';
  scopeRoomId?: string;
}

const USERNAME_RE = /^[a-zA-Z0-9_-]{2,32}$/;
const AGENT_ID_RE = /^[a-zA-Z0-9_-]{1,32}\.[a-z0-9_-]{1,32}$/;

export const DEFAULT_ENROLL_TTL_HOURS = 168;
export const NEVER_EXPIRES_AT = '9999-12-31T23:59:59.999Z';

export function enrollTtlHours(): number {
  const raw = String(process.env.AGENTCHAT_ENROLL_TTL_HOURS ?? '')
    .trim()
    .toLowerCase();
  if (!raw) return DEFAULT_ENROLL_TTL_HOURS;
  if (raw === 'never' || raw === '0') return 0;
  const hours = Number(raw);
  if (!Number.isFinite(hours) || hours <= 0) return DEFAULT_ENROLL_TTL_HOURS;
  return hours;
}

export function ensureAdmin(db: DatabaseSync, username: string, password: string, displayName = 'Admin'): User {
  const existing = db.prepare('SELECT * FROM users WHERE username = ?').get(username) as Row | undefined;
  if (existing) return mapUser(existing);
  const id = username;
  const createdAt = nowIso();
  db.prepare(
    'INSERT INTO users (id, username, password_hash, display_name, role, disabled_at, created_at) VALUES (?, ?, ?, ?, ?, NULL, ?)'
  ).run(id, username, hashPassword(password), displayName, 'admin', createdAt);
  return mapUser(db.prepare('SELECT * FROM users WHERE id = ?').get(id) as Row);
}

export function createUser(
  db: DatabaseSync,
  input: { username: string; password: string; display_name?: string; role?: 'admin' | 'member' }
): { user: User } | { error: string } {
  const username = input.username.trim();
  if (!USERNAME_RE.test(username)) return { error: 'username must be 2-32 chars: letters, digits, underscore or hyphen' };
  if (typeof input.password !== 'string' || input.password.length < 6) return { error: 'password must be at least 6 chars' };
  const exists = db.prepare('SELECT id FROM users WHERE username = ?').get(username);
  if (exists) return { error: 'username already exists' };
  const id = username;
  const role = input.role === 'admin' ? 'admin' : 'member';
  const displayName = (input.display_name ?? username).trim().slice(0, 80) || username;
  db.prepare(
    'INSERT INTO users (id, username, password_hash, display_name, role, disabled_at, created_at) VALUES (?, ?, ?, ?, ?, NULL, ?)'
  ).run(id, username, hashPassword(input.password), displayName, role, nowIso());
  return { user: mapUser(db.prepare('SELECT * FROM users WHERE id = ?').get(id) as Row) };
}

export function listUsers(db: DatabaseSync): User[] {
  return (db.prepare('SELECT * FROM users ORDER BY created_at ASC').all() as Row[]).map(mapUser);
}

export function setUserPassword(db: DatabaseSync, usernameOrId: string, password: string): User | null {
  const row = db.prepare('SELECT * FROM users WHERE username = ? OR id = ?').get(usernameOrId, usernameOrId) as Row | undefined;
  if (!row) return null;
  db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(hashPassword(password), row.id);
  return mapUser(db.prepare('SELECT * FROM users WHERE id = ?').get(row.id) as Row);
}

export function login(db: DatabaseSync, username: string, password: string): { token: string; user: User } | null {
  const row = db.prepare('SELECT * FROM users WHERE username = ? OR id = ?').get(username, username) as Row | undefined;
  if (!row || row.disabled_at) return null;
  if (!verifyPassword(password, String(row.password_hash))) return null;
  const token = randomToken(32);
  const createdAt = nowIso();
  const expiresAt = new Date(Date.now() + 1000 * 60 * 60 * 24 * 7).toISOString();
  db.prepare('INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)').run(
    sha256Hex(token),
    row.id,
    createdAt,
    expiresAt
  );
  db.prepare('DELETE FROM sessions WHERE expires_at < ?').run(createdAt);
  return { token, user: mapUser(row) };
}

export function logout(db: DatabaseSync, token: string): void {
  db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(sha256Hex(token));
}

export function authenticate(db: DatabaseSync, token: string | null | undefined): AuthContext | null {
  if (!token) return null;
  const tokenHash = sha256Hex(token);
  const session = db.prepare('SELECT * FROM sessions WHERE token_hash = ?').get(tokenHash) as Row | undefined;
  if (session) {
    if (String(session.expires_at) < nowIso()) {
      db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(tokenHash);
      return null;
    }
    const userRow = db.prepare('SELECT * FROM users WHERE id = ? AND disabled_at IS NULL').get(session.user_id) as Row | undefined;
    if (!userRow) return null;
    const user = mapUser(userRow);
    return {
      principal: { type: 'human', id: user.username, display_name: user.display_name },
      user,
      isAdmin: user.role === 'admin'
    };
  }
  const agentRow = db
    .prepare('SELECT * FROM agents WHERE token_hash = ? AND revoked_at IS NULL')
    .get(tokenHash) as Row | undefined;
  if (agentRow) {
    const ownerRow = db.prepare('SELECT * FROM users WHERE id = ? AND disabled_at IS NULL').get(agentRow.owner_id) as Row | undefined;
    if (!ownerRow) return null;
    const agent = mapAgent(agentRow);
    return {
      principal: {
        type: 'agent',
        id: agent.id,
        display_name: agent.display_name,
        owner_id: agent.owner_id,
        tool: agent.tool
      },
      agent,
      isAdmin: false
    };
  }
  const turnRow = db.prepare('SELECT * FROM auto_turn_tokens WHERE token_hash = ?').get(tokenHash) as Row | undefined;
  if (!turnRow) return null;
  if (turnRow.revoked_at || String(turnRow.expires_at) <= nowIso()) return null;
  const turnAgentRow = db.prepare('SELECT * FROM agents WHERE id = ? AND revoked_at IS NULL').get(String(turnRow.agent_id)) as Row | undefined;
  if (!turnAgentRow) return null;
  const turnOwnerRow = db.prepare('SELECT * FROM users WHERE id = ? AND disabled_at IS NULL').get(turnAgentRow.owner_id) as Row | undefined;
  if (!turnOwnerRow) return null;
  const turnAgent = mapAgent(turnAgentRow);
  return {
    principal: {
      type: 'agent',
      id: turnAgent.id,
      display_name: turnAgent.display_name,
      owner_id: turnAgent.owner_id,
      tool: turnAgent.tool
    },
    agent: turnAgent,
    isAdmin: false,
    scope: 'auto_turn',
    scopeRoomId: String(turnRow.room_id)
  };
}

export function createAgent(
  db: DatabaseSync,
  owner: User,
  input: { display_name: string; tool: string }
): { agent: Agent; enroll_code: string; expires_at: string } {
  const tool = sanitizeTool(input.tool);
  let id = `${owner.username}.${tool}`;
  let suffix = 2;
  while (db.prepare('SELECT id FROM agents WHERE id = ?').get(id)) {
    id = `${owner.username}.${tool}-${suffix++}`;
  }
  const pendingHash = sha256Hex(`pending:${id}:${randomToken(16)}`);
  const createdAt = nowIso();
  db.prepare(
    'INSERT INTO agents (id, owner_id, display_name, tool, token_hash, token_rotated_at, revoked_at, created_at) VALUES (?, ?, ?, ?, ?, NULL, NULL, ?)'
  ).run(id, owner.id, input.display_name.trim(), tool, pendingHash, createdAt);
  const { code, expiresAt } = issueInvite(db, id);
  return { agent: getAgentOrThrow(db, id), enroll_code: code, expires_at: expiresAt };
}

export function issueInvite(db: DatabaseSync, agentId: string): { code: string; expiresAt: string } {
  const code = randomToken(24);
  const createdAt = nowIso();
  const ttlHours = enrollTtlHours();
  const expiresAt = ttlHours === 0 ? NEVER_EXPIRES_AT : new Date(Date.now() + ttlHours * 60 * 60 * 1000).toISOString();
  db.prepare('INSERT INTO agent_invites (code_hash, agent_id, created_at, expires_at, used_at) VALUES (?, ?, ?, ?, NULL)').run(
    sha256Hex(code),
    agentId,
    createdAt,
    expiresAt
  );
  return { code, expiresAt };
}

export function enrollAgent(
  db: DatabaseSync,
  code: string
): { agent: Agent; token: string } | { error: 'invalid' | 'used' | 'expired' | 'revoked' } {
  const invite = db.prepare('SELECT * FROM agent_invites WHERE code_hash = ?').get(sha256Hex(code)) as Row | undefined;
  if (!invite) return { error: 'invalid' };
  if (invite.used_at) return { error: 'used' };
  if (String(invite.expires_at) < nowIso()) return { error: 'expired' };
  const agentRow = db.prepare('SELECT * FROM agents WHERE id = ?').get(invite.agent_id) as Row | undefined;
  if (!agentRow) return { error: 'invalid' };
  if (agentRow.revoked_at) return { error: 'revoked' };
  const token = randomToken(32);
  const now = nowIso();
  db.prepare('UPDATE agents SET token_hash = ?, token_rotated_at = ? WHERE id = ?').run(sha256Hex(token), now, agentRow.id);
  db.prepare('UPDATE agent_invites SET used_at = ? WHERE code_hash = ?').run(now, sha256Hex(code));
  return { agent: mapAgent(db.prepare('SELECT * FROM agents WHERE id = ?').get(agentRow.id) as Row), token };
}

export function rotateAgentToken(db: DatabaseSync, agentId: string): { token: string; rotated_at: string } | null {
  const row = db.prepare('SELECT * FROM agents WHERE id = ?').get(agentId) as Row | undefined;
  if (!row) return null;
  const token = randomToken(32);
  const rotatedAt = nowIso();
  db.prepare('UPDATE agents SET token_hash = ?, token_rotated_at = ? WHERE id = ?').run(sha256Hex(token), rotatedAt, agentId);
  return { token, rotated_at: rotatedAt };
}

export function revokeAgent(db: DatabaseSync, agentId: string): boolean {
  const result = db.prepare('UPDATE agents SET revoked_at = COALESCE(revoked_at, ?) WHERE id = ?').run(nowIso(), agentId);
  return Number(result.changes) > 0;
}

export function deleteRevokedAgent(db: DatabaseSync, agentId: string): 'deleted' | 'not_found' | 'not_revoked' {
  const row = db.prepare('SELECT id, revoked_at FROM agents WHERE id = ?').get(agentId) as Row | undefined;
  if (!row) return 'not_found';
  if (!row.revoked_at) return 'not_revoked';
  const now = nowIso();
  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare('DELETE FROM agent_session_cursors WHERE session_id IN (SELECT id FROM agent_sessions WHERE agent_id = ?)').run(agentId);
    db.prepare('DELETE FROM agent_sessions WHERE agent_id = ?').run(agentId);
    db.prepare('DELETE FROM agent_invites WHERE agent_id = ?').run(agentId);
    db.prepare('UPDATE room_members SET removed_at = COALESCE(removed_at, ?) WHERE principal_id = ? AND principal_type = ?').run(now, agentId, 'agent');
    db.prepare('DELETE FROM agents WHERE id = ?').run(agentId);
    db.exec('COMMIT');
  } catch (error) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // ignore
    }
    throw error;
  }
  return 'deleted';
}

export function listAgentsForOwner(db: DatabaseSync, ownerId: string): Agent[] {
  return (db.prepare('SELECT * FROM agents WHERE owner_id = ? ORDER BY created_at ASC').all(ownerId) as Row[]).map(mapAgent);
}

export function getAgent(db: DatabaseSync, agentId: string): Agent | null {
  const row = db.prepare('SELECT * FROM agents WHERE id = ?').get(agentId) as Row | undefined;
  return row ? mapAgent(row) : null;
}

export function getAgentOrThrow(db: DatabaseSync, agentId: string): Agent {
  const agent = getAgent(db, agentId);
  if (!agent) throw new Error(`agent not found: ${agentId}`);
  return agent;
}

export function isAgentId(value: string): boolean {
  return AGENT_ID_RE.test(value);
}

export function sanitizeTool(tool: string): string {
  const normalized = String(tool ?? '').trim().toLowerCase();
  if (['codex', 'trae', 'claude', 'cursor'].includes(normalized)) return normalized;
  return 'other';
}

export function mapUser(row: Row): User {
  return {
    id: String(row.id),
    username: String(row.username),
    display_name: String(row.display_name),
    role: row.role === 'admin' ? 'admin' : 'member',
    disabled_at: row.disabled_at ? String(row.disabled_at) : null,
    created_at: String(row.created_at)
  };
}

export function mapAgent(row: Row): Agent {
  return {
    id: String(row.id),
    owner_id: String(row.owner_id),
    display_name: String(row.display_name),
    tool: String(row.tool),
    revoked_at: row.revoked_at ? String(row.revoked_at) : null,
    token_rotated_at: row.token_rotated_at ? String(row.token_rotated_at) : null,
    created_at: String(row.created_at)
  };
}

export function getUserByUsername(db: DatabaseSync, username: string): User | null {
  const row = db.prepare('SELECT * FROM users WHERE username = ? OR id = ?').get(username, username) as Row | undefined;
  return row ? mapUser(row) : null;
}

export function principalDisplayName(db: DatabaseSync, principalId: string): string {
  const user = db.prepare('SELECT display_name FROM users WHERE username = ? OR id = ?').get(principalId, principalId) as Row | undefined;
  if (user) return String(user.display_name);
  const agent = db.prepare('SELECT display_name FROM agents WHERE id = ?').get(principalId) as Row | undefined;
  if (agent) return String(agent.display_name);
  return principalId;
}

export function parsePolicy(value: string | null | undefined): Record<string, unknown> {
  return parseJson<Record<string, unknown>>(value, {});
}
