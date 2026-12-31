import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, extname, join, normalize, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { DatabaseSync } from 'node:sqlite';
import { CreateUserInputSchema, errorBody, LIMITS, PROTOCOL_VERSION, SetUserPasswordInputSchema } from '@agents-chatroom/protocol';
import {
  authenticate,
  createAgent,
  createUser,
  deleteRevokedAgent,
  enrollAgent,
  ensureAdmin,
  getAgent,
  issueInvite,
  listAgentsForOwner,
  listUsers,
  login,
  logout,
  revokeAgent,
  rotateAgentToken,
  setUserPassword,
  type AuthContext
} from './auth.js';
import { recordAudit, listAudit, exportRoomTranscript } from './audit.js';
import { backupHub } from './backup.js';
import { getArtifactFileContent, getArtifactBundle, getArtifact, listArtifacts, publishArtifact, writeDecisionsPublic } from './bulletin.js';
import { openHubDb, type HubDb } from './db.js';
import { HubError, isHubError } from './errors.js';
import { archiveRoom, getRoomBrief, getRoomOrThrow, getRoom, getMembership, assertMember, listMembers, addMember, removeMember, updateMemberRole, closeRoom, reopenRoom, createRoom, sendMessage, getThreadMessages, inboxCheck, inboxAck, listRoomsFor, writeBriefPublic, resumeThread, isApprover, getRoomMetaForAdmin, createEvent, canViewEvent } from './rooms.js';
import { pauseRoom, resumeRoom } from './rooms.js';
import { assertRoomWritable } from './room-guard.js';
import { computeAttention } from './attention.js';
import { bindAgentSession, endAgentSession, getAgentSession, listActiveSessionsForRoom, listAgentSessions, openAgentSession, requireAgentSession, requireRoomSessionForAgent } from './sessions.js';
import {
  addWhiteboardComment,
  addWhiteboardItem,
  getWhiteboardItem,
  listWhiteboard,
  listWhiteboardComments,
  listWhiteboardRevisions,
  updateWhiteboardItem
} from './whiteboard.js';
import { checkApproval, createApproval, decideApproval, listApprovals } from './approvals.js';
import { newId, nowIso, normalizeFilename, nowIso as isoNow, parseJson, randomToken, Row, sha256Hex } from './util.js';

export interface HubServerOptions {
  dataDir: string;
  port?: number;
  host?: string;
  adminUser?: string;
  adminPassword?: string;
}

export interface HubInstance {
  hub: HubDb;
  server: Server;
  port: number;
  host: string;
  url: string;
  close: () => Promise<void>;
}

interface SseClient {
  res: ServerResponse;
  principalId: string;
  principalType: 'human' | 'agent';
  tokenHash: string;
  sessionId: string | null;
  roomId: string | null;
}

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon'
};

function sseEventName(type: string): string {
  if (type === 'message_posted') return 'message';
  return type;
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  if (res.headersSent) return;
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    'cache-control': 'no-store'
  });
  res.end(payload);
}

function sendText(res: ServerResponse, status: number, contentType: string, body: string): void {
  res.writeHead(status, { 'content-type': contentType, 'cache-control': 'no-store' });
  res.end(body);
}

function bearerToken(req: IncomingMessage, url: URL): string | null {
  const header = req.headers.authorization;
  if (header && header.toLowerCase().startsWith('bearer ')) return header.slice(7).trim();
  const token = url.searchParams.get('token');
  return token && token.trim() ? token.trim() : null;
}

function requestSessionId(req: IncomingMessage, url: URL): string | null {
  const header = req.headers['x-agentchat-session'];
  if (typeof header === 'string' && header.trim()) return header.trim();
  if (Array.isArray(header) && header[0]?.trim()) return header[0].trim();
  const query = url.searchParams.get('session_id');
  return query && query.trim() ? query.trim() : null;
}

async function readJson(req: IncomingMessage, maxBytes = 100 * 1024 * 1024): Promise<any> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.byteLength;
    if (total > maxBytes) throw new HubError('QUOTA_EXCEEDED', `request body exceeds ${maxBytes} bytes`);
    chunks.push(buf);
  }
  if (!total) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new HubError('VALIDATION_ERROR', 'invalid JSON body');
  }
}

function asInt(value: unknown): number | null {
  const num = Number(value);
  return Number.isInteger(num) ? num : null;
}

function resolveWebDir(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  for (const candidate of [join(here, 'web'), join(here, '..', 'web')]) {
    if (existsSync(join(candidate, 'index.html'))) return candidate;
  }
  return join(here, 'web');
}

export async function createHubServer(options: HubServerOptions): Promise<HubInstance> {
  const host = options.host ?? process.env.AGENTCHAT_HOST ?? '127.0.0.1';
  const providedAdminPassword = options.adminPassword ?? process.env.AGENTCHAT_ADMIN_PASSWORD;
  const loopbackHost = ['127.0.0.1', 'localhost', '::1'].includes(host);
  if (!providedAdminPassword && !loopbackHost) {
    throw new Error('AGENTCHAT_ADMIN_PASSWORD must be set when binding a non-loopback host');
  }
  const hub = openHubDb(resolve(options.dataDir));
  const { db } = hub;
  const adminUser = options.adminUser ?? process.env.AGENTCHAT_ADMIN_USER ?? 'admin';
  const adminPassword = providedAdminPassword ?? 'dev-admin-password-change-me';
  ensureAdmin(db, adminUser, adminPassword, 'Hub Admin');
  const webDir = resolveWebDir();
  const sseClients = new Set<SseClient>();

  const autoTurnGuard = (auth: AuthContext, method: string, url: URL): void => {
    if (auth.scope !== 'auto_turn') return;
    const pathname = url.pathname;
    const scopeRoom = String(auth.scopeRoomId ?? '');
    const deny = (): never => {
      throw new HubError('FORBIDDEN', `auto-turn token cannot ${method} ${pathname}`);
    };
    let seg: string[];
    try {
      seg = pathname.split('/').filter(Boolean).map((part) => decodeURIComponent(part));
    } catch {
      return deny();
    }
    if (method === 'GET') {
      if (pathname === '/api/me' || pathname === '/api/sessions' || /^\/api\/sessions\/[^/]+$/.test(pathname)) return;
      if (pathname === '/api/rooms') return;
      if (seg[0] === 'api' && seg[1] === 'rooms' && seg[2] === scopeRoom) return;
      if (seg[0] === 'api' && seg[1] === 'whiteboard' && seg[2]) {
        const item = getWhiteboardItem(db, seg[2]);
        if (item && item.room_id === scopeRoom) return;
      }
      if (seg[0] === 'api' && seg[1] === 'artifacts' && seg[2]) {
        const artifact = getArtifact(db, seg[2]);
        if (artifact && artifact.room_id === scopeRoom) return;
      }
      if (seg[0] === 'api' && seg[1] === 'approvals' && seg[2]) {
        const approval = db.prepare('SELECT room_id FROM approvals WHERE id = ?').get(seg[2]) as Row | undefined;
        if (approval && String(approval.room_id) === scopeRoom) return;
      }
      return deny();
    }
    if (method === 'POST') {
      if (pathname === '/api/sessions' || /^\/api\/sessions\/[^/]+\/bind$/.test(pathname)) return;
      if (seg[0] === 'api' && seg[1] === 'rooms' && seg[2] === scopeRoom) {
        if (seg[3] === 'messages' && seg.length === 4) return;
        if (seg[3] === 'inbox' && seg[4] === 'ack' && seg.length === 5) return;
        if (seg[3] === 'approvals' && seg.length === 4) return;
      }
      return deny();
    }
    return deny();
  };
  const authOrThrow = (req: IncomingMessage, url: URL): AuthContext => {
    const context = authenticate(db, bearerToken(req, url));
    if (!context) throw new HubError('UNAUTHORIZED', 'missing or invalid token');
    autoTurnGuard(context, String(req.method || 'GET').toUpperCase(), url);
    return context;
  };
  const adminOrThrow = (auth: AuthContext): void => {
    if (!auth.isAdmin) throw new HubError('FORBIDDEN', 'admin only');
  };
  const humanOrThrow = (auth: AuthContext): void => {
    if (auth.principal.type !== 'human') throw new HubError('FORBIDDEN', 'human account required');
  };
  const roomMember = (auth: AuthContext, roomId: string, sessionId?: string | null) => {
    const room = getRoomOrThrow(db, roomId);
    const membership = assertMember(db, roomId, auth.principal.id);
    if (auth.principal.type === 'agent') {
      const session = requireRoomSessionForAgent(db, roomId, auth.principal.id, sessionId ?? null);
      return { room, membership, session };
    }
    return { room, membership, session: null };
  };
  const ownerOrAdmin = (auth: AuthContext, roomId: string): void => {
    const room = getRoomOrThrow(db, roomId);
    if (room.owner_id !== auth.principal.id && !auth.isAdmin) throw new HubError('FORBIDDEN', 'room owner or admin required');
  };
  const sseClientValid = (client: SseClient, roomId: string): boolean => {
    if (client.principalType === 'human') {
      const row = db
        .prepare('SELECT s.expires_at, u.disabled_at FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ?')
        .get(client.tokenHash) as Row | undefined;
      return Boolean(row && !row.disabled_at && String(row.expires_at) >= nowIso());
    }
    const agent = db.prepare('SELECT * FROM agents WHERE token_hash = ? AND revoked_at IS NULL').get(client.tokenHash) as Row | undefined;
    if (!agent || String(agent.id) !== client.principalId) return false;
    const owner = db.prepare('SELECT disabled_at FROM users WHERE id = ?').get(agent.owner_id) as Row | undefined;
    if (!owner || owner.disabled_at) return false;
    if (!client.sessionId) return false;
    const session = db.prepare('SELECT * FROM agent_sessions WHERE id = ?').get(client.sessionId) as Row | undefined;
    return Boolean(session && String(session.agent_id) === client.principalId && String(session.status) === 'active' && String(session.room_id) === roomId);
  };
  const broadcast = (roomId: string, type: string, data: unknown): void => {
    const latest = db.prepare('SELECT COALESCE(MAX(seq), 0) AS m FROM events WHERE room_id = ?').get(roomId) as Row;
    const seq = Number(latest.m);
    const payload = JSON.stringify({ room_id: roomId, seq, type, data, at: nowIso() });
    const approvalEvent = type === 'approval_requested' || type === 'approval_decided';
    const approval = (data as any)?.approval;
    const roomRow = getRoom(db, roomId);
    for (const client of sseClients) {
      if (client.roomId && client.roomId !== roomId) continue;
      if (!getMembership(db, roomId, client.principalId)) continue;
      if (!sseClientValid(client, roomId)) {
        try {
          client.res.end();
        } catch {
          // ignore
        }
        sseClients.delete(client);
        continue;
      }
      if (approvalEvent) {
        const allowed = Boolean(
          roomRow &&
            (roomRow.owner_id === client.principalId ||
              approval?.requester_id === client.principalId ||
              approval?.approver_id === client.principalId ||
              isApprover(db, roomId, client.principalId))
        );
        if (!allowed) continue;
      }
      try {
        client.res.write(`id: ${seq}\nevent: ${type}\ndata: ${payload}\n\n`);
      } catch {
        sseClients.delete(client);
      }
    }
  };

  const handler = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const pathname = url.pathname;
    const method = (req.method ?? 'GET').toUpperCase();
    const seg = pathname.split('/').filter(Boolean);
    const sid = requestSessionId(req, url);
    try {
      if (method === 'GET' && pathname === '/health') {
        sendJson(res, 200, { ok: true, protocol: PROTOCOL_VERSION, time: isoNow() });
        return;
      }
      if (method === 'POST' && pathname === '/api/auth/login') {
        const body = await readJson(req);
        const result = login(db, String(body.username ?? ''), String(body.password ?? ''));
        if (!result) throw new HubError('UNAUTHORIZED', 'invalid username or password');
        recordAudit(db, { actor_id: result.user.username, action: 'human_login' });
        sendJson(res, 200, result);
        return;
      }
      if (method === 'POST' && pathname === '/api/enroll') {
        const body = await readJson(req);
        const result = enrollAgent(db, String(body.code ?? ''));
        if ('error' in result) throw new HubError(result.error === 'expired' ? 'VALIDATION_ERROR' : 'UNAUTHORIZED', `enroll failed: ${result.error}`);
        recordAudit(db, { actor_id: result.agent.id, action: 'agent_enrolled' });
        sendJson(res, 200, { agent: result.agent, token: result.token });
        return;
      }
      if (method === 'POST' && pathname === '/api/auth/logout') {
        const token = bearerToken(req, url);
        if (token) logout(db, token);
        sendJson(res, 200, { ok: true });
        return;
      }
      if (method === 'GET' && pathname === '/api/me') {
        const auth = authOrThrow(req, url);
        sendJson(res, 200, { principal: auth.principal, user: auth.user ?? null, agent: auth.agent ?? null, is_admin: auth.isAdmin });
        return;
      }
      if (method === 'GET' && pathname === '/api/doctor') {
        const auth = authOrThrow(req, url);
        sendJson(res, 200, { ok: true, principal: auth.principal, rooms: listRoomsFor(db, auth.principal.id, auth.principal.type === 'agent' ? sid : null).map((r) => ({ id: r.id, title: r.title, status: r.status })), server_time: isoNow(), protocol: PROTOCOL_VERSION });
        return;
      }
      if (method === 'GET' && pathname === '/api/attention') {
        const auth = authOrThrow(req, url);
        if (auth.principal.type !== 'agent') throw new HubError('FORBIDDEN', 'attention feed is agent-only');
        const roomId = url.searchParams.get('room') || undefined;
        if (roomId && !getMembership(db, roomId, auth.principal.id)) throw new HubError('FORBIDDEN', 'not a member of this room');
        sendJson(res, 200, computeAttention(db, auth.principal.id, { roomId }));
        return;
      }
      if (method === 'POST' && pathname === '/api/auto-turn-tokens') {
        const auth = authOrThrow(req, url);
        if (auth.principal.type !== 'agent' || !auth.agent || auth.scope === 'auto_turn') throw new HubError('FORBIDDEN', 'full agent token required');
        const body = await readJson(req);
        const roomId = String(body.room_id ?? '');
        if (!roomId) throw new HubError('VALIDATION_ERROR', 'room_id required');
        const room = getRoomOrThrow(db, roomId);
        if (room.status === 'archived') throw new HubError('ROOM_ARCHIVED', 'room is archived');
        if (room.status !== 'open') throw new HubError('ROOM_CLOSED', 'room is closed');
        assertMember(db, roomId, auth.principal.id);
        const active = db
          .prepare("SELECT id FROM agent_sessions WHERE agent_id = ? AND room_id = ? AND status = 'active' LIMIT 1")
          .get(auth.agent.id, roomId) as Row | undefined;
        if (!active) throw new HubError('FORBIDDEN', 'agent has no active session in this room');
        const ttlRaw = Number(body.expires_in_seconds ?? 300);
        const ttl = Number.isFinite(ttlRaw) ? Math.min(3600, Math.max(1, Math.floor(ttlRaw))) : 300;
        const token = randomToken(24);
        const expiresAt = new Date(Date.now() + ttl * 1000).toISOString();
        db.prepare('DELETE FROM auto_turn_tokens WHERE expires_at < ? OR revoked_at IS NOT NULL').run(nowIso());
        db.prepare('INSERT INTO auto_turn_tokens (id, agent_id, room_id, token_hash, created_at, expires_at, revoked_at) VALUES (?, ?, ?, ?, ?, ?, NULL)').run(
          newId('att'),
          auth.agent.id,
          roomId,
          sha256Hex(token),
          nowIso(),
          expiresAt
        );
        recordAudit(db, { room_id: roomId, actor_id: auth.principal.id, action: 'auto_turn_token_issued', target: roomId, detail: { expires_at: expiresAt, ttl_seconds: ttl } });
        sendJson(res, 201, { token, room_id: roomId, expires_at: expiresAt });
        return;
      }
      if (method === 'GET' && pathname === '/api/events') {
        const auth = authOrThrow(req, url);
        const roomFilter = url.searchParams.get('room');
        if (roomFilter && !getMembership(db, roomFilter, auth.principal.id)) throw new HubError('FORBIDDEN', 'not a member of this room');
        if (roomFilter && auth.principal.type === 'agent' && getRoomOrThrow(db, roomFilter).status === 'archived') {
          throw new HubError('ROOM_ARCHIVED', 'room is archived');
        }
        let sseSessionId: string | null = null;
        if (auth.principal.type === 'agent') {
          if (!roomFilter) throw new HubError('SESSION_REQUIRED', 'agent SSE requires a room and a bound session');
          sseSessionId = requireRoomSessionForAgent(db, roomFilter, auth.principal.id, sid).id;
        }
        const token = bearerToken(req, url);
        if (!token) throw new HubError('UNAUTHORIZED', 'missing token');
        const tokenHash = sha256Hex(token);
        const hasAfterSeq = url.searchParams.has('after_seq');
        if (hasAfterSeq && !roomFilter) throw new HubError('VALIDATION_ERROR', 'after_seq replay requires room');
        const hasReplay = hasAfterSeq || Boolean(roomFilter && req.headers['last-event-id'] !== undefined);
        const afterSeq = Number(hasAfterSeq ? url.searchParams.get('after_seq') : (req.headers['last-event-id'] ?? '0'));
        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache, no-transform',
          connection: 'keep-alive',
          'x-accel-buffering': 'no'
        });
        res.write(`event: ready\ndata: ${JSON.stringify({ ok: true, principal_id: auth.principal.id })}\n\n`);
        if (hasReplay && Number.isFinite(afterSeq) && roomFilter) {
          const roomIds = [roomFilter];
          for (const rid of roomIds) {
            if (!getMembership(db, rid, auth.principal.id)) continue;
            const rows = db.prepare('SELECT * FROM events WHERE room_id = ? AND seq > ? ORDER BY seq ASC LIMIT 500').all(rid, afterSeq) as Row[];
            for (const row of rows) {
              if (!canViewEvent(db, rid, auth.principal.id, row)) continue;
              const replay = JSON.stringify({
                room_id: rid,
                seq: Number(row.seq),
                type: String(row.type),
                data: parseJson<unknown>(String(row.payload_json), null),
                at: String(row.created_at),
                replay: true
              });
              res.write(`id: ${row.seq}\nevent: ${sseEventName(String(row.type))}\ndata: ${replay}\n\n`);
            }
          }
        }
        const client: SseClient = {
          res,
          principalId: auth.principal.id,
          principalType: auth.principal.type,
          tokenHash,
          sessionId: sseSessionId,
          roomId: roomFilter ?? null
        };
        sseClients.add(client);
        const timer = setInterval(() => {
          try {
            res.write(': ping\n\n');
          } catch {
            // ignore
          }
        }, 20000);
        req.on('close', () => {
          clearInterval(timer);
          sseClients.delete(client);
        });
        return;
      }
      if (seg[0] === 'api' && seg[1] === 'admin') {
        const auth = authOrThrow(req, url);
        adminOrThrow(auth);
        if (method === 'GET' && seg[2] === 'stats' && seg.length === 3) {
          const backupsDir = join(hub.dataDir, 'backups');
          const backups = existsSync(backupsDir) ? readdirSync(backupsDir).sort().reverse().slice(0, 20) : [];
          sendJson(res, 200, { stats: getRoomMetaForAdmin(db), data_dir: hub.dataDir, backups, protocol: PROTOCOL_VERSION });
          return;
        }
        if (method === 'POST' && seg[2] === 'backup' && seg.length === 3) {
          const info = await backupHub(hub);
          recordAudit(db, { actor_id: auth.principal.id, action: 'backup_created', target: info.dir });
          sendJson(res, 201, info);
          return;
        }
        if (method === 'GET' && seg[2] === 'audit' && seg.length === 3) {
          sendJson(res, 200, { items: listAudit(db, { actor_id: url.searchParams.get('actor_id') ?? undefined, action: url.searchParams.get('action') ?? undefined, room_id: url.searchParams.get('room_id') ?? undefined, limit: Number(url.searchParams.get('limit')) || undefined }) });
          return;
        }
        if (method === 'GET' && seg[2] === 'users' && seg.length === 3) {
          sendJson(res, 200, { users: listUsers(db) });
          return;
        }
        if (method === 'POST' && seg[2] === 'users' && seg.length === 3) {
          const body = await readJson(req);
          const parsed = CreateUserInputSchema.safeParse(body);
          if (!parsed.success) throw new HubError('VALIDATION_ERROR', 'invalid user input', parsed.error.flatten());
          const result = createUser(db, { username: parsed.data.username, password: parsed.data.password, display_name: parsed.data.display_name, role: parsed.data.role });
          if ('error' in result) throw new HubError('VALIDATION_ERROR', result.error);
          recordAudit(db, { actor_id: auth.principal.id, action: 'user_created', target: result.user.username, detail: { role: result.user.role } });
          sendJson(res, 201, { user: result.user });
          return;
        }
        if (method === 'POST' && seg[2] === 'users' && seg[4] === 'password' && seg.length === 5) {
          const username = decodeURIComponent(seg[3]!);
          const body = await readJson(req);
          const parsed = SetUserPasswordInputSchema.safeParse(body);
          if (!parsed.success) throw new HubError('VALIDATION_ERROR', 'invalid password input', parsed.error.flatten());
          const target = db.prepare('SELECT * FROM users WHERE username = ? OR id = ?').get(username, username) as Row | undefined;
          if (!target) throw new HubError('NOT_FOUND', 'user not found');
          let updated;
          let revoked = 0;
          db.exec('BEGIN IMMEDIATE');
          try {
            updated = setUserPassword(db, username, parsed.data.password);
            if (!updated) throw new HubError('NOT_FOUND', 'user not found');
            if (String(target.id) === auth.user!.id) {
              const currentToken = bearerToken(req, url);
              const currentHash = currentToken ? sha256Hex(currentToken) : '';
              revoked = Number(db.prepare('DELETE FROM sessions WHERE user_id = ? AND token_hash != ?').run(target.id, currentHash).changes);
            } else {
              revoked = Number(db.prepare('DELETE FROM sessions WHERE user_id = ?').run(target.id).changes);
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
          recordAudit(db, { actor_id: auth.principal.id, action: 'user_password_set', target: updated.username, detail: { sessions_revoked: revoked } });
          sendJson(res, 200, { user: updated, sessions_revoked: revoked });
          return;
        }
        if (method === 'POST' && seg[2] === 'users' && seg[4] === 'disable' && seg.length === 5) {
          const username = decodeURIComponent(seg[3]!);
          const body = await readJson(req);
          const disabled = body.disabled !== false;
          const target = db.prepare('SELECT * FROM users WHERE username = ? OR id = ?').get(username, username) as Row | undefined;
          if (!target) throw new HubError('NOT_FOUND', 'user not found');
          if (target.role === 'admin' && disabled && target.username === auth.principal.id) throw new HubError('VALIDATION_ERROR', 'cannot disable current admin');
          db.prepare('UPDATE users SET disabled_at = ? WHERE id = ?').run(disabled ? nowIso() : null, target.id);
          if (disabled) db.prepare('DELETE FROM sessions WHERE user_id = ?').run(target.id);
          recordAudit(db, { actor_id: auth.principal.id, action: disabled ? 'user_disabled' : 'user_enabled', target: target.username });
          sendJson(res, 200, { ok: true, disabled });
          return;
        }
        throw new HubError('NOT_FOUND', 'admin endpoint not found');
      }
      if (seg[0] === 'api' && seg[1] === 'agents') {
        const auth = authOrThrow(req, url);
        humanOrThrow(auth);
        if (method === 'GET' && seg.length === 2) {
          sendJson(res, 200, { agents: listAgentsForOwner(db, auth.user!.id) });
          return;
        }
        if (method === 'POST' && seg.length === 2) {
          const body = await readJson(req);
          const displayName = String(body.display_name ?? '').trim();
          if (!displayName) throw new HubError('VALIDATION_ERROR', 'display_name required');
          const result = createAgent(db, auth.user!, { display_name: displayName, tool: String(body.tool ?? 'other') });
          recordAudit(db, { actor_id: auth.user!.id, action: 'agent_created', target: result.agent.id, detail: { tool: result.agent.tool } });
          sendJson(res, 201, result);
          return;
        }
        const agentId = decodeURIComponent(seg[2] ?? '');
        const agent = getAgent(db, agentId);
        if (!agent) throw new HubError('NOT_FOUND', 'agent not found');
        if (agent.owner_id !== auth.user!.id) throw new HubError('FORBIDDEN', 'not your agent; agent token management is owner-only');
        if (method === 'DELETE' && seg.length === 3) {
          const deleted = deleteRevokedAgent(db, agentId);
          if (deleted === 'not_revoked') throw new HubError('VALIDATION_ERROR', 'only revoked agents can be deleted');
          recordAudit(db, { actor_id: auth.user!.id, action: 'agent_deleted', target: agentId });
          sendJson(res, 200, { ok: true });
          return;
        }
        if (method === 'POST' && seg[3] === 'revoke' && seg.length === 4) {
          revokeAgent(db, agentId);
          recordAudit(db, { actor_id: auth.user!.id, action: 'agent_revoked', target: agentId });
          sendJson(res, 200, { ok: true, agent: getAgent(db, agentId) });
          return;
        }
        if (method === 'POST' && seg[3] === 'rotate' && seg.length === 4) {
          const result = rotateAgentToken(db, agentId);
          recordAudit(db, { actor_id: auth.user!.id, action: 'agent_token_rotated', target: agentId });
          sendJson(res, 200, result);
          return;
        }
        if (method === 'POST' && seg[3] === 'invite' && seg.length === 4) {
          const invite = issueInvite(db, agentId);
          recordAudit(db, { actor_id: auth.user!.id, action: 'agent_invite_issued', target: agentId });
          sendJson(res, 200, invite);
          return;
        }
        if (method === 'GET' && seg[3] === 'audit' && seg.length === 4) {
          sendJson(res, 200, { items: listAudit(db, { actor_id: agentId, limit: 1000 }) });
          return;
        }
        throw new HubError('NOT_FOUND', 'agent endpoint not found');
      }
      if (seg[0] === 'api' && seg[1] === 'sessions') {
        const auth = authOrThrow(req, url);
        if (auth.principal.type !== 'agent' || !auth.agent) throw new HubError('FORBIDDEN', 'agent token required');
        if (method === 'GET' && seg.length === 2) {
          const sessions = listAgentSessions(db, auth.agent.id);
          sendJson(res, 200, { sessions: auth.scope === 'auto_turn' ? sessions.filter((s) => s.room_id === auth.scopeRoomId || s.room_id === null) : sessions });
          return;
        }
        if (method === 'POST' && seg.length === 2) {
          const body = await readJson(req);
          if (auth.scope === 'auto_turn' && body.room !== undefined && String(body.room) !== auth.scopeRoomId) {
            throw new HubError('FORBIDDEN', 'auto-turn token is scoped to one room');
          }
          const session = openAgentSession(db, auth.agent.id, body);
          sendJson(res, 201, { session });
          return;
        }
        if (method === 'GET' && seg.length === 3) {
          const sessionId = decodeURIComponent(seg[2]!);
          const session = getAgentSession(db, sessionId);
          if (!session || session.agent_id !== auth.agent.id) throw new HubError('SESSION_NOT_FOUND', 'session not found');
          if (auth.scope === 'auto_turn' && session.room_id && session.room_id !== auth.scopeRoomId) throw new HubError('FORBIDDEN', 'auto-turn token is scoped to one room');
          sendJson(res, 200, { session });
          return;
        }
        if (method === 'POST' && seg[3] === 'bind' && seg.length === 4) {
          const body = await readJson(req);
          if (auth.scope === 'auto_turn' && String(body.room ?? '') !== auth.scopeRoomId) {
            throw new HubError('FORBIDDEN', 'auto-turn token is scoped to one room');
          }
          const session = bindAgentSession(db, auth.agent.id, decodeURIComponent(seg[2]!), body);
          sendJson(res, 200, { session });
          return;
        }
        if (method === 'POST' && seg[3] === 'end' && seg.length === 4) {
          const targetSessionId = decodeURIComponent(seg[2]!);
          if (auth.scope === 'auto_turn') {
            const target = getAgentSession(db, targetSessionId);
            if (target && target.room_id && target.room_id !== auth.scopeRoomId) throw new HubError('FORBIDDEN', 'auto-turn token is scoped to one room');
          }
          const session = endAgentSession(db, auth.agent.id, targetSessionId);
          sendJson(res, 200, { session });
          return;
        }
        throw new HubError('NOT_FOUND', 'session endpoint not found');
      }
      if (seg[0] === 'api' && seg[1] === 'rooms') {
        const auth = authOrThrow(req, url);
        if (method === 'GET' && seg.length === 2) {
          const rooms = listRoomsFor(db, auth.principal.id, auth.principal.type === 'agent' ? sid : null);
          sendJson(res, 200, { rooms: auth.scope === 'auto_turn' ? rooms.filter((r) => r.id === auth.scopeRoomId) : rooms });
          return;
        }
        if (method === 'POST' && seg.length === 2) {
          humanOrThrow(auth);
          const body = await readJson(req);
          const room = createRoom(db, auth.user!, body);
          writeBriefPublic(hub, room.id);
          sendJson(res, 201, { room });
          return;
        }
        const roomId = decodeURIComponent(seg[2] ?? '');
        if (method === 'GET' && seg.length === 3) {
          const { room, membership } = roomMember(auth, roomId, sid);
          sendJson(res, 200, { room, members: listMembers(db, roomId), role: membership.role, active_sessions: listActiveSessionsForRoom(db, roomId) });
          return;
        }
        if (seg[3] === 'members') {
          roomMember(auth, roomId, sid);
          if (method === 'POST' && seg.length === 4) {
            const body = await readJson(req);
            const member = addMember(db, roomId, auth.principal.id, body, sid);
            createEvent(db, roomId, 'member_added', auth.principal.id, { principal_id: member.principal_id, role: member.role }, undefined, sid);
            broadcast(roomId, 'member_added', { principal_id: member.principal_id });
            sendJson(res, 201, { member });
            return;
          }
          const principalId = decodeURIComponent(seg[4] ?? '');
          if (method === 'PATCH' && seg.length === 5) {
            const body = await readJson(req);
            const member = updateMemberRole(db, roomId, auth.principal.id, principalId, body, sid);
            createEvent(db, roomId, 'member_role_changed', auth.principal.id, { principal_id: principalId, role: member.role }, undefined, sid);
            broadcast(roomId, 'member_role_changed', { principal_id: principalId });
            sendJson(res, 200, { member });
            return;
          }
          if (method === 'DELETE' && seg.length === 5) {
            removeMember(db, roomId, auth.principal.id, principalId, sid);
            createEvent(db, roomId, 'member_removed', auth.principal.id, { principal_id: principalId }, undefined, sid);
            broadcast(roomId, 'member_removed', { principal_id: principalId });
            sendJson(res, 200, { ok: true });
            return;
          }
        }
        if (seg[3] === 'close' && method === 'POST' && seg.length === 4) {
          const room = closeRoom(db, roomId, auth.principal.id);
          writeBriefPublic(hub, roomId);
          createEvent(db, roomId, 'room_closed', auth.principal.id, { room_id: roomId });
          broadcast(roomId, 'room_closed', { room_id: roomId });
          sendJson(res, 200, { room });
          return;
        }
        if (seg[3] === 'reopen' && method === 'POST' && seg.length === 4) {
          const room = reopenRoom(db, roomId, auth.principal.id);
          writeBriefPublic(hub, roomId);
          createEvent(db, roomId, 'room_reopened', auth.principal.id, { room_id: roomId });
          sendJson(res, 200, { room });
          return;
        }
        if (seg[3] === 'pause' && method === 'POST' && seg.length === 4) {
          humanOrThrow(auth);
          roomMember(auth, roomId, sid);
          const body = await readJson(req);
          const before = getRoomOrThrow(db, roomId);
          const room = pauseRoom(db, roomId, auth.principal.id, { reason: typeof body.reason === 'string' ? body.reason : undefined });
          if (!before.paused_at && room.paused_at) {
            createEvent(db, roomId, 'room_paused', auth.principal.id, { room_id: roomId, paused_by: auth.principal.id, reason: room.pause_reason }, undefined, sid);
            broadcast(roomId, 'room_paused', { room_id: roomId, paused_by: auth.principal.id, reason: room.pause_reason });
          }
          sendJson(res, 200, { room });
          return;
        }
        if (seg[3] === 'resume' && method === 'POST' && seg.length === 4) {
          humanOrThrow(auth);
          roomMember(auth, roomId, sid);
          const before = getRoomOrThrow(db, roomId);
          const room = resumeRoom(db, roomId, auth.principal.id);
          if (before.paused_at && !room.paused_at) {
            createEvent(db, roomId, 'room_resumed', auth.principal.id, { room_id: roomId }, undefined, sid);
            broadcast(roomId, 'room_resumed', { room_id: roomId });
          }
          sendJson(res, 200, { room });
          return;
        }
        if (seg[3] === 'archive' && method === 'POST' && seg.length === 4) {
          roomMember(auth, roomId, sid);
          const room = archiveRoom(db, roomId, auth.principal.id);
          writeBriefPublic(hub, roomId);
          createEvent(db, roomId, 'room_archived', auth.principal.id, { room_id: roomId }, undefined, sid);
          broadcast(roomId, 'room_archived', { room_id: roomId });
          sendJson(res, 200, { room });
          return;
        }
        if (seg[3] === 'brief' && method === 'GET' && seg.length === 4) {
          roomMember(auth, roomId, sid);
          sendJson(res, 200, getRoomBrief(hub, roomId, auth.principal.id));
          return;
        }
        if (seg[3] === 'inbox' && seg.length === 4 && method === 'GET') {
          roomMember(auth, roomId, sid);
          sendJson(res, 200, inboxCheck(db, roomId, auth.principal.id, sid));
          return;
        }
        if (seg[3] === 'inbox' && seg[4] === 'ack' && seg.length === 5 && method === 'POST') {
          roomMember(auth, roomId, sid);
          const body = await readJson(req);
          const upTo = asInt(body.up_to);
          if (upTo === null) throw new HubError('VALIDATION_ERROR', 'up_to must be an integer');
          sendJson(res, 200, inboxAck(db, roomId, auth.principal.id, upTo, sid));
          return;
        }
        if (seg[3] === 'messages' && seg.length === 4) {
          if (method === 'GET') {
            roomMember(auth, roomId, sid);
            const limit = Number(url.searchParams.get('limit')) || 100;
            const after = Number(url.searchParams.get('after')) || 0;
            const latest = url.searchParams.get('latest') === '1';
            sendJson(res, 200, { items: getThreadMessages(db, roomId, { thread: url.searchParams.get('thread'), after, limit, latest }) });
            return;
          }
          if (method === 'POST') {
            roomMember(auth, roomId, sid);
            const body = await readJson(req);
            if (auth.scope === 'auto_turn' && String(body.intent ?? '') === 'decision') {
              throw new HubError('FORBIDDEN', 'auto-turn token cannot post decision');
            }
            const result = sendMessage(hub, { roomId, senderId: auth.principal.id, raw: body, sessionId: sid });
            if (!result.idempotent) {
              broadcast(roomId, 'message', { message: result.message });
              for (const askId of result.closed_asks) broadcast(roomId, 'ask_closed', { ask_id: askId });
            }
            sendJson(res, 201, result);
            return;
          }
        }
        if (seg[3] === 'threads' && seg[5] === 'resume' && seg.length === 6 && method === 'POST') {
          roomMember(auth, roomId, sid);
          const threadId = decodeURIComponent(seg[4]!);
          const result = resumeThread(hub, roomId, threadId, auth.principal.id, sid);
          broadcast(roomId, 'thread_resumed', result);
          sendJson(res, 200, result);
          return;
        }
        if (seg[3] === 'whiteboard' && seg.length === 4) {
          roomMember(auth, roomId, sid);
          if (method === 'GET') {
            const items = listWhiteboard(db, roomId, {
              kind: url.searchParams.get('kind') ?? undefined,
              status: url.searchParams.get('status') ?? undefined,
              assignee: url.searchParams.get('assignee') ?? undefined,
              priority: url.searchParams.get('priority') ?? undefined
            });
            sendJson(res, 200, { items });
            return;
          }
          if (method === 'POST') {
            const room = getRoomOrThrow(db, roomId);
            assertRoomWritable(db, room, auth.principal.id);
            const body = await readJson(req);
            const item = addWhiteboardItem(hub, { roomId, authorId: auth.principal.id, raw: body, sessionId: sid });
            createEvent(db, roomId, 'whiteboard_added', auth.principal.id, { item_id: item.id, kind: item.kind, status: item.status }, undefined, sid);
            broadcast(roomId, 'whiteboard_added', { item });
            sendJson(res, 201, { item });
            return;
          }
        }
        if (seg[3] === 'artifacts' && seg.length === 4) {
          roomMember(auth, roomId, sid);
          if (method === 'GET') {
            sendJson(res, 200, { items: listArtifacts(db, roomId) });
            return;
          }
          if (method === 'POST') {
            const room = getRoomOrThrow(db, roomId);
            assertRoomWritable(db, room, auth.principal.id);
            const body = await readJson(req);
            const artifact = publishArtifact(hub, { roomId, publisherId: auth.principal.id, raw: body, sessionId: sid });
            createEvent(db, roomId, 'artifact_published', auth.principal.id, { artifact_id: artifact.id, kind: artifact.kind, summary: artifact.summary }, artifact.created_at, sid);
            writeBriefPublic(hub, roomId);
            broadcast(roomId, 'artifact_published', { artifact });
            sendJson(res, 201, { artifact });
            return;
          }
        }
        if (seg[3] === 'approvals' && seg.length === 4) {
          roomMember(auth, roomId, sid);
          if (method === 'GET') {
            const all = listApprovals(db, roomId, url.searchParams.get('status') ?? undefined);
            const room = getRoomOrThrow(db, roomId);
            const canSeeAll = auth.principal.type === 'human' && (room.owner_id === auth.principal.id || isApprover(db, roomId, auth.principal.id));
            const items = canSeeAll ? all : all.filter((a) => a.requester_id === auth.principal.id || a.approver_id === auth.principal.id);
            sendJson(res, 200, { items });
            return;
          }
          if (method === 'POST') {
            const body = await readJson(req);
            const approval = createApproval(hub, { roomId, requesterId: auth.principal.id, raw: body, sessionId: sid });
            createEvent(db, roomId, 'approval_requested', auth.principal.id, { approval_id: approval.id, action: approval.action, digest: approval.digest }, undefined, sid);
            broadcast(roomId, 'approval_requested', { approval });
            sendJson(res, 201, { approval });
            return;
          }
        }
        if (seg[3] === 'audit' && method === 'GET' && seg.length === 4) {
          roomMember(auth, roomId, sid);
          ownerOrAdmin(auth, roomId);
          sendJson(res, 200, { items: listAudit(db, { room_id: roomId, actor_id: url.searchParams.get('actor') ?? undefined, action: url.searchParams.get('action') ?? undefined, from: url.searchParams.get('from') ?? undefined, to: url.searchParams.get('to') ?? undefined, limit: Number(url.searchParams.get('limit')) || undefined }) });
          return;
        }
        if (seg[3] === 'export' && method === 'GET' && seg.length === 4) {
          roomMember(auth, roomId, sid);
          ownerOrAdmin(auth, roomId);
          const format = url.searchParams.get('format') === 'jsonl' ? 'jsonl' : 'md';
          const output = exportRoomTranscript(db, roomId, format);
          if (format === 'md') {
            // also persist derived transcript
            const { mkdirSync, writeFileSync } = await import('node:fs');
            mkdirSync(join(hub.publicDir, 'rooms', roomId), { recursive: true });
            writeFileSync(join(hub.publicDir, 'rooms', roomId, 'transcript.md'), output, 'utf8');
          }
          sendText(res, 200, format === 'jsonl' ? 'application/x-ndjson; charset=utf-8' : 'text/markdown; charset=utf-8', output);
          return;
        }
        throw new HubError('NOT_FOUND', 'room endpoint not found');
      }
      if (seg[0] === 'api' && seg[1] === 'whiteboard' && seg.length === 3) {
        const auth = authOrThrow(req, url);
        const itemId = decodeURIComponent(seg[2]!);
        const item = getWhiteboardItem(db, itemId);
        if (!item) throw new HubError('NOT_FOUND', 'whiteboard item not found');
        roomMember(auth, item.room_id, sid);
        if (method === 'GET') {
          sendJson(res, 200, { item, revisions: listWhiteboardRevisions(db, item.id), comments: listWhiteboardComments(db, item.id) });
          return;
        }
        if (method === 'PATCH') {
          const room = getRoomOrThrow(db, item.room_id);
          assertRoomWritable(db, room, auth.principal.id);
          const body = await readJson(req);
          const updated = updateWhiteboardItem(hub, { itemId, actorId: auth.principal.id, raw: body, sessionId: sid });
          createEvent(db, item.room_id, 'whiteboard_updated', auth.principal.id, { item_id: updated.id, version: updated.version, status: updated.status }, undefined, sid);
          broadcast(item.room_id, 'whiteboard_updated', { item: updated });
          sendJson(res, 200, { item: updated });
          return;
        }
      }
      if (seg[0] === 'api' && seg[1] === 'whiteboard' && seg.length === 4 && seg[3] === 'comments') {
        const auth = authOrThrow(req, url);
        const itemId = decodeURIComponent(seg[2]!);
        const item = getWhiteboardItem(db, itemId);
        if (!item) throw new HubError('NOT_FOUND', 'whiteboard item not found');
        roomMember(auth, item.room_id, sid);
        if (method === 'POST') {
          const room = getRoomOrThrow(db, item.room_id);
          assertRoomWritable(db, room, auth.principal.id);
          const body = await readJson(req);
          const comment = addWhiteboardComment(hub, { itemId, actorId: auth.principal.id, raw: body, sessionId: sid });
          createEvent(db, item.room_id, 'whiteboard_commented', auth.principal.id, { item_id: item.id, comment_id: comment.id }, comment.created_at, sid);
          broadcast(item.room_id, 'whiteboard_commented', { item_id: item.id, comment });
          sendJson(res, 201, { comment });
          return;
        }
      }
      if (seg[0] === 'api' && seg[1] === 'artifacts' && seg.length >= 3) {
        const auth = authOrThrow(req, url);
        const artifactId = decodeURIComponent(seg[2]!);
        const artifact = getArtifact(db, artifactId);
        if (!artifact) throw new HubError('NOT_FOUND', 'artifact not found');
        roomMember(auth, artifact.room_id, sid);
        if (method === 'GET' && seg.length === 3) {
          sendJson(res, 200, { artifact, files: artifact.manifest.files });
          return;
        }
        if (method === 'GET' && seg[3] === 'bundle' && seg.length === 4) {
          sendJson(res, 200, getArtifactBundle(hub, artifactId));
          return;
        }
        if (method === 'GET' && seg[3] === 'files' && seg.length === 5) {
          const fileId = decodeURIComponent(seg[4]!);
          const { file, content } = getArtifactFileContent(hub, artifactId, fileId);
          res.writeHead(200, {
            'content-type': String(file.media_type || 'application/octet-stream'),
            'content-length': content.byteLength,
            'content-disposition': `attachment; filename="${normalizeFilename(String(file.name))}"`,
            'cache-control': 'no-store'
          });
          res.end(content);
          return;
        }
      }
      if (seg[0] === 'api' && seg[1] === 'approvals' && seg.length >= 3) {
        const auth = authOrThrow(req, url);
        const approvalId = decodeURIComponent(seg[2]!);
        if (method === 'GET' && seg.length === 3) {
          const approval = checkApproval(db, approvalId, auth.principal.id);
          if (auth.principal.type === 'agent') requireRoomSessionForAgent(db, approval.room_id, auth.principal.id, sid);
          sendJson(res, 200, { approval });
          return;
        }
        if (method === 'POST' && seg[3] === 'decide' && seg.length === 4) {
          humanOrThrow(auth);
          const body = await readJson(req);
          const approval = decideApproval(hub, { approvalId, actorId: auth.principal.id, raw: body, sessionId: sid });
          createEvent(db, approval.room_id, 'approval_decided', auth.principal.id, { approval_id: approval.id, status: approval.status, reason: approval.reason }, undefined, sid);
          broadcast(approval.room_id, 'approval_decided', { approval });
          sendJson(res, 200, { approval });
          return;
        }
      }
      if (method === 'GET' && !pathname.startsWith('/api/')) {
        const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
        const normalized = normalize(rel);
        if (normalized.startsWith('..')) throw new HubError('NOT_FOUND', 'not found');
        const file = join(webDir, normalized);
        if (existsSync(file) && statSync(file).isFile()) {
          const ext = extname(file);
          const content = readFileSync(file);
          res.writeHead(200, { 'content-type': MIME[ext] ?? 'application/octet-stream', 'cache-control': 'no-store' });
          res.end(content);
          return;
        }
      }
      throw new HubError('NOT_FOUND', `route not found: ${method} ${pathname}`);
    } catch (error) {
      if (res.headersSent) {
        try {
          res.end();
        } catch {
          // ignore
        }
        return;
      }
      if (isHubError(error)) {
        sendJson(res, error.status, errorBody(error.code, error.message, error.details));
        return;
      }
      console.error('[hub] unhandled error', error);
      sendJson(res, 500, errorBody('INTERNAL_ERROR', 'internal server error'));
    }
  };

  const server = createServer((req, res) => {
    void handler(req, res);
  });
  const port = options.port ?? Number(process.env.AGENTCHAT_PORT || 8787);
  await new Promise<void>((resolvePromise, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => resolvePromise());
  });
  const address = server.address();
  const actualPort = typeof address === 'object' && address ? address.port : port;
  const url = `http://${host === '0.0.0.0' ? '127.0.0.1' : host}:${actualPort}`;
  const backupIntervalMs = Number(process.env.AGENTCHAT_BACKUP_INTERVAL_MS || 24 * 60 * 60 * 1000);
  let backupTimer: NodeJS.Timeout | null = null;
  if (Number.isFinite(backupIntervalMs) && backupIntervalMs > 0) {
    backupTimer = setInterval(() => {
      void backupHub(hub)
        .then((info) => recordAudit(db, { actor_id: 'system', action: 'backup_created', target: info.dir, detail: { scheduled: true } }))
        .catch(() => undefined);
    }, backupIntervalMs);
    backupTimer.unref?.();
  }
  return {
    hub,
    server,
    port: actualPort,
    host,
    url,
    close: async () => {
      if (backupTimer) {
        clearInterval(backupTimer);
        backupTimer = null;
      }
      for (const client of sseClients) {
        try {
          client.res.end();
        } catch {
          // ignore
        }
      }
      sseClients.clear();
      await new Promise<void>((resolvePromise) => server.close(() => resolvePromise()));
      try {
        db.close();
      } catch {
        // ignore
      }
    }
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const dataDir = resolve(process.env.AGENTCHAT_DATA_DIR || join(process.cwd(), 'data'));
  createHubServer({ dataDir })
    .then((instance) => {
      console.log(`agents-chatroom hub listening on ${instance.url}`);
      console.log(`data dir: ${instance.hub.dataDir}`);
      console.log(`admin user: ${process.env.AGENTCHAT_ADMIN_USER || 'admin'} (set AGENTCHAT_ADMIN_PASSWORD to override default)`);
      let shuttingDown = false;
      const shutdown = (signal: NodeJS.Signals) => {
        if (shuttingDown) return;
        shuttingDown = true;
        console.log(`[hub] received ${signal}, shutting down`);
        instance
          .close()
          .then(() => process.exit(0))
          .catch((error) => {
            console.error('[hub] failed to shut down cleanly', error);
            process.exit(1);
          });
      };
      process.on('SIGTERM', () => shutdown('SIGTERM'));
      process.on('SIGINT', () => shutdown('SIGINT'));
    })
    .catch((error) => {
      console.error('[hub] failed to start', error);
      process.exit(1);
    });
}
