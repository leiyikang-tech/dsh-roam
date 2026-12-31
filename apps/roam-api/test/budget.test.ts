/**
 * 预算刹车（D10 剩下的那半）：记账之外还得能拦。
 *
 * 三条边界写在用例里：
 *   1. `enforce:false`（默认）只记账不拦——不能因为没配预算就把人挡住；
 *   2. `enforce:true` + 月度用完 → 认领新活 422，说明是哪个口径、上限多少、已用多少；
 *   3. 单任务用完 → 这条任务不能重开，但别的任务还能跑（不能一刀切停掉整个租户）。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildServer } from '../src/server.ts';
import { FixedClock } from '../../../packages/kernel/src/index.ts';

const TOKENS = 'tok-alice=alice|tenant-budget|task.read,task.write,usage.read.all; tok-bob=bob|tenant-budget|task.read,task.write';
const NOW = '2026-12-31T13:00:00.000Z';

class MutableClock extends FixedClock {
  mark = NOW;
  now(): Date {
    return new Date(this.mark);
  }
  nowMs(): number {
    return Date.parse(this.mark);
  }
}

const clock = new MutableClock(NOW);
const app = () => {
  process.env.ROAM_TOKENS = TOKENS;
  return buildServer({ clock });
};
const headers = (token = 'tok-alice') => ({
  authorization: `Bearer ${token}`,
  'x-tenant-id': 'tenant-budget',
  'x-scopes': 'task.read,task.write,usage.read.all',
  'idempotency-key': `budget-${Math.random().toString(36).slice(2, 12)}`,
});

type Server = ReturnType<typeof buildServer>;

async function newTask(server: Server, title = '跑一条任务'): Promise<string> {
  const created = await server.inject({ method: 'POST', url: '/api/roam/v1/tasks', headers: headers(), payload: { title } });
  return created.json().data.taskId as string;
}

async function spend(server: Server, taskId: string, tokens: number) {
  const response = await server.inject({
    method: 'POST',
    url: '/api/roam/v1/usage/records',
    headers: headers(),
    payload: { taskId, inputTokens: Math.floor(tokens * 0.75), outputTokens: tokens - Math.floor(tokens * 0.75), model: 'deepseek-chat' },
  });
  assert.equal(response.statusCode, 201, response.body);
}

test('默认不拦：没配预算时，记账归记账，认领照常', async () => {
  clock.mark = NOW;
  const server = app();
  const taskId = await newTask(server);
  await spend(server, taskId, 999999);
  const claimed = await server.inject({ method: 'POST', url: `/api/roam/v1/tasks/${taskId}/claim`, headers: headers(), payload: {} });
  assert.equal(claimed.statusCode, 200, claimed.body);

  const summary = await server.inject({ method: 'GET', url: '/api/roam/v1/usage/summary', headers: headers() });
  assert.equal(summary.json().data.budget.enforce, false);
});

test('月度预算用完 + enforce：认领新活 422，并说清口径/上限/已用', async () => {
  clock.mark = NOW;
  const server = app();
  await server.inject({
    method: 'POST',
    url: '/api/roam/v1/usage/quota',
    headers: headers(),
    payload: { monthlyTokens: 1000, enforce: true },
  });

  const first = await newTask(server);
  await spend(server, first, 1200);

  const second = await newTask(server, '第二条');
  const blocked = await server.inject({ method: 'POST', url: `/api/roam/v1/tasks/${second}/claim`, headers: headers(), payload: {} });
  assert.equal(blocked.statusCode, 422, blocked.body);
  const error = blocked.json().error;
  assert.equal(error.code, 'POLICY_DENIED');
  assert.equal(error.details.scope, 'tenant-month');
  assert.equal(error.details.limit, 1000);
  assert.equal(error.details.used, 1200);
  assert.match(error.message, /本月预算已用完/);
});

test('单任务预算用完：这条不能重开，别的任务还能跑', async () => {
  clock.mark = NOW;
  const server = app();
  await server.inject({
    method: 'POST',
    url: '/api/roam/v1/usage/quota',
    headers: headers(),
    payload: { monthlyTokens: 1_000_000, perTaskTokens: 500, enforce: true },
  });

  const expensive = await newTask(server, '贵的任务');
  await spend(server, expensive, 600);
  const blocked = await server.inject({ method: 'POST', url: `/api/roam/v1/tasks/${expensive}/claim`, headers: headers(), payload: {} });
  assert.equal(blocked.statusCode, 422, blocked.body);
  assert.equal(blocked.json().error.details.scope, 'task');
  assert.equal(blocked.json().error.details.taskId, expensive);

  const cheap = await newTask(server, '便宜的任务');
  const fine = await server.inject({ method: 'POST', url: `/api/roam/v1/tasks/${cheap}/claim`, headers: headers(), payload: {} });
  assert.equal(fine.statusCode, 200, '别的任务不该被连坐');
});

test('预算看的是本月：上个月的用量不算进来', async () => {
  clock.mark = '2026-11-30T23:00:00.000Z';
  const server = app();
  await server.inject({
    method: 'POST',
    url: '/api/roam/v1/usage/quota',
    headers: headers(),
    payload: { monthlyTokens: 1000, enforce: true },
  });
  const old = await newTask(server, '上个月跑爆的');
  await spend(server, old, 5000);

  clock.mark = '2026-12-01T01:00:00.000Z';
  const fresh = await newTask(server, '这个月的');
  const claimed = await server.inject({ method: 'POST', url: `/api/roam/v1/tasks/${fresh}/claim`, headers: headers(), payload: {} });
  assert.equal(claimed.statusCode, 200, '上月用量不该把这个月卡死');
});

test('没有 usage.read.all 的账号改不了预算', async () => {
  clock.mark = NOW;
  const server = app();
  const denied = await server.inject({
    method: 'POST',
    url: '/api/roam/v1/usage/quota',
    headers: { ...headers('tok-bob'), 'x-scopes': 'task.read,task.write' },
    payload: { monthlyTokens: 10, enforce: true },
  });
  assert.equal(denied.statusCode, 403, denied.body);
  assert.equal(denied.json().error.code, 'PERMISSION_DENIED');
});

test('summary 里能直接看到预算与是否已拦住', async () => {
  clock.mark = NOW;
  const server = app();
  await server.inject({ method: 'POST', url: '/api/roam/v1/usage/quota', headers: headers(), payload: { monthlyTokens: 2000, perTaskTokens: 800, enforce: true } });
  const taskId = await newTask(server);
  await spend(server, taskId, 2500);

  const summary = await server.inject({ method: 'GET', url: '/api/roam/v1/usage/summary', headers: headers() });
  const budget = summary.json().data.budget;
  assert.equal(budget.enforce, true);
  assert.equal(budget.monthlyTokens, 2000);
  assert.equal(budget.perTaskTokens, 800);
});
