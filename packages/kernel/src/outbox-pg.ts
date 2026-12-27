/**
 * PostgreSQL Outbox：多机部署时事件的唯一落点。
 *
 * 为什么必须落库：内存 Outbox 每个副本一份，一旦接入投递，两个副本会各发一遍；
 * 更糟的是事件与业务状态不在同一个事务里，进程崩溃就会丢事件。
 * 表结构见 db/migrations/0002_outbox_idempotency.sql：
 *   - (aggregate_id, aggregate_version) 唯一 → 乱序/重复的数据库级防线
 *   - event_type 必须匹配 roam.%（检查约束）
 *   - ix_outbox_pending 是"待投递"的部分索引
 *
 * 注意：真正的"业务状态 + 事件同事务"需要请求级事务（同一个连接、同一个 BEGIN）。
 * 当前 api-runtime 用连接池逐条执行，事件是**紧随其后**写入的，不是原子的；
 * 这一步在接入投递前必须补上，否则崩溃窗口内仍会丢事件。见 docs/multi-node.md。
 */
import type { Clock } from './clock.ts';
import { systemClock } from './clock.ts';
import { currentPg, inTransaction } from './pg-context.ts';
import type { EventEnvelope, OutboxStore } from './outbox.ts';
import type { PgLike } from './idempotency-pg.ts';

export type { PgLike };

export interface ClaimOptions {
  limit?: number;
  /** 租约持有者标识（副本 id），便于排查"谁把事件捞走了" */
  owner?: string;
  /** 租约时长；到期未标记发布即允许他人接手 */
  leaseMs?: number;
  /** 只捞某个租户的事件（不传则全局，多租户 dispatcher 用） */
  tenantId?: string;
}

export class PgOutbox implements OutboxStore {
  private readonly pool: PgLike;
  private readonly clock: Clock;

  constructor(pool: PgLike, clock: Clock = systemClock) {
    this.pool = pool;
    this.clock = clock;
  }

  async append(event: EventEnvelope): Promise<void> {
    await currentPg(this.pool).query(
      `INSERT INTO outbox_event
         (event_id, aggregate_type, aggregate_id, aggregate_version, event_type, schema_version,
          tenant_id, principal_id, workspace_id, correlation_id, causation_id, payload, occurred_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::jsonb, $13::timestamptz)
       ON CONFLICT ON CONSTRAINT uq_outbox_aggregate_version DO NOTHING`,
      [
        event.eventId,
        event.aggregateType,
        event.aggregateId,
        event.aggregateVersion,
        event.eventType,
        event.schemaVersion,
        event.tenantId,
        event.principalId ?? null,
        event.workspaceId ?? null,
        event.correlationId ?? null,
        event.causationId ?? null,
        JSON.stringify(event.payload ?? {}),
        event.occurredAt,
      ],
    );
  }

  async pending(limit = 50): Promise<EventEnvelope[]> {
    const { rows } = await currentPg(this.pool).query(
      `SELECT * FROM outbox_event
        WHERE published_at IS NULL
        ORDER BY occurred_at ASC
        LIMIT $1`,
      [limit],
    );
    return rows.map((row) => this.toEnvelope(row));
  }

  /**
   * 抢占一批待投递事件（多副本安全）。
   *
   * 两道防线，缺一不可：
   *   1. `FOR UPDATE SKIP LOCKED`：防**同时**抢同一行；
   *   2. 租约（lease_owner + lease_expires_at）：防**前后脚**抢同一行——
   *      没有租约时，前一个消费者刚提交、后一个再来一次，会把同一批重发一遍。
   *      租约到期说明消费者挂了，允许别人接手（至少一次投递的代价）。
   */
  async claim(options: ClaimOptions = {}): Promise<EventEnvelope[]> {
    if (!inTransaction()) {
      throw new Error('claim() 必须在事务内调用（FOR UPDATE SKIP LOCKED 依赖行锁）');
    }
    const limit = options.limit ?? 50;
    const owner = options.owner ?? 'dispatcher';
    const leaseMs = options.leaseMs ?? 30_000;
    const tenantId = options.tenantId ?? null;

    const { rows } = await currentPg(this.pool).query(
      `UPDATE outbox_event
          SET attempts = attempts + 1,
              lease_owner = $2,
              lease_expires_at = now() + ($3::bigint || ' milliseconds')::interval
        WHERE event_id IN (
          SELECT event_id FROM outbox_event
           WHERE published_at IS NULL
             AND (lease_expires_at IS NULL OR lease_expires_at <= now())
             AND ($4::text IS NULL OR tenant_id = $4::text)
           ORDER BY occurred_at ASC
           LIMIT $1
           FOR UPDATE SKIP LOCKED
        )
        RETURNING *`,
      [limit, owner, leaseMs, tenantId],
    );
    return rows.map((row) => this.toEnvelope(row));
  }

  async markPublished(eventId: string): Promise<void> {
    await currentPg(this.pool).query(
      `UPDATE outbox_event
          SET published_at = $2::timestamptz, lease_owner = NULL, lease_expires_at = NULL
        WHERE event_id = $1 AND published_at IS NULL`,
      [eventId, this.clock.now().toISOString()],
    );
  }

  /** 主动放弃租约（处理失败但还想立刻重试时用，不必等租约过期） */
  async release(eventIds: string[]): Promise<void> {
    if (eventIds.length === 0) return;
    await currentPg(this.pool).query(
      `UPDATE outbox_event SET lease_owner = NULL, lease_expires_at = NULL
        WHERE event_id = ANY($1::text[]) AND published_at IS NULL`,
      [eventIds],
    );
  }

  async recordAttempt(eventId: string): Promise<number> {
    const { rows } = await currentPg(this.pool).query(
      `UPDATE outbox_event SET attempts = attempts + 1 WHERE event_id = $1 RETURNING attempts`,
      [eventId],
    );
    return rows[0] ? Number(rows[0].attempts) : -1;
  }

  private toEnvelope(row: any): EventEnvelope {
    return {
      eventId: row.event_id,
      eventType: row.event_type,
      schemaVersion: row.schema_version,
      tenantId: row.tenant_id,
      ...(row.principal_id ? { principalId: row.principal_id } : {}),
      ...(row.workspace_id ? { workspaceId: row.workspace_id } : {}),
      aggregateType: row.aggregate_type,
      aggregateId: row.aggregate_id,
      aggregateVersion: Number(row.aggregate_version),
      occurredAt: new Date(row.occurred_at).toISOString(),
      ...(row.correlation_id ? { correlationId: row.correlation_id } : {}),
      ...(row.causation_id ? { causationId: row.causation_id } : {}),
      payload: row.payload,
    };
  }
}
