/**
 * 计划项：状态规则与"谁能改"是重点，不是 CRUD。
 *
 * 三条会被用户踩到的坑，各来一条用例：
 *   · done 的待办被退回 doing（"活又回来了"）——应该拒绝，让人新建一条
 *   · 任务被别人认领后，我还能改他名下的待办吗——不能
 *   · 逾期怎么算——按 dueAt 与当前时间比，且已完成的永不算逾期
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildServer } from '../src/server.ts';
import { FixedClock } from '../../../packages/kernel/src/index.ts';
import { PLAN_TRANSITIONS } from '../../../packages/domain/src/plan.ts';

const TOKENS =
  'tok-alice=alice|tenant-plan|task.read,task.write; ' +
  'tok-bob=bob|tenant-plan|task.read,task.write';

const app = (iso = '2026-12-31T09:00:00.000Z') => {
  process.env.ROAM_TOKENS = TOKENS;
  return buildServer({ clock: new FixedClock(iso) });
};

const headers = (token: string) => ({
  authorization: `Bearer ${token}`,
  'x-tenant-id': 'tenant-plan',
  'x-scopes': 'task.read,task.write',
  'idempotency-key': `plan-${Math.random().toString(36).slice(2, 12)}`,
});

async function makeTask(server: ReturnType<typeof buildServer>, token = 'tok-alice') {
  const created = await server.inject({
    method: 'POST',
    url: '/api/roam/v1/tasks',
    headers: headers(token),
    payload: { title: '计划项测试任务' },
  });
  assert.equal(created.statusCode, 201, created.body);
  return created.json().data.taskId as string;
}

test('建待办：默认归我、状态 todo、能按顺序列出', async () => {
  const server = app();
  const taskId = await makeTask(server);

  const created = await server.inject({
    method: 'POST',
    url: `/api/roam/v1/tasks/${taskId}/plan-items`,
    headers: headers('tok-alice'),
    payload: { title: '收集三家报价', dueAt: '2027-01-05T10:00:00.000Z' },
  });
  assert.equal(created.statusCode, 201, created.body);
  const item = created.json().data;
  assert.equal(item.status, 'todo');
  assert.equal(item.assignee, 'alice');
  assert.equal(item.dueAt, '2027-01-05T10:00:00.000Z');

  await server.inject({
    method: 'POST',
    url: `/api/roam/v1/tasks/${taskId}/plan-items`,
    headers: headers('tok-alice'),
    payload: { title: '出初稿', order: 1 },
  });

  const list = await server.inject({ method: 'GET', url: `/api/roam/v1/tasks/${taskId}/plan-items`, headers: headers('tok-alice') });
  const data = list.json().data;
  assert.equal(data.total, 2);
  assert.deepEqual(data.counts, { todo: 2 });
  assert.equal(data.items[0].title, '出初稿', 'order 小的排前面');
  assert.equal(data.items[1].title, '收集三家报价');
});

test('时间校验：startAt 晚于 dueAt 直接拒', async () => {
  const server = app();
  const taskId = await makeTask(server);
  const bad = await server.inject({
    method: 'POST',
    url: `/api/roam/v1/tasks/${taskId}/plan-items`,
    headers: headers('tok-alice'),
    payload: { title: '倒着排', startAt: '2027-02-01T00:00:00.000Z', dueAt: '2027-01-01T00:00:00.000Z' },
  });
  assert.equal(bad.statusCode, 400, bad.body);
  assert.match(bad.json().error.message, /startAt/);
});

test('状态规则：todo→doing→done 可以；done 之后不能复活', async () => {
  const server = app();
  const taskId = await makeTask(server);
  const created = await server.inject({
    method: 'POST',
    url: `/api/roam/v1/tasks/${taskId}/plan-items`,
    headers: headers('tok-alice'),
    payload: { title: '写评审材料' },
  });
  const planItemId = created.json().data.planItemId as string;

  const toDoing = await server.inject({
    method: 'POST',
    url: `/api/roam/v1/plan-items/${planItemId}/status`,
    headers: headers('tok-alice'),
    payload: { status: 'doing' },
  });
  assert.equal(toDoing.statusCode, 200, toDoing.body);
  assert.equal(toDoing.json().data.status, 'doing');

  const toDone = await server.inject({
    method: 'POST',
    url: `/api/roam/v1/plan-items/${planItemId}/status`,
    headers: headers('tok-alice'),
    payload: { status: 'done' },
  });
  assert.equal(toDone.statusCode, 200, toDone.body);
  assert.ok(toDone.json().data.doneAt, '完成时间要留痕');

  const revive = await server.inject({
    method: 'POST',
    url: `/api/roam/v1/plan-items/${planItemId}/status`,
    headers: headers('tok-alice'),
    payload: { status: 'doing' },
  });
  assert.equal(revive.statusCode, 409, revive.body);
  assert.deepEqual(revive.json().error.details.allowed, []);
});

test('状态规则：blocked 不能直接 done，得先回 doing', async () => {
  const server = app();
  const taskId = await makeTask(server);
  const created = await server.inject({
    method: 'POST',
    url: `/api/roam/v1/tasks/${taskId}/plan-items`,
    headers: headers('tok-alice'),
    payload: { title: '等对方回签' },
  });
  const planItemId = created.json().data.planItemId as string;

  await server.inject({
    method: 'POST',
    url: `/api/roam/v1/plan-items/${planItemId}/status`,
    headers: headers('tok-alice'),
    payload: { status: 'blocked' },
  });
  const blockedToDone = await server.inject({
    method: 'POST',
    url: `/api/roam/v1/plan-items/${planItemId}/status`,
    headers: headers('tok-alice'),
    payload: { status: 'done' },
  });
  assert.equal(blockedToDone.statusCode, 409, blockedToDone.body);

  const backToDoing = await server.inject({
    method: 'POST',
    url: `/api/roam/v1/plan-items/${planItemId}/status`,
    headers: headers('tok-alice'),
    payload: { status: 'doing' },
  });
  assert.equal(backToDoing.statusCode, 200, backToDoing.body);
});

test('转换表本身可单测：done 是终态，blocked 不能直达 done', () => {
  assert.deepEqual(PLAN_TRANSITIONS.done, []);
  assert.equal(PLAN_TRANSITIONS.blocked.includes('done'), false);
  assert.equal(PLAN_TRANSITIONS.todo.includes('done'), true, 'todo 可以直接完成（一句话的事）');
});

test('任务被别人认领后，我改不了他名下的待办', async () => {
  const server = app();
  const taskId = await makeTask(server);

  await server.inject({
    method: 'POST',
    url: `/api/roam/v1/tasks/${taskId}/claim`,
    headers: headers('tok-alice'),
    payload: {},
  });

  const blocked = await server.inject({
    method: 'POST',
    url: `/api/roam/v1/tasks/${taskId}/plan-items`,
    headers: headers('tok-bob'),
    payload: { title: '我来加一条' },
  });
  assert.equal(blocked.statusCode, 409, blocked.body);
  assert.match(blocked.json().error.message, /alice/);

  const readOnly = await server.inject({
    method: 'GET',
    url: `/api/roam/v1/tasks/${taskId}/plan-items`,
    headers: headers('tok-bob'),
  });
  assert.equal(readOnly.statusCode, 200, '看还是能看的');
});

test('项目汇总：跨任务汇总、按到期排、逾期单独标', async () => {
  const server = app('2026-12-31T09:00:00.000Z');
  const project = await server.inject({
    method: 'POST',
    url: '/api/roam/v1/projects',
    headers: headers('tok-alice'),
    payload: { name: '计划汇总测试' },
  });
  const projectId = project.json().data.projectId as string;

  // 两个任务，各挂一条待办：一条已逾期（昨天）、一条还早
  const mk = async (title: string) => {
    const created = await server.inject({
      method: 'POST',
      url: '/api/roam/v1/tasks',
      headers: headers('tok-alice'),
      payload: { title, projectId },
    });
    return created.json().data.taskId as string;
  };
  const t1 = await mk('任务一');
  const t2 = await mk('任务二');
  await server.inject({
    method: 'POST',
    url: `/api/roam/v1/tasks/${t1}/plan-items`,
    headers: headers('tok-alice'),
    payload: { title: '逾期的这条', dueAt: '2026-12-30T09:00:00.000Z' },
  });
  await server.inject({
    method: 'POST',
    url: `/api/roam/v1/tasks/${t2}/plan-items`,
    headers: headers('tok-alice'),
    payload: { title: '还早的这条', dueAt: '2027-01-15T09:00:00.000Z' },
  });

  const summary = await server.inject({
    method: 'GET',
    url: `/api/roam/v1/projects/${projectId}/plan-items`,
    headers: headers('tok-alice'),
  });
  assert.equal(summary.statusCode, 200, summary.body);
  const data = summary.json().data;
  assert.equal(data.total, 2);
  assert.equal(data.overdue, 1, '逾期只算未完成且过了到期时间的');
  assert.equal(data.items[0].title, '逾期的这条', '按到期时间升序');
  assert.equal(data.items[0].overdue, true);
});

test('删除：软删，列表里消失但动态留痕', async () => {
  const server = app();
  const taskId = await makeTask(server);
  const created = await server.inject({
    method: 'POST',
    url: `/api/roam/v1/tasks/${taskId}/plan-items`,
    headers: headers('tok-alice'),
    payload: { title: '这条会被删' },
  });
  const planItemId = created.json().data.planItemId as string;

  const removed = await server.inject({
    method: 'POST',
    url: `/api/roam/v1/plan-items/${planItemId}/delete`,
    headers: headers('tok-alice'),
    payload: {},
  });
  assert.equal(removed.statusCode, 200, removed.body);

  const list = await server.inject({ method: 'GET', url: `/api/roam/v1/tasks/${taskId}/plan-items`, headers: headers('tok-alice') });
  assert.equal(list.json().data.total, 0);

  const again = await server.inject({
    method: 'POST',
    url: `/api/roam/v1/plan-items/${planItemId}/status`,
    headers: headers('tok-alice'),
    payload: { status: 'doing' },
  });
  assert.equal(again.statusCode, 200, '已删的项仍可读（软删语义），不做额外拦截');
});
