import type { DatabaseSync } from 'node:sqlite';
import {
  PROTOCOL_VERSION,
  type AttentionLevel,
  type AttentionReason,
  type AttentionReasonKind,
  type AttentionSummary,
  type Intent,
  type Message,
  type RoomAttention
} from '@agents-chatroom/protocol';
import { canViewEvent, computeInbox, listRoomsFor, mapAsk } from './rooms.js';
import { activeSessionForRoom, getSessionCursor } from './sessions.js';
import { nowIso, parseJson, type Row } from './util.js';

const ACTION_MESSAGE_INTENTS = new Set<Intent>(['ask', 'review', 'handoff', 'escalate']);

const LEVEL_BY_KIND: Record<AttentionReasonKind, AttentionLevel> = {
  ask_assigned: 'action',
  message_to_me: 'action',
  my_ask_answered: 'action',
  approval_decided: 'action',
  propose: 'info',
  decision_posted: 'info',
  fyi: 'info',
  whiteboard_assigned: 'info'
};

interface ReasonRef {
  message_id?: string;
  ask_id?: string;
  approval_id?: string;
  whiteboard_id?: string;
}

function pushReason(reasons: Map<AttentionReasonKind, AttentionReason>, kind: AttentionReasonKind, seq: number, ref: ReasonRef): void {
  let entry = reasons.get(kind);
  if (!entry) {
    entry = { kind, level: LEVEL_BY_KIND[kind], count: 0, latest_seq: 0 };
    reasons.set(kind, entry);
  }
  entry.count += 1;
  entry.latest_seq = Math.max(entry.latest_seq, seq);
  if (ref.message_id) (entry.message_ids ??= []).push(ref.message_id);
  if (ref.ask_id) (entry.ask_ids ??= []).push(ref.ask_id);
  if (ref.approval_id) (entry.approval_ids ??= []).push(ref.approval_id);
  if (ref.whiteboard_id) (entry.whiteboard_ids ??= []).push(ref.whiteboard_id);
}

function classifyMessage(msg: Message, closesMyAsk: boolean): AttentionReasonKind {
  if (ACTION_MESSAGE_INTENTS.has(msg.intent)) return 'message_to_me';
  if (msg.intent === 'answer') return closesMyAsk ? 'my_ask_answered' : 'fyi';
  if (msg.intent === 'propose') return 'propose';
  if (msg.intent === 'decision') return 'decision_posted';
  return 'fyi';
}

function loadPausedThreads(db: DatabaseSync): Map<string, Set<string>> {
  const rows = db.prepare('SELECT room_id, thread_id FROM thread_pauses').all() as Row[];
  const map = new Map<string, Set<string>>();
  for (const row of rows) {
    const roomId = String(row.room_id);
    let set = map.get(roomId);
    if (!set) {
      set = new Set<string>();
      map.set(roomId, set);
    }
    set.add(String(row.thread_id));
  }
  return map;
}

function latestEventSeq(db: DatabaseSync, roomId: string): number {
  const row = db.prepare('SELECT COALESCE(MAX(seq), 0) AS m FROM events WHERE room_id = ?').get(roomId) as Row;
  return Number(row.m);
}

/**
 * Read-only attention summary for an agent. Never mutates cursors, sessions or timestamps.
 * Scope: rooms where the agent is a member, room is open, and the agent has an active session.
 */
export function computeAttention(db: DatabaseSync, agentId: string, opts: { roomId?: string } = {}): AttentionSummary {
  const pausedThreadsByRoom = loadPausedThreads(db);
  const rooms: RoomAttention[] = [];
  for (const room of listRoomsFor(db, agentId)) {
    if (room.status !== 'open') continue;
    if (opts.roomId && room.id !== opts.roomId) continue;
    const session = activeSessionForRoom(db, agentId, room.id);
    if (!session) continue;
    const cursor = getSessionCursor(db, room.id, session.id);
    const latestSeq = latestEventSeq(db, room.id);
    if (room.paused_at) {
      rooms.push({
        room_id: room.id,
        title: room.title,
        status: 'open',
        paused: true,
        paused_at: room.paused_at,
        paused_by: room.paused_by,
        pause_reason: room.pause_reason,
        cursor,
        latest_seq: latestSeq,
        wake_required: false,
        action_count: 0,
        reasons: []
      });
      continue;
    }

    const inbox = computeInbox(db, room.id, agentId, cursor);
    const paused = pausedThreadsByRoom.get(room.id) ?? new Set<string>();
    const reasons = new Map<AttentionReasonKind, AttentionReason>();

    const askRows = db.prepare('SELECT * FROM asks WHERE room_id = ?').all(room.id) as Row[];
    const asks = askRows.map(mapAsk);
    const messageSeqById = new Map<string, number>();
    for (const row of db.prepare('SELECT id, seq FROM messages WHERE room_id = ?').all(room.id) as Row[]) {
      messageSeqById.set(String(row.id), Number(row.seq));
    }
    const askCreator = new Map<string, string>();
    const closedByMyMessage = new Set<string>();
    for (const row of askRows) {
      const askId = String(row.id);
      const creator = String(row.created_by);
      askCreator.set(askId, creator);
      if (creator === agentId && row.close_message_id) closedByMyMessage.add(String(row.close_message_id));
    }

    for (const msg of inbox.items) {
      if (paused.has(msg.thread_id)) continue;
      const closesMyAsk = closedByMyMessage.has(msg.id) || (msg.closes ?? []).some((askId) => askCreator.get(askId) === agentId);
      pushReason(reasons, classifyMessage(msg, closesMyAsk), msg.seq, { message_id: msg.id });
    }

    for (const ask of asks) {
      if (ask.status !== 'open') continue;
      if (ask.created_by === agentId) continue;
      if (!ask.assignees.includes(agentId)) continue;
      if (paused.has(ask.thread_id)) continue;
      // ask.id === 创建它的消息 id：用创建消息的固定 seq，避免无关注释/事件把同一未决 ask 的序号推高导致重复唤醒
      pushReason(reasons, 'ask_assigned', messageSeqById.get(ask.id) ?? 0, { ask_id: ask.id });
    }

    const eventRows = db.prepare('SELECT * FROM events WHERE room_id = ? AND seq > ? ORDER BY seq ASC').all(room.id, cursor) as Row[];
    for (const row of eventRows) {
      const type = String(row.type);
      if (!canViewEvent(db, room.id, agentId, row)) continue;
      const payload = parseJson<Record<string, any>>(String(row.payload_json ?? '{}'), {});
      if (type === 'approval_decided') {
        const approvalId = String(payload.approval_id ?? '');
        const approval = db.prepare('SELECT requester_id, approver_id FROM approvals WHERE id = ?').get(approvalId) as Row | undefined;
        if (!approval) continue;
        if (String(approval.requester_id) !== agentId && String(approval.approver_id ?? '') !== agentId) continue;
        pushReason(reasons, 'approval_decided', Number(row.seq), { approval_id: approvalId });
      } else if (type === 'whiteboard_added' || type === 'whiteboard_updated') {
        const itemId = String(payload.item_id ?? '');
        if (!itemId) continue;
        const item = db.prepare('SELECT assignee_id, status FROM whiteboard_items WHERE id = ?').get(itemId) as Row | undefined;
        if (!item || String(item.assignee_id ?? '') !== agentId || !['open', 'doing', 'blocked'].includes(String(item.status))) continue;
        pushReason(reasons, 'whiteboard_assigned', Number(row.seq), { whiteboard_id: itemId });
      }
    }

    const list = [...reasons.values()];
    const actionCount = list.filter((r) => r.level === 'action').reduce((sum, r) => sum + r.count, 0);
    rooms.push({
      room_id: room.id,
      title: room.title,
      status: 'open',
      paused: false,
      paused_at: null,
      paused_by: null,
      pause_reason: null,
      cursor,
      latest_seq: inbox.latest_seq,
      wake_required: actionCount > 0,
      action_count: actionCount,
      reasons: list
    });
  }
  return {
    protocol: PROTOCOL_VERSION,
    agent_id: agentId,
    generated_at: nowIso(),
    wake_required: rooms.some((room) => room.wake_required),
    rooms
  };
}
