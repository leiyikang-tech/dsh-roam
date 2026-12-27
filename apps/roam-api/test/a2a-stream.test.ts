/**
 * HTTP 层的 A2A 流式测试：POST /a2a + SendStreamingMessage 必须返回 SSE。
 *
 * 用 Fastify inject 拿不到真实流式响应体，这里起一个真实监听端口来读 SSE。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildServer } from '../src/server.ts';
import { FixedClock } from '../../../packages/kernel/src/index.ts';

const T0 = new FixedClock('2026-12-27T00:00:00.000Z');

async function withServer(run: (base: string, close: () => Promise<void>) => Promise<void>) {
  const app = buildServer({ clock: T0 });
  await app.listen({ port: 0, host: '127.0.0.1' });
  const address = app.server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  const close = async () => {
    await app.close();
  };
  try {
    await run(`http://127.0.0.1:${port}`, close);
  } finally {
    await close().catch(() => {});
  }
}

test('POST /a2a 的 SendStreamingMessage 返回 text/event-stream 与任务事件', async () => {
  process.env.ROAM_A2A_STREAM_TIMEOUT_MS = '400';
  process.env.ROAM_A2A_STREAM_INTERVAL_MS = '50';

  await withServer(async (base) => {
    const response = await fetch(`${base}/a2a`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-tenant-id': 'tenant-http' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 11,
        method: 'SendStreamingMessage',
        params: { message: { messageId: 'msg_http_1', role: 'user', parts: [{ text: '流式任务' }] } },
      }),
    });

    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type') ?? '', /text\/event-stream/);
    assert.ok(response.body, '应有可读流');

    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let events = 0;
    let sawFinal = false;
    let taskId = '';

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let index = buffer.indexOf('\n\n');
      while (index !== -1) {
        const chunk = buffer.slice(0, index);
        buffer = buffer.slice(index + 2);
        const dataLine = chunk.split('\n').find((line) => line.startsWith('data: '));
        if (dataLine) {
          events += 1;
          const payload = JSON.parse(dataLine.slice(6));
          const result = payload.result;
          if (result?.task?.id) taskId = result.task.id;
          if (result?.final === true) sawFinal = true;
        }
        index = buffer.indexOf('\n\n');
      }
      if (sawFinal) break;
    }

    await reader.cancel().catch(() => {});

    assert.ok(events >= 1, `至少一条事件，实际 ${events}`);
    assert.match(taskId, /^task_/, '事件里应带 taskId');
    // 超时预算内没有执行器推进任务，最后一条应是 final=false + reason=timeout
    assert.equal(sawFinal, false);
  });
});

test('POST /a2a 的普通方法仍返回 JSON（不被流式分支影响）', async () => {
  await withServer(async (base) => {
    const response = await fetch(`${base}/a2a`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-tenant-id': 'tenant-http' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 12, method: 'ListTasks', params: {} }),
    });
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type') ?? '', /application\/json/);
    const body = (await response.json()) as { result?: { tasks?: unknown[] } };
    assert.ok(Array.isArray(body.result?.tasks));
  });
});
