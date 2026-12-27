/**
 * Outbox 映射与接线测试（不依赖数据库）。
 *
 * 这里验的是"哪些请求该产生事件、事件长什么样"；PG 落库由 db/test 与多机测试覆盖。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FixedClock } from '../../../packages/kernel/src/index.ts';
import { toOutboxEvent } from '../src/outbox-mapping.ts';
import { buildRuntime } from '../src/runtime.ts';

const T0 = new FixedClock('2026-12-27T00:00:00.000Z');

test('映射：2xx 且带 data.id 的写操作产生事件，族按路径首段决定', () => {
  const event = toOutboxEvent(
    {
      operationId: 'createWorkspaceTemplate',
      path: '/workspace-templates',
      tenantId: 't1',
      principalId: 'p1',
      deviceId: 'd1',
      status: 201,
      responseBody: { data: { id: 'tpl_1', version: 3 } },
    },
    T0,
  );

  assert.ok(event);
  assert.equal(event.eventType, 'roam.workspace.changed');
  assert.equal(event.aggregateId, 'tpl_1');
  assert.equal(event.aggregateVersion, 3, '版本应取文档 version');
  assert.equal(event.tenantId, 't1');
  assert.deepEqual(Object.keys(event.payload).sort(), ['deviceId', 'operationId', 'resourceId', 'status']);
});

test('映射：GET、错误状态、无 id、未知路径一律不发事件', () => {
  const base = {
    operationId: 'x',
    path: '/workspace-templates',
    tenantId: 't1',
    principalId: 'p1',
    deviceId: 'd1',
    status: 201,
    responseBody: { data: { id: 'tpl_1', version: 1 } },
  };
  assert.equal(toOutboxEvent({ ...base, status: 404 }, T0), null, '错误状态不发');
  assert.equal(toOutboxEvent({ ...base, responseBody: { data: { name: '没有 id' } } }, T0), null, '无聚合 id 不发');
  assert.equal(toOutboxEvent({ ...base, path: '/unknown-thing' }, T0), null, '未知路径不发');
  assert.equal(toOutboxEvent({ ...base, responseBody: { data: null } }, T0), null, '空 data 不发');
});

test('接线：POST 成功后 Outbox 里有一条事件，重复提交（幂等回放）不再追加', async () => {
  const { runtime, deps } = buildRuntime({ clock: T0 });
  const headers = {
    authorization: 'Bearer t',
    'x-tenant-id': 'tenant-ob',
    'x-principal-id': 'p1',
    'x-device-id': 'd1',
    'x-scopes': '*',
    'idempotency-key': 'idem-outbox-0001',
  };

  const first = await runtime.handle({
    method: 'POST',
    path: '/workspace-templates',
    query: {},
    headers,
    body: { name: '事件模板' },
  });
  assert.equal(first.status, 201);

  const pendingAfterFirst = await deps.outbox.pending();
  assert.equal(pendingAfterFirst.length, 1, '写成功应产生一条事件');
  assert.equal(pendingAfterFirst[0].eventType, 'roam.workspace.changed');

  // 同一幂等键重放：响应返回第一次结果，但不该再写一条事件
  const replay = await runtime.handle({
    method: 'POST',
    path: '/workspace-templates',
    query: {},
    headers,
    body: { name: '事件模板' },
  });
  assert.equal(replay.status, 201);
  const pendingAfterReplay = await deps.outbox.pending();
  assert.equal(pendingAfterReplay.length, 1, '幂等回放不能重复发事件');
});

test('接线：Outbox 写失败不影响业务响应，但错误会被记录', async () => {
  const { runtime, outboxErrors } = buildRuntime({
    clock: T0,
    outbox: {
      async append() {
        throw new Error('outbox 挂了');
      },
      async pending() {
        return [];
      },
      async markPublished() {},
      async recordAttempt() {
        return 0;
      },
    },
  });

  const response = await runtime.handle({
    method: 'POST',
    path: '/workspace-templates',
    query: {},
    headers: {
      authorization: 'Bearer t',
      'x-tenant-id': 'tenant-ob2',
      'x-principal-id': 'p1',
      'x-scopes': '*',
      'idempotency-key': 'idem-outbox-0002',
    },
    body: { name: 'Outbox 故障模板' },
  });

  assert.equal(response.status, 201, '业务请求不能被事件写入失败拖垮');
  assert.equal(outboxErrors.length, 1, '事件写失败必须被记录，不能静默');
  assert.match(String((outboxErrors[0] as Error).message), /outbox 挂了/);
});

test('接线：配了请求级事务时，事件写失败必须让整个请求失败（而不是静默丢数据）', async () => {
  let committed = false;
  const { runtime } = buildRuntime({
    clock: T0,
    outbox: {
      async append() {
        throw new Error('outbox 挂了');
      },
      async pending() {
        return [];
      },
      async markPublished() {},
      async recordAttempt() {
        return 0;
      },
    },
    unitOfWork: {
      async run(work) {
        const result = await work();
        committed = true;
        return result;
      },
    },
  });

  const response = await runtime.handle({
    method: 'POST',
    path: '/workspace-templates',
    query: {},
    headers: {
      authorization: 'Bearer t',
      'x-tenant-id': 'tenant-ob3',
      'x-principal-id': 'p1',
      'x-scopes': '*',
      'idempotency-key': 'idem-outbox-0003',
    },
    body: { name: '事务内事件失败' },
  });

  assert.equal(response.status, 500, '事务内事件写失败必须向上抛，让事务回滚');
  assert.equal(committed, false, '不能提交一个"业务写了但事件没写"的事务');
});
