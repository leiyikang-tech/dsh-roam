/**
 * Pull requests：唤醒规则 + 安全边界。
 *
 * 这块的价值全在"什么时候**不**叫醒"：轮询很便宜，叫醒很贵（人被打断 + 花 token）。
 * 所以单测重点在拒绝路径：同一坏检查不重复叫、额度用完不叫、消掉的不叫、
 * 读不到两小时就停、评论正文一律不进库。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildServer } from '../src/server.ts';
import { FixedClock } from '../../../packages/kernel/src/index.ts';
import { wakeDecision } from '../../../packages/domain/src/pull-requests.ts';

const TOKENS = 'tok-alice=alice|tenant-pr|task.read,task.write';

class MutableClock extends FixedClock {
  mark = '2027-01-02T16:00:00.000Z';
  now(): Date {
    return new Date(this.mark);
  }
  nowMs(): number {
    return Date.parse(this.mark);
  }
}

const clock = new MutableClock('2027-01-02T16:00:00.000Z');
const app = () => {
  process.env.ROAM_TOKENS = TOKENS;
  return buildServer({ clock });
};

const headers = () => ({
  authorization: 'Bearer tok-alice',
  'x-tenant-id': 'tenant-pr',
  'x-scopes': 'task.read,task.write',
  'idempotency-key': `pr-${Math.random().toString(36).slice(2, 12)}`,
});

async function setup(server: ReturnType<typeof buildServer>) {
  const project = await server.inject({ method: 'POST', url: '/api/roam/v1/projects', headers: headers(), payload: { name: 'PR 项目' } });
  assert.equal(project.statusCode, 201, project.body);
  const projectId = project.json().data.projectId;
  const task = await server.inject({ method: 'POST', url: '/api/roam/v1/tasks', headers: headers(), payload: { title: '改结账', projectId } });
  assert.equal(task.statusCode, 201, task.body);
  const taskId = task.json().data.taskId;
  const linked = await server.inject({
    method: 'POST',
    url: `/api/roam/v1/projects/${projectId}/pull-requests`,
    headers: headers(),
    payload: { repo: 'acme/shop', number: 12, title: '改结账逻辑', taskId },
  });
  assert.equal(linked.statusCode, 201, linked.body);
  return { projectId, taskId, prId: linked.json().data.prId };
}

const poll = (server: ReturnType<typeof buildServer>, projectId: string, prId: string, payload: Record<string, unknown>) =>
  server.inject({ method: 'POST', url: `/api/roam/v1/projects/${projectId}/pull-requests/${prId}/poll`, headers: headers(), payload });

// ---------- 纯函数：判断逻辑 ----------

const base = {
  lastWakeSha: '',
  lastCheckConclusion: '',
  headSha: 'aaa1111',
  checkConclusion: 'success',
  conflict: false,
  newReviews: 0,
  checkWakes: 0,
  reviewWakes: 0,
  resolved: false,
  unreadableSince: '',
  nowMs: Date.parse('2027-01-02T16:00:00.000Z'),
};

test('唤醒判断：一切正常时安静', () => {
  const result = wakeDecision(base);
  assert.equal(result.wake, false);
  assert.equal(result.skip, 'unchanged');
});

test('唤醒判断：检查失败要叫，但同一个 sha 的同一个结论不再叫', () => {
  const first = wakeDecision({ ...base, checkConclusion: 'failure' });
  assert.equal(first.wake, true);
  assert.equal(first.reason, 'check_failed');

  const again = wakeDecision({ ...base, checkConclusion: 'failure', lastWakeSha: 'aaa1111', lastCheckConclusion: 'failure' });
  assert.equal(again.wake, false);
  assert.equal(again.skip, 'unchanged', '同一个坏检查刷第二遍没有信息量');
});

test('唤醒判断：新的 sha 上同样的失败要重新叫', () => {
  const result = wakeDecision({ ...base, headSha: 'bbb2222', checkConclusion: 'failure', lastWakeSha: 'aaa1111', lastCheckConclusion: 'failure' });
  assert.equal(result.wake, true, '换了提交就是新的失败');
});

test('唤醒判断：检查唤醒封顶 5 次', () => {
  const capped = wakeDecision({ ...base, checkConclusion: 'failure', checkWakes: 5 });
  assert.equal(capped.wake, false);
  assert.equal(capped.skip, 'check_capped');
});

test('唤醒判断：评审唤醒封顶 20 次', () => {
  const capped = wakeDecision({ ...base, newReviews: 3, reviewWakes: 20 });
  assert.equal(capped.wake, false);
  assert.equal(capped.skip, 'review_capped');
});

test('唤醒判断：消掉的线程不叫醒', () => {
  const result = wakeDecision({ ...base, checkConclusion: 'failure', resolved: true });
  assert.equal(result.wake, false);
  assert.equal(result.skip, 'resolved');
});

test('唤醒判断：读不到超过两小时就停，不再叫', () => {
  const stalled = wakeDecision({
    ...base,
    checkConclusion: 'failure',
    unreadableSince: '2027-01-02T13:30:00.000Z',
    nowMs: Date.parse('2027-01-02T16:00:00.000Z'),
  });
  assert.equal(stalled.wake, false);
  assert.equal(stalled.skip, 'stalled');
  assert.equal(stalled.stalled, true);
});

// ---------- HTTP：真的走一遍 ----------

test('PR：登记能列出来，重复登记幂等', async () => {
  const server = app();
  const { projectId } = await setup(server);

  const again = await server.inject({
    method: 'POST',
    url: `/api/roam/v1/projects/${projectId}/pull-requests`,
    headers: headers(),
    payload: { repo: 'acme/shop', number: 12 },
  });
  assert.equal(again.statusCode, 200, '同一个 PR 再登记一次不报错');
  assert.equal(again.json().data.duplicated, true);

  const listed = await server.inject({ method: 'GET', url: `/api/roam/v1/projects/${projectId}/pull-requests`, headers: headers() });
  assert.equal(listed.statusCode, 200, listed.body);
  const items = listed.json().data.items;
  assert.equal(items.length, 1);
  assert.equal(items[0].checkWakesLeft, 5);
  assert.equal(items[0].reviewWakesLeft, 20);
  assert.equal(items[0].pollSeconds, 120);
});

test('PR：检查失败会唤醒并写到线程上', async () => {
  const server = app();
  const { projectId, taskId, prId } = await setup(server);

  const result = await poll(server, projectId, prId, { headSha: 'aaa1111', checkConclusion: 'failure' });
  assert.equal(result.statusCode, 200, result.body);
  assert.equal(result.json().data.wake, true);
  assert.equal(result.json().data.reason, 'check_failed');

  const task = await server.inject({ method: 'GET', url: `/api/roam/v1/tasks/${taskId}`, headers: headers() });
  const data = task.json().data;
  assert.match(String(data.line ?? ''), /检查失败/, '唤醒要落到线程的进度行上');
  assert.match(String(data.line), /aaa1111/, '要说清是哪个提交');
});

test('PR：评论正文一律不进库、不回显', async () => {
  const server = app();
  const { projectId, prId } = await setup(server);

  const result = await poll(server, projectId, prId, {
    headSha: 'ccc3333',
    checkConclusion: 'failure',
    commentBody: '这段代码有个严重的鉴权绕过，token 是 xxxx',
    comments: ['内部讨论细节'],
  });
  assert.equal(result.statusCode, 200, result.body);
  assert.equal(result.body.includes('鉴权绕过'), false, '响应里不能出现评论正文');
  assert.equal(result.body.includes('内部讨论细节'), false);

  const listed = await server.inject({ method: 'GET', url: `/api/roam/v1/projects/${projectId}/pull-requests`, headers: headers() });
  assert.equal(listed.body.includes('鉴权绕过'), false, '列表也不能漏出来');
});

test('PR：同一个坏检查连轮询三次只唤醒一次', async () => {
  const server = app();
  const { projectId, prId } = await setup(server);

  const first = await poll(server, projectId, prId, { headSha: 'ddd4444', checkConclusion: 'failure' });
  const second = await poll(server, projectId, prId, { headSha: 'ddd4444', checkConclusion: 'failure' });
  const third = await poll(server, projectId, prId, { headSha: 'ddd4444', checkConclusion: 'failure' });

  assert.equal(first.json().data.wake, true);
  assert.equal(second.json().data.wake, false);
  assert.equal(third.json().data.wake, false);
  assert.equal(third.json().data.checkWakes, 1, '只算一次唤醒');
});

test('PR：读不到超过两小时，列表要标成 stalled 且停止唤醒', async () => {
  const server = app();
  const { projectId, prId } = await setup(server);

  clock.mark = '2027-01-02T16:00:00.000Z';
  const first = await poll(server, projectId, prId, { unreadable: true });
  assert.equal(first.statusCode, 200, first.body);

  clock.mark = '2027-01-02T18:30:00.000Z';
  const later = await poll(server, projectId, prId, { unreadable: true, headSha: 'eee5555', checkConclusion: 'failure' });
  assert.equal(later.json().data.wake, false, '两小时读不到就不要再敲');
  assert.equal(later.json().data.stalled, true);

  const listed = await server.inject({ method: 'GET', url: `/api/roam/v1/projects/${projectId}/pull-requests`, headers: headers() });
  const item = listed.json().data.items.find((row: { prId: string }) => row.prId === prId);
  assert.equal(item.state, 'stalled');
  assert.match(String(item.mutedReason), /2 小时/);
});

test('PR：解除关联后不再出现', async () => {
  const server = app();
  const { projectId, prId } = await setup(server);
  const removed = await server.inject({ method: 'DELETE', url: `/api/roam/v1/projects/${projectId}/pull-requests/${prId}`, headers: headers() });
  assert.equal(removed.statusCode, 200, removed.body);
  const listed = await server.inject({ method: 'GET', url: `/api/roam/v1/projects/${projectId}/pull-requests`, headers: headers() });
  assert.equal(listed.json().data.items.length, 0);
});
