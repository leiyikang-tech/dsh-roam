/**
 * PostgreSQL 输入仲裁：多机部署时同一 Session 的输入由数据库仲裁。
 *
 * 为什么必须落库：内存仲裁器每个节点一份，同一 inputId 从两台机器提交会各受理一次，
 * 同一 Session 的 arbSeq 也会各自从 1 开始（见 docs/multi-node.md 缺口 2）。
 *
 * 并发安全靠两件事：
 *   1. pg_advisory_xact_lock(hashtext(sessionId))：同一 Session 的分配串行化，
 *      避免 "max(arb_seq)+1" 撞车；
 *   2. input_arbitration 的主键 input_id 与唯一约束 (session_id, arb_seq)：
 *      即使有节点绕过锁，数据库也不会放过重复。
 */
import type { Clock } from './clock.ts';
import { systemClock } from './clock.ts';
import type { ArbitrationRecord, InputArbiterLike, InputSubmission, SubmitResult } from './arbitration.ts';
import type { PgLike } from './idempotency-pg.ts';

export type { PgLike };

const LOCK_NAMESPACE = 90751;

export class PgInputArbiter implements InputArbiterLike {
  private readonly pool: PgLike;
  private readonly clock: Clock;

  constructor(pool: PgLike, clock: Clock = systemClock) {
    this.pool = pool;
    this.clock = clock;
  }

  private toRecord(row: any): ArbitrationRecord {
    return {
      inputId: row.input_id,
      sessionId: row.session_id,
      deviceId: row.device_id,
      principalId: row.principal_id,
      clientSequence: Number(row.client_sequence),
      arbSeq: Number(row.arb_seq),
      status: row.status,
      payloadDigest: row.payload_digest,
      receivedAt: new Date(row.received_at).toISOString(),
    };
  }

  async submit(input: InputSubmission): Promise<SubmitResult> {
    await this.pool.query('BEGIN');
    try {
      await this.pool.query('SELECT pg_advisory_xact_lock($1, hashtext($2))', [LOCK_NAMESPACE, input.sessionId]);

      const existing = await this.pool.query('SELECT * FROM input_arbitration WHERE input_id = $1', [input.inputId]);
      if (existing.rows.length > 0) {
        const record = this.toRecord(existing.rows[0]);
        await this.pool.query('ROLLBACK');
        if (record.payloadDigest !== input.payloadDigest) {
          return { kind: 'digest_conflict', record };
        }
        return { kind: 'duplicate', record };
      }

      const { rows } = await this.pool.query(
        `INSERT INTO input_arbitration
           (input_id, tenant_id, session_id, device_id, principal_id, client_sequence, arb_seq, payload_digest, status, received_at)
         VALUES ($1, $2, $3, $4, $5, $6,
                 (SELECT coalesce(max(arb_seq), 0) + 1 FROM input_arbitration WHERE session_id = $3),
                 $7, 'DISPATCHING', $8::timestamptz)
         RETURNING *`,
        [
          input.inputId,
          (input as InputSubmission & { tenantId?: string }).tenantId ?? 'tenant-unknown',
          input.sessionId,
          input.deviceId,
          input.principalId,
          input.clientSequence,
          input.payloadDigest,
          this.clock.now().toISOString(),
        ],
      );
      await this.pool.query('COMMIT');
      return { kind: 'accepted', record: this.toRecord(rows[0]) };
    } catch (error) {
      await this.pool.query('ROLLBACK').catch(() => {});
      throw error;
    }
  }
}
