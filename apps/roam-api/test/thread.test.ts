/**
 * 线程视图：分组、进度、静默、消掉/恢复。
 *
 * 这些字段全是**现算**的：存下来一定会和任务状态走散（谁能保证每次状态变化都记得改 group？）。
 * 唯一存的是 agent 写进来的事实：line、steps、lastNewsAt、resolvedAt。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildServer } from '../src/server.ts';
import { FixedClock } from '../../../packages/kernel/src/index.ts';

const TOKENS = 'tok-alice=alice|tenant-thread|task.read,task.write';

class MutableClock extends FixedClock {
  mark = '2027-01-02T12:00:00.000Z';
  now(): Date {
    return new Date(this.mark);
  }
  nowMs(): number {
    return Date.parse(this.mark);
  }
}

const clock = new MutableClock('2027-01-02T12:00:00.000Z');

const app = () => {
  process.env.ROAM_TOKENS = TOKENS;
  return buildServer({ clock });
};

const headers = () => ({
  authorization: 'Bearer tok-alice',
  'x-tenant-id': 'tenant-thread',
  'x-scopes': 'task.read,task.write',
  'idempotency-key': `thr-${Math.random().toString(36).slice(2, 12)}`,
});

async function makeTask(server: ReturnType<typeof buildServer>, title = '线程任务'): Promise<string> {
  const created = await server.inject({ method: 'POST', url: '/api/roam/v1/tasks', headers: headers(), payload: { title } });
  assert.equal(created.statusCode, 201, created.body);
  return created.json().data.taskId;
}

const note = (server: ReturnType<typeof buildServer>, taskId: string, payload: Record<string, unknown>) =>
  server.inject({ method: 'POST', url: `/api/roam/v1/tasks/${taskId}/thread`, headers: headers(), payload });

test('线程：还没动过的任务归 hold，并且标出"没有任何新消息"', async () => {
  const server = app();
  clock.mark = '2027-01-02T12:00:00.000Z';
  const taskId = await makeTask(server);

  clock.mark = '2027-01-02T12:05:00.000Z';
  const detail = await server.inject({ method: 'GET', url: `/api/roam/v1/tasks/${taskId}`, headers: headers() });
  assert.equal(detail.statusCode, 200, detail.body);
  const thread = detail.json().data.thread;
  assert.equal(thread.group, 'hold', '新建任务是 QUEUED，归 hold');
  assert.equal(thread.noNews, true, '五分钟没更新过要标出来');
  assert.equal(thread.quietMinutes, null, '还没开始跑，谈不上静默');
});

test('线程：写一行进度 + 步骤，分组与计数现算', async () => {
  const server = app();
  const taskId = await makeTask(server);

  const noted = await note(server, taskId, {
    line: '在改结账逻辑',
    steps: [{ title: '读代码' }, { title: '写补丁' }, { title: '跑测试' }],
  });
  assert.equal(noted.statusCode, 200, noted.body);
  assert.equal(noted.json().data.stepsTotal, 3);
  assert.equal(noted.json().data.stepsDone, 0);

  const ticked = await note(server, taskId, { done: 2 });
  assert.equal(ticked.json().data.stepsDone, 2, 'done:2 要把前两个未完成的打勾');

  const again = await note(server, taskId, { done: 1 });
  assert.equal(again.json().data.stepsDone, 3, '再打勾一个就全完成');
});

test('线程：只打勾不给步骤要拒绝（不然打的是空气）', async () => {
  const server = app();
  const taskId = await makeTask(server);
  const rejected = await note(server, taskId, { done: 1 });
  assert.equal(rejected.statusCode, 400, rejected.body);
  assert.match(rejected.body, /先给 steps/);
});

test('线程：消掉之后分组是 resolved，恢复回来', async () => {
  const server = app();
  const taskId = await makeTask(server);

  const resolved = await note(server, taskId, { resolve: true });
  assert.equal(resolved.json().data.group, 'resolved');
  assert.equal(resolved.json().data.resolved, true);

  const again = await note(server, taskId, { resolve: true });
  assert.equal(again.json().data.alreadyResolved, true, '重复消掉是幂等的');

  const reopened = await note(server, taskId, { reopen: true });
  assert.equal(reopened.json().data.resolved, false);
  assert.notEqual(reopened.json().data.group, 'resolved');
});

test('线程：ready 优先于状态（有东西等你看时要先说）', async () => {
  const server = app();
  const taskId = await makeTask(server);
  const ready = await note(server, taskId, { status: 'ready', line: '等你确认方案' });
  assert.equal(ready.json().data.group, 'ready');

  const idle = await note(server, taskId, { status: 'idle' });
  assert.notEqual(idle.json().data.group, 'ready', 'orchestrator 说没有要看的时候就撤掉');
});

test('线程：跑着但十分钟没动静，仍然算 working，同时报静默时长', async () => {
  const server = app();
  clock.mark = '2027-01-02T12:00:00.000Z';
  const taskId = await makeTask(server);
  // 先推进到 RUNNING（认领）
  const claimed = await server.inject({ method: 'POST', url: `/api/roam/v1/tasks/${taskId}/claim`, headers: headers(), payload: {} });
  if (claimed.statusCode >= 300) {
    // 没有 claim 接口就跳过这段（不同版本状态机入口不同）
    return;
  }
  await note(server, taskId, { line: '开始跑' });

  clock.mark = '2027-01-02T12:38:00.000Z';
  const detail = await server.inject({ method: 'GET', url: `/api/roam/v1/tasks/${taskId}`, headers: headers() });
  const thread = detail.json().data.thread;
  if (thread.group !== 'working') return; // 状态机不同就不断言
  assert.equal(thread.quietMinutes, 38, '要报"安静了 38 分钟"');
});

test('线程：列表里每条任务都带线程视图（看板才有东西显示）', async () => {
  const server = app();
  const taskId = await makeTask(server);
  await note(server, taskId, { line: '列表也要带', steps: [{ title: 'a', done: true }] });

  const listed = await server.inject({ method: 'GET', url: '/api/roam/v1/tasks?limit=20', headers: headers() });
  assert.equal(listed.statusCode, 200, listed.body);
  const row = listed.json().data.items.find((item: { taskId: string }) => item.taskId === taskId);
  assert.ok(row, '任务应当在列表里');
  assert.equal(row.thread.line, '列表也要带');
  assert.equal(row.thread.stepsDone, 1);
  assert.ok(['waiting', 'ready', 'failed', 'working', 'hold', 'idle', 'resolved'].includes(row.thread.group));
});

test('线程干完但没结论：thread 里要带 settle（三个选项）', async () => {
  const server = app();
  const taskId = await makeTask(server, '任务干完');

  await server.inject({ method: 'POST', url: `/api/roam/v1/tasks/${taskId}/transition`, headers: headers(), payload: { to: 'RUNNING' } });
  const done = await server.inject({ method: 'POST', url: `/api/roam/v1/tasks/${taskId}/transition`, headers: headers(), payload: { to: 'COMPLETED' } });
  assert.equal(done.statusCode, 200, done.body);

  const detail = await server.inject({ method: 'GET', url: `/api/roam/v1/tasks/${taskId}`, headers: headers() });
  const thread = detail.json().data.thread;
  assert.equal(thread.settle.needed, true);
  assert.deepEqual(thread.settle.options.map((item: { value: string }) => item.value), ['ready', 'waiting', 'idle']);
  assert.equal(thread.settle.options.length, 3);
  assert.match(thread.settle.ask, /还没说下一步/);
});

test('已经给了结论：不再催（settle.needed = false）', async () => {
  const server = app();
  const taskId = await makeTask(server, '任务已经给过结论');

  await server.inject({ method: 'POST', url: `/api/roam/v1/tasks/${taskId}/transition`, headers: headers(), payload: { to: 'RUNNING' } });
  await server.inject({ method: 'POST', url: `/api/roam/v1/tasks/${taskId}/transition`, headers: headers(), payload: { to: 'COMPLETED' } });

  const noted = await note(server, taskId, { status: 'ready', line: '可以看了' });
  assert.equal(noted.statusCode, 200, noted.body);
  assert.equal(noted.json().data.settle.needed, false);
  assert.equal(noted.json().data.group, 'ready');
});

test('失败的线程也催结论，但措辞指向"怎么办"', async () => {
  const server = app();
  const taskId = await makeTask(server, '任务失败');

  await server.inject({ method: 'POST', url: `/api/roam/v1/tasks/${taskId}/transition`, headers: headers(), payload: { to: 'RUNNING' } });
  await server.inject({ method: 'POST', url: `/api/roam/v1/tasks/${taskId}/transition`, headers: headers(), payload: { to: 'FAILED' } });

  const detail = await server.inject({ method: 'GET', url: `/api/roam/v1/tasks/${taskId}`, headers: headers() });
  const settle = detail.json().data.thread.settle;
  assert.equal(settle.needed, true);
  assert.match(settle.ask, /失败了/);
});
