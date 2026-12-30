/**
 * 任务归属、跨用户批准、上下级关系。
 *
 * 用户问的三件事，这里逐条钉住：
 *   1) 同一个人的两台设备算同一人（principal 相同即同一 owner）
 *   2) 不同用户之间接手任务，必须先获批；未获批连 claimNext 都不会摊派到他身上
 *   3) 任务可以有上级；子任务没结束父任务不能完成；上级不存在/已完成要拒绝
 *
 * 说明：HTTP 码按运行时约定（POLICY_DENIED → 422，PERMISSION_DENIED → 403，
 * RESOURCE_NOT_FOUND → 404，STATE_CONFLICT → 409），断言以 error.code 为准。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildServer } from '../src/server.ts';
import { FixedClock } from '../../../packages/kernel/src/index.ts';

const T0 = new FixedClock('2026-12-30T02:00:00.000Z');
const TENANT = 'tenant-gov';

const headers = (principal: string, device = 'DEV-A') => ({
  authorization: 'Bearer gov-test',
  'x-tenant-id': TENANT,
  'x-principal-id': principal,
  'x-device-id': device,
  'x-scopes': 'task.read,task.write',
  'idempotency-key': `gov-${Math.random().toString(36).slice(2)}`,
});

const app = () => buildServer({ clock: T0 });

async function create(server: ReturnType<typeof app>, principal: string, payload: Record<string, unknown>, device = 'DEV-A') {
  const res = await server.inject({
    method: 'POST',
    url: '/api/roam/v1/tasks',
    headers: headers(principal, device),
    payload,
  });
  assert.equal(res.statusCode, 201, res.body);
  return res.json().data;
}

const claim = (server: ReturnType<typeof app>, principal: string, taskId: string, device = 'DEV-A') =>
  server.inject({ method: 'POST', url: `/api/roam/v1/tasks/${taskId}/claim`, headers: headers(principal, device), payload: { leaseSeconds: 60 } });

const approval = (server: ReturnType<typeof app>, principal: string, taskId: string, decision: string, note?: string) =>
  server.inject({
    method: 'POST',
    url: `/api/roam/v1/tasks/${taskId}/approval`,
    headers: headers(principal),
    payload: { decision, ...(note ? { note } : {}) },
  });

const transition = (server: ReturnType<typeof app>, principal: string, taskId: string, to: string) =>
  server.inject({
    method: 'POST',
    url: `/api/roam/v1/tasks/${taskId}/transition`,
    headers: headers(principal),
    payload: { to },
  });

const codeOf = (res: { json: () => any }) => res.json()?.error?.code;

test('同一 principal 的两台设备：换台机器也能直接认领（owner 相同）', async () => {
  const server = app();
  const task = await create(server, 'alice', { title: '同一个人换设备' }, 'DEV-LAPTOP');
  assert.equal(task.owner, 'alice');
  const res = await claim(server, 'alice', task.taskId, 'DEV-DESKTOP');
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(res.json().data.assignee, 'alice');
  assert.equal(res.json().data.claimedDeviceId, 'DEV-DESKTOP', '发生地记在设备上，但人不算两个人');
});

test('不同用户未获批认领：拒绝并说明要找谁批', async () => {
  const server = app();
  const task = await create(server, 'alice', { title: '别人的活' });
  const res = await claim(server, 'bob', task.taskId);
  assert.equal(codeOf(res), 'POLICY_DENIED', res.body);
  assert.match(res.json().error.message, /alice/);
  assert.equal(res.json().error.details.owner, 'alice');
  assert.equal(res.json().error.details.approval, 'none');
});

test('申请 → 所有者批准 → 另一方才认领得动', async () => {
  const server = app();
  const task = await create(server, 'alice', { title: '需要批准的交接' });

  const asked = await approval(server, 'bob', task.taskId, 'request', '我来接这条');
  assert.equal(asked.statusCode, 200, asked.body);
  assert.equal(asked.json().data.approval, 'pending');
  assert.equal(asked.json().data.requestedTo, 'alice');

  const blocked = await claim(server, 'bob', task.taskId);
  assert.equal(codeOf(blocked), 'POLICY_DENIED', '审批前不能认领');

  const ok = await approval(server, 'alice', task.taskId, 'approve', '给你做');
  assert.equal(ok.statusCode, 200, ok.body);
  assert.equal(ok.json().data.approval, 'approved');
  assert.equal(ok.json().data.approvedBy, 'alice');

  const claimed = await claim(server, 'bob', task.taskId);
  assert.equal(claimed.statusCode, 200, claimed.body);
  assert.equal(claimed.json().data.assignee, 'bob');
});

test('驳回之后仍然认领不了，且只有所有者能审批', async () => {
  const server = app();
  const task = await create(server, 'alice', { title: '不给' });

  await approval(server, 'bob', task.taskId, 'request');
  const notOwner = await approval(server, 'bob', task.taskId, 'approve');
  assert.equal(codeOf(notOwner), 'PERMISSION_DENIED', 'bob 不能自己批自己');

  const rejected = await approval(server, 'alice', task.taskId, 'reject', '这条我自己做');
  assert.equal(rejected.statusCode, 200, rejected.body);
  assert.equal(rejected.json().data.approval, 'rejected');

  const blocked = await claim(server, 'bob', task.taskId);
  assert.equal(codeOf(blocked), 'POLICY_DENIED');
  assert.equal(blocked.json().error.details.approval, 'rejected');
});

test('claimNext 不会把别人未获批的任务摊派过来', async () => {
  const server = app();
  await create(server, 'alice', { title: 'alice 的活' });

  const bobNext = await server.inject({ method: 'POST', url: '/api/roam/v1/tasks/claim-next', headers: headers('bob'), payload: {} });
  assert.equal(bobNext.statusCode, 404, 'bob 不该拿到 alice 未获批的任务');

  const aliceNext = await server.inject({ method: 'POST', url: '/api/roam/v1/tasks/claim-next', headers: headers('alice'), payload: {} });
  assert.equal(aliceNext.statusCode, 200, aliceNext.body);
  assert.equal(aliceNext.json().data.assignee, 'alice');
});

test('上下级：子任务没结束父任务不能完成；子任务结束后可以', async () => {
  const server = app();
  const parent = await create(server, 'alice', { title: '父任务' });
  const child = await create(server, 'alice', { title: '子任务', parentTaskId: parent.taskId });
  assert.equal(child.parentTaskId, parent.taskId);

  const startParent = await claim(server, 'alice', parent.taskId);
  assert.equal(startParent.statusCode, 200, startParent.body);

  const early = await transition(server, 'alice', parent.taskId, 'COMPLETED');
  assert.equal(codeOf(early), 'POLICY_DENIED', early.body);
  assert.equal(early.json().error.details.openChildren.length, 1);

  const startChild = await claim(server, 'alice', child.taskId);
  assert.equal(startChild.statusCode, 200, startChild.body);
  const childDone = await transition(server, 'alice', child.taskId, 'COMPLETED');
  assert.equal(childDone.statusCode, 200, childDone.body);

  const parentDone = await transition(server, 'alice', parent.taskId, 'COMPLETED');
  assert.equal(parentDone.statusCode, 200, parentDone.body);
});

test('上级任务不存在 / 已经结束，都不能再挂子任务', async () => {
  const server = app();
  const missing = await server.inject({
    method: 'POST',
    url: '/api/roam/v1/tasks',
    headers: headers('alice'),
    payload: { title: '孤儿', parentTaskId: 'task_does_not_exist' },
  });
  assert.equal(codeOf(missing), 'RESOURCE_NOT_FOUND', missing.body);

  const done = await create(server, 'alice', { title: '已完成的上级' });
  const started = await claim(server, 'alice', done.taskId);
  assert.equal(started.statusCode, 200, started.body);
  const finished = await transition(server, 'alice', done.taskId, 'COMPLETED');
  assert.equal(finished.statusCode, 200, finished.body);

  const underDone = await server.inject({
    method: 'POST',
    url: '/api/roam/v1/tasks',
    headers: headers('alice'),
    payload: { title: '挂在已结束任务下', parentTaskId: done.taskId },
  });
  assert.equal(codeOf(underDone), 'STATE_CONFLICT', underDone.body);
});
