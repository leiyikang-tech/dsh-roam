/**
 * contextId 映射表测试：幂等、不可猜、无租户明文、跨租户拒绝。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  ContextMapper,
  ContextTenantMismatchError,
  MemoryContextStore,
  UnknownContextError,
} from '../src/context-map.ts';
import { toA2ATask, fromA2ATask, type RoamTaskState } from '../src/index.ts';

const fixedClock = () => new Date('2026-12-27T00:00:00.000Z');

function counterIds() {
  let n = 0;
  return () => `ctx_test_${String(++n).padStart(4, '0')}`;
}

test('同一 (租户, 范围, 对象) 反复转换得到同一个 contextId', async () => {
  const mapper = new ContextMapper({ clock: fixedClock, idFactory: counterIds() });
  const a = await mapper.toContextId({ tenantId: 'tenant-1', scope: 'task', scopeId: 'task_9' });
  const b = await mapper.toContextId({ tenantId: 'tenant-1', scope: 'task', scopeId: 'task_9' });
  assert.equal(a, b);
  assert.equal(a, 'ctx_test_0001');
});

test('不同租户、不同范围、不同对象各自独立', async () => {
  const mapper = new ContextMapper({ clock: fixedClock, idFactory: counterIds() });
  const t1 = await mapper.toContextId({ tenantId: 'tenant-1', scope: 'task', scopeId: 'task_9' });
  const t2 = await mapper.toContextId({ tenantId: 'tenant-2', scope: 'task', scopeId: 'task_9' });
  const s1 = await mapper.toContextId({ tenantId: 'tenant-1', scope: 'session', scopeId: 'task_9' });
  assert.notEqual(t1, t2);
  assert.notEqual(t1, s1);
  assert.equal(new Set([t1, t2, s1]).size, 3);
});

test('往返：contextId 能还原出租户与对象', async () => {
  const mapper = new ContextMapper({ clock: fixedClock, idFactory: counterIds() });
  const contextId = await mapper.toContextId({ tenantId: 'tenant-7', scope: 'workspace', scopeId: 'ws_3' });
  const binding = await mapper.fromContextId(contextId);
  assert.equal(binding.tenantId, 'tenant-7');
  assert.equal(binding.scope, 'workspace');
  assert.equal(binding.scopeId, 'ws_3');
  assert.equal(binding.createdAt, '2026-12-27T00:00:00.000Z');
});

test('未知 contextId 一律报错，不按前缀猜', async () => {
  const mapper = new ContextMapper({ clock: fixedClock });
  await assert.rejects(
    () => mapper.fromContextId('tenant:tenant-1'),
    (error: unknown) => error instanceof UnknownContextError,
  );
  await assert.rejects(
    () => mapper.fromContextId('ctx_deadbeef'),
    (error: unknown) => error instanceof UnknownContextError,
  );
});

test('跨租户拿别人的 contextId：报租户不匹配，而不是"不存在"', async () => {
  const mapper = new ContextMapper({ clock: fixedClock, idFactory: counterIds() });
  const contextId = await mapper.toContextId({ tenantId: 'tenant-1', scope: 'task', scopeId: 'task_1' });

  const ok = await mapper.resolveForTenant(contextId, 'tenant-1');
  assert.equal(ok.scopeId, 'task_1');

  await assert.rejects(
    () => mapper.resolveForTenant(contextId, 'tenant-2'),
    (error: unknown) => error instanceof ContextTenantMismatchError && error.code === 'CONTEXT_TENANT_MISMATCH',
  );
});

test('默认生成的 contextId 不可猜、不含租户明文', async () => {
  const mapper = new ContextMapper({ clock: fixedClock });
  const contextId = await mapper.toContextId({ tenantId: 'tenant-secret-corp', scope: 'task', scopeId: 'task_1' });
  assert.match(contextId, /^ctx_[0-9a-f]{32}$/);
  assert.equal(contextId.includes('tenant-secret-corp'), false);
  assert.equal(contextId.includes('tenant'), false);

  const another = new ContextMapper({ clock: fixedClock });
  const other = await another.toContextId({ tenantId: 'tenant-secret-corp', scope: 'task', scopeId: 'task_1' });
  assert.notEqual(contextId, other, '每次映射表实例不应产生相同 id（避免可枚举）');
});

test('自定义 store：可替换持久化实现', async () => {
  const store = new MemoryContextStore();
  const mapper = new ContextMapper({ store, clock: fixedClock, idFactory: counterIds() });
  const contextId = await mapper.toContextId({ tenantId: 't', scope: 'session', scopeId: 's' });

  const direct = await store.get(contextId);
  assert.equal(direct?.scopeId, 's');
  const byScope = await store.getByScope('t', 'session', 's');
  assert.equal(byScope?.contextId, contextId);
});

test('A2A 任务用映射出来的 contextId，不用租户明文', async () => {
  const mapper = new ContextMapper({ clock: fixedClock, idFactory: counterIds() });
  const task = {
    taskId: 'task_1',
    title: '接入 A2A',
    state: 'WAITING' as RoamTaskState,
    version: 2,
    createdAt: '2026-12-27T00:00:00.000Z',
    updatedAt: '2026-12-27T00:30:00.000Z',
    tenantId: 'tenant-1',
    waitingOn: '等审批',
  };
  const contextId = await mapper.toContextId({ tenantId: 'tenant-1', scope: 'task', scopeId: task.taskId });
  const mapped = toA2ATask(task, contextId);

  assert.equal(mapped.contextId, 'ctx_test_0001');
  assert.equal(mapped.contextId?.includes('tenant-1'), false);
  assert.equal(fromA2ATask(mapped).state, 'WAITING');
  const binding = await mapper.resolveForTenant(mapped.contextId!, 'tenant-1');
  assert.equal(binding.scopeId, 'task_1');
});

test('不给 contextId 时任务里就没有该字段（不伪造）', () => {
  const mapped = toA2ATask({
    taskId: 'task_2',
    title: 'x',
    state: 'RUNNING',
    version: 1,
    createdAt: '2026-12-27T00:00:00.000Z',
    updatedAt: '2026-12-27T00:00:00.000Z',
    tenantId: 'tenant-1',
  });
  assert.equal('contextId' in mapped, false);
});
