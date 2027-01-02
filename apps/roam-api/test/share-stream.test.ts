/**
 * 留言实时推送：证明"页面开着就能看到别人刚说的话"。
 *
 * 用真监听端口跑（inject 不支持流式），这样才能真的读到 SSE 事件。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildServer } from '../src/server.ts';
import { FixedClock } from '../../../packages/kernel/src/index.ts';
import { subscriberCount } from '../src/comment-stream.ts';

const TOKENS = 'tok-alice=alice|tenant-stream|task.read,task.write';

const headers = () => ({
  authorization: 'Bearer tok-alice',
  'x-tenant-id': 'tenant-stream',
  'x-scopes': 'task.read,task.write',
  'idempotency-key': `stm-${Math.random().toString(36).slice(2, 12)}`,
});

async function startServer() {
  process.env.ROAM_TOKENS = TOKENS;
  const app = buildServer({ clock: new FixedClock('2027-01-02T10:00:00.000Z') });
  await app.listen({ port: 0, host: '127.0.0.1' });
  const address = app.server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  return { app, base: `http://127.0.0.1:${port}` };
}

async function makeShare(base: string): Promise<{ token: string; shareId: string }> {
  const task = await fetch(`${base}/api/roam/v1/tasks`, {
    method: 'POST',
    headers: { ...headers(), 'content-type': 'application/json' },
    body: JSON.stringify({ title: '实时推送任务' }),
  });
  const taskBody = (await task.json()) as { data: { taskId: string } };
  const taskId = taskBody.data.taskId;
  const share = await fetch(`${base}/api/roam/v1/tasks/${taskId}/share-links`, {
    method: 'POST',
    headers: { ...headers(), 'content-type': 'application/json' },
    body: JSON.stringify({ allowComment: true }),
  });
  const shareBody = (await share.json()) as { data: { token: string; shareId: string } };
  const data = shareBody.data;
  return { token: data.token, shareId: data.shareId };
}

/** 读 SSE 流直到读到包含某标记的事件，或超时 */
async function readUntil(reader: ReadableStreamDefaultReader<Uint8Array>, marker: string, timeoutMs = 4000): Promise<string> {
  const decoder = new TextDecoder();
  let buffer = '';
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const chunk = await Promise.race([
      reader.read(),
      new Promise<{ done: true; value: undefined }>((resolve) => setTimeout(() => resolve({ done: true, value: undefined }), Math.max(50, deadline - Date.now()))),
    ]);
    if (chunk.done) break;
    buffer += decoder.decode(chunk.value, { stream: true });
    if (buffer.includes(marker)) return buffer;
  }
  return buffer;
}

test('留言实时推送：连接后立刻收到 ready，并能收到别人刚发的留言', async () => {
  const { app, base } = await startServer();
  try {
    const { token } = await makeShare(base);

    const response = await fetch(`${base}/share/${token}/comments.stream`);
    assert.equal(response.status, 200, '流应当建立');
    assert.match(String(response.headers.get('content-type')), /text\/event-stream/);

    const reader = response.body!.getReader();
    const ready = await readUntil(reader, 'event: ready');
    assert.match(ready, /event: ready/, `没收到 ready：${ready.slice(0, 120)}`);
    assert.equal(subscriberCount(), 1, '订阅数应当是 1');

    const posted = await fetch(`${base}/share/${token}/comments`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ author: '外部评审', text: '实时能看到这条吗' }),
    });
    assert.equal(posted.status, 201);

    const event = await readUntil(reader, '实时能看到这条吗');
    assert.match(event, /event: comment/, `没收到 comment 事件：${event.slice(0, 200)}`);
    assert.match(event, /外部评审/);

    await reader.cancel();
    // 断开后订阅要清理掉，否则连接越攒越多
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(subscriberCount(), 0, '断开后订阅应当归零');
  } finally {
    await app.close();
  }
});

test('留言实时推送：只推给同一条链接的订阅者（别人的链接收不到）', async () => {
  const { app, base } = await startServer();
  try {
    const first = await makeShare(base);
    const second = await makeShare(base);

    const response = await fetch(`${base}/share/${second.token}/comments.stream`);
    const reader = response.body!.getReader();
    await readUntil(reader, 'event: ready');

    await fetch(`${base}/share/${first.token}/comments`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ author: '甲', text: '这条属于第一条链接' }),
    });

    const collected = await readUntil(reader, '这条属于第一条链接', 900);
    assert.equal(collected.includes('这条属于第一条链接'), false, '别的链接的留言不该推过来');
    await reader.cancel();
  } finally {
    await app.close();
  }
});

test('留言实时推送：无效令牌直接 404，不建立流', async () => {
  const { app, base } = await startServer();
  try {
    const response = await fetch(`${base}/share/not-a-real-token/comments.stream`);
    assert.equal(response.status, 404);
  } finally {
    await app.close();
  }
});
