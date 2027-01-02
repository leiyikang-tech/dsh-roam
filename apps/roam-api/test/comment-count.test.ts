/**
 * 任务列表上的留言数：看板要能一眼看出"哪条任务有人说话"。
 *
 * 这里刻意不存计数器：计数器会和真实数据走散（隐藏、撤销链接、并发写入）。
 * 每次列表时按 taskId 分组算一遍，换来"显示的数字永远是真的"。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildServer } from '../src/server.ts';
import { FixedClock } from '../../../packages/kernel/src/index.ts';

const TOKENS = 'tok-alice=alice|tenant-count|task.read,task.write';

const app = () => {
  process.env.ROAM_TOKENS = TOKENS;
  return buildServer({ clock: new FixedClock('2027-01-02T11:00:00.000Z') });
};

const headers = () => ({
  authorization: 'Bearer tok-alice',
  'x-tenant-id': 'tenant-count',
  'x-scopes': 'task.read,task.write',
  'idempotency-key': `cnt-${Math.random().toString(36).slice(2, 12)}`,
});

async function makeShare(server: ReturnType<typeof buildServer>, title: string): Promise<{ taskId: string; token: string; shareId: string }> {
  const task = await server.inject({ method: 'POST', url: '/api/roam/v1/tasks', headers: headers(), payload: { title } });
  const taskId = task.json().data.taskId;
  const share = await server.inject({ method: 'POST', url: `/api/roam/v1/tasks/${taskId}/share-links`, headers: headers(), payload: { allowComment: true } });
  return { taskId, token: share.json().data.token, shareId: share.json().data.shareId };
}

const listCounts = async (server: ReturnType<typeof buildServer>): Promise<Map<string, number>> => {
  const listed = await server.inject({ method: 'GET', url: '/api/roam/v1/tasks?limit=50', headers: headers() });
  assert.equal(listed.statusCode, 200, listed.body);
  const map = new Map<string, number>();
  for (const item of listed.json().data.items) map.set(item.taskId, Number(item.commentCount ?? -1));
  return map;
};

test('留言数：任务列表带上每条任务的公开留言数，没留言的是 0 不是缺字段', async () => {
  const server = app();
  const talkative = await makeShare(server, '有人说话的任务');
  const quiet = await makeShare(server, '没人说话的任务');

  await server.inject({ method: 'POST', url: `/share/${talkative.token}/comments`, payload: { author: '甲', text: '这条要改' } });
  await server.inject({ method: 'POST', url: `/share/${talkative.token}/comments`, payload: { author: '乙', text: '同意' } });

  const counts = await listCounts(server);
  assert.equal(counts.get(talkative.taskId), 2, '两条留言要算 2');
  assert.equal(counts.get(quiet.taskId), 0, '没留言应当是 0，而不是缺字段');
});

test('留言数：隐藏的留言不算（看板不该拿看不到的东西当热度）', async () => {
  const server = app();
  const target = await makeShare(server, '被刷屏的任务');

  const first = await server.inject({ method: 'POST', url: `/share/${target.token}/comments`, payload: { author: '刷屏的人', text: '买茶叶加微信' } });
  await server.inject({ method: 'POST', url: `/share/${target.token}/comments`, payload: { author: '同事', text: '这条是真的讨论' } });

  let counts = await listCounts(server);
  assert.equal(counts.get(target.taskId), 2);

  await server.inject({
    method: 'POST',
    url: `/api/roam/v1/share-links/${target.shareId}/comments/${first.json().data.commentId}/hide`,
    headers: headers(),
    payload: {},
  });

  counts = await listCounts(server);
  assert.equal(counts.get(target.taskId), 1, '隐藏后计数要跟着掉');
});
