/**
 * 动态流与消息中心：重点是"我错过了什么"，不是"把所有事件列一遍"。
 *
 * 会踩到的坑，各一条用例：
 *   · 未读水位线推未来 → 把明天的消息也预先读掉了（应被夹到 now）
 *   · 水位线往回推 → 已读的又变未读（应保持只进不退）
 *   · 非成员看某项目动态 → 应该 403，而不是返回空列表（空列表会让人以为"真没动态"）
 *   · person 流只看得到自己的动作，别人的不该混进来
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildServer } from '../src/server.ts';
import { FixedClock } from '../../../packages/kernel/src/index.ts';

const TOKENS =
  'tok-alice=alice|tenant-feed|task.read,task.write; ' +
  'tok-bob=bob|tenant-feed|task.read,task.write; ' +
  'tok-dave=dave|tenant-feed|task.read,task.write';

// 可变时钟：FixedClock 是定死的，推进时间要自己覆盖 now()/nowMs()
class MutableClock extends FixedClock {
  mark = '2026-12-31T09:00:00.000Z';
  now(): Date {
    return new Date(this.mark);
  }
  nowMs(): number {
    return Date.parse(this.mark);
  }
}

const clock = new MutableClock('2026-12-31T09:00:00.000Z');
const app = () => {
  process.env.ROAM_TOKENS = TOKENS;
  return buildServer({ clock });
};
const advance = (iso: string) => {
  clock.mark = iso;
};

const headers = (token: string) => ({
  authorization: `Bearer ${token}`,
  'x-tenant-id': 'tenant-feed',
  'x-scopes': 'task.read,task.write',
  'idempotency-key': `feed-${Math.random().toString(36).slice(2, 12)}`,
});

async function setup(server: ReturnType<typeof buildServer>) {
  const project = await server.inject({
    method: 'POST',
    url: '/api/roam/v1/projects',
    headers: headers('tok-alice'),
    payload: { name: '动态测试项目' },
  });
  const projectId = project.json().data.projectId as string;

  const invite = await server.inject({
    method: 'POST',
    url: `/api/roam/v1/projects/${projectId}/invites`,
    headers: headers('tok-alice'),
    payload: { role: 'editor' },
  });
  const inviteId = invite.json().data.inviteId as string;
  await server.inject({ method: 'POST', url: `/api/roam/v1/project-invites/${inviteId}/apply`, headers: headers('tok-bob'), payload: {} });
  await server.inject({
    method: 'POST',
    url: `/api/roam/v1/project-invites/${inviteId}/decide`,
    headers: headers('tok-alice'),
    payload: { decision: 'approve' },
  });
  return projectId;
}

test('project 流：成员能看到项目动作，按时间倒序', async () => {
  clock.mark = '2026-12-31T09:00:00.000Z';
  const server = app();
  const projectId = await setup(server);

  advance('2026-12-31T09:10:00.000Z');
  await server.inject({
    method: 'POST',
    url: `/api/roam/v1/projects/${projectId}/assets`,
    headers: headers('tok-alice'),
    payload: { name: 'a.md', contentBase64: Buffer.from('x').toString('base64') },
  });

  const feed = await server.inject({ method: 'GET', url: `/api/roam/v1/feed?stream=project&projectId=${projectId}`, headers: headers('tok-bob') });
  assert.equal(feed.statusCode, 200, feed.body);
  const items = feed.json().data.items;
  assert.ok(items.length >= 4, `至少 建项目/邀请/申请/审批/资产：${items.length}`);
  assert.equal(items[0].kind, 'asset.created', '最新的在前');
  assert.ok(items.every((item: { projectId: string }) => item.projectId === projectId));
});

test('project 流：不指定项目时，合并我参与的所有项目', async () => {
  clock.mark = '2026-12-31T09:00:00.000Z';
  const server = app();
  const p1 = await setup(server);
  const p2 = await server.inject({
    method: 'POST',
    url: '/api/roam/v1/projects',
    headers: headers('tok-alice'),
    payload: { name: '第二个项目' },
  });
  const projectId2 = p2.json().data.projectId as string;

  const feed = await server.inject({ method: 'GET', url: '/api/roam/v1/feed?stream=project', headers: headers('tok-alice') });
  const items = feed.json().data.items;
  const projectIds = new Set(items.map((item: { projectId: string }) => item.projectId));
  assert.ok(projectIds.has(p1));
  assert.ok(projectIds.has(projectId2));
});

test('非成员看某项目动态：拒绝，不是空列表', async () => {
  clock.mark = '2026-12-31T09:00:00.000Z';
  const server = app();
  const projectId = await setup(server);
  const outsider = await server.inject({
    method: 'GET',
    url: `/api/roam/v1/feed?stream=project&projectId=${projectId}`,
    headers: headers('tok-dave'),
  });
  assert.equal(outsider.statusCode, 422, outsider.body);
  assert.equal(outsider.json().error.code, 'POLICY_DENIED');
});

test('task 流：持有者能看，非持有者且非成员看不到', async () => {
  clock.mark = '2026-12-31T09:00:00.000Z';
  const server = app();
  const projectId = await setup(server);

  const task = await server.inject({
    method: 'POST',
    url: '/api/roam/v1/tasks',
    headers: headers('tok-alice'),
    payload: { title: '带动态的任务', projectId },
  });
  const taskId = task.json().data.taskId as string;
  await server.inject({ method: 'POST', url: `/api/roam/v1/tasks/${taskId}/claim`, headers: headers('tok-alice'), payload: {} });

  const byHolder = await server.inject({
    method: 'GET',
    url: `/api/roam/v1/feed?stream=task&taskId=${taskId}`,
    headers: headers('tok-alice'),
  });
  assert.equal(byHolder.statusCode, 200, byHolder.body);
  assert.ok(byHolder.json().data.items.every((item: { taskId: string }) => item.taskId === taskId));

  const byMember = await server.inject({
    method: 'GET',
    url: `/api/roam/v1/feed?stream=task&taskId=${taskId}`,
    headers: headers('tok-bob'),
  });
  assert.equal(byMember.statusCode, 200, '项目成员也能看（协作需要）');

  const byOutsider = await server.inject({
    method: 'GET',
    url: `/api/roam/v1/feed?stream=task&taskId=${taskId}`,
    headers: headers('tok-dave'),
  });
  assert.equal(byOutsider.statusCode, 422, byOutsider.body);
});

test('person 流：只看得到自己的动作', async () => {
  clock.mark = '2026-12-31T09:00:00.000Z';
  const server = app();
  await setup(server);

  const alice = await server.inject({ method: 'GET', url: '/api/roam/v1/feed?stream=person', headers: headers('tok-alice') });
  const items = alice.json().data.items as Array<{ actor: string }>;
  assert.ok(items.length > 0);
  assert.ok(items.every((item) => item.actor === 'alice'), '不该混进 bob 的动作');
});

test('未读：默认全未读；标已读后归零；再产生新动作又变 1', async () => {
  clock.mark = '2026-12-31T09:00:00.000Z';
  const server = app();
  const projectId = await setup(server);

  const before = await server.inject({ method: 'GET', url: '/api/roam/v1/feed/unread', headers: headers('tok-bob') });
  const first = before.json().data;
  assert.ok(first.total > 0, '新成员没标过已读，全部算未读');
  const bobProject = first.byProject.find((item: { projectId: string }) => item.projectId === projectId);
  assert.ok(bobProject.unread >= 4, JSON.stringify(bobProject));

  advance('2026-12-31T09:30:00.000Z');
  const marked = await server.inject({
    method: 'POST',
    url: '/api/roam/v1/feed/read',
    headers: headers('tok-bob'),
    payload: { projectId },
  });
  assert.equal(marked.statusCode, 200, marked.body);
  assert.equal(marked.json().data.readAt, '2026-12-31T09:30:00.000Z');

  const after = await server.inject({ method: 'GET', url: '/api/roam/v1/feed/unread', headers: headers('tok-bob') });
  assert.equal(after.json().data.total, 0, '标已读之后应该没有未读');

  advance('2026-12-31T09:40:00.000Z');
  await server.inject({
    method: 'POST',
    url: `/api/roam/v1/projects/${projectId}/assets`,
    headers: headers('tok-alice'),
    payload: { name: 'b.md', contentBase64: Buffer.from('y').toString('base64') },
  });
  const again = await server.inject({ method: 'GET', url: '/api/roam/v1/feed/unread', headers: headers('tok-bob') });
  assert.equal(again.json().data.total, 1, '只算水位线之后的');
});

test('水位线只进不退：往回推不生效', async () => {
  clock.mark = '2026-12-31T09:00:00.000Z';
  const server = app();
  const projectId = await setup(server);

  advance('2026-12-31T10:00:00.000Z');
  const forward = await server.inject({
    method: 'POST',
    url: '/api/roam/v1/feed/read',
    headers: headers('tok-bob'),
    payload: { projectId, upTo: '2026-12-31T09:50:00.000Z' },
  });
  assert.equal(forward.json().data.changed, true);

  const backward = await server.inject({
    method: 'POST',
    url: '/api/roam/v1/feed/read',
    headers: headers('tok-bob'),
    payload: { projectId, upTo: '2026-12-31T09:10:00.000Z' },
  });
  assert.equal(backward.json().data.changed, false, '往回推被拒');
  assert.equal(backward.json().data.readAt, '2026-12-31T09:50:00.000Z', '水位线保持在较后的位置');
});

test('水位线不推未来：给明天的时间会被夹到现在', async () => {
  clock.mark = '2026-12-31T09:00:00.000Z';
  const server = app();
  const projectId = await setup(server);

  const future = await server.inject({
    method: 'POST',
    url: '/api/roam/v1/feed/read',
    headers: headers('tok-bob'),
    payload: { projectId, upTo: '2027-06-01T00:00:00.000Z' },
  });
  assert.equal(future.statusCode, 200, future.body);
  assert.equal(future.json().data.readAt, '2026-12-31T09:00:00.000Z', '夹到 now，否则明天的消息会被预先读掉');
});

test('since 过滤与 limit：游标指向本页最后一条', async () => {
  clock.mark = '2026-12-31T09:00:00.000Z';
  const server = app();
  const projectId = await setup(server);

  const page = await server.inject({
    method: 'GET',
    url: `/api/roam/v1/feed?stream=project&projectId=${projectId}&limit=2`,
    headers: headers('tok-alice'),
  });
  const data = page.json().data;
  assert.equal(data.items.length, 2);
  assert.equal(data.cursor, data.items[1].at);

  const older = await server.inject({
    method: 'GET',
    url: `/api/roam/v1/feed?stream=project&projectId=${projectId}&since=${encodeURIComponent(data.cursor)}&limit=50`,
    headers: headers('tok-alice'),
  });
  const olderItems = older.json().data.items as Array<{ at: string }>;
  assert.ok(olderItems.every((item) => item.at > data.cursor), 'since 之后没有比游标更早的');
});
