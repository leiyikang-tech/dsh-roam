/**
 * 认领：任务不能永远停在 QUEUED。
 *
 * 之前 A2A 投进来的任务落在板子上没人管，演示时会被问"然后呢"。
 * 认领把"谁做这件事"写进任务本身：QUEUED → RUNNING + assignee，
 * 两个人同时抢靠乐观锁只让一个成功。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildServer } from '../src/server.ts';
import { FixedClock } from '../../../packages/kernel/src/index.ts';

const T0 = new FixedClock('2026-12-29T00:00:00.000Z');

const headers = (principal: string) => ({
  authorization: 'Bearer claim-test',
  'x-tenant-id': 'tenant-claim',
  'x-principal-id': principal,
  'x-scopes': 'task.read,task.write',
  'idempotency-key': `claim-${Math.random().toString(36).slice(2)}`,
});

const app = () => buildServer({ clock: T0 });

const createTask = async (server: Awaited<ReturnType<typeof app>>, principal: string, title: string) => {
  const response = await server.inject({
    method: 'POST',
    url: '/api/roam/v1/tasks',
    headers: headers(principal),
    payload: { title },
  });
  assert.equal(response.statusCode, 201, response.body);
  return response.json().data;
};

test('认领一条待办任务：状态变 RUNNING，assignee 记成认领人', async () => {
  const server = app();
  const task = await createTask(server, 'alice', '认领测试');

  const claimed = await server.inject({
    method: 'POST',
    url: `/api/roam/v1/tasks/${task.taskId}/claim`,
    headers: headers('alice'),
  });
  assert.equal(claimed.statusCode, 200, claimed.body);
  const body = claimed.json().data;
  assert.equal(body.state, 'RUNNING');
  assert.equal(body.assignee, 'alice');
});

test('重复认领同一条：幂等 200，不会重复推进版本之外的东西', async () => {
  const server = app();
  const task = await createTask(server, 'alice', '重复认领');
  await server.inject({ method: 'POST', url: `/api/roam/v1/tasks/${task.taskId}/claim`, headers: headers('alice') });
  const again = await server.inject({
    method: 'POST',
    url: `/api/roam/v1/tasks/${task.taskId}/claim`,
    headers: headers('alice'),
  });
  assert.equal(again.statusCode, 200, again.body);
  assert.equal(again.json().data.state, 'RUNNING');
});

test('别人已经认领的任务：409，且不能抢', async () => {
  const server = app();
  const task = await createTask(server, 'alice', '别抢我的');
  await server.inject({ method: 'POST', url: `/api/roam/v1/tasks/${task.taskId}/claim`, headers: headers('alice') });

  const stolen = await server.inject({
    method: 'POST',
    url: `/api/roam/v1/tasks/${task.taskId}/claim`,
    headers: headers('bob'),
  });
  assert.equal(stolen.statusCode, 409, stolen.body);
  assert.match(stolen.json().error.message, /alice/);
});

test('claim-next 认领最老的待办任务；没有待办时 404', async () => {
  const server = app();
  await createTask(server, 'alice', '第一条');
  await createTask(server, 'alice', '第二条');

  const first = await server.inject({ method: 'POST', url: '/api/roam/v1/tasks/claim-next', headers: headers('alice') });
  assert.equal(first.statusCode, 200, first.body);
  assert.equal(first.json().data.state, 'RUNNING');

  const second = await server.inject({ method: 'POST', url: '/api/roam/v1/tasks/claim-next', headers: headers('alice') });
  assert.equal(second.statusCode, 200, second.body);

  const none = await server.inject({ method: 'POST', url: '/api/roam/v1/tasks/claim-next', headers: headers('alice') });
  assert.equal(none.statusCode, 404, none.body);
});

test('认领后可以正常推进到 COMPLETED', async () => {
  const server = app();
  const task = await createTask(server, 'alice', '认领后完成');
  await server.inject({ method: 'POST', url: `/api/roam/v1/tasks/${task.taskId}/claim`, headers: headers('alice') });
  const done = await server.inject({
    method: 'POST',
    url: `/api/roam/v1/tasks/${task.taskId}/transition`,
    headers: headers('alice'),
    payload: { to: 'COMPLETED' },
  });
  assert.equal(done.statusCode, 200, done.body);
  assert.equal(done.json().data.state, 'COMPLETED');
});

test('版本冲突：带着旧版本推进会被拒，不会静默覆盖别人的修改', async () => {
  const server = app();
  const task = await createTask(server, 'alice', '并发修改');
  const claimed = await server.inject({
    method: 'POST',
    url: `/api/roam/v1/tasks/${task.taskId}/claim`,
    headers: headers('alice'),
  });
  assert.equal(claimed.statusCode, 200, claimed.body);
  const staleVersion = task.version;

  // 模拟另一台机器拿着过期版本推进
  const conflict = await server.inject({
    method: 'POST',
    url: `/api/roam/v1/tasks/${task.taskId}/transition`,
    headers: headers('bob'),
    payload: { to: 'COMPLETED', expectedVersion: staleVersion },
  });
  assert.equal(conflict.statusCode, 409, conflict.body);
  assert.match(conflict.json().error.message, /版本/);

  const after = await server.inject({ method: 'GET', url: `/api/roam/v1/tasks/${task.taskId}`, headers: headers('bob') });
  assert.equal(after.json().data.state, 'RUNNING', '被拒的写入不能改状态');
});
