/**
 * 事务与并发护栏测试（需要真实 PostgreSQL）。
 *
 * 这些测试针对的是**看不见的**错误——不会让接口报错，只会让数据悄悄不对：
 *   1. 事务没生效（语句散落在不同连接上）
 *   2. 事务残留（idle in transaction 泄漏连接、持锁不放）
 *   3. 多副本抢同一批事件（重复投递）
 *   4. 同 Session 并发提交抢到同一个 arbSeq（乱序）
 *
 * 单机功能测试永远发现不了这四类问题，只能靠观测和并发去逼。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

const DATABASE_URL = process.env.DATABASE_URL ?? '';
const skip = DATABASE_URL ? false : '未设置 DATABASE_URL（npm run db:up 后设置即可）';

let pg: any = null;
if (DATABASE_URL) pg = await import('pg');

function tenantOf(tag: string): string {
  return `${tag}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

function makePool(max = 6, applicationName = `roam-conn-${Math.random().toString(36).slice(2, 8)}`): any {
  return new pg.default.Pool({ connectionString: DATABASE_URL, max, application_name: applicationName });
}

async function withClient(fn: (client: any) => Promise<void>): Promise<void> {
  const client = new pg.default.Client({ connectionString: DATABASE_URL, connectionTimeoutMillis: 3000 });
  await client.connect();
  try {
    await fn(client);
  } finally {
    await client.end().catch(() => {});
  }
}

/**
 * 当前库里是否有挂着的事务（泄漏连接、持锁不放的第一现场）。
 *
 * 必须按 application_name 过滤：pg_stat_activity 是**整库**视角，
 * 而测试文件是并行进程，别人正常持有的连接会被误判成"泄漏"。
 */
async function idleInTransaction(client: any, applicationName?: string): Promise<number> {
  const { rows } = applicationName
    ? await client.query(
        `SELECT count(*)::int AS n FROM pg_stat_activity
          WHERE state = 'idle in transaction' AND datname = current_database() AND application_name = $1`,
        [applicationName],
      )
    : await client.query(
        `SELECT count(*)::int AS n FROM pg_stat_activity
          WHERE state = 'idle in transaction' AND datname = current_database()`,
      );
  return Number(rows[0].n);
}

test('UnitOfWork：同一事务里所有语句走同一条连接', { skip }, async () => {
  const { PgUnitOfWork, PgIdempotencyStore } = await import('../../packages/kernel/src/index.ts');
  const { PgDocumentStore } = await import('../../packages/store/src/index.ts');

  const pool = makePool(2);
  const uow = new PgUnitOfWork(pool);
  const store = new PgDocumentStore(pool);
  const idempotency = new PgIdempotencyStore(pool);
  const tenantId = tenantOf('pid');

  try {
    await uow.run(async () => {
      const a = await pool.query('SELECT pg_backend_pid() AS pid');
      await store.put({ id: 'doc-1', tenantId, collection: 'tx_probe', data: { x: 1 } });
      await idempotency.begin(
        { tenantId, principalId: 'p1', operationId: 'op', scopeKey: 's', idempotencyKey: 'k-1' },
        'sha256:aaa',
      );
      const b = await pool.query('SELECT pg_backend_pid() AS pid');

      // 池是 2 条连接：如果不是同一条，pid 基本必然不同
      assert.equal(
        a.rows[0].pid,
        b.rows[0].pid,
        '事务内的语句必须落在同一条连接上，否则事务等于没开',
      );
    });
  } finally {
    await pool.end();
  }
});

test('UnitOfWork：回滚后什么都不留，提交后全都在', { skip }, async () => {
  const { PgUnitOfWork } = await import('../../packages/kernel/src/index.ts');
  const { PgDocumentStore } = await import('../../packages/store/src/index.ts');

  const pool = makePool(2);
  const uow = new PgUnitOfWork(pool);
  const store = new PgDocumentStore(pool);
  const committed = tenantOf('commit');
  const rolledBack = tenantOf('rollback');

  try {
    await uow.run(async () => {
      await store.put({ id: 'doc-1', tenantId: committed, collection: 'tx_probe', data: { ok: true } });
    });

    await assert.rejects(
      () =>
        uow.run(async () => {
          await store.put({ id: 'doc-1', tenantId: rolledBack, collection: 'tx_probe', data: { ok: false } });
          throw new Error('中途失败');
        }),
      /中途失败/,
    );

    const { rows } = await pool.query(
      `SELECT tenant_id FROM roam_document WHERE tenant_id = ANY($1::text[])`,
      [[committed, rolledBack]],
    );
    assert.deepEqual(rows.map((r: any) => r.tenant_id), [committed], '回滚的租户不应留下任何行');
  } finally {
    await pool.end();
  }
});

test('UnitOfWork：嵌套调用复用外层事务，内层不会提前提交', { skip }, async () => {
  const { PgUnitOfWork } = await import('../../packages/kernel/src/index.ts');
  const { PgDocumentStore } = await import('../../packages/store/src/index.ts');

  const pool = makePool(2);
  const uow = new PgUnitOfWork(pool);
  const store = new PgDocumentStore(pool);
  const tenantId = tenantOf('nested');

  try {
    // 内层 run 如果自己 BEGIN/COMMIT，外层回滚就撤不掉内层的写入
    await assert.rejects(
      () =>
        uow.run(async () => {
          await uow.run(async () => {
            await store.put({ id: 'inner', tenantId, collection: 'tx_probe', data: { layer: 'inner' } });
          });
          throw new Error('外层失败');
        }),
      /外层失败/,
    );

    const { rows } = await pool.query('SELECT count(*)::int AS n FROM roam_document WHERE tenant_id = $1', [tenantId]);
    assert.equal(rows[0].n, 0, '内层写入必须随外层一起回滚');
  } finally {
    await pool.end();
  }
});

test('事务不残留：一批请求跑完后没有 idle in transaction', { skip }, async () => {
  const { buildServer } = await import('../../apps/roam-api/src/server.ts');
  const { createPgRuntimeOptions } = await import('../../apps/roam-api/src/pg-wiring.ts');

  // 只统计自己这一批连接：整库视角会把并行测试进程的正常连接误判成泄漏
  const applicationName = `roam-leak-${Math.random().toString(36).slice(2, 8)}`;
  const { options, close } = await createPgRuntimeOptions(DATABASE_URL, { applicationName });
  const server = buildServer(options);
  await server.ready();
  const tenantId = tenantOf('leak');

  try {
    for (let i = 0; i < 5; i += 1) {
      const response = await server.inject({
        method: 'POST',
        url: '/api/roam/v1/workspace-templates',
        headers: {
          authorization: 'Bearer t',
          'x-tenant-id': tenantId,
          'x-principal-id': 'p1',
          'x-device-id': 'd1',
          'x-scopes': '*',
          'idempotency-key': `leak-key-${String(i).padStart(4, '0')}`,
        },
        payload: { name: `模板 ${i}` },
      });
      assert.equal(response.statusCode, 201);
    }

    await withClient(async (client) => {
      assert.equal(await idleInTransaction(client, applicationName), 0, '请求结束后不应有悬挂事务（会一直持锁、吃连接）');
    });
  } finally {
    await server.close();
    await close();
  }
});

test('Outbox 抢占用租约：两个消费者拿到互不重叠的事件', { skip }, async () => {
  const { PgOutbox, PgUnitOfWork, createEvent, FixedClock } = await import('../../packages/kernel/src/index.ts');

  const pool = makePool(4);
  const outbox = new PgOutbox(pool);
  const uow = new PgUnitOfWork(pool);
  const tenantId = tenantOf('claim');
  const clock = new FixedClock('2026-12-27T00:00:00.000Z');

  try {
    for (let i = 0; i < 4; i += 1) {
      await outbox.append(
        createEvent(
          {
            eventType: 'roam.task.changed',
            tenantId,
            aggregateType: 'task',
            aggregateId: `task-${tenantId}-${i}`,
            aggregateVersion: 1,
            payload: { i },
          },
          clock,
        ),
      );
    }

    // 两个"副本"各抢 2 条（顺序执行也是安全的：靠租约，不只靠 SKIP LOCKED）
    const a = await uow.run(() => outbox.claim({ limit: 2, owner: 'replica-a', tenantId }));
    const b = await uow.run(() => outbox.claim({ limit: 2, owner: 'replica-b', tenantId }));

    const ids = new Set([...a, ...b].map((e) => e.eventId));
    assert.equal(ids.size, 4, `两个消费者不能抢到同一条事件，实际去重后 ${ids.size} 条`);
    assert.equal(a.length, 2);
    assert.equal(b.length, 2);

    // 租约未过期之前，第三轮抢不到任何东西
    const c = await uow.run(() => outbox.claim({ limit: 5, owner: 'replica-c', tenantId }));
    assert.equal(c.length, 0, '租约期内其他副本不应重复领取');

    // 处理完之后标记已发布，租约释放
    for (const event of [...a, ...b]) await outbox.markPublished(event.eventId);
    const afterPublish = await uow.run(() => outbox.claim({ limit: 5, owner: 'replica-c', tenantId }));
    assert.equal(afterPublish.length, 0, '已发布的事件不应再被领取');

    await withClient(async (client) => {
      const { rows } = await client.query(
        `SELECT sum(attempts)::int AS tries, count(*)::int AS n,
                count(lease_owner)::int AS leased
           FROM outbox_event WHERE tenant_id = $1`,
        [tenantId],
      );
      assert.equal(rows[0].n, 4);
      assert.equal(rows[0].tries, 4, '每条事件恰好被抢一次');
      assert.equal(rows[0].leased, 0, '标记发布后租约必须清空');
    });
  } finally {
    await pool.end();
  }
});

test('Outbox 租约过期后可被接手（消费者崩溃不至于让事件永久卡住）', { skip }, async () => {
  const { PgOutbox, PgUnitOfWork, createEvent, FixedClock } = await import('../../packages/kernel/src/index.ts');

  const pool = makePool(4);
  const outbox = new PgOutbox(pool);
  const uow = new PgUnitOfWork(pool);
  const tenantId = tenantOf('lease');
  const clock = new FixedClock('2026-12-27T00:00:00.000Z');

  try {
    await outbox.append(
      createEvent(
        {
          eventType: 'roam.task.changed',
          tenantId,
          aggregateType: 'task',
          aggregateId: `task-${tenantId}`,
          aggregateVersion: 1,
          payload: {},
        },
        clock,
      ),
    );

    const first = await uow.run(() => outbox.claim({ limit: 1, owner: 'replica-a', leaseMs: 50, tenantId }));
    assert.equal(first.length, 1);

    const tooEarly = await uow.run(() => outbox.claim({ limit: 1, owner: 'replica-b', tenantId }));
    assert.equal(tooEarly.length, 0, '租约期内不能抢');

    await new Promise((resolve) => setTimeout(resolve, 80));

    const afterExpiry = await uow.run(() => outbox.claim({ limit: 1, owner: 'replica-b', tenantId }));
    assert.equal(afterExpiry.length, 1, '租约过期后必须能被接手');
  } finally {
    await pool.end();
  }
});

test('输入仲裁并发：同 Session 两个连接同时提交，arbSeq 不重复', { skip }, async () => {
  const { PgInputArbiter } = await import('../../packages/kernel/src/index.ts');

  const applicationName = `roam-arb-${Math.random().toString(36).slice(2, 8)}`;
  const pool = makePool(6, applicationName);
  const arbiter = new PgInputArbiter(pool);
  const tenantId = tenantOf('arbc');
  const sessionId = `sess-${tenantId}`;

  try {
    const results = await Promise.all(
      Array.from({ length: 5 }, (_, i) =>
        arbiter.submit({
          sessionId,
          tenantId,
          inputId: `in-${tenantId}-${i}`,
          deviceId: `d${i}`,
          principalId: 'p1',
          clientSequence: i,
          payloadDigest: `sha256:${i}`,
        }),
      ),
    );

    const accepted = results.filter((r) => r.kind === 'accepted');
    assert.equal(accepted.length, 5, '五个不同 inputId 都应被受理');
    const seqs = accepted.map((r: any) => r.record.arbSeq).sort((x, y) => x - y);
    assert.deepEqual(seqs, [1, 2, 3, 4, 5], `arbSeq 必须是 1..5 不重不漏，实际 ${seqs.join(',')}`);

    await withClient(async (client) => {
      assert.equal(await idleInTransaction(client, applicationName), 0, '仲裁结束后不应留下悬挂事务');
    });
  } finally {
    await pool.end();
  }
});

test('幂等并发：同一 key 两个连接同时提交，只有一个 proceed', { skip }, async () => {
  const { PgIdempotencyStore } = await import('../../packages/kernel/src/index.ts');

  const pool = makePool(4);
  const store = new PgIdempotencyStore(pool);
  const tenantId = tenantOf('idemc');
  const scope = {
    tenantId,
    principalId: 'p1',
    operationId: 'createTemplate',
    scopeKey: 's=1',
    idempotencyKey: 'same-key',
  };

  try {
    const [first, second] = await Promise.all([
      store.begin(scope, 'sha256:aaa'),
      store.begin(scope, 'sha256:aaa'),
    ]);

    const proceeds = [first, second].filter((r) => r.kind === 'proceed');
    const others = [first, second].filter((r) => r.kind !== 'proceed');
    assert.equal(proceeds.length, 1, '同一 key 并发只能有一个执行者');
    assert.equal(others.length, 1);
    assert.ok(
      ['in_flight', 'replay'].includes(others[0].kind),
      `另一个必须是 in_flight 或 replay，实际 ${others[0].kind}`,
    );
  } finally {
    await pool.end();
  }
});
