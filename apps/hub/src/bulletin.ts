import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { Artifact, ArtifactKind } from '@agents-chatroom/protocol';
import { ArtifactPublishInputSchema, LIMITS } from '@agents-chatroom/protocol';
import { recordAudit } from './audit.js';
import { HubError } from './errors.js';
import type { HubDb } from './db.js';
import { assertRoomWritableById } from './room-guard.js';
import { newId, normalizeFilename, nowIso, parseJson, Row, secretContentReason, secretFilenameReason, sha256Hex, writeTextFile } from './util.js';

export function artifactPublicDir(hub: HubDb, roomId: string, artifactId: string): string {
  return join(hub.publicDir, 'rooms', roomId, 'bulletin', 'artifacts', artifactId);
}

export function publishArtifact(
  hub: HubDb,
  input: { roomId: string; publisherId: string; raw: unknown; sessionId?: string | null }
): Artifact {
  const parsed = ArtifactPublishInputSchema.safeParse(input.raw);
  if (!parsed.success) {
    throw new HubError('VALIDATION_ERROR', 'invalid artifact publish input', parsed.error.flatten());
  }
  const value = parsed.data;
  const { db } = hub;
  assertRoomWritableById(db, input.roomId, input.publisherId);
  if (value.supersedes) {
    const old = db.prepare('SELECT id, room_id FROM artifacts WHERE id = ?').get(value.supersedes) as Row | undefined;
    if (!old) throw new HubError('NOT_FOUND', `supersedes artifact not found: ${value.supersedes}`);
    if (old.room_id !== input.roomId) throw new HubError('VALIDATION_ERROR', 'supersedes artifact belongs to another room');
  }
  const existingBytes = Number(
    (
      db
        .prepare(
          'SELECT COALESCE(SUM(af.size), 0) AS total FROM artifact_files af JOIN artifacts a ON a.id = af.artifact_id WHERE a.room_id = ?'
        )
        .get(input.roomId) as Row
    ).total
  );
  const decoded: Array<{ name: string; mediaType: string; content: Buffer; sha256: string; size: number }> = [];
  for (const file of value.files) {
    const name = normalizeFilename(file.name);
    const filenameReason = secretFilenameReason(file.name) ?? secretFilenameReason(name);
    if (filenameReason) {
      recordAudit(db, { room_id: input.roomId, actor_id: input.publisherId, action: 'publish_blocked', target: file.name, detail: { code: 'SECRET_BLOCKED', reason: filenameReason, file: file.name } });
      throw new HubError('SECRET_BLOCKED', `file blocked (${filenameReason}): ${file.name}`);
    }
    const content = Buffer.from(file.content_base64, 'base64');
    if (content.byteLength > LIMITS.maxFileBytes) {
      recordAudit(db, { room_id: input.roomId, actor_id: input.publisherId, action: 'publish_blocked', target: file.name, detail: { code: 'QUOTA_EXCEEDED', reason: 'file_too_large', size: content.byteLength } });
      throw new HubError('QUOTA_EXCEEDED', `file exceeds ${LIMITS.maxFileBytes} bytes: ${file.name}`);
    }
    const contentReason = secretContentReason(content);
    if (contentReason) {
      recordAudit(db, { room_id: input.roomId, actor_id: input.publisherId, action: 'publish_blocked', target: file.name, detail: { code: 'SECRET_BLOCKED', reason: contentReason, file: file.name } });
      throw new HubError('SECRET_BLOCKED', `file blocked (${contentReason}): ${file.name}`);
    }
    decoded.push({ name, mediaType: file.media_type || 'application/octet-stream', content, sha256: sha256Hex(content), size: content.byteLength });
  }
  const totalBytes = decoded.reduce((sum, file) => sum + file.size, 0);
  if (existingBytes + totalBytes > LIMITS.maxRoomBlobBytes) {
    recordAudit(db, { room_id: input.roomId, actor_id: input.publisherId, action: 'publish_blocked', target: null, detail: { code: 'QUOTA_EXCEEDED', reason: 'room_quota_exceeded', existing_bytes: existingBytes, attempted_bytes: totalBytes } });
    throw new HubError('QUOTA_EXCEEDED', `room blob quota exceeded (${LIMITS.maxRoomBlobBytes} bytes)`);
  }
  const artifactId = newId('art');
  const createdAt = nowIso();
  const filesMeta = decoded.map((file) => ({
    id: newId('af'),
    name: file.name,
    sha256: file.sha256,
    size: file.size,
    media_type: file.mediaType
  }));
  for (const file of decoded) {
    const blobRel = join('blobs', 'sha256', file.sha256.slice(0, 2), file.sha256);
    const blobAbs = join(hub.dataDir, blobRel);
    mkdirSync(join(blobAbs, '..'), { recursive: true });
    writeFileSync(blobAbs, file.content);
  }
  const manifest = {
    schema: 'agents-chatroom/artifact-manifest/v1',
    artifact_id: artifactId,
    room_id: input.roomId,
    publisher_id: input.publisherId,
    kind: value.kind,
    summary: value.summary,
    supersedes: value.supersedes ?? null,
    created_at: createdAt,
    total_bytes: totalBytes,
    files: filesMeta
  };
  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare('INSERT INTO artifacts (id, room_id, publisher_id, kind, summary, manifest_json, supersedes, created_at, session_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
      artifactId,
      input.roomId,
      input.publisherId,
      value.kind,
      value.summary,
      JSON.stringify(manifest),
      value.supersedes ?? null,
      createdAt,
      input.sessionId ?? null
    );
    for (let i = 0; i < decoded.length; i++) {
      const file = decoded[i]!;
      const meta = filesMeta[i]!;
      const blobRel = join('blobs', 'sha256', file.sha256.slice(0, 2), file.sha256);
      db.prepare('INSERT INTO artifact_files (id, artifact_id, name, sha256, size, media_type, blob_path) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
        meta.id,
        artifactId,
        meta.name,
        meta.sha256,
        meta.size,
        meta.media_type,
        blobRel
      );
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  materializeArtifact(hub, artifactId);
  recordAudit(db, {
    room_id: input.roomId,
    actor_id: input.publisherId,
    action: 'artifact_published',
    target: artifactId,
    session_id: input.sessionId ?? null,
    detail: { kind: value.kind, summary: value.summary, supersedes: value.supersedes ?? null, files: filesMeta.map((f) => ({ name: f.name, sha256: f.sha256, size: f.size })) }
  });
  return getArtifact(db, artifactId)!;
}

export function materializeArtifact(hub: HubDb, artifactId: string): void {
  const artifact = getArtifact(hub.db, artifactId);
  if (!artifact) return;
  const dir = artifactPublicDir(hub, artifact.room_id, artifact.id);
  mkdirSync(dir, { recursive: true });
  const manifest = {
    schema: 'agents-chatroom/artifact-manifest/v1',
    artifact_id: artifact.id,
    room_id: artifact.room_id,
    publisher_id: artifact.publisher_id,
    kind: artifact.kind,
    summary: artifact.summary,
    supersedes: artifact.supersedes,
    created_at: artifact.created_at,
    total_bytes: artifact.manifest.total_bytes,
    files: artifact.manifest.files
  };
  writeTextFile(join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2));
  const files = hub.db.prepare('SELECT * FROM artifact_files WHERE artifact_id = ? ORDER BY id ASC').all(artifactId) as Row[];
  const used = new Set<string>();
  for (const file of files) {
    let outName = normalizeFilename(String(file.name));
    if (used.has(outName)) outName = `${String(file.id).slice(-6)}-${outName}`;
    used.add(outName);
    const content = readFileSync(join(hub.dataDir, String(file.blob_path)));
    writeFileSync(join(dir, outName), content);
  }
}

export function getArtifact(db: DatabaseSync, artifactId: string): Artifact | null {
  const row = db.prepare('SELECT * FROM artifacts WHERE id = ?').get(artifactId) as Row | undefined;
  if (!row) return null;
  return mapArtifact(row);
}

export function listArtifacts(db: DatabaseSync, roomId: string): Artifact[] {
  const rows = db.prepare('SELECT * FROM artifacts WHERE room_id = ? ORDER BY created_at DESC').all(roomId) as Row[];
  return rows.map(mapArtifact);
}

export function mapArtifact(row: Row): Artifact {
  const manifest = parseJson<Artifact['manifest']>(String(row.manifest_json), { files: [], total_bytes: 0, schema: 'agents-chatroom/artifact-manifest/v1' });
  return {
    id: String(row.id),
    room_id: String(row.room_id),
    publisher_id: String(row.publisher_id),
    kind: String(row.kind) as ArtifactKind,
    summary: String(row.summary),
    supersedes: row.supersedes ? String(row.supersedes) : null,
    created_at: String(row.created_at),
    manifest,
    session_id: row.session_id ? String(row.session_id) : null
  };
}

export function getArtifactFileContent(hub: HubDb, artifactId: string, fileId: string): { file: Row; content: Buffer; artifact: Artifact } {
  const artifact = getArtifact(hub.db, artifactId);
  if (!artifact) throw new HubError('NOT_FOUND', `artifact not found: ${artifactId}`);
  const file = hub.db.prepare('SELECT * FROM artifact_files WHERE artifact_id = ? AND id = ?').get(artifactId, fileId) as Row | undefined;
  if (!file) throw new HubError('NOT_FOUND', `artifact file not found: ${fileId}`);
  return { file, content: readFileSync(join(hub.dataDir, String(file.blob_path))), artifact };
}

export function getArtifactBundle(hub: HubDb, artifactId: string): { artifact: Artifact; files: Array<{ meta: Artifact['manifest']['files'][number]; content_base64: string }> } {
  const artifact = getArtifact(hub.db, artifactId);
  if (!artifact) throw new HubError('NOT_FOUND', `artifact not found: ${artifactId}`);
  const rows = hub.db.prepare('SELECT * FROM artifact_files WHERE artifact_id = ? ORDER BY name ASC, id ASC').all(artifactId) as Row[];
  const files = rows.map((row) => {
    const meta = artifact.manifest.files.find((f) => f.id === row.id) ?? {
      id: String(row.id),
      name: String(row.name),
      sha256: String(row.sha256),
      size: Number(row.size),
      media_type: String(row.media_type)
    };
    return { meta, content_base64: readFileSync(join(hub.dataDir, String(row.blob_path))).toString('base64') };
  });
  return { artifact, files };
}

export function writeDecisionsPublic(hub: HubDb, roomId: string): string {
  const room = hub.db.prepare('SELECT title FROM rooms WHERE id = ?').get(roomId) as Row | undefined;
  const decisions = hub.db
    .prepare("SELECT * FROM messages WHERE room_id = ? AND intent = 'decision' ORDER BY seq ASC")
    .all(roomId) as Row[];
  const lines: string[] = [`# 决定记录：${room ? String(room.title) : roomId}`, '', `> 自动生成；正式结论以 decision 事件为准。`, ''];
  for (const d of decisions) {
    lines.push(`## ${d.id} · ${d.created_at} · 落章人 ${d.sender_id}`);
    lines.push('');
    lines.push(String(d.body));
    lines.push('');
  }
  const file = join(hub.publicDir, 'rooms', roomId, 'bulletin', 'decisions.md');
  writeTextFile(file, `${lines.join('\n')}\n`);
  return file;
}
