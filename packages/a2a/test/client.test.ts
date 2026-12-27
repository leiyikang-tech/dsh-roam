/**
 * A2A 客户端测试：用假 A2A 服务（真 HTTP）验证请求/响应与错误映射。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { A2AClient, A2AError, isTerminal } from '../src/client.ts';

function fakeA2A() {
  const seen: Array<{ method: string; params: Record<string, unknown>; headers: Record<string, unknown> }> = [];
  const tasks = new Map<string, { id: string; state: string }>();
  let seq = 0;

  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      if (req.url === '/.well-known/agent-card.json') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ protocolVersion: '1.0', name: 'peer', skills: [] }));
        return;
      }
      if (req.url !== '/a2a' || req.method !== 'POST') {
        res.writeHead(404).end();
        return;
      }
      const payload = JSON.parse(body || '{}');
      seen.push({ method: payload.method, params: payload.params, headers: req.headers as Record<string, unknown> });

      const reply = (result: unknown) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: payload.id, result }));
      };
      const fail = (code: number, message: string) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: payload.id, error: { code, message } }));
      };

      if (payload.method === 'SendMessage') {
        const taskId = payload.params.message.taskId ?? `task_${++seq}`;
        const task = { id: taskId, state: 'TASK_STATE_SUBMITTED' };
        tasks.set(taskId, task);
        reply({ id: taskId, status: { state: task.state }, metadata: { 'dsh-roam': { version: 1 } } });
        return;
      }
      if (payload.method === 'GetTask') {
        const task = tasks.get(payload.params.id);
        if (!task) return fail(-32001, '任务不存在');
        reply({ id: task.id, status: { state: task.state } });
        return;
      }
      if (payload.method === 'CancelTask') {
        const task = tasks.get(payload.params.id);
        if (!task) return fail(-32001, '任务不存在');
        if (task.state === 'TASK_STATE_CANCELED') return fail(-32002, '任务已是终态');
        task.state = 'TASK_STATE_CANCELED';
        reply({ id: task.id, status: { state: task.state } });
        return;
      }
      if (payload.method === 'ListTasks') {
        reply({ tasks: [...tasks.values()].map((task) => ({ id: task.id, status: { state: task.state } })) });
        return;
      }
      fail(-32601, `未知方法：${payload.method}`);
    });
  });

  return { server, seen, tasks };
}

const withServer = async (fn: (ctx: { client: A2AClient; seen: any[]; tasks: Map<string, any>; base: string }) => Promise<void>) => {
  const fake = fakeA2A();
  await new Promise<void>((done) => fake.server.listen(0, '127.0.0.1', () => done()));
  const port = (fake.server.address() as { port: number }).port;
  const base = `http://127.0.0.1:${port}`;
  const client = new A2AClient({ endpoint: `${base}/a2a`, token: 'peer-token' });
  try {
    await fn({ client, seen: fake.seen, tasks: fake.tasks, base });
  } finally {
    await new Promise<void>((done) => fake.server.close(() => done()));
  }
};

test('发消息建任务：带上 Bearer 与 A2A-Version 头，返回 A2A Task', async () => {
  await withServer(async ({ client, seen }) => {
    const task = await client.sendMessage({ text: '跑一下构建' });
    assert.match(task.id, /^task_/);
    assert.equal(task.status.state, 'TASK_STATE_SUBMITTED');
    assert.equal(seen[0].method, 'SendMessage');
    assert.equal((seen[0].params.message as { parts: Array<{ text: string }> }).parts[0].text, '跑一下构建');
    assert.equal(seen[0].headers.authorization, 'Bearer peer-token');
    assert.equal(seen[0].headers['a2a-version'], '1.0');
  });
});

test('每次发消息生成不同 messageId；显式传入则原样使用', async () => {
  await withServer(async ({ client, seen }) => {
    await client.sendMessage({ text: 'a' });
    await client.sendMessage({ text: 'b' });
    await client.sendMessage({ text: 'c', messageId: 'msg_fixed' });
    const ids = seen.map((entry) => (entry.params.message as { messageId: string }).messageId);
    assert.equal(new Set(ids).size, 3);
    assert.equal(ids[2], 'msg_fixed');
  });
});

test('带 taskId 的消息复用已有任务', async () => {
  await withServer(async ({ client, seen }) => {
    const created = await client.sendMessage({ text: '第一句' });
    await client.sendMessage({ text: '补充', taskId: created.id });
    assert.equal((seen[1].params.message as { taskId: string }).taskId, created.id);
  });
});

test('GetTask / CancelTask / ListTasks', async () => {
  await withServer(async ({ client }) => {
    const created = await client.sendMessage({ text: '要取消' });
    const fetched = await client.getTask(created.id);
    assert.equal(fetched.id, created.id);

    const cancelled = await client.cancelTask(created.id);
    assert.equal(cancelled.status.state, 'TASK_STATE_CANCELED');

    const listed = await client.listTasks();
    assert.equal(listed.length, 1);
  });
});

test('错误映射：-32001 → A2AError 带 code；重复取消 → -32002', async () => {
  await withServer(async ({ client }) => {
    await assert.rejects(
      () => client.getTask('task_missing'),
      (error: unknown) => error instanceof A2AError && error.code === -32001,
    );

    const created = await client.sendMessage({ text: 'x' });
    await client.cancelTask(created.id);
    await assert.rejects(
      () => client.cancelTask(created.id),
      (error: unknown) => error instanceof A2AError && error.code === -32002,
    );
  });
});

test('对端不可达 → A2AError -32000（不抛原始 fetch 异常）', async () => {
  const client = new A2AClient({ endpoint: 'http://127.0.0.1:1/a2a', timeoutMs: 2000 });
  await assert.rejects(
    () => client.sendMessage({ text: 'x' }),
    (error: unknown) => error instanceof A2AError && error.code === -32000 && /不可达/.test(error.message),
  );
});

test('Agent Card 从 origin + 固定路径读取', async () => {
  await withServer(async ({ client, base }) => {
    const card = (await client.agentCard()) as { protocolVersion: string; name: string };
    assert.equal(card.protocolVersion, '1.0');
    assert.equal(card.name, 'peer');
    assert.ok(base.startsWith('http://127.0.0.1'));
  });
});

test('isTerminal 覆盖四个终态', () => {
  const state = (value: string) => ({ id: 't', status: { state: value } }) as never;
  assert.equal(isTerminal(state('TASK_STATE_COMPLETED')), true);
  assert.equal(isTerminal(state('TASK_STATE_FAILED')), true);
  assert.equal(isTerminal(state('TASK_STATE_CANCELED')), true);
  assert.equal(isTerminal(state('TASK_STATE_REJECTED')), true);
  assert.equal(isTerminal(state('TASK_STATE_WORKING')), false);
  assert.equal(isTerminal(state('TASK_STATE_INPUT_REQUIRED')), false);
});
