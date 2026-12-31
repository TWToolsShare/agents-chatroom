import { existsSync, mkdirSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..');
const outDir = resolve(root, 'apps/hub/dist/web/setup');
const protocolEntry = resolve(root, 'packages/protocol/src/index.ts');

const targets = [
  { entry: resolve(root, 'packages/gateway/src/cli.ts'), outfile: join(outDir, 'agentchat.mjs') },
  { entry: resolve(root, 'packages/gateway/src/mcp.ts'), outfile: join(outDir, 'agentchat-mcp.mjs') }
];

mkdirSync(outDir, { recursive: true });

for (const target of targets) {
  await build({
    entryPoints: [target.entry],
    outfile: target.outfile,
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node24',
    minify: true,
    legalComments: 'none',
    alias: { '@agents-chatroom/protocol': protocolEntry },
    logLevel: 'warning'
  });
  if (!existsSync(target.outfile) || !statSync(target.outfile).size) {
    throw new Error(`bundle is missing or empty: ${target.outfile}`);
  }
  const size = statSync(target.outfile).size;
  console.log(`bundled ${target.outfile.slice(root.length + 1)} (${(size / 1024).toFixed(0)} KB)`);
}
