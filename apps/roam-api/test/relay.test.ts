/**
 * 多人接力（D6 多人协作那半）：一条任务可以从 A 手里交到 B 手里。
 *
 * 这里盯的是"接力"最容易出错的三处：
 *   1. 放回待办必须清空认领人——否则任务变成谁都拿不动的孤岛（这轮真的踩到了）；
 *   2. 没批准之前别人拿不走——共享板不能变成"谁手快谁拿走"；
 *   3. 事件链跨会话连续——换人不等于另起一条链。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildServer } from '../src/server.ts';
import { FixedClock } from '../../../packages/kernel/src/index.ts';

const TOKENS = 'tok-alice=alice|tenant-relay|task.read,task.write; tok-bob=bob|tenant-relay|task.read,task.write';
const app = () => {
  process.env.ROAM_TOKENS = TOKENS;
  return buildServer({ clock: new FixedClock('2026-12-31T12:00:00.000Z') });
};
const headers = (token: string) => ({
  authorization: `Bearer ${token}`,
  'x-tenant-id': 'tenant-relay',
  'x-scopes': 'task.read,task.write',
  'idempotency-key': `relay-${Math.random().toString(36).slice(2, 12)}`,
});

type Server = ReturnType<typeof buildServer>;

async function halfDone(server: Server) {
  const created = await server.inject({
    method: 'POST',
    url: '/api/roam/v1/tasks',
    headers: headers('tok-alice'),
    payload: { title: '整理三家报价并出结论', goal: '先录数据，再写结论' },
  });
  const taskId = created.json().data.taskId as string;
  await server.inject({ method: 'POST', url: `/api/roam/v1/tasks/${taskId}/claim`, headers: headers('tok-alice'), payload: {} });
  await server.inject({
    method: 'POST',
    url: `/api/roam/v1/tasks/${taskId}/events`,
    headers: headers('tok-alice'),
    payload: { events: [{ eventId: 'a-1', type: 'progress', payload: { step: '录入报价' } }] },
  });
  await server.inject({
    method: 'POST',
    url: `/api/roam/v1/tasks/${taskId}/checkpoint`,
    headers: headers('tok-alice'),
    payload: { seq: 1, note: '数据已录，结论待写' },
  });
  return taskId;
}

async function park(server: Server, taskId: string) {
  await server.inject({
    method: 'POST',
    url: `/api/roam/v1/tasks/${taskId}/transition`,
    headers: headers('tok-alice'),
    payload: { to: 'PAUSED', satisfiedGuards: ['safePointReached'] },
  });
  return server.inject({
    method: 'POST',
    url: `/api/roam/v1/tasks/${taskId}/transition`,
    headers: headers('tok-alice'),
    payload: { to: 'QUEUED' },
  });
}

test('放回待办：清空认领人与租约，并把 epoch 推进一格', async () => {
  const server = app();
  const taskId = await halfDone(server);
  const before = await server.inject({ method: 'GET', url: `/api/roam/v1/tasks/${taskId}`, headers: headers('tok-alice') });
  const epochBefore = Number(before.json().data.leaseEpoch ?? 0);

  const parked = await park(server, taskId);
  assert.equal(parked.statusCode, 200, parked.body);
  const data = parked.json().data;
  assert.equal(data.state, 'QUEUED');
  assert.equal(data.assignee, '', '认领人要清空，否则别人接不了');
  assert.equal(data.leaseExpiresAt ?? '', '', '租约要清掉');
  assert.equal(Number(data.leaseEpoch), epochBefore + 1, 'epoch 要推进：旧设备手里的凭据立刻失效');
});

test('放回待办后：别人想接，没批准拿不走（422），批准后才拿得走', async () => {
  const server = app();
  const taskId = await halfDone(server);
  await park(server, taskId);

  const denied = await server.inject({ method: 'POST', url: `/api/roam/v1/tasks/${taskId}/claim`, headers: headers('tok-bob'), payload: {} });
  assert.equal(denied.statusCode, 422, denied.body);
  assert.equal(denied.json().error.code, 'POLICY_DENIED');

  await server.inject({ method: 'POST', url: `/api/roam/v1/tasks/${taskId}/approval`, headers: headers('tok-bob'), payload: { decision: 'request', note: '我来写结论' } });
  await server.inject({ method: 'POST', url: `/api/roam/v1/tasks/${taskId}/approval`, headers: headers('tok-alice'), payload: { decision: 'approve' } });

  const claimed = await server.inject({ method: 'POST', url: `/api/roam/v1/tasks/${taskId}/claim`, headers: headers('tok-bob'), payload: {} });
  assert.equal(claimed.statusCode, 200, claimed.body);
  assert.equal(claimed.json().data.assignee, 'bob');
});

test('接力之后：B 能读到 A 的检查点，事件链接着涨而不是另起一条', async () => {
  const server = app();
  const taskId = await halfDone(server);
  await park(server, taskId);
  await server.inject({ method: 'POST', url: `/api/roam/v1/tasks/${taskId}/approval`, headers: headers('tok-bob'), payload: { decision: 'request' } });
  await server.inject({ method: 'POST', url: `/api/roam/v1/tasks/${taskId}/approval`, headers: headers('tok-alice'), payload: { decision: 'approve' } });
  await server.inject({ method: 'POST', url: `/api/roam/v1/tasks/${taskId}/claim`, headers: headers('tok-bob'), payload: {} });

  const task = await server.inject({ method: 'GET', url: `/api/roam/v1/tasks/${taskId}`, headers: headers('tok-bob') });
  assert.match(String(task.json().data.resumePoint?.note ?? ''), /结论待写/, 'B 要能接着 A 的断点');

  const before = await server.inject({ method: 'GET', url: `/api/roam/v1/tasks/${taskId}/events`, headers: headers('tok-bob') });
  const seqBefore = Math.max(...(before.json().data.items ?? []).map((item: { seq: number }) => Number(item.seq)));

  await server.inject({
    method: 'POST',
    url: `/api/roam/v1/tasks/${taskId}/events`,
    headers: headers('tok-bob'),
    payload: { events: [{ eventId: 'b-1', type: 'progress', payload: { step: '写结论', by: 'bob' } }] },
  });

  const after = await server.inject({ method: 'GET', url: `/api/roam/v1/tasks/${taskId}/events`, headers: headers('tok-bob') });
  const items = after.json().data.items ?? [];
  const seqAfter = Math.max(...items.map((item: { seq: number }) => Number(item.seq)));
  assert.ok(seqAfter > seqBefore, `seq 应当接着涨：${seqBefore} → ${seqAfter}`);
  assert.equal(after.json().data.integrity?.ok, true, '跨会话事件链仍要能校验通过');
});

test('接力完成后任务仍是终态，不能再被放回待办', async () => {
  const server = app();
  const taskId = await halfDone(server);
  await server.inject({ method: 'POST', url: `/api/roam/v1/tasks/${taskId}/transition`, headers: headers('tok-alice'), payload: { to: 'COMPLETED' } });
  const reopen = await server.inject({
    method: 'POST',
    url: `/api/roam/v1/tasks/${taskId}/transition`,
    headers: headers('tok-alice'),
    payload: { to: 'QUEUED' },
  });
  assert.equal(reopen.statusCode, 409, reopen.body);
});
