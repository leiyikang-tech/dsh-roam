/**
 * 分享页评论的"后半段"：留言要能触达分享者，被刷时主人要能收拾。
 *
 * 前半段（能写、能读、有配额）在 share-comments.test.ts；
 * 这里只管两件事：通知有没有发出去、隐藏是不是既有用又不可越权。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildServer } from '../src/server.ts';
import { FixedClock } from '../../../packages/kernel/src/index.ts';

const TOKENS = 'tok-alice=alice|tenant-share2|task.read,task.write';

const app = () => {
  process.env.ROAM_TOKENS = TOKENS;
  return buildServer({ clock: new FixedClock('2027-01-02T09:00:00.000Z') });
};

const headers = () => ({
  authorization: 'Bearer tok-alice',
  'x-tenant-id': 'tenant-share2',
  'x-scopes': 'task.read,task.write',
  'idempotency-key': `shr2-${Math.random().toString(36).slice(2, 12)}`,
});

async function makeShare(server: ReturnType<typeof buildServer>, title: string): Promise<{ token: string; shareId: string }> {
  const task = await server.inject({ method: 'POST', url: '/api/roam/v1/tasks', headers: headers(), payload: { title } });
  assert.equal(task.statusCode, 201, task.body);
  const share = await server.inject({
    method: 'POST',
    url: `/api/roam/v1/tasks/${task.json().data.taskId}/share-links`,
    headers: headers(),
    payload: { allowComment: true },
  });
  assert.equal(share.statusCode, 201, share.body);
  return { token: share.json().data.token as string, shareId: share.json().data.shareId as string };
}

test('评论：有人留言会通知分享者（不然他只有主动打开页面才知道）', async () => {
  const server = app();
  const { token } = await makeShare(server, '通知分享者');

  const posted = await server.inject({ method: 'POST', url: `/share/${token}/comments`, payload: { author: '外部评审', text: '你们的验收标准写得不清楚' } });
  assert.equal(posted.statusCode, 201, posted.body);

  const notes = await server.inject({ method: 'GET', url: '/api/roam/v1/notifications', headers: headers() });
  assert.equal(notes.statusCode, 200, notes.body);
  const shareNotes = notes.json().data.items.filter((item: { kind: string }) => item.kind === 'share.comment');
  assert.equal(shareNotes.length, 1, notes.body);
  assert.match(shareNotes[0].title, /外部评审/);
  assert.match(shareNotes[0].title, /验收标准/);
});

test('评论：主人能隐藏，隐藏后公开页看不到', async () => {
  const server = app();
  const { token, shareId } = await makeShare(server, '防刷屏');

  const created = await server.inject({ method: 'POST', url: `/share/${token}/comments`, payload: { author: '刷屏的人', text: '买茶叶加微信' } });
  const commentId = created.json().data.commentId;

  const hidden = await server.inject({ method: 'POST', url: `/api/roam/v1/share-links/${shareId}/comments/${commentId}/hide`, headers: headers(), payload: {} });
  assert.equal(hidden.statusCode, 200, hidden.body);

  const after = await server.inject({ method: 'GET', url: `/share/${token}/comments.json` });
  assert.equal(after.json().data.items.length, 0, '隐藏后公开页不该再显示');

  // 幂等：再隐藏一次不报错
  const again = await server.inject({ method: 'POST', url: `/api/roam/v1/share-links/${shareId}/comments/${commentId}/hide`, headers: headers(), payload: {} });
  assert.equal(again.statusCode, 200, again.body);
});

test('评论：换一条链接去隐藏别人的评论一律 404（不能靠 shareId 删别处的话）', async () => {
  const server = app();
  const first = await makeShare(server, '第一条链接');
  const second = await makeShare(server, '第二条链接');

  const created = await server.inject({ method: 'POST', url: `/share/${first.token}/comments`, payload: { author: '路人', text: '这条属于第一条链接' } });
  const commentId = created.json().data.commentId;

  const cross = await server.inject({ method: 'POST', url: `/api/roam/v1/share-links/${second.shareId}/comments/${commentId}/hide`, headers: headers(), payload: {} });
  assert.equal(cross.statusCode, 404, cross.body);

  const still = await server.inject({ method: 'GET', url: `/share/${first.token}/comments.json` });
  assert.equal(still.json().data.items.length, 1, '越权那一下不该真的隐藏掉');
});
