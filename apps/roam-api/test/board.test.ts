/**
 * 任务板写面：别人拿到一个 URL 就能看、能点，所以"能建、能推进、非法转换被拒"必须是硬的。
 * 之前只有读面（GET /tasks），板子是"看板"不是"任务板"——演示时只能看不能动。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildServer } from '../src/server.ts';
import { FixedClock } from '../../../packages/kernel/src/index.ts';

const T0 = new FixedClock('2026-12-29T00:00:00.000Z');

const headers = () => ({
  authorization: 'Bearer board-test',
  'x-tenant-id': 'tenant-board',
  'x-principal-id': 'dsh:desktop:tester',
  'x-scopes': 'task.read,task.write',
  'idempotency-key': `board-${Math.random().toString(36).slice(2)}`,
});

const app = () => buildServer({ clock: T0 });

test('GET /board 返回可直接打开的看板页面', async () => {
  const server = app();
  const response = await server.inject({ method: 'GET', url: '/board' });
  assert.equal(response.statusCode, 200);
  assert.match(String(response.headers['content-type'] ?? ''), /text\/html/);
  assert.match(response.body, /DSH Roam 任务板/);
  // 页面必须自带动作按钮与新建入口，否则"演示"还是只能看
  assert.match(response.body, /新建任务/);
  assert.match(response.body, /transition/);
});

test('POST /tasks 建任务，taskId 与 id 一致且状态为 QUEUED', async () => {
  const server = app();
  const created = await server.inject({
    method: 'POST',
    url: '/api/roam/v1/tasks',
    headers: headers(),
    payload: { title: '板子上建的任务', goal: '能被推着走', priority: 'high' },
  });
  assert.equal(created.statusCode, 201, created.body);
  const task = created.json().data;
  assert.ok(task.taskId?.startsWith('task_'), `taskId 应存在，实际 ${JSON.stringify(task)}`);
  assert.equal(task.taskId, task.id, 'taskId 与 id 必须一致，否则面板卡片会是空 id');
  assert.equal(task.state, 'QUEUED');
  assert.equal(task.title, '板子上建的任务');
  assert.equal(task.priority, 'high');
});

test('POST /tasks/{id}/transition 走状态机：合法通过，非法 409 且状态不变', async () => {
  const server = app();
  const h = headers();
  const created = await server.inject({
    method: 'POST',
    url: '/api/roam/v1/tasks',
    headers: h,
    payload: { title: '推进测试' },
  });
  const id = created.json().data.taskId;

  const running = await server.inject({
    method: 'POST',
    url: `/api/roam/v1/tasks/${id}/transition`,
    headers: h,
    payload: { to: 'RUNNING' },
  });
  assert.equal(running.statusCode, 200, running.body);
  assert.equal(running.json().data.state, 'RUNNING');

  // RUNNING → QUEUED 在 taskMachine 里不存在
  const illegal = await server.inject({
    method: 'POST',
    url: `/api/roam/v1/tasks/${id}/transition`,
    headers: h,
    payload: { to: 'QUEUED' },
  });
  assert.equal(illegal.statusCode, 409, illegal.body);

  const after = await server.inject({ method: 'GET', url: `/api/roam/v1/tasks/${id}`, headers: h });
  assert.equal(after.json().data.state, 'RUNNING', '被拒的转换不能改动状态');
});

test('POST /demo/seed 灌演示数据，重复执行幂等', async () => {
  const server = app();
  const h = headers();
  const first = await server.inject({ method: 'POST', url: '/api/roam/v1/demo/seed', headers: h, payload: {} });
  assert.equal(first.statusCode, 200, first.body);
  const firstBody = first.json().data;
  assert.ok(firstBody.created > 0, '第一次应灌入数据');

  const second = await server.inject({ method: 'POST', url: '/api/roam/v1/demo/seed', headers: h, payload: {} });
  const secondBody = second.json().data;
  assert.equal(secondBody.created, 0, '重复执行不应再建');
  assert.equal(secondBody.skipped, firstBody.created);
});

test('建任务必须带令牌：不带 Bearer 一律 401', async () => {
  const server = app();
  const response = await server.inject({
    method: 'POST',
    url: '/api/roam/v1/tasks',
    headers: { 'x-tenant-id': 'tenant-board' },
    payload: { title: '不该建成' },
  });
  assert.equal(response.statusCode, 401);
});

test('看板页面自带讨论抽屉与写操作的幂等键（回归：曾经所有写都 400）', async () => {
  const server = app();
  const res = await server.inject({ method: 'GET', url: '/board' });
  const html = res.body;
  assert.ok(html.includes('id="drawer"'), '缺少讨论抽屉');
  assert.ok(html.includes('/discussion'), '抽屉没有调用讨论接口');
  assert.ok(html.includes("idempotency-key"), '写请求没带幂等键');
  assert.ok(html.includes("x-channel': 'web'"), '没标出 web 渠道');
  assert.ok(html.includes('roam-device'), '没生成网页设备标识');
  assert.ok(html.includes('reply-chip'), '缺少回复条');
  assert.ok(html.includes("'reply'") && html.includes("'correct'"), '缺少回复/更正入口');
  assert.ok(html.includes('replyTo'), '发送时没带 replyTo');
});

test('没有幂等键的写请求被拒绝，说明这不是可选项', async () => {
  const server = app();
  const res = await server.inject({
    method: 'POST',
    url: '/api/roam/v1/tasks',
    headers: { authorization: 'Bearer board-test', 'x-tenant-id': 'tenant-board', 'x-principal-id': 'alice', 'x-scopes': 'task.write' },
    payload: { title: '无键' },
  });
  assert.equal(res.json().error.code, 'INVALID_ARGUMENT', res.body);
});
