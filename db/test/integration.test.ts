/**
 * PostgreSQL 集成测试（真实数据库）。
 *
 * 有数据库就跑真集成，没有就**明确跳过**（node:test 的 skip，不是假装通过）：
 *   DATABASE_URL=postgres://roam:roam@localhost:55432/roam npm run test:db
 *   连接串存在但连不上 → 失败（不能把"配置错了"当成"没配"）
 *
 * 这一版改成**测真实实现**，不再手写 SQL 猜表名：
 * 之前那些断言写的是 `documents` / `outbox`，而迁移建的是 `roam_document` / `outbox_event`，
 * 因为没有数据库、测试一直 skip，所以这个不一致藏了很久。手写 SQL 的测试只能证明
 * "我以为的表长这样"，跑真实 `PgDocumentStore` 才能证明"代码和迁移对得上"。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

const DATABASE_URL = process.env.DATABASE_URL ?? '';

let pg: any = null;
let skipReason: string | null = null;

if (!DATABASE_URL) {
  skipReason = '未设置 DATABASE_URL（可用 npm run db:up 起本地 PostgreSQL；默认端口 55432）';
} else {
  try {
    pg = await import('pg');
  } catch {
    skipReason = '缺少依赖 pg（npm install pg）';
  }
}

async function connect(): Promise<any> {
  if (!pg) throw new Error('pg 未加载');
  const client = new pg.default.Client({ connectionString: DATABASE_URL, connectionTimeoutMillis: 3000 });
  await client.connect();
  return client;
}

/** 每个用例用独立租户，避免互相污染，也避免依赖执行顺序 */
const tenantOf = (name: string) => `it-${name}-${Date.now().toString(36)}`;

if (!skipReason) {
  let probe: any = null;
  try {
    probe = await connect();
  } catch (error) {
    throw new Error(`DATABASE_URL 已设置但连不上：${String((error as Error).message)}`);
  } finally {
    if (probe) await probe.end().catch(() => {});
  }
}

test('迁移可重复执行（幂等）', { skip: skipReason ?? false }, async () => {
  const { execFileSync } = await import('node:child_process');
  const run = () =>
    execFileSync(process.execPath, ['db/migrate.mjs'], {
      env: { ...process.env, DATABASE_URL },
      encoding: 'utf8',
      stdio: 'pipe',
    });
  const first = run();
  const second = run();
  assert.match(String(first) + String(second), /迁移|migration/i);
  assert.doesNotMatch(second, /checksum .*(不一致|mismatch)/i);
});

test('文档存储（真实 PgDocumentStore）：写入、读取、按租户隔离', { skip: skipReason ?? false }, async () => {
  const { PgDocumentStore } = await import('../../packages/store/src/index.ts');
  const client = await connect();
  try {
    const store = new PgDocumentStore(client);
    const tenantA = tenantOf('a');
    const tenantB = tenantOf('b');

    const first = await store.put({
      id: 'task_1',
      tenantId: tenantA,
      collection: 'it_task',
      data: { title: 'A 租户' },
    });
    assert.equal(first.version, 1, '首次写入版本应为 1');
    assert.ok(first.createdAt, '应回填 createdAt');

    const second = await store.put({
      id: 'task_1',
      tenantId: tenantA,
      collection: 'it_task',
      data: { title: 'A 租户改' },
    });
    assert.equal(second.version, 2, '重复写入应递增版本');

    const read = await store.get(tenantA, 'it_task', 'task_1');
    assert.equal(read?.data.title, 'A 租户改');

    assert.equal(await store.get(tenantB, 'it_task', 'task_1'), null, '另一个租户读不到 A 的数据');
    const bList = await store.list(tenantB, 'it_task');
    assert.equal(bList.items.length, 0, '另一个租户列表为空');

    const aList = await store.list(tenantA, 'it_task', { filter: { title: 'A 租户改' } });
    assert.equal(aList.items.length, 1, 'jsonb 过滤应命中');

    assert.equal(await store.count(tenantA, 'it_task'), 1);
    assert.equal(await store.delete(tenantA, 'it_task', 'task_1'), true);
    assert.equal(await store.get(tenantA, 'it_task', 'task_1'), null);
  } finally {
    await client.end();
  }
});

test('版本冲突：expectedVersion 过期时抛 VERSION_CONFLICT 且不覆盖数据', { skip: skipReason ?? false }, async () => {
  const { PgDocumentStore } = await import('../../packages/store/src/index.ts');
  const client = await connect();
  try {
    const store = new PgDocumentStore(client);
    const tenantId = tenantOf('conflict');

    await store.put({ id: 'doc_1', tenantId, collection: 'it_doc', data: { name: 'v1' } });
    const updated = await store.put({
      id: 'doc_1',
      tenantId,
      collection: 'it_doc',
      data: { name: 'v2' },
      expectedVersion: 1,
    });
    assert.equal(updated.version, 2);

    await assert.rejects(
      () =>
        store.put({ id: 'doc_1', tenantId, collection: 'it_doc', data: { name: '冲突写' }, expectedVersion: 1 }),
      (error: any) => error.code === 'VERSION_CONFLICT',
      '过期版本必须被拒绝',
    );

    const current = await store.get(tenantId, 'it_doc', 'doc_1');
    assert.equal(current?.data.name, 'v2', '拒绝后不能把新值写进去');
  } finally {
    await client.end();
  }
});

test('事务回滚：半途失败不留脏数据', { skip: skipReason ?? false }, async () => {
  const { PgDocumentStore } = await import('../../packages/store/src/index.ts');
  const client = await connect();
  const tenantId = tenantOf('rollback');
  try {
    const store = new PgDocumentStore(client);
    await client.query('BEGIN');
    await store.put({ id: 'doc_rb', tenantId, collection: 'it_doc', data: { name: '会被回滚' } });
    await client.query('ROLLBACK');

    assert.equal(await store.get(tenantId, 'it_doc', 'doc_rb'), null, '回滚后不应留下记录');
  } finally {
    await client.end();
  }
});

test('outbox_event：同聚合同版本只能有一条，重复插入被数据库拒绝', { skip: skipReason ?? false }, async () => {
  const client = await connect();
  try {
    const insert = `INSERT INTO outbox_event
      (event_id, aggregate_type, aggregate_id, aggregate_version, event_type, schema_version, tenant_id, payload)
      VALUES ($1, $2, $3, $4, $5, '1.0', $6, $7::jsonb)`;
    // 每次运行都用新聚合与事件 id：否则第二次跑测试会撞上一轮的 event_id 主键
    const suffix = Math.random().toString(36).slice(2, 8);
    const aggregateId = `it_agg_${suffix}`;
    const tenantId = tenantOf('outbox');
    const eventId = (tag: string) => `evt_${suffix}_${tag}`;

    await client.query(insert, [eventId('a'), 'task', aggregateId, 1, 'roam.task.created', tenantId, JSON.stringify({ a: 1 })]);

    await assert.rejects(
      () =>
        client.query(insert, [
          eventId('b'),
          'task',
          aggregateId,
          1,
          'roam.task.created',
          tenantId,
          JSON.stringify({ a: 2 }),
        ]),
      (error: any) => error.code === '23505',
      '同 (aggregate_id, aggregate_version) 重复插入必须被唯一约束拒绝',
    );

    await assert.rejects(
      () => client.query(insert, [eventId('c'), 'task', aggregateId, 2, 'task.created', tenantId, JSON.stringify({ a: 3 })]),
      (error: any) => error.code === '23514',
      'event_type 必须匹配 roam.% 的检查约束',
    );
  } finally {
    await client.end();
  }
});

test('幂等记录：同五元组重复占位被主键拒绝，不同 key 可并存', { skip: skipReason ?? false }, async () => {
  const client = await connect();
  try {
    const tenantId = tenantOf('idem');
    const insert = `INSERT INTO idempotency_record
      (tenant_id, principal_id, operation_id, scope_key, idempotency_key, request_digest, expires_at)
      VALUES ($1, 'p1', 'op1', 'scope1', $2, $3, now() + interval '1 hour')`;

    await client.query(insert, [tenantId, 'k1', 'sha256:aaaa']);
    await assert.rejects(
      () => client.query(insert, [tenantId, 'k1', 'sha256:bbbb']),
      (error: any) => error.code === '23505',
      '同幂等键重复占位必须被主键拒绝（换内容也不行）',
    );
    await client.query(insert, [tenantId, 'k2', 'sha256:cccc']);

    const rows = await client.query(
      'SELECT idempotency_key FROM idempotency_record WHERE tenant_id = $1 ORDER BY idempotency_key',
      [tenantId],
    );
    assert.deepEqual(
      rows.rows.map((row: any) => row.idempotency_key),
      ['k1', 'k2'],
    );

    await assert.rejects(
      () => client.query(insert, [tenantId, 'k3', 'plain-digest']),
      (error: any) => error.code === '23514',
      'request_digest 必须以 sha256: 开头',
    );
  } finally {
    await client.end();
  }
});

test('PgIdempotencyStore：进行中/回放/冲突/失败重试', { skip: skipReason ?? false }, async () => {
  const { PgIdempotencyStore } = await import('../../packages/kernel/src/index.ts');
  const client = await connect();
  try {
    const store = new PgIdempotencyStore(client);
    const scope = {
      tenantId: tenantOf('pgidem'),
      principalId: 'p1',
      operationId: 'createTemplate',
      scopeKey: 'ws=1',
      idempotencyKey: 'key-1',
    };

    const first = await store.begin<{ ok: boolean }>(scope, 'sha256:aaa');
    assert.equal(first.kind, 'proceed');

    // 别人正在处理：必须明确 in_flight，不能放行第二次
    const inflight = await store.begin(scope, 'sha256:aaa');
    assert.equal(inflight.kind, 'in_flight');

    if (first.kind !== 'proceed') throw new Error('unreachable');
    await first.commit({ status: 201, body: { ok: true } });

    const replay = await store.begin<{ ok: boolean }>(scope, 'sha256:aaa');
    assert.equal(replay.kind, 'replay');
    if (replay.kind === 'replay') {
      assert.equal(replay.response.status, 201);
      assert.deepEqual(replay.response.body, { ok: true });
    }

    const conflict = await store.begin(scope, 'sha256:bbb');
    assert.equal(conflict.kind, 'conflict');

    // 失败释放：abort 之后同 key 必须能重新执行（否则失败的请求永远卡在"进行中"）
    const second = await store.begin({ ...scope, idempotencyKey: 'key-2' }, 'sha256:ccc');
    if (second.kind !== 'proceed') throw new Error('应可执行');
    await second.abort();
    const retry = await store.begin({ ...scope, idempotencyKey: 'key-2' }, 'sha256:ccc');
    assert.equal(retry.kind, 'proceed');
  } finally {
    await client.end();
  }
});

test('PgIdempotencyStore：过期记录可被抢占，不会永久阻塞', { skip: skipReason ?? false }, async () => {
  const { PgIdempotencyStore } = await import('../../packages/kernel/src/index.ts');
  const client = await connect();
  try {
    const tenantId = tenantOf('pgexpire');
    const store = new PgIdempotencyStore(client);

    // 直接种一条已过期的 IN_FLIGHT 记录（模拟上次进程崩溃，没来得及 commit/abort）
    await client.query(
      `INSERT INTO idempotency_record
         (tenant_id, principal_id, operation_id, scope_key, idempotency_key, request_digest, state, expires_at)
       VALUES ($1, 'p1', 'op', 's', 'stale', 'sha256:old', 'IN_FLIGHT', now() - interval '1 minute')`,
      [tenantId],
    );

    const outcome = await store.begin(
      { tenantId, principalId: 'p1', operationId: 'op', scopeKey: 's', idempotencyKey: 'stale' },
      'sha256:new',
    );
    assert.equal(outcome.kind, 'proceed', '过期记录必须可抢占，否则一次崩溃会把该 key 永久锁死');
  } finally {
    await client.end();
  }
});

test('PgInputArbiter：同一 Session 的 arbSeq 跨节点递增，重复/改内容分别回放与冲突', { skip: skipReason ?? false }, async () => {
  const { PgInputArbiter } = await import('../../packages/kernel/src/index.ts');
  const client = await connect();
  try {
    const arbiter = new PgInputArbiter(client);
    const tenantId = tenantOf('pgarb');
    const sessionId = `sess-${tenantId}`;
    const base = { sessionId, tenantId, deviceId: 'd1', principalId: 'p1' };

    const a = await arbiter.submit({ ...base, inputId: `in_a_${tenantId}`, clientSequence: 1, payloadDigest: 'sha256:a' });
    const b = await arbiter.submit({ ...base, inputId: `in_b_${tenantId}`, clientSequence: 2, payloadDigest: 'sha256:b' });
    assert.equal(a.kind, 'accepted');
    assert.equal(b.kind, 'accepted');
    if (a.kind === 'accepted' && b.kind === 'accepted') {
      assert.equal(a.record.arbSeq, 1);
      assert.equal(b.record.arbSeq, 2, 'arbSeq 必须按 Session 单调递增');
    }

    const dup = await arbiter.submit({ ...base, inputId: `in_a_${tenantId}`, clientSequence: 1, payloadDigest: 'sha256:a' });
    assert.equal(dup.kind, 'duplicate');

    const changed = await arbiter.submit({ ...base, inputId: `in_a_${tenantId}`, clientSequence: 1, payloadDigest: 'sha256:zzz' });
    assert.equal(changed.kind, 'digest_conflict', '同 inputId 不同内容必须冲突，不能按首次内容静默受理');
  } finally {
    await client.end();
  }
});

test('outbox 唯一性按租户隔离：不同租户可用相同 aggregate_id + version', { skip: skipReason ?? false }, async () => {
  const client = await connect();
  try {
    const insert = `INSERT INTO outbox_event
        (event_id, aggregate_type, aggregate_id, aggregate_version, event_type, schema_version, tenant_id, payload, occurred_at)
      VALUES ($1, 'session', $2, 1, 'roam.session.changed', '1.0', $3, '{}'::jsonb, now())`;

    const aggregateId = `sess-${tenantOf('shared')}`;
    await client.query(insert, [`evt_${tenantOf('a')}`, aggregateId, tenantOf('tenantA')]);
    // 换一个租户、同样的 aggregate_id 与版本：必须允许（0004 之前这里会失败）
    await client.query(insert, [`evt_${tenantOf('b')}`, aggregateId, tenantOf('tenantB')]);

    const { rows } = await client.query(
      'SELECT count(*)::int AS n FROM outbox_event WHERE aggregate_id = $1',
      [aggregateId],
    );
    assert.equal(rows[0].n, 2, '两个租户各自的事件都应存在');
  } finally {
    await client.end();
  }
});

test('事务内事件写失败：整体回滚，业务数据与幂等记录都不留', { skip: skipReason ?? false }, async () => {
  const { buildServer } = await import('../../apps/roam-api/src/server.ts');
  const { createPgRuntimeOptions } = await import('../../apps/roam-api/src/pg-wiring.ts');
  const { options, close } = await createPgRuntimeOptions(process.env.DATABASE_URL!);

  // 让事件写入必然失败，观察请求整体是否回滚
  const failing = {
    async append(): Promise<void> {
      throw new Error('outbox 挂了');
    },
    async pending() {
      return [];
    },
    async markPublished() {},
    async recordAttempt() {
      return 0;
    },
  };

  const server = buildServer({ ...options, outbox: failing });
  await server.ready();

  const tenantId = tenantOf('txfail');
  const headers = {
    authorization: 'Bearer t',
    'x-tenant-id': tenantId,
    'x-principal-id': 'p1',
    'x-device-id': 'd1',
    'x-scopes': '*',
    'idempotency-key': 'tx-fail-key-0001',
  };

  const response = await server.inject({
    method: 'POST',
    url: '/api/roam/v1/workspace-templates',
    headers,
    payload: { name: '不该被提交的模板' },
  });

  assert.ok(response.statusCode >= 500, `事件写失败应让请求失败，实际 ${response.statusCode}`);

  const client = await connect();
  try {
    const docs = await client.query(
      `SELECT count(*)::int AS n FROM roam_document WHERE tenant_id = $1`,
      [tenantId],
    );
    assert.equal(docs.rows[0].n, 0, '事务回滚后不应留下业务数据');

    const idem = await client.query(
      `SELECT count(*)::int AS n FROM idempotency_record WHERE tenant_id = $1`,
      [tenantId],
    );
    assert.equal(idem.rows[0].n, 0, '幂等记录也应随事务回滚（否则重试会被当成"已完成"）');

    const outbox = await client.query(
      `SELECT count(*)::int AS n FROM outbox_event WHERE tenant_id = $1`,
      [tenantId],
    );
    assert.equal(outbox.rows[0].n, 0, '不应留下事件');
  } finally {
    await client.end();
    await server.close();
    await close();
  }
});

if (skipReason) {
  console.log(`\n[test:db] 已跳过真实集成：${skipReason}`);
}
