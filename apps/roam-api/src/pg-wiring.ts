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

  /**
   * PG 重启会把空闲连接踢掉（"terminating connection due to administrator command"）。
   * 这类错误是 pool 上异步抛的，没有监听器时 Node 会当成未捕获异常直接退出进程——
   * 实测：docker stop 一停 PG，整个控制面进程就没了，健康检查也没机会报 503。
   * 所以这里必须接住：记录日志、让进程活着，由 /healthz 如实报 degraded，
   * PG 回来之后连接池自己重连。
   */
  let poolErrorCount = 0;
  pool.on('error', (error: Error) => {
    poolErrorCount += 1;
    console.warn(`[roam-api] PG 连接池报错（第 ${poolErrorCount} 次，进程继续运行）：${error?.message ?? error}`);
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
