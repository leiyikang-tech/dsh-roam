/**
 * PostgreSQL 事务上下文。
 *
 * 为什么需要它：`pg.Pool.query()` **每次都可能拿不同连接**，所以在 Pool 上执行
 * `BEGIN ... COMMIT` 根本没有把它们绑在一起——这是这类代码最经典的坑
 * （2026-12-27 在 PgInputArbiter 上就踩了：BEGIN 落在连接 A、后续 INSERT 落在连接 B，
 * 连接 A 还一直挂着 idle in transaction）。
 *
 * 正确做法：
 *   1. 一个请求 = 一个 UnitOfWork（从池里借一条连接，BEGIN）；
 *   2. 这条连接的"当前事务"放进 AsyncLocalStorage；
 *   3. 各 PG 实现（文档/幂等/仲裁/Outbox）每次都问 `currentPg()` 要连接，
 *      有事务就用事务的连接，没有就直接用池。
 *
 * 这样业务状态与事件就能在**同一个事务**里提交，崩溃窗口不再丢事件。
 */
import { AsyncLocalStorage } from 'node:async_hooks';

export interface PgQueryable {
  query(sql: string, params?: unknown[]): Promise<{ rows: any[]; rowCount: number | null }>;
}

export interface PgClientLike extends PgQueryable {
  release(): void;
}

export interface PgConnectable extends PgQueryable {
  connect(): Promise<PgClientLike>;
}

const storage = new AsyncLocalStorage<PgQueryable>();

/** 当前事务连接（在 UnitOfWork 内），否则返回传入的兜底（通常是连接池） */
export function currentPg(fallback: PgQueryable): PgQueryable {
  return storage.getStore() ?? fallback;
}

/** 是否已经在事务里（用于避免嵌套 BEGIN） */
export function inTransaction(): boolean {
  return storage.getStore() !== undefined;
}

/** 在指定连接上执行（已持有单条连接、自己管事务的调用方用） */
export function runWith<T>(client: PgQueryable, work: () => Promise<T>): Promise<T> {
  return storage.run(client, work);
}

export interface UnitOfWork {
  run<T>(work: () => Promise<T>): Promise<T>;
}

/**
 * 请求级事务：一个请求要么整体提交，要么整体回滚。
 *
 * 嵌套调用不会开新事务（复用外层的连接），否则内层 COMMIT 会把外层一起提交掉。
 */
export class PgUnitOfWork implements UnitOfWork {
  private readonly pool: PgConnectable;

  constructor(pool: PgConnectable) {
    this.pool = pool;
  }

  async run<T>(work: () => Promise<T>): Promise<T> {
    if (inTransaction()) return work();

    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const result = await storage.run(client, work);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }
}
