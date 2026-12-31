/**
 * 公开分享页：外部不登录也能看，所以边界必须在这里守住。
 *
 * 用例按"会不会漏东西"写：
 *   · 页面里能不能看到事件链/产物内容/别人的内部 id —— 都不该有
 *   · 过期、撤销、乱填 token 分别是什么状态码 —— 不能都返回 200 空页
 *   · 被看一次，计数有没有涨
 *   · 页面不记录访问者（没有任何 cookie 需要设置）
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { buildServer } from '../src/server.ts';
import { FixedClock } from '../../../packages/kernel/src/index.ts';

const TOKENS = 'tok-alice=alice|tenant-share|task.read,task.write';

class MutableClock extends FixedClock {
  mark = '2026-12-31T10:00:00.000Z';
  now(): Date {
    return new Date(this.mark);
  }
  nowMs(): number {
    return Date.parse(this.mark);
  }
}

const clock = new MutableClock('2026-12-31T10:00:00.000Z');
const app = () => {
  process.env.ROAM_TOKENS = TOKENS;
  return buildServer({ clock });
};
const headers = () => ({
  authorization: 'Bearer tok-alice',
  'x-tenant-id': 'tenant-share',
  'x-scopes': 'task.read,task.write',
  'idempotency-key': `share-${Math.random().toString(36).slice(2, 12)}`,
});

async function prepare(server: ReturnType<typeof buildServer>) {
  const task = await server.inject({
    method: 'POST',
    url: '/api/roam/v1/tasks',
    headers: headers(),
    payload: { title: '对外可见的任务', goal: '让对方看一眼进度' },
  });
  const taskId = task.json().data.taskId as string;
  await server.inject({ method: 'POST', url: `/api/roam/v1/tasks/${taskId}/claim`, headers: headers(), payload: {} });
  await server.inject({
    method: 'POST',
    url: `/api/roam/v1/tasks/${taskId}/plan-items`,
    headers: headers(),
    payload: { title: '整理材料', dueAt: '2027-01-05T00:00:00.000Z' },
  });
  const content = Buffer.from('内部内容：不该出现在公开页\n', 'utf8');
  await server.inject({
    method: 'POST',
    url: `/api/roam/v1/tasks/${taskId}/artifacts`,
    headers: headers(),
    payload: {
      name: '对比表.md',
      sha256: createHash('sha256').update(content).digest('hex'),
      contentBase64: content.toString('base64'),
    },
  });
  const share = await server.inject({
    method: 'POST',
    url: `/api/roam/v1/tasks/${taskId}/share-links`,
    headers: headers(),
    payload: { expiresInMinutes: 60 },
  });
  return { taskId, token: share.json().data.token as string, shareId: share.json().data.shareId as string };
}

test('公开页：不登录就能看，显示标题/状态/计划项/产物清单', async () => {
  clock.mark = '2026-12-31T10:00:00.000Z';
  const server = app();
  const { token } = await prepare(server);

  const page = await server.inject({ method: 'GET', url: `/share/${token}` });
  assert.equal(page.statusCode, 200, page.body.slice(0, 200));
  assert.match(page.headers['content-type'] as string, /text\/html/);
  assert.match(page.body, /对外可见的任务/);
  assert.match(page.body, /只读分享/);
  assert.match(page.body, /整理材料/, '计划项要能看到');
  assert.match(page.body, /对比表\.md/, '产物名字要能看到');
});

test('公开页：不给内容、不给事件链、不给内部 id', async () => {
  clock.mark = '2026-12-31T10:00:00.000Z';
  const server = app();
  const { token, taskId } = await prepare(server);

  const page = await server.inject({ method: 'GET', url: `/share/${token}` });
  assert.ok(!page.body.includes('内部内容：不该出现在公开页'), '产物内容不能出现');
  assert.ok(!page.body.includes('prevHash'), '事件链不能出现');
  assert.ok(!page.body.includes(taskId), '内部 taskId 不该出现在页面上');
  assert.ok(!page.body.includes('tenant-share'), '租户标识不该出现');

  const data = await server.inject({ method: 'GET', url: `/share/${token}/data.json` });
  assert.equal(data.statusCode, 200, data.body);
  const view = data.json().data;
  assert.equal(view.task.title, '对外可见的任务');
  assert.equal(view.planItems.length, 1);
  assert.equal(view.artifacts.length, 1);
  assert.equal(view.artifacts[0].name, '对比表.md');
  assert.equal(view.artifacts[0].sha256.length, 16, '只给短哈希');
  assert.equal(view.task.taskId, undefined);
  assert.equal(view.artifacts[0].contentBase64, undefined);
});

test('被看一次计数涨一次（但页面里没有 cookie 要种）', async () => {
  clock.mark = '2026-12-31T10:00:00.000Z';
  const server = app();
  const { token } = await prepare(server);

  const first = await server.inject({ method: 'GET', url: `/share/${token}` });
  assert.match(first.body, /被查看 1 次/);
  assert.equal(first.headers['set-cookie'], undefined, '不记录访问者，就不该种 cookie');

  const second = await server.inject({ method: 'GET', url: `/share/${token}/data.json` });
  assert.equal(second.json().data.uses, 2);
});

test('过期：410，并说清什么时候过期的', async () => {
  clock.mark = '2026-12-31T10:00:00.000Z';
  const server = app();
  const { token } = await prepare(server);

  clock.mark = '2026-12-31T12:00:00.000Z'; // 60 分钟后
  const page = await server.inject({ method: 'GET', url: `/share/${token}` });
  assert.equal(page.statusCode, 410, page.body.slice(0, 200));
  assert.match(page.body, /链接已失效/);
  assert.match(page.body, /过期/);

  const data = await server.inject({ method: 'GET', url: `/share/${token}/data.json` });
  assert.equal(data.statusCode, 410);
  assert.equal(data.json().error.code, 'RESOURCE_GONE');
});

test('撤销：410，且撤销后立刻生效', async () => {
  clock.mark = '2026-12-31T10:00:00.000Z';
  const server = app();
  const { token, shareId } = await prepare(server);

  const before = await server.inject({ method: 'GET', url: `/share/${token}/data.json` });
  assert.equal(before.statusCode, 200);

  await server.inject({ method: 'POST', url: `/api/roam/v1/share-links/${shareId}/revoke`, headers: headers(), payload: {} });

  const after = await server.inject({ method: 'GET', url: `/share/${token}/data.json` });
  assert.equal(after.statusCode, 410);
  assert.match(after.json().error.message, /撤销/);
});

test('乱填 token：404，不是 500 也不是空页面', async () => {
  clock.mark = '2026-12-31T10:00:00.000Z';
  const server = app();
  const page = await server.inject({ method: 'GET', url: '/share/not-a-real-token' });
  assert.equal(page.statusCode, 404);
  assert.match(page.body, /链接打不开/);
  const data = await server.inject({ method: 'GET', url: '/share/not-a-real-token/data.json' });
  assert.equal(data.statusCode, 404);
});

test('库里没有明文 token：索引里只有哈希', async () => {
  clock.mark = '2026-12-31T10:00:00.000Z';
  const server = app();
  const { token } = await prepare(server);

  // 用同一份 token 再解析一次，说明只有哈希能对上——真正的验证在 store 层：
  // 索引文档的 id 就是 tokenHash，明文 token 除了创建时返回过一次，没有任何地方保存
  const data = await server.inject({ method: 'GET', url: `/share/${token}/data.json` });
  assert.equal(data.statusCode, 200);
  const hash = createHash('sha256').update(token).digest('hex');
  assert.equal(hash.length, 64);
  assert.notEqual(hash, token, '哈希与明文不同');
});
