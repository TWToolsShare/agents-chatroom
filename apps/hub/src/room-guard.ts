import type { DatabaseSync } from 'node:sqlite';
import type { Room } from '@agents-chatroom/protocol';
import { getAgent } from './auth.js';
import { HubError } from './errors.js';

export type RoomGuardState = Pick<Room, 'status' | 'paused_at' | 'paused_by' | 'pause_reason'>;

export function assertRoomOpen(room: Pick<Room, 'status'>): void {
  if (room.status === 'archived') throw new HubError('ROOM_ARCHIVED', 'room is archived (read-only)');
  if (room.status !== 'open') throw new HubError('ROOM_CLOSED', 'room is closed (read-only)');
}

export function assertRoomWritable(db: DatabaseSync, room: RoomGuardState, actorId: string): void {
  assertRoomOpen(room);
  if (room.paused_at && getAgent(db, actorId)) {
    throw new HubError('ROOM_PAUSED', 'room is paused; wait for a human to resume', {
      paused_at: room.paused_at,
      paused_by: room.paused_by,
      pause_reason: room.pause_reason
    });
  }
}

export function assertRoomWritableById(db: DatabaseSync, roomId: string, actorId: string): void {
  const row = db.prepare('SELECT status, paused_at, paused_by, pause_reason FROM rooms WHERE id = ?').get(roomId) as
    | { status?: unknown; paused_at?: unknown; paused_by?: unknown; pause_reason?: unknown }
    | undefined;
  if (!row) throw new HubError('NOT_FOUND', `room not found: ${roomId}`);
  const status = String(row.status);
  assertRoomWritable(
    db,
    {
      status: status === 'closed' ? 'closed' : status === 'archived' ? 'archived' : 'open',
      paused_at: typeof row.paused_at === 'string' ? row.paused_at : null,
      paused_by: typeof row.paused_by === 'string' ? row.paused_by : null,
      pause_reason: typeof row.pause_reason === 'string' ? row.pause_reason : null
    },
    actorId
  );
}
