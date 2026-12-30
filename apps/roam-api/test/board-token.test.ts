/**
 * "打开 /board 就能看到清单"必须成立。
 *
 * 用户反馈：直接打开 http://<host>:7788/board 看不到任务清单。
 * 根因是页面要求 #token=<令牌>，不带就 401，页面只剩一句"需要令牌"。
 * 修法：服务端渲染页面时注入一个**只读**令牌，读得到、改不了；
 * 要改状态再在地址栏加 #token=<有写权限的令牌>。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildServer } from '../src/server.ts';
import { FixedClock } from '../../../packages/kernel/src/index.ts';

const T0 = new FixedClock('2026-12-30T00:00:00.000Z');
const TOKENS = 'roam-board=board:viewer|tenant-board|task.read; roam-writer=dsh:desktop:tester|tenant-board|task.read,task.write';

process.env.ROAM_TOKENS = TOKENS;
process.env.ROAM_BOARD_TOKEN = 'roam-board';

const app = () => buildServer({ clock: T0 });
const key = () => `k-${Math.random().toString(36).slice(2)}`;

test('/board 页面把只读令牌渲染进去，不留占位符', async () => {
  const server = app();
  const response = await server.inject({ method: 'GET', url: '/board' });
  assert.equal(response.statusCode, 200);
  assert.match(response.body, /roam-board/, '页面应注入只读令牌');
  assert.ok(!response.body.includes('__ROAM_BOARD_TOKEN__'), '占位符必须被替换');
});

test('拿页面里的只读令牌能读到任务清单', async () => {
  const server = app();
  await server.inject({
    method: 'POST',
    url: '/api/roam/v1/tasks',
    headers: {
      authorization: 'Bearer roam-writer',
      'idempotency-key': key(),
    },
    payload: { title: '只读令牌应该看得到这条' },
  });

  const listed = await server.inject({
    method: 'GET',
    url: '/api/roam/v1/tasks?limit=20',
    headers: { authorization: 'Bearer roam-board' },
  });
  assert.equal(listed.statusCode, 200, '只读令牌读任务应 200');
  const body = listed.json() as any;
  assert.ok(body.data.items.some((task: any) => task.title === '只读令牌应该看得到这条'));
});

test('只读令牌不能改状态：403，而且提示怎么写权限的令牌', async () => {
  const server = app();
  const created = await server.inject({
    method: 'POST',
    url: '/api/roam/v1/tasks',
    headers: { authorization: 'Bearer roam-writer', 'idempotency-key': key() },
    payload: { title: '只读令牌不该推进这条' },
  });
  const taskId = (created.json() as any).data.taskId;

  const denied = await server.inject({
    method: 'POST',
    url: `/api/roam/v1/tasks/${taskId}/transition`,
    headers: { authorization: 'Bearer roam-board', 'idempotency-key': key() },
    payload: { to: 'RUNNING' },
  });
  assert.equal(denied.statusCode, 403, `应 403，实际 ${denied.statusCode}`);
  const message = String((denied.json() as any).error?.message ?? '');
  assert.match(message, /scope|权限|task\.write/i, `错误信息要说清缺什么：${message}`);
});
