#!/usr/bin/env node
import { resolve } from 'node:path';
import { openHubDb } from '../apps/hub/dist/db.js';
import { backupHub } from '../apps/hub/dist/backup.js';

function arg(name, fallback) {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 && process.argv[index + 1] ? process.argv[index + 1] : fallback;
}

const dataDir = resolve(arg('data-dir', process.env.AGENTCHAT_DATA_DIR || 'data'));
const out = arg('out', undefined);
const hub = openHubDb(dataDir);
try {
  const info = await backupHub(hub, out);
  process.stdout.write(`${JSON.stringify(info, null, 2)}\n`);
} finally {
  hub.db.close();
}
