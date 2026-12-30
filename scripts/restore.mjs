#!/usr/bin/env node
import { resolve } from 'node:path';
import { restoreBackup } from '../apps/hub/dist/backup.js';

function arg(name, fallback) {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 && process.argv[index + 1] ? process.argv[index + 1] : fallback;
}

const backupDir = arg('backup', undefined);
const dataDir = resolve(arg('data-dir', process.env.AGENTCHAT_DATA_DIR || 'data'));
if (!backupDir) {
  process.stderr.write('用法：npm run restore -- --backup <备份目录> [--data-dir data]\n');
  process.exit(2);
}
try {
  const result = restoreBackup(resolve(backupDir), dataDir);
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
} catch (error) {
  process.stderr.write(`restore failed: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
}
