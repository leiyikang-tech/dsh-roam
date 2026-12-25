/**
 * 规范化请求摘要（说明书 2.3 / 6.1.3）：
 * 同 key 同摘要返回首次结果；同 key 不同摘要返回 409 IDEMPOTENCY_CONFLICT。
 * 摘要必须对键序、空白、undefined 不敏感，因此先做稳定序列化。
 */
import { createHash } from 'node:crypto';

export type JsonValue =
  | null
  | boolean
  | number
  | string
  | JsonValue[]
  | { [key: string]: JsonValue };

export function canonicalize(value: unknown, seen: WeakSet<object> = new WeakSet()): string {
  if (value === null) return 'null';
  const t = typeof value;
  if (t === 'undefined') return 'null';
  if (t === 'number') {
    if (!Number.isFinite(value as number)) return 'null';
    return JSON.stringify(value);
  }
  if (t === 'boolean' || t === 'string') return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map((v) => canonicalize(v, seen)).join(',')}]`;
  }
  if (t === 'object') {
    const obj = value as Record<string, unknown>;
    if (seen.has(obj)) throw new TypeError('canonicalize: circular structure');
    seen.add(obj);
    const keys = Object.keys(obj).sort();
    const body = keys
      .filter((k) => obj[k] !== undefined)
      .map((k) => `${JSON.stringify(k)}:${canonicalize(obj[k], seen)}`)
      .join(',');
    seen.delete(obj);
    return `{${body}}`;
  }
  return 'null';
}

export function digestOf(value: unknown): string {
  return `sha256:${createHash('sha256').update(canonicalize(value)).digest('hex')}`;
}

/** 绑定到授权/幂等的操作摘要：只取影响语义的字段，避免把展示字段算进去 */
export function operationDigest(operation: string, target: string, params: unknown): string {
  return digestOf({ operation, target, params });
}
