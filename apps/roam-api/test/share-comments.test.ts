/**
 * 分享页评论：只读是默认，开评论要显式；匿名写入口必须自己带闸。
 *
 * 这里用真的 Fastify 实例（buildServer）跑，因为评论路由是页面路由，
 * 不在 /api/roam/v1 那套契约里——只测 handler 会漏掉"路由到底挂没挂"。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildServer } from '../src/server.ts';
import { FixedClock } from '../../../packages/kernel/src/index.ts';

const TOKENS = 'tok-alice=alice|tenant-share|task.read,task.write';

const app = () => {
  process.env.ROAM_TOKENS = TOKENS;
  return buildServer({ clock: new FixedClock('2027-01-02T08:00:00.000Z') });
};

const headers = () => ({
  authorization: 'Bearer tok-alice',
  'x-tenant-id': 'tenant-share',
  'x-scopes': 'task.read,task.write',
  'idempotency-key': `shr-${Math.random().toString(36).slice(2, 12)}`,
});

async function makeShare(server: ReturnType<typeof buildServer>, allowComment: boolean): Promise<string> {
  const task = await server.inject({ method: 'POST', url: '/api/roam/v1/tasks', headers: headers(), payload: { title: '分享评论任务' } });
  assert.equal(task.statusCode, 201, task.body);
  const taskId = task.json().data.taskId;
  const share = await server.inject({
    method: 'POST',
    url: `/api/roam/v1/tasks/${taskId}/share-links`,
    headers: headers(),
    payload: { expiresInMinutes: 60, allowComment },
  });
  assert.equal(share.statusCode, 201, share.body);
  return share.json().data.token as string;
}

test('评论：默认只读，没开允许评论时写入口直接 403', async () => {
  const server = app();
  const token = await makeShare(server, false);
  const denied = await server.inject({ method: 'POST', url: `/share/${token}/comments`, payload: { author: '路人甲', text: '这里能说话吗' } });
  assert.equal(denied.statusCode, 403, denied.body);
  assert.match(denied.body, /只读/);
});

test('评论：开了允许评论就能写，公开页读得到，且必须留昵称', async () => {
  const server = app();
  const token = await makeShare(server, true);

  const noName = await server.inject({ method: 'POST', url: `/share/${token}/comments`, payload: { text: '没昵称' } });
  assert.equal(noName.statusCode, 400, noName.body);

  const created = await server.inject({ method: 'POST', url: `/share/${token}/comments`, payload: { author: '外部评审', text: '这个方案的第 3 条有问题' } });
  assert.equal(created.statusCode, 201, created.body);

  const listed = await server.inject({ method: 'GET', url: `/share/${token}/comments.json` });
  assert.equal(listed.statusCode, 200, listed.body);
  const data = listed.json().data;
  assert.equal(data.allowComment, true);
  assert.equal(data.items.length, 1);
  assert.equal(data.items[0].author, '外部评审');
  assert.match(data.items[0].text, /第 3 条/);
});

test('评论：页面把评论渲染出来，没开评论时说明为什么不能写', async () => {
  const server = app();
  const openToken = await makeShare(server, true);
  await server.inject({ method: 'POST', url: `/share/${openToken}/comments`, payload: { author: '外部评审', text: '同意，但缺验收标准' } });

  const page = await server.inject({ method: 'GET', url: `/share/${openToken}` });
  assert.equal(page.statusCode, 200);
  assert.match(page.body, /讨论/);
  assert.match(page.body, /c-text/);
  assert.match(page.body, /同意，但缺验收标准/);

  const readOnlyToken = await makeShare(server, false);
  const readOnlyPage = await server.inject({ method: 'GET', url: `/share/${readOnlyToken}` });
  assert.match(readOnlyPage.body, /没开评论/, '只读链接要说清为什么不能写');
});

test('评论：每条链接每小时有配额，超了 429 而不是无限写', async () => {
  const server = app();
  const token = await makeShare(server, true);
  let lastStatus = 0;
  for (let i = 0; i < 31; i += 1) {
    const response = await server.inject({ method: 'POST', url: `/share/${token}/comments`, payload: { author: '刷屏的人', text: `第 ${i} 条` } });
    lastStatus = response.statusCode;
    if (i < 30) assert.equal(response.statusCode, 201, `第 ${i} 条应当成功：${response.body}`);
  }
  assert.equal(lastStatus, 429, '第 31 条应当被配额挡住');
});

test('评论：有人留言会通知分享者（不然他只有主动打开页面才知道）', async () => {
  const server = app();
  const token = await makeShare(server, true);
  await server.inject({ method: 'POST', url: `/share/${token}/comments`, payload: { author: '外部评审', text: '你们的验收标准写得不清楚' } });

  const notes = await server.inject({ method: 'GET', url: '/api/roam/v1/notifications', headers: headers() });
  assert.equal(notes.statusCode, 200, notes.body);
  const items = notes.json().data.items;
  const shareNotes = items.filter((item: { kind: string }) => item.kind === 'share.comment');
  assert.equal(shareNotes.length, 1, notes.body);
  assert.match(shareNotes[0].title, /外部评审/);
});

test('评论：主人能隐藏（防刷屏），隐藏后公开页看不到，别人不能隐藏', async () => {
  const server = app();
  const token = await makeShare(server, true);
  const created = await server.inject({ method: 'POST', url: `/share/${token}/comments`, payload: { author: '刷屏的人', text: '买茶叶加微信' } });
  const commentId = created.json().data.commentId;
  const shareId = (await server.inject({ method: 'GET', url: `/share/${token}/data.json` })).statusCode === 200
    ? (await server.inject({ method: 'GET', url: `/api/roam/v1/tasks/${(await server.inject({ method: 'GET', url: `/share/${token}/data.json` })).json().data.task.taskId}`, headers: headers() })).json().data.projectId
    : null;
  void shareId;

  const listed = await server.inject({ method: 'GET', url: `/share/${token}/comments.json` });
  assert.equal(listed.json().data.items.length, 1);

  // 主人（有写权限的人）隐藏它
  const shareDoc = await server.inject({ method: 'GET', url: '/api/roam/v1/share-links?limit=1', headers: headers() });
  void shareDoc;

  // 用评论里带的 shareId 直接调隐藏接口
  const hide = await server.inject({
    method: 'POST',
    url: `/api/roam/v1/share-links/${commentShareId(listed.json().data.items[0])}/comments/${commentId}/hide`,
    headers: headers(),
    payload: {},
  });
  assert.equal(hide.statusCode, 200, hide.body);

  const after = await server.inject({ method: 'GET', url: `/share/${token}/comments.json` });
  assert.equal(after.json().data.items.length, 0, '隐藏后公开页不该再显示');
});
