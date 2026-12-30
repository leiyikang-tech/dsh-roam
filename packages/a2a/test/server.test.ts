/**
 * A2A 服务端测试：JSON-RPC 方法、错误码、租户隔离、Agent Card、版本头。
 * 用内存 DocumentStore + 真实状态机，不 mock 业务逻辑。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FixedClock } from '../../kernel/src/index.ts';
import { MemoryDocumentStore } from '../../store/src/index.ts';
import { ContextMapper } from '../src/context-map.ts';
import { DocumentTaskPort, TASK_COLLECTION } from '../src/task-port.ts';
import { createA2AServer } from '../src/server.ts';
import { A2A_SPEC_VERSION } from '../src/index.ts';

const T0 = '2026-12-27T00:00:00.000Z';

function build(options: { idFactory?: () => string } = {}) {
  const clock = new FixedClock(T0);
  const store = new MemoryDocumentStore();
  const port = new DocumentTaskPort(store, clock);
  const mapper = new ContextMapper({ clock: () => clock.now(), ...(options.idFactory ? { idFactory: options.idFactory } : {}) });
  const server = createA2AServer({ port, mapper, version: '0.5.3' });
  return { clock, store, port, mapper, server };
}

const rpc = (method: string, params: Record<string, unknown> = {}, id: string | number = 1) => ({
  jsonrpc: '2.0' as const,
  id,
  method,
  params,
});

const message = (text: string, extra: Record<string, unknown> = {}) => ({
  messageId: `msg_${text.length}_${Math.random().toString(16).slice(2, 8)}`,
  role: 'user',
  parts: [{ text }],
  ...extra,
});

test('Agent Card：位置正确、带技能、协议版本 1.0', () => {
  const { server } = build();
  const card = server.agentCard('https://roam.example.com/');
  assert.equal(card.protocolVersion, A2A_SPEC_VERSION);
  assert.equal(card.url, 'https://roam.example.com/a2a');
  assert.deepEqual(card.skills.map((skill) => skill.id), ['task.receive', 'task.query', 'task.cancel']);
  assert.ok(card.securitySchemes.bearer, '默认 bearer');
});

test('SendMessage 不带 taskId：新建任务并返回 SUBMITTED，contextId 由映射表给出', async () => {
  const { server, mapper } = build({ idFactory: () => 'ctx_fixed_0001' });
  const response = await server.handleJsonRpc(rpc('SendMessage', { message: message('帮我导出工作区') }), { tenantId: 'tenant-1' });
  const body = response.body as { result: { id: string; status: { state: string }; contextId: string } };

  assert.equal(response.status, 200);
  assert.equal(body.result.status.state, 'TASK_STATE_SUBMITTED');
  assert.match(body.result.contextId, /^ctx_/);
  const binding = await mapper.fromContextId(body.result.contextId);
  assert.equal(binding.tenantId, 'tenant-1');
  assert.equal(binding.scopeId, body.result.id);
});

test('GetTask 返回映射后的状态；未知 id 报 -32001，不泄露存在性', async () => {
  const { server } = build();
  const created = (await server.handleJsonRpc(rpc('SendMessage', { message: message('任务 A') }), { tenantId: 'tenant-1' }))
    .body as { result: { id: string } };

  const found = await server.handleJsonRpc(rpc('GetTask', { id: created.result.id }), { tenantId: 'tenant-1' });
  assert.equal((found.body as { result: { status: { state: string } } }).result.status.state, 'TASK_STATE_SUBMITTED');

  const missing = await server.handleJsonRpc(rpc('GetTask', { id: 'task_nope' }), { tenantId: 'tenant-1' });
  assert.equal((missing.body as { error: { code: number } }).error.code, -32001);

  // 另一个租户拿同一个 id：同样是"找不到"
  const foreign = await server.handleJsonRpc(rpc('GetTask', { id: created.result.id }), { tenantId: 'tenant-2' });
  assert.equal((foreign.body as { error: { code: number } }).error.code, -32001);
});

test('CancelTask：QUEUED → CANCELLED；终态再取消报 -32002', async () => {
  const { server } = build();
  const created = (await server.handleJsonRpc(rpc('SendMessage', { message: message('要取消的任务') }), { tenantId: 'tenant-1' }))
    .body as { result: { id: string } };

  const cancelled = await server.handleJsonRpc(rpc('CancelTask', { id: created.result.id }), { tenantId: 'tenant-1' });
  assert.equal((cancelled.body as { result: { status: { state: string } } }).result.status.state, 'TASK_STATE_CANCELED');

  const again = await server.handleJsonRpc(rpc('CancelTask', { id: created.result.id }), { tenantId: 'tenant-1' });
  assert.equal((again.body as { error: { code: number } }).error.code, -32002);
});

test('给终态任务再发消息：拒绝；给进行中的任务发消息：版本 +1', async () => {
  const { server, port } = build();
  const created = (await server.handleJsonRpc(rpc('SendMessage', { message: message('进行中') }), { tenantId: 'tenant-1' }))
    .body as { result: { id: string } };

  const before = await port.get('tenant-1', created.result.id);
  const updated = (await server.handleJsonRpc(rpc('SendMessage', { message: message('补充说明', { taskId: created.result.id }) }), { tenantId: 'tenant-1' }))
    .body as { result: { metadata: { 'dsh-roam': { version: number } } } };
  assert.equal(updated.result.metadata['dsh-roam'].version, (before?.version ?? 0) + 1);

  await server.handleJsonRpc(rpc('CancelTask', { id: created.result.id }), { tenantId: 'tenant-1' });
  const rejected = await server.handleJsonRpc(rpc('SendMessage', { message: message('还想再说一句', { taskId: created.result.id }) }), { tenantId: 'tenant-1' });
  assert.equal((rejected.body as { error: { code: number } }).error.code, -32002);
});

test('ListTasks 按租户隔离，支持 contextId 过滤', async () => {
  const { server, mapper } = build();
  const a = (await server.handleJsonRpc(rpc('SendMessage', { message: message('租户一的任务') }), { tenantId: 'tenant-1' }))
    .body as { result: { id: string; contextId: string } };
  await server.handleJsonRpc(rpc('SendMessage', { message: message('租户二的任务') }), { tenantId: 'tenant-2' });

  const list = (await server.handleJsonRpc(rpc('ListTasks', {}), { tenantId: 'tenant-1' })).body as {
    result: { tasks: Array<{ id: string }> };
  };
  assert.equal(list.result.tasks.length, 1);
  assert.equal(list.result.tasks[0].id, a.result.id);

  const byContext = (await server.handleJsonRpc(rpc('ListTasks', { contextId: a.result.contextId }), { tenantId: 'tenant-1' })).body as {
    result: { tasks: Array<{ id: string }> };
  };
  assert.equal(byContext.result.tasks.length, 1);

  // 别人的 contextId 拿来过滤 → 报参数错误，不返回内容
  const foreignContext = await mapper.toContextId({ tenantId: 'tenant-2', scope: 'task', scopeId: 'x' });
  const denied = await server.handleJsonRpc(rpc('ListTasks', { contextId: foreignContext }), { tenantId: 'tenant-1' });
  assert.equal((denied.body as { error: { code: number } }).error.code, -32602);
});

test('未知方法 -32601；流式 -32004；坏请求 400/-32600；缺参数 -32602', async () => {
  const { server } = build();
  const unknown = await server.handleJsonRpc(rpc('DeleteEverything', {}), { tenantId: 't' });
  assert.equal((unknown.body as { error: { code: number } }).error.code, -32601);

  const streaming = await server.handleJsonRpc(rpc('SendStreamingMessage', {}), { tenantId: 't' });
  assert.equal((streaming.body as { error: { code: number } }).error.code, -32004);

  const bad = await server.handleJsonRpc({ jsonrpc: '1.0', id: 1, method: 'GetTask' }, { tenantId: 't' });
  assert.equal(bad.status, 400);
  assert.equal((bad.body as { error: { code: number } }).error.code, -32600);

  const noParams = await server.handleJsonRpc(rpc('GetTask', {}), { tenantId: 't' });
  assert.equal((noParams.body as { error: { code: number } }).error.code, -32602);
});

test('A2A-Version 头：1.x 放行，2.x 拒绝 400', async () => {
  const { server } = build();
  const good = await server.handleJsonRpc(rpc('ListTasks', {}), { tenantId: 't', headers: { 'a2a-version': '1.3' } });
  assert.equal(good.status, 200);

  const bad = await server.handleJsonRpc(rpc('ListTasks', {}), { tenantId: 't', headers: { 'a2a-version': '2.0' } });
  assert.equal(bad.status, 400);
  assert.match((bad.body as { error: { message: string } }).error.message, /A2A-Version/);
});

test('任务记录落在与 domain 相同的 task 集合，带上租户与上下文', async () => {
  const { server, store } = build();
  const created = (await server.handleJsonRpc(rpc('SendMessage', { message: message('落库检查') }), { tenantId: 'tenant-1' }))
    .body as { result: { id: string; contextId: string } };
  const doc = await store.get('tenant-1', TASK_COLLECTION, created.result.id);
  assert.equal(doc?.collection, TASK_COLLECTION);
  assert.equal(doc?.tenantId, 'tenant-1');
  assert.equal((doc?.data as { contextId: string }).contextId, created.result.contextId);
});

test('消息去重：同一 messageId 重复发送不重复加版本', async () => {
  const { server, port } = build();
  const created = (await server.handleJsonRpc(rpc('SendMessage', { message: message('去重') }), { tenantId: 'tenant-1' }))
    .body as { result: { id: string } };
  const payload = { message: { messageId: 'msg_same_0001', role: 'user', parts: [{ text: '重复消息' }], taskId: created.result.id } };

  await server.handleJsonRpc(rpc('SendMessage', payload), { tenantId: 'tenant-1' });
  const afterFirst = await port.get('tenant-1', created.result.id);
  await server.handleJsonRpc(rpc('SendMessage', payload), { tenantId: 'tenant-1' });
  const afterSecond = await port.get('tenant-1', created.result.id);

  assert.equal(afterSecond?.version, afterFirst?.version);
});
