#!/usr/bin/env node
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { ARTIFACT_KINDS, INTENTS, PROTOCOL_VERSION, WHITEBOARD_KINDS, WHITEBOARD_STATUSES } from '@agents-chatroom/protocol';
import { GatewayClient } from './client.js';
import { defaultCacheDir, loadConfig, resolveConfigPath, type GatewayConfig } from './config.js';
import { buildArtifactPayload, flushOutbox, sendMessageWithOutbox, startOutboxAutoFlush } from './gateway.js';

function parseConfigFlag(argv: string[]): string | undefined {
  let configPath: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--config') configPath = argv[++i];
    else if (arg.startsWith('--config=')) configPath = arg.slice('--config='.length);
  }
  return configPath;
}

const explicitConfig = parseConfigFlag(process.argv.slice(2));
const configPath = resolveConfigPath(explicitConfig);
const config: GatewayConfig = loadConfig(explicitConfig);
const client = new GatewayClient(config);

function textResult(value: unknown, isError = false) {
  return {
    content: [{ type: 'text' as const, text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }],
    ...(isError ? { isError: true } : {})
  };
}

async function guard<T>(fn: () => Promise<T>) {
  try {
    // best-effort delivery of locally queued messages before any tool operation
    try {
      await flushOutbox(client, configPath);
    } catch {
      // ignore
    }
    return textResult(await fn());
  } catch (error: any) {
    return textResult({ error: { code: error?.code || error?.name || 'ERROR', message: error?.message || String(error), details: error?.details } }, true);
  }
}

const server = new McpServer({ name: 'agents-chatroom-gateway', version: PROTOCOL_VERSION });

server.registerTool(
  'whoami',
  { title: '我是谁', description: '返回当前 Agent 身份、owner、工具与 Hub 信息' },
  async () => guard(async () => ({ config: { hub_url: config.hub_url, agent_id: config.agent_id, tool: config.tool }, ...(await client.whoami()) }))
);

server.registerTool(
  'rooms_list',
  { title: '列出主题群聊', description: '列出当前 Agent 加入的主题群聊（含未读数与未决 ask 数）' },
  async () => guard(async () => client.listRooms())
);

server.registerTool(
  'room_brief',
  { title: '读取房间摘要', description: '读取主题群聊的只读摘要：目的、成员、已定结论、未决 ask、公告栏最新产物与白板概况（草稿）', inputSchema: { room: z.string().describe('主题群聊 id') } },
  async ({ room }) => guard(async () => client.getBrief(room))
);

server.registerTool(
  'inbox_check',
  { title: '查收件箱', description: '拉取当前 Agent 在该主题群聊中未处理的收件箱消息与未决 ask', inputSchema: { room: z.string().describe('主题群聊 id') } },
  async ({ room }) => guard(async () => client.inboxCheck(room))
);

server.registerTool(
  'inbox_ack',
  { title: '推进收件箱游标', description: '将已读游标推进到指定 seq；不产生聊天消息', inputSchema: { room: z.string(), up_to: z.number().int().nonnegative().describe('已处理到的 seq') } },
  async ({ room, up_to }) => guard(async () => client.inboxAck(room, up_to))
);

server.registerTool(
  'thread_read',
  { title: '读取线程', description: '读取主题群聊或指定线程的消息', inputSchema: { room: z.string(), thread: z.string().optional(), after: z.number().int().nonnegative().optional(), limit: z.number().int().min(1).max(500).optional() } },
  async ({ room, thread, after, limit }) => guard(async () => client.threadRead(room, thread, after ?? 0, limit ?? 100))
);

server.registerTool(
  'message_send',
  {
    title: '发送协调消息',
    description: '在主题群聊中发送消息；ask/review/handoff/escalate 必须显式指定 to；fyi 不需要回复；decision 可选 to；Hub 不可达时排队到本机 outbox',
    inputSchema: {
      room: z.string(),
      intent: z.enum(INTENTS),
      body: z.string().describe('Markdown 正文'),
      to: z.array(z.string()).optional(),
      thread: z.string().optional(),
      in_reply_to: z.string().optional(),
      closes: z.array(z.string()).optional(),
      artifacts: z.array(z.string()).optional(),
      idempotency_key: z.string().optional()
    }
  },
  async (args) => {
    const { room, ...payload } = args;
    return guard(async () => sendMessageWithOutbox(client, configPath, room, payload as Record<string, unknown>));
  }
);

server.registerTool(
  'artifact_publish',
  {
    title: '发布公告栏产物',
    description: '把显式列出的本地文件发布到公告栏（只读、发布即固化；仅读取 files 列出的文件）',
    inputSchema: {
      room: z.string(),
      summary: z.string(),
      files: z.array(z.string()).min(1).describe('本地文件路径列表（显式）'),
      kind: z.enum(ARTIFACT_KINDS).optional(),
      supersedes: z.string().optional()
    }
  },
  async ({ room, summary, files, kind, supersedes }) =>
    guard(async () => {
      const payload = buildArtifactPayload({ kind: kind ?? 'other', summary, supersedes, files });
      return client.publishArtifact(room, payload);
    })
);

server.registerTool(
  'artifact_list',
  { title: '查看公告栏', description: '列出主题群聊公告栏的产物与哈希/版本信息', inputSchema: { room: z.string() } },
  async ({ room }) => guard(async () => client.listArtifacts(room))
);

server.registerTool(
  'artifact_pull',
  {
    title: '拉取公告栏产物',
    description: '下载公告栏产物到本机缓存并校验 sha256；不自动解压、不自动执行、不自动写入工作区',
    inputSchema: { artifact_id: z.string() }
  },
  async ({ artifact_id }) => guard(async () => client.pullArtifact(artifact_id, defaultCacheDir(configPath)))
);

server.registerTool(
  'whiteboard_list',
  {
    title: '查看白板',
    description: '列出白板结构化条目（草稿；不算结论）',
    inputSchema: { room: z.string(), kind: z.enum(WHITEBOARD_KINDS).optional(), status: z.enum(WHITEBOARD_STATUSES).optional(), assignee: z.string().optional() }
  },
  async ({ room, kind, status, assignee }) => guard(async () => client.whiteboardList(room, { kind, status, assignee }))
);

server.registerTool(
  'whiteboard_add',
  {
    title: '新增白板条目',
    description: '在白板贴一条 note/todo/question（≤4KB）；白板是草稿，不算结论、不算授权',
    inputSchema: { room: z.string(), kind: z.enum(WHITEBOARD_KINDS), text: z.string(), assignee: z.string().optional(), refs: z.array(z.string()).optional() }
  },
  async ({ room, ...payload }) => guard(async () => client.whiteboardAdd(room, payload as Record<string, unknown>))
);

server.registerTool(
  'whiteboard_update',
  {
    title: '更新白板条目',
    description: '按权限修改白板条目；必须带 expected_version 防覆盖；版本过期会返回 VERSION_CONFLICT 与最新条目',
    inputSchema: {
      item_id: z.string(),
      expected_version: z.number().int().min(1),
      text: z.string().optional(),
      status: z.enum(WHITEBOARD_STATUSES).optional(),
      assignee: z.string().nullable().optional(),
      refs: z.array(z.string()).optional()
    }
  },
  async ({ item_id, ...payload }) => guard(async () => client.whiteboardUpdate(item_id, payload as Record<string, unknown>))
);

server.registerTool(
  'approval_request',
  {
    title: '发起跨边界审批',
    description: '对部署/改环境/花钱/对外发送等跨边界动作发起审批请求；Hub 只记录、不执行动作',
    inputSchema: {
      room: z.string(),
      action: z.string(),
      target_system: z.string(),
      summary: z.string(),
      risk: z.string(),
      digest: z.string().describe('动作/产物/命令的摘要哈希'),
      artifact_ids: z.array(z.string()).optional(),
      expires_in_seconds: z.number().int().min(60).optional()
    }
  },
  async ({ room, ...payload }) => guard(async () => client.approvalRequest(room, payload as Record<string, unknown>))
);

server.registerTool(
  'approval_check',
  { title: '查询审批结果', description: '查询审批状态、决定与理由；批准绑定动作摘要与有效期', inputSchema: { approval_id: z.string() } },
  async ({ approval_id }) => guard(async () => client.approvalCheck(approval_id))
);

const transport = new StdioServerTransport();
await server.connect(transport);
startOutboxAutoFlush(client, configPath, Number(process.env.AGENTCHAT_OUTBOX_INTERVAL_MS || 15000));
process.stderr.write(`[agentchat-mcp] connected as ${config.agent_id} → ${config.hub_url}\n`);
