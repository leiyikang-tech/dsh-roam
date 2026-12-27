/**
 * PostgreSQL 幂等存储：多机部署时幂等记录的**唯一**归属。
 *
 * 为什么必须落库：内存实现每个节点一份，同一 Idempotency-Key 从两台机器重试
 * 会各执行一次副作用（见 docs/multi-node.md 缺口 1）。表结构早已在
 * db/migrations/0002_outbox_idempotency.sql 里画好，这里只是把实现补上。
 *
 * 抢占语义：
 *   INSERT ... ON CONFLICT DO NOTHING 成功 → 我来执行（IN_FLIGHT）
 *   冲突 → 读现有行：
 *     digest 不同            → conflict（客户端缺陷，不能静默按首次内容执行）
 *     state=IN_FLIGHT        → in_flight（别人正在处理）
 *     state=COMPLETED        → replay（回放首次结果）
 *     expires_at 已过期      → 抢过来重新执行（并发抢过期行用 WHERE expires_at<=now() 兜住）
 */
import { RoamError } from './errors.ts';
import { currentPg } from './pg-context.ts';
import { DEFAULT_IDEMPOTENCY_TTL_MS, type BeginOutcome, type IdempotencyScope, type IdempotencyStore, type StoredResult } from './idempotency.ts';
import type { Clock } from './clock.ts';
import { systemClock } from './clock.ts';

export interface PgLike {
  query(sql: string, params?: unknown[]): Promise<{ rows: any[]; rowCount: number | null }>;
}

export class PgIdempotencyStore implements IdempotencyStore {
  private readonly pool: PgLike;
  private readonly clock: Clock;
  private readonly ttlMs: number;

  constructor(pool: PgLike, clock: Clock = systemClock, ttlMs: number = DEFAULT_IDEMPOTENCY_TTL_MS) {
    this.pool = pool;
    this.clock = clock;
    this.ttlMs = ttlMs;
  }

  private key(scope: IdempotencyScope): unknown[] {
    return [scope.tenantId, scope.principalId, scope.operationId, scope.scopeKey, scope.idempotencyKey];
  }

  /** 抢一行；抢到返回 true。过期行允许被抢占（用 WHERE expires_at <= now() 保证只有一个人抢到） */
  private async claim(scope: IdempotencyScope, digest: string): Promise<boolean> {
    const expiresAt = new Date(this.clock.nowMs() + this.ttlMs).toISOString();
    const inserted = await currentPg(this.pool).query(
      `INSERT INTO idempotency_record
         (tenant_id, principal_id, operation_id, scope_key, idempotency_key, request_digest, state, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, 'IN_FLIGHT', $7::timestamptz)
       ON CONFLICT (tenant_id, principal_id, operation_id, scope_key, idempotency_key) DO NOTHING
       RETURNING request_digest`,
      [...this.key(scope), digest, expiresAt],
    );
    if (inserted.rows.length > 0) return true;

    // 已存在：若已过期则抢占（同一过期行只允许一个节点抢到）
    const taken = await currentPg(this.pool).query(
      `UPDATE idempotency_record
          SET request_digest = $6,
              state = 'IN_FLIGHT',
              http_status = NULL,
              response_body = NULL,
              created_at = now(),
              expires_at = $7::timestamptz
        WHERE tenant_id = $1 AND principal_id = $2 AND operation_id = $3 AND scope_key = $4 AND idempotency_key = $5
          AND expires_at <= now()
        RETURNING request_digest`,
      [...this.key(scope), digest, expiresAt],
    );
    return taken.rows.length > 0;
  }

  async begin<T>(scope: IdempotencyScope, requestDigest: string): Promise<BeginOutcome<T>> {
    if (await this.claim(scope, requestDigest)) {
      return {
        kind: 'proceed',
        commit: async ({ status, body }) => {
          const stored: StoredResult<T> = {
            status,
            body,
            digest: requestDigest,
            createdAt: new Date(this.clock.nowMs()).toISOString(),
          };
          await currentPg(this.pool).query(
            `UPDATE idempotency_record
                SET state = 'COMPLETED', http_status = $6, response_body = $7::jsonb
              WHERE tenant_id = $1 AND principal_id = $2 AND operation_id = $3 AND scope_key = $4 AND idempotency_key = $5`,
            [...this.key(scope), status, JSON.stringify(body ?? null)],
          );
          return stored;
        },
        abort: async () => {
          // 执行失败就放掉这一行，让客户端能重试（否则会把失败结果当成"进行中"卡住）
          await currentPg(this.pool).query(
            `DELETE FROM idempotency_record
              WHERE tenant_id = $1 AND principal_id = $2 AND operation_id = $3 AND scope_key = $4 AND idempotency_key = $5
                AND state = 'IN_FLIGHT'`,
            this.key(scope),
          );
        },
      };
    }

    const { rows } = await currentPg(this.pool).query(
      `SELECT request_digest, state, http_status, response_body, created_at, expires_at
         FROM idempotency_record
        WHERE tenant_id = $1 AND principal_id = $2 AND operation_id = $3 AND scope_key = $4 AND idempotency_key = $5`,
      this.key(scope),
    );
    const row = rows[0];
    if (!row) {
      // 抢行失败但行又不见了（被 abort 删掉）：让调用方重试，不假装成功
      throw new RoamError('STATE_CONFLICT', '幂等记录状态抖动，请重试');
    }
    if (String(row.request_digest) !== requestDigest) {
      return { kind: 'conflict', firstDigest: String(row.request_digest), thisDigest: requestDigest };
    }
    if (row.state === 'IN_FLIGHT') {
      return { kind: 'in_flight', startedAt: new Date(row.created_at).toISOString() };
    }
    return {
      kind: 'replay',
      response: {
        status: Number(row.http_status ?? 200),
        body: row.response_body as T,
        digest: String(row.request_digest),
        createdAt: new Date(row.created_at).toISOString(),
      },
    };
  }
}
