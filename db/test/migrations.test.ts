import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { lintDdl, parseIndexes, parseTables } from './ddl.ts';
import { MACHINES } from '../../packages/state-machines/src/index.ts';

const here = dirname(fileURLToPath(import.meta.url));
const migrationsDir = resolve(here, '../migrations');
const files = readdirSync(migrationsDir)
  .filter((f) => f.endsWith('.sql'))
  .sort();
const sql = files.map((f) => readFileSync(join(migrationsDir, f), 'utf8')).join('\n');

describe('迁移文件结构', () => {
  test('迁移文件按序号命名且非空', () => {
    assert.ok(files.length >= 2);
    files.forEach((f, i) => {
      assert.match(f, /^\d{4}_[a-z0-9_]+\.sql$/);
      if (i > 0) assert.ok(f > files[i - 1], '文件名必须递增，保证执行顺序确定');
    });
  });

  test('DDL 静态检查无错误（主键/外键/TIMESTAMPTZ/命名/tenant 列）', () => {
    const issues = lintDdl(sql).filter((i) => i.severity === 'error');
    assert.deepEqual(issues, [], issues.map((i) => `${i.table ?? '-'}: ${i.message}`).join('\n'));
  });

  test('核心表齐备', () => {
    const names = new Set(parseTables(sql).map((t) => t.name));
    for (const required of [
      'workspace',
      'resource',
      'resource_binding',
      'acl_grant',
      'root_task',
      'task_attempt',
      'side_effect',
      'host',
      'runtime',
      'interaction',
      'interaction_decision',
      'delegation',
      'credential_lease',
      'device',
      'media_object',
      'outbox_event',
      'inbox_consumption',
      'idempotency_record',
      'audit_event',
    ]) {
      assert.ok(names.has(required), `缺少表 ${required}`);
    }
  });
});

describe('数据库约束与状态机一致', () => {
  const tables = parseTables(sql);
  const byName = new Map(tables.map((t) => [t.name, t]));

  const stateColumnMap: Array<[string, string, readonly string[]]> = [
    ['workspace', 'lifecycle', MACHINES.Workspace.states],
    ['resource', 'lifecycle', MACHINES.Resource.states],
    ['host', 'status', MACHINES.Host.states],
    ['runtime', 'status', MACHINES.Runtime.states],
    ['root_task', 'state', MACHINES.RootTask.states],
    ['interaction', 'status', MACHINES.Interaction.states],
    ['side_effect', 'state', MACHINES.SideEffect.states],
    ['media_object', 'state', MACHINES.Media.states],
    ['delegation', 'status', MACHINES.Delegation.states],
    ['credential_lease', 'status', MACHINES.CredentialLease.states],
    ['device', 'status', MACHINES.Device.states],
  ];

  for (const [table, column, states] of stateColumnMap) {
    test(`${table}.${column} 的 CHECK 取值与状态机完全一致`, () => {
      const def = byName.get(table);
      assert.ok(def, `缺少表 ${table}`);
      const check = def.checks.find(
        (c) => c.values && new RegExp(`^${column}\\b`).test(c.expression.trim()),
      );
      assert.ok(check, `${table} 缺少 ${column} 的 IN 检查`);
      assert.deepEqual(
        [...(check.values ?? [])].sort(),
        [...states].sort(),
        `数据库与状态机不一致：${table}.${column}`,
      );
    });
  }

  test('outbox 的聚合版本唯一约束存在（乱序最后防线）', () => {
    const def = byName.get('outbox_event');
    assert.ok(def);
    const hasUnique = def.uniques.some(
      (cols) => cols.length === 2 && cols[0] === 'aggregate_id' && cols[1] === 'aggregate_version',
    );
    assert.ok(hasUnique, 'outbox_event 必须有 UNIQUE(aggregate_id, aggregate_version)');
  });

  test('幂等记录主键覆盖五元组', () => {
    assert.equal(
      byName.get('idempotency_record')?.primaryKey,
      'tenant_id, principal_id, operation_id, scope_key, idempotency_key',
    );
  });

  test('任务最多一个活跃 attempt（部分唯一索引）', () => {
    const idx = parseIndexes(sql).find((i) => i.name === 'uq_task_active_attempt');
    assert.ok(idx);
    assert.equal(idx?.unique, true);
    assert.match(idx?.where ?? '', /state = 'ACTIVE'/);
  });

  test('任务最多一个活跃 Runtime 绑定（INV-03）', () => {
    const idx = parseIndexes(sql).find((i) => i.name === 'uq_runtime_active_task');
    assert.ok(idx, '缺少 uq_runtime_active_task');
    assert.equal(idx?.unique, true);
    assert.equal(idx?.table, 'runtime');
  });

  test('副作用账本按 (task, key, digest) 唯一', () => {
    const def = byName.get('side_effect');
    const hasUnique = def?.uniques.some(
      (cols) =>
        cols.includes('task_id') && cols.includes('idempotency_key') && cols.includes('request_digest'),
    );
    assert.ok(hasUnique, 'side_effect 必须唯一约束 (task_id, idempotency_key, request_digest)');
  });

  test('通知送达按 (principal, source_event, channel) 去重（NT-04）', () => {
    const def = byName.get('notification_delivery');
    const hasUnique = def?.uniques.some(
      (cols) =>
        cols.includes('principal_id') && cols.includes('source_event_id') && cols.includes('channel'),
    );
    assert.ok(hasUnique);
  });
});
