/**
 * 统一响应包络（说明书 6.1.2）：
 *   { data, meta: { requestId, traceId, serverTime, schemaVersion } }
 *   { error: {...}, meta: {...} }
 */
import type { Clock } from './clock.ts';
import { normalizeError, RoamError } from './errors.ts';
import type { ErrorCode } from './errors.ts';

export const SCHEMA_VERSION = '1.0';

export interface ResponseMeta {
  requestId: string;
  traceId: string;
  serverTime: string;
  schemaVersion: string;
}

export interface SuccessEnvelope<T> {
  data: T;
  meta: ResponseMeta;
}

export interface ErrorEnvelope {
  error: {
    code: ErrorCode;
    message: string;
    retryable: boolean;
    details?: Record<string, unknown>;
  };
  meta: ResponseMeta;
}

export function makeMeta(clock: Clock, requestId: string, traceId: string): ResponseMeta {
  return {
    requestId,
    traceId,
    serverTime: clock.now().toISOString().replace(/\.\d{3}Z$/, 'Z'),
    schemaVersion: SCHEMA_VERSION,
  };
}

export function ok<T>(data: T, meta: ResponseMeta): SuccessEnvelope<T> {
  return { data, meta };
}

export function fail(err: unknown, meta: ResponseMeta): ErrorEnvelope {
  const e = normalizeError(err);
  return { error: e.toBody(), meta };
}

export function isErrorEnvelope(v: unknown): v is ErrorEnvelope {
  return typeof v === 'object' && v !== null && 'error' in v;
}

export { RoamError };
