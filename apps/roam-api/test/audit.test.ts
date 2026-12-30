/**
 * 审计链：多机协作的"过程记录"要能证明"没被事后改过"。
 *
 * 钉住四件事：
 *   1) 每一次任务动作都留痕：谁、哪台设备、哪个渠道、对哪个任务、做了什么
 *   2) seq 连续、链式哈希可校验（verified=true）
 *   3) 任何一条被篡改，verify 指出断在第几条
 *   4) 按任务过滤能只看到这条任务的历史
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildServer } from '../src/server.ts';
import { FixedClock } from '../../../packages/kernel/src/index.ts';
import { MemoryDocumentStore } from '../../../packages/store/src/index.ts';

const T0 = new FixedClock('2026-12-30T04:00:00.000Z');
const TENANT = 'tenant-audit';

const headers = (principal = 'alice', device = 'DEV-A', channel?: string) => ({
  authorization: 'Bearer audit-test',
  'x-tenant-id': TENANT,
  'x-principal-id': principal,
  'x-device-id': device,
  ...(channel ? { 'x-channel': channel } : {}),
  'x-scopes': 'task.read,task.write',
  'idempotency-key': `aud-${Math.random().toString(36).slice(2)}`,
});

const app = (store?: MemoryDocumentStore) => buildServer({ clock: T0, ...(store ? { store } : {}) });

const audit = (server: ReturnType<typeof app>, query = '') =>
  server.inject({ method: 'GET', url: `/api/roam/v1/audit${query}`, headers: headers() });

test('任务全生命周期都留痕，且能按任务过滤', async () => {
  const server = app();
  const task = (
    await server.inject({ method: 'POST', url: '/api/roam/v1/tasks', headers: headers('alice', 'DEV-A', 'dsh'), payload: { title: '审计用任务' } })
  ).json().data;

  await server.inject({ method: 'POST', url: `/api/roam/v1/tasks/${task.taskId}/claim`, headers: headers('alice', 'DEV-B', 'dsh'), payload: { leaseSeconds: 60 } });
  await server.inject({
    method: 'POST',
    url: `/api/roam/v1/tasks/${task.taskId}/discussion`,
    headers: headers('bob', 'DEV-PEER', 'a2a'),
    payload: { body: '对端补充一条' },
  });
  await server.inject({ method: 'POST', url: `/api/roam/v1/tasks/${task.taskId}/transition`, headers: headers('alice', 'DEV-B'), payload: { to: 'COMPLETED' } });

  const res = await audit(server, `?taskId=${task.taskId}`);
  assert.equal(res.statusCode, 200, res.body);
  const data = res.json().data;
  assert.equal(data.verified, true, '链必须可校验');
  assert.equal(data.brokenAt, null);

  const actions = data.items.map((item: any) => `${item.type}:${item.action}`);
  assert.deepEqual(actions, ['task:created', 'task:claimed', 'discussion:comment', 'task:transitioned']);

  const claimed = data.items.find((item: any) => item.action === 'claimed');
  assert.equal(claimed.actor, 'alice');
  assert.equal(claimed.deviceId, 'DEV-B', '换设备要能看出来');
  assert.equal(claimed.source, 'dsh');

  const discussed = data.items.find((item: any) => item.type === 'discussion');
  assert.equal(discussed.actor, 'bob');
  assert.equal(discussed.source, 'a2a', '渠道要记对');
});

test('seq 连续递增，链头是 genesis', async () => {
  const server = app();
  for (let i = 0; i < 3; i += 1) {
    await server.inject({ method: 'POST', url: '/api/roam/v1/tasks', headers: headers(), payload: { title: `任务 ${i}` } });
  }
  const data = (await audit(server)).json().data;
  assert.deepEqual(data.items.map((item: any) => item.seq), [1, 2, 3]);
  assert.equal(data.items[0].prevHash, 'genesis');
  assert.equal(data.verified, true);
});

test('篡改任意一条：verify 指出断在第几条，不假装没事', async () => {
  const store = new MemoryDocumentStore();
  const server = app(store);
  await server.inject({ method: 'POST', url: '/api/roam/v1/tasks', headers: headers(), payload: { title: '将被篡改' } });
  await server.inject({ method: 'POST', url: '/api/roam/v1/tasks', headers: headers(), payload: { title: '第二条' } });

  const before = (await audit(server)).json().data;
  assert.equal(before.verified, true);

  // 绕过接口，直接改库：把第 1 条的动作改掉
  const docs = await store.list(TENANT, 'audit_event', { limit: 100 });
  const first = docs.items.sort((a, b) => Number(a.data.seq) - Number(b.data.seq))[0];
  await store.put({
    id: first.id,
    tenantId: TENANT,
    collection: 'audit_event',
    expectedVersion: first.version,
    data: { ...first.data, action: 'tampered' },
  });

  const after = (await audit(server)).json().data;
  assert.equal(after.verified, false, '改过就必须报不通过');
  assert.equal(after.brokenAt, 1, `应指出断在第 1 条，实际 ${after.brokenAt}`);
});

test('审批动作也进审计（申请 / 批准）', async () => {
  const server = app();
  const task = (
    await server.inject({ method: 'POST', url: '/api/roam/v1/tasks', headers: headers('alice'), payload: { title: '交接' } })
  ).json().data;
  await server.inject({ method: 'POST', url: `/api/roam/v1/tasks/${task.taskId}/approval`, headers: headers('bob', 'DEV-B'), payload: { decision: 'request' } });
  await server.inject({ method: 'POST', url: `/api/roam/v1/tasks/${task.taskId}/approval`, headers: headers('alice'), payload: { decision: 'approve' } });

  const data = (await audit(server, `?taskId=${task.taskId}`)).json().data;
  const approvals = data.items.filter((item: any) => item.type === 'approval').map((item: any) => item.action);
  assert.deepEqual(approvals, ['requested', 'approved']);
  assert.equal(data.verified, true);
});
