/**
 * 任务派发端点测试：用假的 MCP 对端验证 dispatch 全链路。
 * 对端协议与 dsh-peer 一致（POST /mcp，Bearer，tools/call）。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { buildServer } from '../src/server.ts';
import { FixedClock } from '../../../packages/kernel/src/index.ts';

const T0 = new FixedClock('2026-12-27T00:00:00.000Z');

function fakePeer() {
  const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      if (req.headers.authorization !== 'Bearer peer-token') {
        res.writeHead(401).end(JSON.stringify({ error: 'unauthorized' }));
        return;
      }
      let payload: { id?: number | string; method?: string };
      try {
        payload = JSON.parse(body || '{}');
      } catch {
        res.writeHead(400).end();
        return;
      }
      const reply = (result: unknown) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: payload.id ?? 1, result }));
      };

      if (String(payload.method).startsWith('notifications/')) {
        res.writeHead(202).end();
        return;
      }
      if (payload.method === 'initialize') {
        reply({ protocolVersion: '2025-06-18', serverInfo: { name: 'fake-peer', version: '0.1.0' }, capabilities: { tools: {} } });
        return;
      }
      if (payload.method === 'tools/list') {
        reply({ tools: [{ name: 'peer_ask', description: 'ask', inputSchema: { type: 'object' } }] });
        return;
      }
      if (payload.method === 'tools/call') {
        const params = (payload as unknown as { params: { name: string; arguments: Record<string, unknown> } }).params;
        calls.push({ name: params.name, args: params.arguments });
        reply({ content: [{ type: 'text', text: JSON.stringify({ taskId: 'peer_task_1', status: 'accepted' }) }] });
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: payload.id ?? 1, error: { code: -32601, message: 'nope' } }));
    });
  });
  return { server, calls };
}

test('dispatch：建任务 → 派到对端 → 对端收到 prompt 与幂等键 → 任务上留痕', async () => {
  const { server: peer, calls } = fakePeer();
  await new Promise<void>((done) => peer.listen(0, '127.0.0.1', () => done()));
  const port = (peer.address() as { port: number }).port;

  const app = buildServer({ clock: T0 });
  const headers = { 'x-tenant-id': 'tenant-1' };

  const created = await app.inject({
    method: 'POST',
    url: '/a2a',
    headers,
    payload: { jsonrpc: '2.0', id: 1, method: 'SendMessage', params: { message: { messageId: 'm1', role: 'user', parts: [{ text: '把构建跑一遍' }] } } },
  });
  const taskId = created.json().result.id as string;

  const dispatched = await app.inject({
    method: 'POST',
    url: `/tasks/${taskId}/dispatch`,
    headers,
    payload: { endpoint: `http://127.0.0.1:${port}/mcp`, token: 'peer-token', goal: '构建通过' },
  });

  assert.equal(dispatched.statusCode, 200, JSON.stringify(dispatched.json()));
  const body = dispatched.json();
  assert.equal(body.data.peerTaskId, 'peer_task_1');
  assert.equal(body.data.status, 'accepted');

  const ask = calls.find((call) => call.name === 'peer_ask');
  assert.ok(ask, '对端应收到 peer_ask');
  assert.equal(ask?.args.idempotencyKey, taskId, '幂等键必须是 taskId');
  assert.equal(ask?.args.mode, 'async');
  assert.match(String(ask?.args.prompt), /把构建跑一遍/);

  await app.close();
  await new Promise<void>((done) => peer.close(() => done()));
});

test('dispatch：缺 endpoint/token → 422；任务不存在 → 404；对端不可达 → 502', async () => {
  const app = buildServer({ clock: T0 });
  const headers = { 'x-tenant-id': 'tenant-1' };

  const noEndpoint = await app.inject({ method: 'POST', url: '/tasks/task_x/dispatch', headers, payload: {} });
  assert.equal(noEndpoint.statusCode, 422);

  const missing = await app.inject({
    method: 'POST',
    url: '/tasks/task_missing/dispatch',
    headers,
    payload: { endpoint: 'http://127.0.0.1:1/mcp', token: 't' },
  });
  assert.equal(missing.statusCode, 404);

  const created = await app.inject({
    method: 'POST',
    url: '/a2a',
    headers,
    payload: { jsonrpc: '2.0', id: 1, method: 'SendMessage', params: { message: { messageId: 'm2', role: 'user', parts: [{ text: '任务' }] } } },
  });
  const taskId = created.json().result.id as string;

  const unreachable = await app.inject({
    method: 'POST',
    url: `/tasks/${taskId}/dispatch`,
    headers,
    payload: { endpoint: 'http://127.0.0.1:1/mcp', token: 't' },
  });
  assert.equal(unreachable.statusCode, 502);
  assert.equal(unreachable.json().error.code, 'UPSTREAM_UNAVAILABLE');

  await app.close();
});
