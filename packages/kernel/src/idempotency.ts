/**
 * 幂等记录（说明书 2.3 / 7.6 / ADR-05）
 *
 * 语义：
 *  - 同 key + 同摘要 → 返回首次结果（replay），不重复执行。
 *  - 同 key + 不同摘要 → 409 IDEMPOTENCY_CONFLICT（疑似客户端缺陷），不得静默执行。
 *  - 同 key 且首次仍在执行 → in_flight（客户端应退避重试，不做乐观并发写）。
 *  - 执行失败必须 abort，释放 key，允许重试。
 *
 * 生产实现以数据库唯一约束兜底（见 db/migrations/0002_outbox_idempotency.sql），
 * 本类为同语义的内存实现，供单测与本地联调使用。
 */
import type { Clock } from './clock.ts';
import { systemClock } from './clock.ts';

export interface IdempotencyScope {
  tenantId: string;
  principalId: string;
  operationId: string;
  /** 资源/聚合键，例如 sessionId、workspaceId；保证幂等作用域不被跨对象复用 */
  scopeKey: string;
  idempotencyKey: string;
}

export interface StoredResult<T = unknown> {
  status: number;
  body: T;
  digest: string;
  createdAt: string;
}

export type BeginOutcome<T> =
  | {
      kind: 'proceed';
      commit: (result: { status: number; body: T }) => Promise<StoredResult<T>>;
      abort: () => Promise<void>;
    }
  | { kind: 'replay'; response: StoredResult<T> }
  | { kind: 'conflict'; firstDigest: string; thisDigest: string }
  | { kind: 'in_flight'; startedAt: string };

/**
 * 幂等存储的契约。
 *
 * 刻意是异步的：内存实现同步就够，但多机部署时幂等记录必须共享
 * （PostgreSQL 的 idempotency_record），同步签名会把"两个节点各记一份"
 * 这件事锁死在类型里。见 docs/multi-node.md 缺口 1。
 */
export interface IdempotencyStore {
  begin<T>(scope: IdempotencyScope, requestDigest: string): Promise<BeginOutcome<T>>;
}

interface Entry {
  digest: string;
  state: 'IN_FLIGHT' | 'COMPLETED';
  result?: StoredResult;
  createdAt: number;
  expiresAt: number;
}

export const DEFAULT_IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000; // 24h（说明书 2.3）

export function scopeKeyOf(scope: IdempotencyScope): string {
  return [scope.tenantId, scope.principalId, scope.operationId, scope.scopeKey, scope.idempotencyKey].join(
    '\u0001',
  );
}

export class InMemoryIdempotencyStore implements IdempotencyStore {
  private readonly entries = new Map<string, Entry>();
  private readonly clock: Clock;
  private readonly ttlMs: number;

  constructor(clock: Clock = systemClock, ttlMs: number = DEFAULT_IDEMPOTENCY_TTL_MS) {
    this.clock = clock;
    this.ttlMs = ttlMs;
  }

  async begin<T>(scope: IdempotencyScope, requestDigest: string): Promise<BeginOutcome<T>> {
    const key = scopeKeyOf(scope);
    const now = this.clock.nowMs();
    const existing = this.entries.get(key);

    if (existing && existing.expiresAt <= now) {
      this.entries.delete(key);
    } else if (existing) {
      if (existing.digest !== requestDigest) {
        return { kind: 'conflict', firstDigest: existing.digest, thisDigest: requestDigest };
      }
      if (existing.state === 'IN_FLIGHT') {
        return { kind: 'in_flight', startedAt: new Date(existing.createdAt).toISOString() };
      }
      return { kind: 'replay', response: existing.result as StoredResult<T> };
    }

    const entry: Entry = {
      digest: requestDigest,
      state: 'IN_FLIGHT',
      createdAt: now,
      expiresAt: now + this.ttlMs,
    };
    this.entries.set(key, entry);

    return {
      kind: 'proceed',
      commit: async ({ status, body }) => {
        const result: StoredResult<T> = {
          status,
          body,
          digest: requestDigest,
          createdAt: new Date(this.clock.nowMs()).toISOString(),
        };
        entry.state = 'COMPLETED';
        entry.result = result;
        return result;
      },
      abort: async () => {
        this.entries.delete(key);
      },
    };
  }

  /** 仅用于观测/测试 */
  size(): number {
    this.purgeExpired();
    return this.entries.size;
  }

  purgeExpired(): number {
    const now = this.clock.nowMs();
    let removed = 0;
    for (const [k, v] of this.entries) {
      if (v.expiresAt <= now) {
        this.entries.delete(k);
        removed += 1;
      }
    }
    return removed;
  }
}
