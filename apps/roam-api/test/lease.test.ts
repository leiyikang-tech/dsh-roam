/**
 * 租约：认领之后必须能"收回来"。
 *
 * 对方指出的真问题：A2A 投进来的任务全部停在 QUEUED，没人认领；而一旦有人认领后崩了，
 * 任务又会永远卡在 RUNNING，别人也不能认领——比没人认领更糟。
 * 这里钉住：认领带租约、过期自动退回待办、认领者能继续认领。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildServer } from '../src/server.ts';
import { FixedClock } from '../../../packages/kernel/src/index.ts';

const T0 = new FixedClock('2026-12-29T00:00:00.000Z');

const headers = (principal: string) => ({
  authorization: 'Bearer lease-test',
  'x-tenant-id': 'tenant-lease',
  'x-principal-id': principal,
  'x-scopes': 'task.read,task.write',
  'idempotency-key': `lease-${Math.random().toString(36).slice(2)}`,
});

const app = () => buildServer({ clock: T0 });

async function createTask(server: ReturnType<typeof app>, title: string) {
  const created = await server.inject({
    method: 'POST',
    url: '/api/roam/v1/tasks',
    headers: headers('alice'),
    payload: { title },
  });
  assert.equal(created.statusCode, 201, created.body);
  return created.json().data;
}

test('认领写入 claimedAt 与租约到期时间', async () => {
  const server = app();
  const task = await createTask(server, '租约字段');
  const claimed = await server.inject({
    method: 'POST',
    url: `/api/roam/v1/tasks/${task.taskId}/claim`,
    headers: headers('alice'),
    payload: { leaseSeconds: 60 },
  });
  assert.equal(claimed.statusCode, 200, claimed.body);
  const body = claimed.json().data;
  assert.equal(body.state, 'RUNNING');
  assert.ok(body.claimedAt, `claimedAt 应存在，实际 ${JSON.stringify(body)}`);
  assert.ok(body.leaseExpiresAt, 'leaseExpiresAt 应存在');
  assert.equal(body.leaseExpiresAt, '2026-12-29T00:01:00.000Z');
});

test('租约过期后，下一个人能认领（先被懒回收成 QUEUED）', async () => {
  const server = app();
  const task = await createTask(server, '过期回收');
  await server.inject({
    method: 'POST',
    url: `/api/roam/v1/tasks/${task.taskId}/claim`,
    headers: headers('alice'),
    payload: { leaseSeconds: 30 },
  });

  // 时钟拨到租约之后：FixedClock 支持 set，模拟 5 分钟过去
  T0.set('2026-12-29T00:05:00.000Z');
  try {
    const list = await server.inject({ method: 'GET', url: '/api/roam/v1/tasks?limit=50', headers: headers('bob') });
    assert.equal(list.statusCode, 200, list.body);
    assert.equal(list.json().data.requeued, 1, '看板读一次应回收 1 条过期租约');
    const recovered = list.json().data.items.find((item: any) => item.taskId === task.taskId);
    assert.equal(recovered.state, 'QUEUED', '过期后应退回待办');
    assert.equal(recovered.requeueReason, 'lease_expired');

    // 过期只是把任务退回待办；跨用户接手仍然要所有者批准（0.1.28 的归属规则）
    await server.inject({
      method: 'POST',
      url: `/api/roam/v1/tasks/${task.taskId}/approval`,
      headers: headers('bob'),
      payload: { decision: 'request' },
    });
    await server.inject({
      method: 'POST',
      url: `/api/roam/v1/tasks/${task.taskId}/approval`,
      headers: headers('alice'),
      payload: { decision: 'approve' },
    });

    const claimed = await server.inject({
      method: 'POST',
      url: `/api/roam/v1/tasks/${task.taskId}/claim`,
      headers: headers('bob'),
    });
    assert.equal(claimed.statusCode, 200, claimed.body);
    assert.equal(claimed.json().data.assignee, 'bob');
  } finally {
    T0.set('2026-12-29T00:00:00.000Z');
  }
});

test('未过期的认领不会被抢', async () => {
  const server = app();
  const task = await createTask(server, '没过期');
  await server.inject({
    method: 'POST',
    url: `/api/roam/v1/tasks/${task.taskId}/claim`,
    headers: headers('alice'),
    payload: { leaseSeconds: 600 },
  });
  const stolen = await server.inject({
    method: 'POST',
    url: `/api/roam/v1/tasks/${task.taskId}/claim`,
    headers: headers('bob'),
  });
  assert.equal(stolen.statusCode, 409, stolen.body);
});

test('claim-next 在回收后能拿到任务，并把回收条数带回去', async () => {
  const server = app();
  const first = await createTask(server, '先占住');
  await server.inject({
    method: 'POST',
    url: `/api/roam/v1/tasks/${first.taskId}/claim`,
    headers: headers('alice'),
    payload: { leaseSeconds: 30 },
  });

  T0.set('2026-12-29T00:10:00.000Z');
  try {
    // 先读一次板子把过期租约回收成 QUEUED，审批只能在 QUEUED 上发起
    const recovered = await server.inject({ method: 'GET', url: '/api/roam/v1/tasks?limit=10', headers: headers('bob') });
    assert.equal(recovered.json().data.requeued, 1, '读板子应回收 1 条过期租约');

    await server.inject({
      method: 'POST',
      url: `/api/roam/v1/tasks/${first.taskId}/approval`,
      headers: headers('bob'),
      payload: { decision: 'request' },
    });
    await server.inject({
      method: 'POST',
      url: `/api/roam/v1/tasks/${first.taskId}/approval`,
      headers: headers('alice'),
      payload: { decision: 'approve' },
    });
    const next = await server.inject({ method: 'POST', url: '/api/roam/v1/tasks/claim-next', headers: headers('bob') });
    assert.equal(next.statusCode, 200, next.body);
    assert.equal(next.json().data.taskId, first.taskId, '应拿到刚被回收的那条');
  } finally {
    T0.set('2026-12-29T00:00:00.000Z');
  }
});

test('老数据：RUNNING 但没有租约字段，也要按最后更新时间回收', async () => {
  // 线上真实存在这类任务：种子/早期版本写的文档，data 里没有 claimedAt / leaseExpiresAt，
  // 只有文档列上的 updated_at。它们会永远停在"进行中"，谁都认领不了。
  const { MemoryDocumentStore } = await import('../../../packages/store/src/index.ts');
  // 时钟必须注入：否则 updatedAt 用真实时间，和假时钟比较会随真实日期漂移
  const store = new MemoryDocumentStore({ clock: T0 });
  const server = buildServer({ clock: T0, store });
  const tenantId = 'tenant-legacy';
  const base = {
    tenantId,
    collection: 'task',
  };
  await store.put({
    ...base,
    id: 'task_legacy_running',
    data: { taskId: 'task_legacy_running', title: '老数据卡在进行中', state: 'RUNNING', version: 1, priority: 'normal' },
  });
  // 把文档列的更新时间推到很久以前
  const doc = await store.get(tenantId, 'task', 'task_legacy_running');
  assert.ok(doc);

  const legacyHeaders = { ...headers('bob'), 'x-tenant-id': tenantId };
  T0.set('2027-01-01T00:00:00.000Z');
  try {
    const list = await server.inject({ method: 'GET', url: '/api/roam/v1/tasks?limit=10', headers: legacyHeaders });
    assert.equal(list.statusCode, 200, list.body);
    const row = list.json().data.items.find((item: any) => item.taskId === 'task_legacy_running');
    assert.equal(row.state, 'QUEUED', '没有租约的老任务应按最后更新时间回收');
    assert.equal(row.requeueReason, 'stale_running');
  } finally {
    T0.set('2026-12-29T00:00:00.000Z');
  }
});
