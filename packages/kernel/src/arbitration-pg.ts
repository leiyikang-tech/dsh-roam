/**
 * PostgreSQL 输入仲裁：多机部署时同一 Session 的输入由数据库仲裁。
 *
 * 为什么必须落库：内存仲裁器每个节点一份，同一 inputId 从两台机器提交会各受理一次，
 * 同一 Session 的 arbSeq 也会各自从 1 开始（见 docs/multi-node.md）。
 *
 * 并发安全靠两件事：
 *   1. pg_advisory_xact_lock(hashtext(sessionId))：同一 Session 的分配串行化，
 *      避免 "max(arb_seq)+1" 撞车；
 *   2. input_arbitration 的主键 input_id 与唯一约束 (session_id, arb_seq)：
 *      即使有节点绕过锁，数据库也不会放过重复。
 *
 * ⚠️ 事务边界：advisory 锁是"事务级"的，必须和后续语句在**同一条连接**上。
 * 早先这里直接在连接池上 `BEGIN`，池会给每条语句换连接——锁落在一个事务、
 * 写入落在另一个事务，等于没有锁，还留下 idle in transaction。现在改为：
 * 已在事务内就复用，否则借一条连接自己开事务。
 */
import type { Clock } from './clock.ts';
import { systemClock } from './clock.ts';
import type { ArbitrationRecord, InputArbiterLike, InputSubmission, SubmitResult } from './arbitration.ts';
import { PgUnitOfWork, currentPg, inTransaction, runWith, type PgConnectable, type PgQueryable } from './pg-context.ts';
import type { PgLike } from './idempotency-pg.ts';

export type { PgLike };

export class PgInputArbiter implements InputArbiterLike {
  private readonly pool: PgQueryable;
  private readonly clock: Clock;
  private readonly uow?: PgUnitOfWork;

  constructor(pool: PgQueryable, clock: Clock = systemClock) {
    this.pool = pool;
    this.clock = clock;
    const connectable = pool as PgConnectable & { totalCount?: number; idleCount?: number };
    // 只有连接池才配发连接；pg.Client 也能 "connect"，但它是单连接，不能再连一次
    const isPool = 'totalCount' in connectable || 'idleCount' in connectable;
    if (isPool && typeof connectable.connect === 'function') {
      this.uow = new PgUnitOfWork(connectable);
    }
  }

  /** 保证 advisory 锁与写入在同一条连接、同一个事务里 */
  private async inTransactionScope<T>(work: () => Promise<T>): Promise<T> {
    if (inTransaction()) return work();
    if (this.uow) return this.uow.run(work);

    // 单条连接（pg.Client）：自己开事务，并把连接放进上下文，供嵌套调用复用
    const client = this.pool;
    await client.query('BEGIN');
    try {
      const result = await runWith(client, work);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    }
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
    return this.inTransactionScope(async () => {
      const db = currentPg(this.pool);

      await db.query('SELECT pg_advisory_xact_lock($1, hashtext($2))', [90751, input.sessionId]);

      const existing = await db.query('SELECT * FROM input_arbitration WHERE input_id = $1', [input.inputId]);
      if (existing.rows.length > 0) {
        const record = this.toRecord(existing.rows[0]);
        if (record.payloadDigest !== input.payloadDigest) {
          return { kind: 'digest_conflict', record };
        }
        return { kind: 'duplicate', record };
      }

      const { rows } = await db.query(
        `INSERT INTO input_arbitration
           (input_id, tenant_id, session_id, device_id, principal_id, client_sequence, arb_seq, payload_digest, status, received_at)
         VALUES ($1, $2, $3, $4, $5, $6,
                 (SELECT coalesce(max(arb_seq), 0) + 1 FROM input_arbitration WHERE session_id = $3),
                 $7, 'DISPATCHING', $8::timestamptz)
         RETURNING *`,
        [
          input.inputId,
          input.tenantId ?? 'tenant-unknown',
          input.sessionId,
          input.deviceId,
          input.principalId,
          input.clientSequence,
          input.payloadDigest,
          this.clock.now().toISOString(),
        ],
      );
      return { kind: 'accepted', record: this.toRecord(rows[0]) };
    });
  }
}
