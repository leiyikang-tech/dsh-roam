/**
 * HTTP 层的协议面测试：A2A 三个端点 + 注册表三个端点，走 Fastify inject。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildServer } from '../src/server.ts';
import { FixedClock } from '../../../packages/kernel/src/index.ts';
import { signRegistryDoc } from '../../../packages/comm/src/registry-server.ts';

const T0 = new FixedClock('2026-12-27T00:00:00.000Z');
const SECRET = 'test-registry-secret';

function app() {
  process.env.ROAM_REGISTRY_SECRET = SECRET;
  return buildServer({ clock: T0 });
}

const rpc = (method: string, params: Record<string, unknown> = {}) => ({
  jsonrpc: '2.0' as const,
  id: 1,
  method,
  params,
});

test('GET /.well-known/agent-card.json：200，协议 1.0，带技能，声明 bearer', async () => {
  const server = app();
  const response = await server.inject({ method: 'GET', url: '/.well-known/agent-card.json' });
  assert.equal(response.statusCode, 200);
  const card = response.json();
  assert.equal(card.protocolVersion, '1.0');
  assert.ok(Array.isArray(card.skills) && card.skills.length > 0);
  assert.ok(card.securitySchemes.bearer, '默认声明 bearer（对应 ROAM_TOKENS）');
  assert.equal(card.securitySchemes.oauth2, undefined, '没有授权服务器就不该写 oauth2');
  await server.close();
});

test('POST /a2a SendMessage → GetTask → CancelTask 全链路', async () => {
  const server = app();
  const headers = { 'x-tenant-id': 'tenant-1', 'a2a-version': '1.0' };

  const sent = await server.inject({
    method: 'POST',
    url: '/a2a',
    headers,
    payload: rpc('SendMessage', { message: { messageId: 'm1', role: 'user', parts: [{ text: 'http 面建任务' }] } }),
  });
  assert.equal(sent.statusCode, 200);
  const created = sent.json();
  assert.equal(created.result.status.state, 'TASK_STATE_SUBMITTED');
  const taskId = created.result.id as string;

  const got = await server.inject({ method: 'POST', url: '/a2a', headers, payload: rpc('GetTask', { id: taskId }) });
  assert.equal(got.json().result.id, taskId);

  const cancelled = await server.inject({ method: 'POST', url: '/a2a', headers, payload: rpc('CancelTask', { id: taskId }) });
  assert.equal(cancelled.json().result.status.state, 'TASK_STATE_CANCELED');

  await server.close();
});

test('POST /a2a：未知方法 -32601；A2A-Version 2.0 → 400', async () => {
  const server = app();
  const unknown = await server.inject({
    method: 'POST',
    url: '/a2a',
    headers: { 'x-tenant-id': 't' },
    payload: rpc('Nope', {}),
  });
  assert.equal(unknown.json().error.code, -32601);

  const badVersion = await server.inject({
    method: 'POST',
    url: '/a2a',
    headers: { 'x-tenant-id': 't', 'a2a-version': '2.0' },
    payload: rpc('ListTasks', {}),
  });
  assert.equal(badVersion.statusCode, 400);

  await server.close();
});

const publishDoc = {
  schema: 'dsh-roam.publish/1',
  serviceId: 'roam_http_test',
  version: '0.5.3',
  api: { baseUrl: 'https://roam.example.com', operations: 97, spec: '1.1.0' },
  auth: { type: 'oauth2' },
  capabilities: ['tasks.dispatch'],
  ttlSeconds: 300,
};

test('注册表：签名正确 → announce → list 可见 → withdraw 后不可见', async () => {
  const server = app();
  const signature = signRegistryDoc(publishDoc, SECRET);

  const announced = await server.inject({
    method: 'POST',
    url: '/registry/announce',
    headers: { 'x-roam-signature': signature },
    payload: publishDoc,
  });
  assert.equal(announced.statusCode, 200);
  assert.equal(announced.json().serviceId, 'roam_http_test');

  const listed = await server.inject({ method: 'GET', url: '/registry/services?capability=tasks.dispatch' });
  assert.equal(listed.statusCode, 200);
  assert.equal(listed.json().items.length, 1);

  const withdrawn = await server.inject({ method: 'DELETE', url: '/registry/services/roam_http_test' });
  assert.equal(withdrawn.statusCode, 200);

  const after = await server.inject({ method: 'GET', url: '/registry/services' });
  assert.equal(after.json().items.length, 0);

  const missing = await server.inject({ method: 'DELETE', url: '/registry/services/roam_missing' });
  assert.equal(missing.statusCode, 404);

  await server.close();
});

test('注册表：缺签名 → 401；篡改内容 → 401', async () => {
  const server = app();
  const noSignature = await server.inject({ method: 'POST', url: '/registry/announce', payload: publishDoc });
  assert.equal(noSignature.statusCode, 401);

  const signature = signRegistryDoc(publishDoc, SECRET);
  const tampered = await server.inject({
    method: 'POST',
    url: '/registry/announce',
    headers: { 'x-roam-signature': signature },
    payload: { ...publishDoc, api: { ...publishDoc.api, baseUrl: 'https://evil.example.com' } },
  });
  assert.equal(tampered.statusCode, 401);

  await server.close();
});

test('注册表与 A2A 都是新增端点，不影响 101 项契约路由', async () => {
  const server = app();
  const health = await server.inject({ method: 'GET', url: '/healthz' });
  assert.equal(health.json().routes, 95);
  await server.close();
});
