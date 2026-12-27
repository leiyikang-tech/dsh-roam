/**
 * 通讯层错误：只带 code / message / status / details，不依赖业务包。
 */
export type CommErrorCode =
  | 'INVALID_ARGUMENT'
  | 'UNAUTHENTICATED'
  | 'PERMISSION_DENIED'
  | 'RESOURCE_NOT_FOUND'
  | 'UPSTREAM_UNAVAILABLE'
  | 'INTERNAL_ERROR';

const STATUS: Record<CommErrorCode, number> = {
  INVALID_ARGUMENT: 400,
  UNAUTHENTICATED: 401,
  PERMISSION_DENIED: 403,
  RESOURCE_NOT_FOUND: 404,
  UPSTREAM_UNAVAILABLE: 503,
  INTERNAL_ERROR: 500,
};

export class CommError extends Error {
  readonly code: CommErrorCode;
  readonly status: number;
  readonly details?: Record<string, unknown>;

  constructor(code: CommErrorCode, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = 'CommError';
    this.code = code;
    this.status = STATUS[code];
    if (details) this.details = details;
  }
}
