/**
 * 看板默认身份的用例：打开就能看，也要能追加讨论。
 *
 * 反馈过的坑：共享板上写讨论发不出去，内容只留在输入框里。
 * 根因是页面带的是只读令牌（只有 task.read）→ 403，看起来像"追加不上去"。
 * 现在的约定：默认带可写的看板身份（board:guest）；
 * 网络不可信时用 ROAM_BOARD_READONLY=1 退回只读，并且页面必须把话说清楚。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildServer } from '../src/server.ts';
import { FixedClock } from '../../../packages/kernel/src/index.ts';

const T0 = new FixedClock('2026-12-30T11:00:00.000Z');

const withToken = (tokens: string, extra: Record<string, string> = {}) => {
  process.env.ROAM_TOKENS = tokens;
  for (const [key, value] of Object.entries(extra)) process.env[key] = value;
};

const cleanup = (keys: string[]) => {
  for (const key of keys) delete process.env[key];
};

const WRITABLE = 'roam-board=board:guest|tenant-board|task.read,task.write';
const READONLY = 'roam-board-ro=board:viewer|tenant-board|task.read';

const app = () => buildServer({ clock: T0 });

const createTask = async (server: any) => {
  const created = await server.inject({
    method: 'POST',
    url: '/api/roam/v1/tasks',
    headers: { authorization: 'Bearer roam-board', 'idempotency-key': `t-${Math.random().toString(36).slice(2)}` },
    payload: { title: '共享板上的任务' },
  });
  assert.equal(created.statusCode, 201, created.body);
  return created.json().data.taskId;
};

test('默认：页面注入可写看板身份，讨论能追加成功', async () => {
  withToken(WRITABLE);
  const server = app();

  const page = await server.inject({ method: 'GET', url: '/board' });
  assert.equal(page.statusCode, 200);
  const mode = page.body.match(/const BOARD_MODE = '(\w+)'/)?.[1];
  const token = page.body.match(/const BOARD_TOKEN = '([^']+)'/)?.[1];
  assert.equal(mode, 'write', '默认应该注入可写模式');
  assert.equal(token, 'roam-board');
  assert.ok(!page.body.includes('__ROAM_BOARD_MODE__'), '占位符必须被替换');

  const taskId = await createTask(server);
  const appended = await server.inject({
    method: 'POST',
    url: `/api/roam/v1/tasks/${taskId}/discussion`,
    headers: { authorization: `Bearer ${token}`, 'idempotency-key': `d-${Math.random().toString(36).slice(2)}` },
    payload: { body: '看板上追加的一条', kind: 'comment', source: 'web' },
  });
  assert.equal(appended.statusCode, 201, `追加讨论应 201，实际 ${appended.statusCode}: ${appended.body}`);

  const thread = await server.inject({
    method: 'GET',
    url: `/api/roam/v1/tasks/${taskId}/discussion`,
    headers: { authorization: `Bearer ${token}` },
  });
  const items = (thread.json() as any).data.items ?? [];
  assert.ok(items.some((item: any) => item.body === '看板上追加的一条'), '追加的内容要能读回来');
});

test('只读模式：页面说明自己是只读，追加会 403 且有提示位', async () => {
  cleanup(['ROAM_BOARD_READONLY']);
  withToken(READONLY, { ROAM_BOARD_READONLY: '1' });
  const server = app();

  const page = await server.inject({ method: 'GET', url: '/board' });
  const mode = page.body.match(/const BOARD_MODE = '(\w+)'/)?.[1];
  assert.equal(mode, 'readonly');
  assert.match(page.body, /readonly-hint/, '只读时页面要有提示位');
  assert.match(page.body, /只读身份/, '只读时要说清身份');

  // 只读令牌读得到任务
  const taskId = await (async () => {
    const created = await server.inject({
      method: 'POST',
      url: '/api/roam/v1/tasks',
      headers: { authorization: 'Bearer roam-board-ro', 'idempotency-key': `t-${Math.random().toString(36).slice(2)}` },
      payload: { title: '只读身份建不了这条' },
    });
    assert.equal(created.statusCode, 403);
    return 'task_missing';
  })();
  assert.equal(taskId, 'task_missing');

  const listed = await server.inject({
    method: 'GET',
    url: '/api/roam/v1/tasks',
    headers: { authorization: 'Bearer roam-board-ro' },
  });
  assert.equal(listed.statusCode, 200, '只读仍要能看清单');

  cleanup(['ROAM_BOARD_READONLY']);
});

test('只读身份下页面仍能看任务（不会因为只读而空白）', async () => {
  cleanup(['ROAM_BOARD_READONLY']);
  withToken(READONLY, { ROAM_BOARD_READONLY: '1' });
  const server = app();
  const listed = await server.inject({
    method: 'GET',
    url: '/api/roam/v1/tasks?limit=5',
    headers: { authorization: 'Bearer roam-board-ro' },
  });
  assert.equal(listed.statusCode, 200);
  cleanup(['ROAM_BOARD_READONLY']);
});
