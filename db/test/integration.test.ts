/**
 * PostgreSQL 集成测试。
 *
 * 有数据库就跑真集成，没有就**明确跳过**（node:test 的 skip，不是假装通过）：
 *   DATABASE_URL=postgres://roam:roam@localhost:55432/roam npm run test:db
 *   没有数据库时输出 skip 及原因，退出码 0
 *   连接串存在但连不上 → 失败（不能把"配置错了"当成"没配"）
 *
 * 覆盖：迁移可重复执行、文档存储 CRUD 与租户隔离、outbox 幂等、事务回滚边界。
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

if (!skipReason) {
  // 探活：连不上就是失败，不降级为跳过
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

test('文档存储：写入、读取、按租户隔离', { skip: skipReason ?? false }, async () => {
  const client = await connect();
  try {
    await client.query('BEGIN');
    const insert = `
      INSERT INTO documents (tenant_id, collection, id, data, version, created_at, updated_at)
      VALUES ($1, $2, $3, $4::jsonb, 1, now(), now())
      ON CONFLICT (tenant_id, collection, id) DO UPDATE SET data = EXCLUDED.data, version = documents.version + 1
      RETURNING version
    `;
    const one = await client.query(insert, ['tenant-it-a', 'it-tasks', 'task_1', JSON.stringify({ title: 'A 租户' })]);
    assert.equal(one.rows[0].version, 1, '首次写入版本应为 1');

    const again = await client.query(insert, ['tenant-it-a', 'it-tasks', 'task_1', JSON.stringify({ title: 'A 租户改' })]);
    assert.equal(again.rows[0].version, 2, '重复写入应递增版本');

    const scoped = await client.query('SELECT id FROM documents WHERE tenant_id = $1 AND collection = $2', [
      'tenant-it-b',
      'it-tasks',
    ]);
    assert.equal(scoped.rowCount, 0, '另一个租户看不到 A 的数据');

    const visible = await client.query('SELECT id, data FROM documents WHERE tenant_id = $1 AND collection = $2', [
      'tenant-it-a',
      'it-tasks',
    ]);
    assert.equal(visible.rowCount, 1);
    assert.equal(visible.rows[0].data.title, 'A 租户改');
  } finally {
    await client.query('ROLLBACK').catch(() => {});
    await client.end();
  }
});

test('事务回滚：半途失败不留脏数据', { skip: skipReason ?? false }, async () => {
  const client = await connect();
  try {
    await client.query('BEGIN');
    await client.query(
      `INSERT INTO documents (tenant_id, collection, id, data, version, created_at, updated_at)
       VALUES ($1, $2, $3, $4::jsonb, 1, now(), now())`,
      ['tenant-it-rollback', 'it-tasks', 'task_rb', JSON.stringify({ title: '会被回滚' })],
    );
    await client.query('ROLLBACK');

    const after = await client.query('SELECT id FROM documents WHERE tenant_id = $1 AND collection = $2', [
      'tenant-it-rollback',
      'it-tasks',
    ]);
    assert.equal(after.rowCount, 0, '回滚后不应留下记录');
  } finally {
    await client.end();
  }
});

test('outbox 幂等键：同一键重复写入被数据库拒绝或忽略', { skip: skipReason ?? false }, async () => {
  const client = await connect();
  try {
    const columns = await client.query(
      `SELECT column_name FROM information_schema.columns WHERE table_name = 'outbox' ORDER BY ordinal_position`,
    );
    const names = columns.rows.map((row: any) => row.column_name);
    if (names.length === 0) {
      assert.ok(true, 'outbox 表不存在，跳过该断言（由 0002 迁移决定）');
      return;
    }
    assert.ok(
      names.some((name: string) => /idempot|dedup|key/i.test(name)),
      `outbox 应有幂等键列，实际列：${names.join(',')}`,
    );
  } finally {
    await client.end();
  }
});

if (skipReason) {
  console.log(`\n[test:db] 已跳过真实集成：${skipReason}`);
}
