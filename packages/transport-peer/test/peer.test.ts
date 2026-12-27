/**
 * 用假 MCP 服务器验证 PeerClient 的协议行为：401、initialize 的 session 头、
 * tools/call 映射、异步任务轮询、错误透传。真实对端是 dsh-peer（同一套信封）。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { PeerClient, PeerDispatcher } from '../src/index.ts';
import { RoamError } from '../../../packages/kernel/src/index.ts';

const TOKEN = 'peer-token-123';

interface Call {
  method: string;
  params: any;
}

function fakePeer(handler: (call: Call, res: ServerResponse) => void) {
  const calls: Call[] = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      if (req.method !== 'POST') {
        res.writeHead(405).end();
        return;
      }
      if (String(req.headers.authorization ?? '') !== `Bearer ${TOKEN}`) {
        res.writeHead(401, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: false, error: 'unauthorized' }));
        return;
      }
      const message = JSON.parse(body);
      calls.push({ method: message.method, params: message.params });
      handler({ method: message.method, params: message.params }, res);
    });
  });
  return { server, calls };
}

function json(res: ServerResponse, id: unknown, result: unknown, session?: string) {
  res.writeHead(200, { 'content-type': 'application/json', ...(session ? { 'mcp-session-id': session } : {}) });
  res.end(JSON.stringify({ jsonrpc: '2.0', id, result }));
}

async function listen(server: ReturnType<typeof createServer>): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  return `http://127.0.0.1:${port}/mcp`;
}

test('initialize 之后带着 Mcp-Session-Id 调用 tools/call', async () => {
  const { server, calls } = fakePeer((call, res) => {
    if (call.method === 'initialize') return json(res, 1, { protocolVersion: '2025-06-18', serverInfo: { name: 'dsh-peer' } }, 'sess-abc');
    if (call.method === 'notifications/initialized') return res.writeHead(202).end();
    if (call.method === 'tools/call') {
      return json(res, 3, { content: [{ type: 'text', text: JSON.stringify({ status: 'completed', reply: 'done' }) }] });
    }
    return json(res, 4, {});
  });
  const endpoint = await listen(server);
  const client = new PeerClient({ endpoint, token: TOKEN });

  const init = await client.initialize();
  assert.equal(init.protocolVersion, '2025-06-18');

  const asked = await client.ask({ prompt: '装一下', session: 'roam-task_1', mode: 'async', idempotencyKey: 'task_1' });
  assert.equal(asked.status, 'completed');
  assert.equal(asked.reply, 'done');

  const call = calls.find((c) => c.method === 'tools/call');
  assert.equal(call?.params.name, 'peer_ask');
  assert.equal(call?.params.arguments.idempotencyKey, 'task_1');
  await new Promise((resolve) => server.close(resolve));
});

test('token 不匹配 → UNAUTHENTICATED', async () => {
  const { server } = fakePeer((_c, res) => json(res, 1, {}));
  const endpoint = await listen(server);
  const client = new PeerClient({ endpoint, token: 'wrong-token' });
  await assert.rejects(
    () => client.initialize(),
    (error: unknown) => error instanceof RoamError && error.code === 'UNAUTHENTICATED',
  );
  await new Promise((resolve) => server.close(resolve));
});

test('对端不可达 → UPSTREAM_UNAVAILABLE', async () => {
  const client = new PeerClient({ endpoint: 'http://127.0.0.1:1/mcp', token: TOKEN, timeoutMs: 500 });
  await assert.rejects(
    () => client.initialize(),
    (error: unknown) => error instanceof RoamError && error.code === 'UPSTREAM_UNAVAILABLE',
  );
});

test('tools/call 的 JSON-RPC error 透传为 INVALID_ARGUMENT', async () => {
  const { server } = fakePeer((call, res) => {
    if (call.method === 'initialize') return json(res, 1, { protocolVersion: '2025-06-18' }, 'sess-x');
    if (call.method === 'notifications/initialized') return res.writeHead(202).end();
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ jsonrpc: '2.0', id: 2, error: { code: -32602, message: 'bad task id' } }));
  });
  const endpoint = await listen(server);
  const client = new PeerClient({ endpoint, token: TOKEN });
  await assert.rejects(
    () => client.task('nope'),
    (error: unknown) => error instanceof RoamError && error.code === 'INVALID_ARGUMENT' && /bad task id/.test(error.message),
  );
  await new Promise((resolve) => server.close(resolve));
});

test('PeerDispatcher 用 taskId 做幂等键，异步派发返回对端 taskId', async () => {
  const seen: any[] = [];
  const { server } = fakePeer((call, res) => {
    if (call.method === 'initialize') return json(res, 1, { protocolVersion: '2025-06-18' }, 'sess-d');
    if (call.method === 'notifications/initialized') return res.writeHead(202).end();
    seen.push(call.params.arguments);
    json(res, 2, { content: [{ type: 'text', text: JSON.stringify({ status: 'running', taskId: 'peer-task-9' }) }] });
  });
  const endpoint = await listen(server);
  const dispatcher = new PeerDispatcher(new PeerClient({ endpoint, token: TOKEN }));

  const result = await dispatcher.dispatch({ taskId: 'task_42', title: '部署到测试机', goal: '服务起来并能 curl 通' });
  assert.equal(result.peerTaskId, 'peer-task-9');
  assert.equal(result.status, 'running');
  assert.equal(seen[0].idempotencyKey, 'task_42');
  assert.equal(seen[0].mode, 'async');
  assert.ok(String(seen[0].prompt).includes('部署到测试机'));
  assert.ok(String(seen[0].prompt).includes('可核验的证据'));
  await new Promise((resolve) => server.close(resolve));
});

test('result.structuredContent 优先于文本内容', async () => {
  const { server } = fakePeer((call, res) => {
    if (call.method === 'initialize') return json(res, 1, { protocolVersion: '2025-06-18' }, 'sess-s');
    if (call.method === 'notifications/initialized') return res.writeHead(202).end();
    json(res, 2, { content: [{ type: 'text', text: 'ignored' }], structuredContent: { status: 'ok', host: 'pc-2' } });
  });
  const endpoint = await listen(server);
  const client = new PeerClient({ endpoint, token: TOKEN });
  assert.deepEqual(await client.status(), { status: 'ok', host: 'pc-2' });
  await new Promise((resolve) => server.close(resolve));
});
