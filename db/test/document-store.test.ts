/**
 * PostgreSQL 文档存储的 SQL 形状测试：用假连接池断言语句与参数，
 * 保证在没有 Docker 的环境里也能验证仓储层（真实集成测试见 docs/roadmap.md S1）。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PgDocumentStore, type PgLike } from '../../packages/store/src/index.ts';
import { RoamError } from '../../packages/kernel/src/index.ts';

function makePool(responder: (sql: string, params: unknown[]) => { rows: any[]; rowCount?: number }) {
  const calls: Array<{ sql: string; params: unknown[] }> = [];
  const pool: PgLike = {
    async query(sql, params = []) {
      calls.push({ sql, params });
      const result = responder(sql, params);
      return { rows: result.rows, rowCount: result.rowCount ?? result.rows.length };
    },
  };
  return { pool, calls };
}

const row = {
  tenant_id: 'tenant-1',
  collection: 'task',
  id: 'task_1',
  data: { state: 'RUNNING' },
  version: '3',
  created_at: '2026-01-01T00:00:00.000Z',
  updated_at: '2026-01-02T00:00:00.000Z',
};

test('get：按租户+集合+主键查询并映射为 Document', async () => {
  const { pool, calls } = makePool(() => ({ rows: [row] }));
  const store = new PgDocumentStore(pool);
  const doc = await store.get('tenant-1', 'task', 'task_1');
  assert.equal(doc?.id, 'task_1');
  assert.equal(doc?.version, 3);
  assert.ok(calls[0].sql.includes('FROM roam_document'));
  assert.deepEqual(calls[0].params, ['tenant-1', 'task', 'task_1']);
});

test('get：不存在返回 null', async () => {
  const { pool } = makePool(() => ({ rows: [] }));
  assert.equal(await new PgDocumentStore(pool).get('t', 'c', 'x'), null);
});

test('put：带 expectedVersion 时用条件更新，冲突抛 VERSION_CONFLICT', async () => {
  const { pool, calls } = makePool((sql, params) => {
    if (sql.startsWith('INSERT')) return { rows: [], rowCount: 0 };
    return { rows: [row], rowCount: 1 };
  });
  const store = new PgDocumentStore(pool);

  await assert.rejects(
    () => store.put({ id: 'task_1', tenantId: 'tenant-1', collection: 'task', data: {}, expectedVersion: 2 }),
    (error: unknown) => error instanceof RoamError && error.code === 'VERSION_CONFLICT',
  );
  assert.ok(calls[0].sql.includes('WHERE $5::bigint IS NULL OR roam_document.version = $5::bigint'));
  assert.equal(calls[0].params[4], 2);
});

test('list：游标翻页条件下推，返回 nextCursor', async () => {
  const { pool, calls } = makePool(() => ({ rows: [row, { ...row, id: 'task_2' }] }));
  const store = new PgDocumentStore(pool);
  const result = await store.list('tenant-1', 'task', { limit: 1, orderBy: 'createdAt', direction: 'asc' });
  assert.equal(result.items.length, 1);
  assert.ok(result.nextCursor);
  assert.ok(calls[0].sql.includes('ORDER BY created_at ASC'));
  assert.ok(calls[0].sql.includes('LIMIT $3'));
});

test('list：filter 转成 jsonb 包含条件', async () => {
  const { pool, calls } = makePool(() => ({ rows: [] }));
  await new PgDocumentStore(pool).list('tenant-1', 'task', { filter: { state: 'RUNNING' } });
  assert.ok(calls[0].sql.includes('data @> $3::jsonb'));
  assert.equal(calls[0].params[2], JSON.stringify({ state: 'RUNNING' }));
});

test('delete 与 count 走同表并按租户隔离', async () => {
  const { pool, calls } = makePool((sql) => (sql.startsWith('SELECT count') ? { rows: [{ n: 7 }] } : { rows: [], rowCount: 1 }));
  const store = new PgDocumentStore(pool);
  assert.equal(await store.delete('tenant-1', 'task', 'task_1'), true);
  assert.equal(await store.count('tenant-1', 'task', { state: 'RUNNING' }), 7);
  assert.ok(calls[0].sql.startsWith('DELETE FROM roam_document'));
  assert.ok(calls[1].sql.startsWith('SELECT count(*)'));
  assert.deepEqual(calls[0].params, ['tenant-1', 'task', 'task_1']);
});
