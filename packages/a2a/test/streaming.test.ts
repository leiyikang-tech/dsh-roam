/**
 * A2A 流式（SendStreamingMessage）测试。
 *
 * 语义约定（见 src/server.ts 的 handleStreaming）：
 *   - 立即推当前任务快照，final=false
 *   - 状态变化再推，终态那条 final=true 并结束
 *   - 超时未终态：推 final=false + reason=timeout，由订阅方继续 GetTask 轮询
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FixedClock } from '../../kernel/src/index.ts';
import { MemoryDocumentStore } from '../../store/src/index.ts';
import { ContextMapper } from '../src/context-map.ts';
import { DocumentTaskPort } from '../src/task-port.ts';
import { createA2AServer, type A2AStreamEvent } from '../src/server.ts';

const T0 = '2026-12-27T00:00:00.000Z';

function build() {
  const clock = new FixedClock(T0);
  const store = new MemoryDocumentStore();
  const port = new DocumentTaskPort(store, clock);
  const mapper = new ContextMapper({ clock: () => clock.now() });
  const server = createA2AServer({ port, mapper, version: '0.1.0' });
  return { clock, store, port, mapper, server };
}

const streaming = (text: string) => ({
  jsonrpc: '2.0' as const,
  id: 7,
  method: 'SendStreamingMessage',
  params: {
    message: {
      messageId: 'msg_stream_1',
      role: 'user',
      parts: [{ text }],
    },
  },
});

const collect = () => {
  const events: A2AStreamEvent[] = [];
  return { events, emit: (event: A2AStreamEvent) => events.push(event) };
};

test('流式：先推快照，状态变化后再推到终态', async () => {
  const { server, port } = build();
  const { events, emit } = collect();

  // 建任务后立刻推进到 RUNNING，验证"快照 + 变化"两条事件
  const streamingDone = server.handleStreaming(streaming('写一份竞品分析'), { tenantId: 'tenant-a' }, emit, {
    timeoutMs: 3000,
    intervalMs: 20,
  });

  await new Promise((resolve) => setTimeout(resolve, 60));
  const created = events[0];
  assert.equal(created.event, 'task');
  const first = (created.data as any).result;
  assert.equal(first.final, false);
  const taskId = first.task.id as string;

  await port.transition('tenant-a', taskId, 'start');
  // 给推流一次轮询的机会，否则 RUNNING 会被下一个状态覆盖掉（真实场景同理）
  await new Promise((resolve) => setTimeout(resolve, 80));
  await port.transition('tenant-a', taskId, 'complete', { note: '完成' });
  await streamingDone;

  const states = events
    .filter((e) => e.event === 'task')
    .map((e) => ((e.data as any).result.task.status.state as string));
  assert.ok(states.includes('TASK_STATE_WORKING'), `应推过 WORKING，实际 ${states.join(',')}`);
  assert.equal(states.at(-1), 'TASK_STATE_COMPLETED');

  const last = (events.at(-1)!.data as any).result;
  assert.equal(last.final, true);
});

test('流式：超时未到终态，明确标注 reason=timeout 而不是假装完成', async () => {
  const { server } = build();
  const { events, emit } = collect();

  await server.handleStreaming(streaming('长任务'), { tenantId: 'tenant-b' }, emit, {
    timeoutMs: 80,
    intervalMs: 20,
  });

  const last = (events.at(-1)!.data as any).result;
  assert.equal(last.final, false);
  assert.equal(last.reason, 'timeout');
  assert.equal(last.task.status.state, 'TASK_STATE_SUBMITTED');
});

test('流式：任务不存在时推 error 事件而不是静默结束', async () => {
  const { server } = build();
  const { events, emit } = collect();

  const payload = streaming('追加');
  (payload.params.message as any).taskId = 'task_not_exist';

  await server.handleStreaming(payload, { tenantId: 'tenant-c' }, emit, { timeoutMs: 100, intervalMs: 20 });

  assert.equal(events.length, 1);
  assert.equal(events[0].event, 'error');
  assert.equal((events[0].data as any).error.code, -32001);
});

test('流式：非 SendStreamingMessage 打到流式入口被拒（-32004）', async () => {
  const { server } = build();
  const { events, emit } = collect();

  await server.handleStreaming(
    { jsonrpc: '2.0', id: 1, method: 'SendMessage', params: {} },
    { tenantId: 'tenant-d' },
    emit,
  );

  assert.equal(events[0].event, 'error');
  assert.equal((events[0].data as any).error.code, -32004);
});

test('非流式入口收到 SendStreamingMessage 时提示走 SSE 通道', async () => {
  const { server } = build();
  const result = await server.handleJsonRpc(streaming('x'), { tenantId: 'tenant-e' });
  assert.equal(result.status, 200);
  const error = (result.body as any).error;
  assert.equal(error.code, -32004);
  assert.match(error.message, /text\/event-stream/);
});
