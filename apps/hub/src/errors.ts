import type { ErrorCode } from '@agents-chatroom/protocol';

const STATUS_BY_CODE: Record<ErrorCode, number> = {
  FORBIDDEN: 403,
  UNAUTHORIZED: 401,
  VALIDATION_ERROR: 400,
  VERSION_CONFLICT: 409,
  QUOTA_EXCEEDED: 413,
  SECRET_BLOCKED: 422,
  RATE_LIMITED: 429,
  THREAD_PAUSED: 423,
  ROOM_PAUSED: 409,
  ROOM_CLOSED: 409,
  ROOM_ARCHIVED: 403,
  SESSION_REQUIRED: 400,
  SESSION_NOT_FOUND: 404,
  SESSION_ENDED: 409,
  SESSION_ALREADY_BOUND: 409,
  SESSION_NOT_BOUND: 409,
  SESSION_SUPERSEDED: 409,
  NOT_FOUND: 404,
  CONFLICT: 409,
  INTERNAL_ERROR: 500
};

export class HubError extends Error {
  readonly code: ErrorCode;
  readonly status: number;
  readonly details?: unknown;

  constructor(code: ErrorCode, message: string, details?: unknown) {
    super(message);
    this.name = 'HubError';
    this.code = code;
    this.status = STATUS_BY_CODE[code];
    this.details = details;
  }
}

export function isHubError(error: unknown): error is HubError {
  return error instanceof HubError;
}
