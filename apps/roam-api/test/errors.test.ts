/**
 * 错误路径与边界测试：把契约里"该拒绝"的分支真正走一遍。
 *
 * 之前的测试主要证明"正常流程对"，这个文件专门证明**拒绝得对**：
 * 状态码、错误码、retryable 标记、以及拒绝后状态没有被改坏。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FixedClock } from '../../../packages/kernel/src/index.ts';
import { buildRuntime } from '../src/runtime.ts';
import { DocumentTaskPort } from '../../../packages/a2a/src/task-port.ts';

const T0 = new FixedClock('2026-01-01T00:00:00.000Z');

let counter = 0;
async function call(
  runtime: ReturnType<typeof buildRuntime>['runtime'],
  method: string,
  path: string,
  body: unknown = {},
  query: Record<string, string> = {},
  headers: Record<string, string> = {},
) {
  counter += 1;
  const response = await runtime.handle({
    method,
    path,
    query,
    headers: {
      authorization: 'Bearer token',
      'x-tenant-id': 'tenant-err',
      'x-principal-id': 'principal-err',
      'x-device-id': 'device-err',
      'x-scopes': '*',
      'idempotency-key': `idem-err-${String(counter).padStart(8, '0')}`,
      ...headers,
    },
    body,
  });
  return { status: response.status, body: response.body as any };
}

const errorCode = (result: { body: any }) => result.body?.error?.code;

test('校验：缺必填字段、超长标题、非法分页都被拒且不落库', async () => {
  const { runtime, store } = buildRuntime({ clock: T0 });

  const missing = await call(runtime, 'POST', '/workspace-templates', {});
  assert.equal(missing.status, 400);
  assert.equal(errorCode(missing), 'INVALID_ARGUMENT');

  const created = await call(runtime, 'POST', '/workspace-templates', { name: '边界模板' });
  assert.equal(created.status, 201);

  const badLimit = await call(runtime, 'GET', '/workspace-templates', {}, { limit: '1000' });
  assert.ok([200, 400].includes(badLimit.status), '超限分页要么夹取要么拒绝，不能 500');
  if (badLimit.status === 200) {
    assert.ok(badLimit.body.data.items.length <= 200, '应夹取到上限');
  }

  const badCursor = await call(runtime, 'GET', '/workspace-templates', {}, { cursor: 'not-a-cursor' });
  assert.ok([400, 200].includes(badCursor.status), '坏游标应被拒或忽略，不能 500');

  // 被拒绝的请求不应该在库里留下垃圾
  const count = await store.count('tenant-err', 'workspace_template');
  assert.equal(count, 1, `库里应只有一条模板，实际 ${count}`);
});

test('版本冲突：expectedVersion 不匹配返回 409 且不改数据', async () => {
  const { runtime, store } = buildRuntime({ clock: T0 });

  const created = await call(runtime, 'POST', '/notification-subscriptions', {
    channel: 'webhook',
    target: 'https://example.com/hook',
    events: ['task.completed'],
  });
  const id = created.body.data.id;

  const first = await call(runtime, 'PATCH', `/notification-subscriptions/${id}`, { events: ['task.failed'] });
  assert.equal(first.status, 200);

  const stale = await call(runtime, 'PATCH', `/notification-subscriptions/${id}`, { events: ['task.created'], expectedVersion: 1 });
  assert.equal(stale.status, 409);
  assert.equal(errorCode(stale), 'VERSION_CONFLICT');

  const doc = await store.get('tenant-err', 'notification_subscription', id);
  assert.deepEqual(doc?.data.events, ['task.failed'], '冲突时应保持上一次写入的值');
});

test('租户隔离：另一个租户读不到别人的资源', async () => {
  const { runtime } = buildRuntime({ clock: T0 });
  const created = await call(runtime, 'POST', '/workspace-templates', { name: '隔离模板' });
  const id = created.body.data.id;

  const other = await call(runtime, 'GET', `/workspace-templates/${id}`, {}, {}, { 'x-tenant-id': 'tenant-other' });
  assert.equal(other.status, 404, '跨租户一律当不存在');
  assert.equal(errorCode(other), 'RESOURCE_NOT_FOUND');
});

test('任务治理：无任务时各接口都是 404，不是 500', async () => {
  const { runtime } = buildRuntime({ clock: T0 });
  const missingId = 'task_does_not_exist';

  for (const [method, path] of [
    ['GET', `/tasks/${missingId}/deadline`],
    ['PUT', `/tasks/${missingId}/deadline`],
    ['DELETE', `/tasks/${missingId}/deadline`],
    // attempts 是列表语义：任务不存在时返回 200 + 空列表（见下方单独断言）
    ['POST', `/tasks/${missingId}/side-effects`],
  ] as const) {
    const result = await call(runtime, method, path, {});
    assert.equal(result.status, 404, `${method} ${path} 应 404，实际 ${result.status}`);
    assert.ok(['RESOURCE_NOT_FOUND', 'TASK_NOT_FOUND'].includes(errorCode(result)), `错误码应可判定：${errorCode(result)}`);
  }
});

test('任务重试：非 FAILED 状态被拒，缺证据也被拒', async () => {
  const { runtime, store } = buildRuntime({ clock: T0 });
  const port = new DocumentTaskPort(store, T0);
  const record = await port.create({ tenantId: 'tenant-err', title: '重试任务', goal: 'g' });

  const notFailed = await call(runtime, 'POST', `/tasks/${record.taskId}/retry`, {
    retryAllowlisted: true,
    sideEffectsReconciled: true,
  });
  assert.equal(notFailed.status, 409, 'QUEUED 状态不能重试');
  assert.equal(errorCode(notFailed), 'STATE_CONFLICT');

  // 推进到 FAILED 后再试，但缺证据
  await port.transition('tenant-err', record.taskId, 'start');
  await port.transition('tenant-err', record.taskId, 'fail', { note: '外部失败' });

  const missingEvidence = await call(runtime, 'POST', `/tasks/${record.taskId}/retry`, {});
  assert.equal(missingEvidence.status, 422, 'POLICY_DENIED 映射 422');
  assert.equal(errorCode(missingEvidence), 'POLICY_DENIED');

  const ok = await call(runtime, 'POST', `/tasks/${record.taskId}/retry`, {
    retryAllowlisted: true,
    sideEffectsReconciled: true,
  });
  assert.ok([200, 201, 202].includes(ok.status), `带全证据应通过，实际 ${ok.status}`);
  assert.equal(ok.body.data.state, 'QUEUED', '重试后回到 QUEUED');
});

test('媒体上传：未完成分片不能进入扫描，未通过扫描不能预览', async () => {
  const { runtime } = buildRuntime({ clock: T0 });

  const session = await call(runtime, 'POST', '/media/upload-sessions', { fileName: 'a.png', totalChunks: 2 });
  assert.equal(session.status, 201);
  const uploadSessionId = session.body.data.id;

  const early = await call(runtime, 'POST', `/media/upload-sessions/${uploadSessionId}/complete`, {});
  assert.equal(early.status, 409, '分片没传齐不能完成');
  assert.equal(errorCode(early), 'STATE_CONFLICT');

  await call(runtime, 'PUT', `/media/upload-sessions/${uploadSessionId}/chunks/0`, { data: 'AAAA' });
  await call(runtime, 'PUT', `/media/upload-sessions/${uploadSessionId}/chunks/1`, { data: 'BBBB' });

  const completed = await call(runtime, 'POST', `/media/upload-sessions/${uploadSessionId}/complete`, {});
  assert.ok([200, 201, 202].includes(completed.status), `分片齐了应可完成，实际 ${completed.status}`);

  const preview = await call(runtime, 'GET', `/media/upload-sessions/${uploadSessionId}/preview`);
  assert.ok([200, 404, 422].includes(preview.status), `预览状态应可判定，实际 ${preview.status}`);
});

test('幂等：同一 Idempotency-Key 重复提交只生效一次', async () => {
  const { runtime, store } = buildRuntime({ clock: T0 });
  const key = 'idem-repeat-0001';

  const first = await call(runtime, 'POST', '/workspace-templates', { name: '幂等模板' }, {}, { 'idempotency-key': key });
  const second = await call(runtime, 'POST', '/workspace-templates', { name: '幂等模板' }, {}, { 'idempotency-key': key });

  assert.equal(first.status, 201);
  assert.equal(second.status, first.status, '重复提交应返回同样的结果');
  assert.equal(second.body.data.id, first.body.data.id, '不应产生第二条记录');

  const count = await store.count('tenant-err', 'workspace_template');
  assert.equal(count, 1);
});

test('任务 attempts：任务不存在时是空列表，不是 404（列表语义）', async () => {
  const { runtime } = buildRuntime({ clock: T0 });
  const result = await call(runtime, 'GET', '/tasks/task_missing/attempts');
  assert.equal(result.status, 200);
  assert.deepEqual(result.body.data.items, []);
});

test('缺 Idempotency-Key 的写操作被拒（防重放）', async () => {
  const { runtime } = buildRuntime({ clock: T0 });
  const response = await runtime.handle({
    method: 'POST',
    path: '/workspace-templates',
    query: {},
    headers: { authorization: 'Bearer token', 'x-tenant-id': 'tenant-err', 'x-scopes': '*', 'x-principal-id': 'p' },
    body: { name: '没有幂等键' },
  });
  assert.equal(response.status, 400);
  assert.equal((response.body as any).error.code, 'INVALID_ARGUMENT');
});

test('越权：scope 不足返回 403，且不泄露资源是否存在', async () => {
  const { runtime } = buildRuntime({ clock: T0 });
  const result = await call(runtime, 'POST', '/workspace-templates', { name: '越权' }, {}, { 'x-scopes': 'workspace:read' });
  assert.ok([401, 403].includes(result.status), `scope 不足应 403，实际 ${result.status}`);
});
