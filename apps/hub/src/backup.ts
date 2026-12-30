import { cpSync, existsSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { backup } from 'node:sqlite';
import { openHubDb, type HubDb } from './db.js';
import { nowIso } from './util.js';

export interface BackupInfo {
  dir: string;
  created_at: string;
  sqlite_bytes: number;
}

function timestampDir(): string {
  return new Date().toISOString().replace(/[:.]/g, '-');
}

export async function backupHub(hub: HubDb, outRoot?: string): Promise<BackupInfo> {
  const dest = resolve(outRoot ?? join(hub.dataDir, 'backups', timestampDir()));
  mkdirSync(dest, { recursive: true });
  // Online backup through node:sqlite's backup API (consistent snapshot while Hub is serving requests).
  const sqliteDest = join(dest, 'hub.sqlite');
  await backup(hub.db, sqliteDest);
  for (const dir of ['blobs', 'public']) {
    const src = join(hub.dataDir, dir);
    if (existsSync(src)) cpSync(src, join(dest, dir), { recursive: true });
  }
  const info: BackupInfo = { dir: dest, created_at: nowIso(), sqlite_bytes: statSync(sqliteDest).size };
  writeFileSync(join(dest, 'backup.json'), JSON.stringify(info, null, 2));
  return info;
}

export function restoreBackup(backupDir: string, dataDir: string): { restored: true; data_dir: string; backup_dir: string } {
  const src = resolve(backupDir);
  const dest = resolve(dataDir);
  const backupSqlite = join(src, 'hub.sqlite');
  if (!existsSync(backupSqlite)) throw new Error(`backup hub.sqlite not found in ${src}`);
  mkdirSync(dest, { recursive: true });
  for (const entry of readdirSync(dest)) {
    if (entry === 'hub.sqlite' || entry === 'hub.sqlite-wal' || entry === 'hub.sqlite-shm' || entry === 'blobs' || entry === 'public') {
      rmSync(join(dest, entry), { recursive: true, force: true });
    }
  }
  cpSync(backupSqlite, join(dest, 'hub.sqlite'));
  for (const dir of ['blobs', 'public']) {
    const from = join(src, dir);
    if (existsSync(from)) cpSync(from, join(dest, dir), { recursive: true });
  }
  // sanity check restored database can be opened and queried
  const check = openHubDb(dest);
  const count = Number((check.db.prepare('SELECT COUNT(*) AS c FROM users').get() as { c: number }).c);
  check.db.close();
  if (!Number.isFinite(count)) throw new Error('restored database sanity check failed');
  return { restored: true, data_dir: dest, backup_dir: src };
}
