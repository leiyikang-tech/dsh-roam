/**
 * PostgreSQL 装配：多机部署时控制面必须用这一套。
 *
 * 只要有一个依赖留在进程内存，两台机器就会各算各的：
 *   - 文档存储走内存   → 数据不共享
 *   - 幂等表走内存     → 同一 Idempotency-Key 重复执行（缺口 1）
 *   - 输入仲裁走内存   → 同一 inputId 重复受理（缺口 2）
 *
 * 因此这里是"要么全走库、要么别号称多机"。用法：
 *
 *   const { options, close } = await createPgRuntimeOptions(process.env.DATABASE_URL!)
 *   const server = buildServer(options)
 *   ...
 *   await close()
 */
import {
  PgIdempotencyStore,
  PgInputArbiter,
  PgOutbox,
  PgUnitOfWork,
  systemClock,
} from '../../../packages/kernel/src/index.ts';
import { PgDocumentStore } from '../../../packages/store/src/index.ts';
import type { RuntimeOptions } from './runtime.ts';

export interface PgLike {
  query(sql: string, params?: unknown[]): Promise<{ rows: any[]; rowCount: number | null }>;
  end(): Promise<void>;
}

export async function createPgRuntimeOptions(
  connectionString: string,
  options: { applicationName?: string } = {},
): Promise<{
  options: RuntimeOptions;
  pool: PgLike;
  close(): Promise<void>;
}> {
  const pg: any = await import('pg');
  const pool: any = new pg.default.Pool({
    connectionString,
    max: 10,
    connectionTimeoutMillis: 3000,
    // 连接打上标签：pg_stat_activity 里能按服务筛，测试也能只查自己这一批连接
    application_name: options.applicationName ?? 'dsh-roam-api',
  });

  // 先探活：连不上要立刻失败，不能等到第一个请求才报错
  const probe = await pool.connect();
  probe.release();

  const clock = systemClock;
  return {
    options: {
      clock,
      store: new PgDocumentStore(pool),
      idempotency: new PgIdempotencyStore(pool, clock),
      arbiter: new PgInputArbiter(pool, clock),
      outbox: new PgOutbox(pool, clock),
      // 写请求整体一个事务：幂等记录、业务写入、事件同生共死
      unitOfWork: new PgUnitOfWork(pool),
    },
    pool,
    async close() {
      await pool.end();
    },
  };
}

/** 环境变量开关：ROAM_STORE=pg 且存在 DATABASE_URL 时才启用 PostgreSQL 模式 */
export function shouldUsePg(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.ROAM_STORE === 'pg' && Boolean(env.DATABASE_URL);
}
