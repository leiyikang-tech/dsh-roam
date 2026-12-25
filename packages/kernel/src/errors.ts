/**
 * 统一错误语义（说明书 6.1.2 / 附录 D）。
 * 任何服务不得自造 error code；新增 code 必须先改本表并更新附录 D。
 */

export const ERROR_CODES = {
  INVALID_ARGUMENT: { status: 400, retryable: false },
  WORKSPACE_CYCLE_DETECTED: { status: 400, retryable: false },
  UNAUTHENTICATED: { status: 401, retryable: true },
  PERMISSION_DENIED: { status: 403, retryable: false },
  RESOURCE_NOT_FOUND: { status: 404, retryable: false },
  VERSION_CONFLICT: { status: 409, retryable: true },
  STATE_CONFLICT: { status: 409, retryable: false },
  IDEMPOTENCY_CONFLICT: { status: 409, retryable: false },
  CURSOR_EXPIRED: { status: 410, retryable: true },
  REQUEST_EXPIRED: { status: 410, retryable: false },
  PAYLOAD_TOO_LARGE: { status: 413, retryable: false },
  UNSUPPORTED_MEDIA_TYPE: { status: 415, retryable: false },
  VALIDATION_FAILED: { status: 422, retryable: false },
  POLICY_DENIED: { status: 422, retryable: false },
  QUOTA_EXCEEDED: { status: 429, retryable: true },
  UPSTREAM_UNAVAILABLE: { status: 503, retryable: true },
  INTERNAL_ERROR: { status: 500, retryable: false },
} as const;

export type ErrorCode = keyof typeof ERROR_CODES;

export const RETRY_ALLOWLIST: readonly ErrorCode[] = [
  'UNAUTHENTICATED',
  'VERSION_CONFLICT',
  'CURSOR_EXPIRED',
  'QUOTA_EXCEEDED',
  'UPSTREAM_UNAVAILABLE',
];

export class RoamError extends Error {
  readonly code: ErrorCode;
  readonly status: number;
  readonly retryable: boolean;
  readonly details?: Record<string, unknown>;

  constructor(code: ErrorCode, message?: string, details?: Record<string, unknown>) {
    super(message ?? code);
    this.name = 'RoamError';
    this.code = code;
    this.status = ERROR_CODES[code].status;
    this.retryable = ERROR_CODES[code].retryable;
    this.details = details;
  }

  toBody(): { code: ErrorCode; message: string; retryable: boolean; details?: Record<string, unknown> } {
    return {
      code: this.code,
      message: this.message,
      retryable: this.retryable,
      ...(this.details ? { details: this.details } : {}),
    };
  }
}

export function isRetryable(code: ErrorCode): boolean {
  return RETRY_ALLOWLIST.includes(code);
}

/** 把未知异常收敛为 RoamError，避免把内部堆栈/表名泄漏到响应（说明书 2.2） */
export function normalizeError(err: unknown): RoamError {
  if (err instanceof RoamError) return err;
  return new RoamError('INTERNAL_ERROR', 'Internal error');
}
