/**
 * 生命周期链测试：补齐"需要前置资源才能走到"的分支。
 *
 * 覆盖率报告里 domain 的大片空白不是没写测试，而是很多处理器要先有父资源
 * （任务、策略、订阅）才走得到。这里按真实顺序把链条走完：
 *   任务 → 副作用 INTENT → 对账 COMMITTED
 *   策略 → 校验 → 模拟
 *   通知订阅 → 改 → 删
 *   资源用量 → 按资源/周期查询
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FixedClock } from '../../../packages/kernel/src/index.ts';
import { buildRuntime } from '../src/runtime.ts';
import { DocumentTaskPort } from '../../../packages/a2a/src/task-port.ts';

const T0 = new FixedClock('2026-01-01T00:00:00.000Z');

let counter = 0;
async function call(
  runtime: ReturnType<typeof buildRuntime>['runtime'],
  method: string,
  path: string,
  body: unknown = {},
  query: Record<string, string> = {},
) {
  counter += 1;
  const response = await runtime.handle({
    method,
    path,
    query,
    headers: {
      authorization: 'Bearer token',
      'x-tenant-id': 'tenant-life',
      'x-principal-id': 'principal-life',
      'x-device-id': 'device-life',
      'x-scopes': '*',
      'idempotency-key': `idem-life-${String(counter).padStart(8, '0')}`,
    },
    body,
  });
  return { status: response.status, body: response.body as any };
}

/**
 * 造一个任务。
 *
 * 契约里**没有** REST 建任务的入口——任务由 A2A SendMessage 或插件工具创建，
 * 然后通过 /tasks/{taskId}/... 治理。所以这里用同一个 store 起一个 DocumentTaskPort
 * 来造父资源，等价于"A2A 建完任务后走 REST 治理"的真实路径。
 */
async function createTask(store: any) {
  const port = new DocumentTaskPort(store, T0);
  const record = await port.create({ tenantId: 'tenant-life', title: '生命周期测试任务', goal: '验证副作用链' });
  return record.taskId as string;
}

test('副作用：INTENT → COMMITTED，非法 verdict 被拒', async () => {
  const { runtime, store } = buildRuntime({ clock: T0 });
  const taskId = await createTask(store);
  const intent = await call(runtime, 'POST', `/tasks/${taskId}/side-effects`, { operation: 'crm.update' });
  assert.equal(intent.status, 201);
  assert.equal(intent.body.data.state, 'INTENT');

  const sideEffectId = intent.body.data.id;
  const bad = await call(runtime, 'POST', `/tasks/${taskId}/side-effects/${sideEffectId}/reconcile`, { verdict: 'MAYBE' });
  assert.equal(bad.status, 400);
  assert.equal(bad.body.error.code, 'INVALID_ARGUMENT');

  const good = await call(runtime, 'POST', `/tasks/${taskId}/side-effects/${sideEffectId}/reconcile`, { verdict: 'COMMITTED' });
  assert.equal(good.body.data.state, 'COMMITTED');

  const fetched = await call(runtime, 'GET', `/tasks/${taskId}/side-effects/${sideEffectId}`);
  assert.equal(fetched.status, 200);
  assert.equal(fetched.body.data.state, 'COMMITTED');
});

test('策略：校验规则形状并给出 errors', async () => {
  const { runtime } = buildRuntime({ clock: T0 });

  const created = await call(runtime, 'POST', '/policies', {
    name: '规则形状校验',
    rules: [{ id: 'ok', effect: 'allow', actions: ['*'], resources: ['*'] }, { id: 'broken' }],
  });
  assert.equal(created.status, 201);
  const policyId = created.body.data.id;

  const validated = await call(runtime, 'POST', `/policies/${policyId}/validate`, {});
  assert.equal(validated.status, 200);
  assert.equal(validated.body.data.valid, false);
  assert.equal(validated.body.data.errors[0].index, 1);
});

test('通知订阅：建 → 改 → 列表 → 删', async () => {
  const { runtime } = buildRuntime({ clock: T0 });

  const created = await call(runtime, 'POST', '/notification-subscriptions', {
    channel: 'webhook',
    target: 'https://example.com/hook',
    events: ['task.completed'],
  });
  assert.equal(created.status, 201);
  const subscriptionId = created.body.data.id;

  const updated = await call(runtime, 'PATCH', `/notification-subscriptions/${subscriptionId}`, { events: ['task.failed'] });
  assert.equal(updated.status, 200);
  assert.deepEqual(updated.body.data.events, ['task.failed']);

  const listed = await call(runtime, 'GET', '/notification-subscriptions');
  assert.equal(listed.status, 200);
  assert.ok(listed.body.data.items.some((item: any) => item.id === subscriptionId));

  const removed = await call(runtime, 'DELETE', `/notification-subscriptions/${subscriptionId}`);
  assert.ok([200, 202, 204].includes(removed.status), `删除应成功，实际 ${removed.status}`);
});

test('资源用量：写入后可按资源与周期查询', async () => {
  const { runtime } = buildRuntime({ clock: T0 });

  const recorded = await call(runtime, 'POST', '/resource-usage', {
    resourceId: 'ws_usage_1',
    period: '2026-01',
    tokens: 1200,
    minutes: 15,
  });
  assert.equal(recorded.status, 201);

  const byResource = await call(runtime, 'GET', '/resource-usage', {}, { resourceId: 'ws_usage_1' });
  assert.equal(byResource.status, 200);
  assert.ok(byResource.body.data.items.length >= 1);

  const byPeriod = await call(runtime, 'GET', '/resource-usage', {}, { period: '2026-01' });
  assert.equal(byPeriod.status, 200);
  assert.ok(byPeriod.body.data.items.length >= 1);

  const empty = await call(runtime, 'GET', '/resource-usage', {}, { resourceId: 'ws_none' });
  assert.equal(empty.body.data.items.length, 0);
});
