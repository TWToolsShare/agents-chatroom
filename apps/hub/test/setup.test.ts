import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { createHubServer, type HubInstance } from '../dist/server.js';

const ADMIN_PASSWORD = 'dev-admin-password';
const execFileAsync = promisify(execFile);
const bundleCli = fileURLToPath(new URL('../dist/web/setup/agentchat.mjs', import.meta.url));
const bundleMcp = fileURLToPath(new URL('../dist/web/setup/agentchat-mcp.mjs', import.meta.url));

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length) {
    const fn = cleanups.pop()!;
    try {
      await fn();
    } catch {
      // ignore cleanup errors
    }
  }
});

async function startHub(): Promise<{ hub: HubInstance; dataDir: string }> {
  const dataDir = mkdtempSync(join(tmpdir(), 'agents-chatroom-setup-'));
  const hub = await createHubServer({ dataDir, port: 0, host: '127.0.0.1', adminPassword: ADMIN_PASSWORD });
  cleanups.push(async () => {
    await hub.close();
    rmSync(dataDir, { recursive: true, force: true });
  });
  return { hub, dataDir };
}

async function enrollAgent(hub: HubInstance, tool: string): Promise<{ code: string; agentId: string }> {
  const loginRes = await fetch(`${hub.url}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password: ADMIN_PASSWORD })
  });
  const login = (await loginRes.json()) as any;
  const agentRes = await fetch(`${hub.url}/api/agents`, {
    method: 'POST',
    headers: { authorization: `Bearer ${login.token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ display_name: 'Bundle Tester', tool })
  });
  const agent = (await agentRes.json()) as any;
  return { code: String(agent.enroll_code), agentId: agent.agent.id };
}

describe('hub /setup bundle distribution', () => {
  it('serves install.sh and the bundled gateway entrypoints from /setup', async () => {
    const { hub } = await startHub();
    const installRes = await fetch(`${hub.url}/setup/install.sh`);
    expect(installRes.status).toBe(200);
    const installText = await installRes.text();
    expect(installText.startsWith('#!/usr/bin/env bash')).toBe(true);
    expect(installText).toContain('agentchat-mcp.mjs');
    expect(installText).toContain('/setup/');

    const cliRes = await fetch(`${hub.url}/setup/agentchat.mjs`);
    expect(cliRes.status).toBe(200);
    expect(cliRes.headers.get('content-type') ?? '').toContain('javascript');
    expect((await cliRes.text()).length).toBeGreaterThan(1000);

    const mcpRes = await fetch(`${hub.url}/setup/agentchat-mcp.mjs`);
    expect(mcpRes.status).toBe(200);
    expect((await mcpRes.text()).length).toBeGreaterThan(1000);
  });

  it('bundled CLI init prints the bundled mcp path, doctor passes, and bundled MCP exposes 18 tools', async () => {
    const { hub } = await startHub();
    const { code, agentId } = await enrollAgent(hub, 'codex');
    const dir = mkdtempSync(join(tmpdir(), 'agents-chatroom-setup-cfg-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const cfgPath = join(dir, 'codex.json');

    const init = await execFileAsync(process.execPath, [bundleCli, 'init', '--hub', hub.url, '--code', code, '--tool', 'codex', '--config', cfgPath]);
    expect(init.stdout).toContain('agentchat-mcp.mjs');
    expect(init.stdout).not.toContain('"mcp.js"');

    const doctor = await execFileAsync(process.execPath, [bundleCli, 'doctor', '--config', cfgPath]);
    const doctorJson = JSON.parse(doctor.stdout);
    expect(doctorJson.ok).toBe(true);
    expect(doctorJson.agent_id).toBe(agentId);

    const transport = new StdioClientTransport({ command: process.execPath, args: [bundleMcp, '--config', cfgPath], stderr: 'pipe' });
    const client = new Client({ name: 'setup-test-client', version: '0.1.0' });
    await client.connect(transport);
    cleanups.push(async () => {
      try {
        await client.close();
      } catch {
        // ignore
      }
    });
    const list = await client.listTools();
    expect(list.tools.length).toBe(18);
    const who = await client.callTool({ name: 'whoami', arguments: {} });
    const whoJson = JSON.parse((who as any).content[0].text);
    expect(whoJson.principal.id).toBe(agentId);
  });
});
