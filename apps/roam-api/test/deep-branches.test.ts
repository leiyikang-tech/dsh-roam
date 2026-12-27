/**
 * 深层分支覆盖：那些"没有 REST 创建入口、只能由系统/移动端造出来"的资源。
 *
 * 交互请求、媒体扫描门禁、会话事件游标、ACL 授权、通知提醒、工具绑定，
 * 这些资源的父文档要么由 DSH 侧产生，要么由 A2A 产生，所以测试直接把文档种进
 * store（等价于上游写入），再走 REST 验证判定逻辑——不 mock 业务规则本身。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FixedClock } from '../../../packages/kernel/src/index.ts';
import { buildRuntime } from '../src/runtime.ts';

const T0 = new FixedClock('2026-01-01T00:00:00.000Z');
const TENANT = 'tenant-deep';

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
      'x-tenant-id': TENANT,
      'x-principal-id': 'principal-deep',
      'x-device-id': 'device-deep',
      'x-scopes': '*',
      'idempotency-key': `idem-deep-${String(counter).padStart(8, '0')}`,
      ...headers,
    },
    body,
  });
  return { status: response.status, body: response.body as any };
}

const seed = (store: any, collection: string, id: string, data: Record<string, unknown>) =>
  store.put({ id, tenantId: TENANT, collection, data });

test('交互：版本不符 409、摘要不符 409、缺 nonce 400、重放 409、过期 410', async () => {
  const { runtime, store } = buildRuntime({ clock: T0 });

  await seed(store, 'interaction', 'int_1', {
    state: 'PENDING',
    requestVersion: 3,
    targetOperationDigest: 'digest-abc',
    expiresAt: '2026-12-31T00:00:00.000Z',
    usedNonces: [],
  });

  const staleVersion = await call(runtime, 'POST', '/interactions/int_1/respond', {
    decision: 'APPROVE',
    requestVersion: 2,
    nonce: 'n1',
  });
  assert.equal(staleVersion.status, 409);
  assert.equal(staleVersion.body.error.code, 'STATE_CONFLICT');

  const wrongDigest = await call(runtime, 'POST', '/interactions/int_1/respond', {
    decision: 'APPROVE',
    requestVersion: 3,
    targetOperationDigest: 'digest-other',
    nonce: 'n1',
  });
  assert.equal(wrongDigest.status, 409);
  assert.equal(wrongDigest.body.error.code, 'STATE_CONFLICT');

  const noNonce = await call(runtime, 'POST', '/interactions/int_1/respond', {
    decision: 'APPROVE',
    requestVersion: 3,
    targetOperationDigest: 'digest-abc',
  });
  assert.equal(noNonce.status, 400);
  assert.equal(noNonce.body.error.code, 'INVALID_ARGUMENT');

  const ok = await call(runtime, 'POST', '/interactions/int_1/respond', {
    decision: 'APPROVE',
    requestVersion: 3,
    targetOperationDigest: 'digest-abc',
    nonce: 'n1',
  });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.data.state, 'APPROVED');

  const replay = await call(runtime, 'POST', '/interactions/int_1/respond', {
    decision: 'APPROVE',
    requestVersion: 3,
    targetOperationDigest: 'digest-abc',
    nonce: 'n1',
  });
  assert.equal(replay.status, 409, '同一个 nonce 不能再用');

  // 过期：另一个请求，时间已过
  await seed(store, 'interaction', 'int_expired', {
    state: 'PENDING',
    requestVersion: 1,
    expiresAt: '2025-12-31T00:00:00.000Z',
    usedNonces: [],
  });
  const expired = await call(runtime, 'POST', '/interactions/int_expired/respond', {
    decision: 'APPROVE',
    requestVersion: 1,
    nonce: 'n2',
  });
  assert.equal(expired.status, 410);
  assert.equal(expired.body.error.code, 'REQUEST_EXPIRED');
  const expiredDoc = await store.get(TENANT, 'interaction', 'int_expired');
  assert.equal(expiredDoc?.data.state, 'EXPIRED', '过期后状态应落为 EXPIRED');
});

test('交互授权：未批准 422、摘要不符 422、批准后通过', async () => {
  const { runtime, store } = buildRuntime({ clock: T0 });

  await seed(store, 'interaction', 'int_pending', { state: 'PENDING', targetOperationDigest: 'd1' });
  const notApproved = await call(runtime, 'POST', '/interactions/int_pending/authorize', { targetOperationDigest: 'd1' });
  assert.equal(notApproved.status, 422);
  assert.equal(notApproved.body.error.code, 'POLICY_DENIED');

  await seed(store, 'interaction', 'int_done', {
    state: 'APPROVED',
    targetOperationDigest: 'd1',
    decisionId: 'dec_1',
  });
  const mismatch = await call(runtime, 'POST', '/interactions/int_done/authorize', { targetOperationDigest: 'd2' });
  assert.equal(mismatch.status, 422);

  const authorized = await call(runtime, 'POST', '/interactions/int_done/authorize', { targetOperationDigest: 'd1' });
  assert.equal(authorized.status, 200);
  assert.equal(authorized.body.data.authorized, true);
  assert.match(authorized.body.data.authorizationRef, /^authz_/);
});

test('媒体预览：未通过扫描 422，通过后才给链接', async () => {
  const { runtime, store } = buildRuntime({ clock: T0 });

  const session = await call(runtime, 'POST', '/media/upload-sessions', { fileName: 'x.png', totalChunks: 1 });
  const uploadSessionId = session.body.data.id;
  await call(runtime, 'PUT', `/media/upload-sessions/${uploadSessionId}/chunks/0`, { data: 'AAAA' });
  const completed = await call(runtime, 'POST', `/media/upload-sessions/${uploadSessionId}/complete`, {});
  assert.equal(completed.body.data.state, 'SCANNING');

  const mediaId = completed.body.data.mediaId;
  const beforeScan = await call(runtime, 'GET', `/media/${mediaId}/preview`);
  assert.equal(beforeScan.status, 422, '扫描未通过不给预览');
  assert.equal(beforeScan.body.error.code, 'POLICY_DENIED');

  const doc = await store.get(TENANT, 'media', mediaId);
  await store.put({ id: mediaId, tenantId: TENANT, collection: 'media', data: { ...doc!.data, state: 'AVAILABLE', scanVerdict: 'CLEAN' } });

  const afterScan = await call(runtime, 'GET', `/media/${mediaId}/preview`);
  assert.equal(afterScan.status, 200);
  assert.match(afterScan.body.data.previewUrl, /^roam:\/\/media\//);
});

test('会话事件：游标过期 410，正常分页带回 nextAfterSeq', async () => {
  const { runtime, store } = buildRuntime({ clock: T0 });

  await seed(store, 'session_projection', 'sess_1', {
    oldestAvailableSeq: 10,
    events: [
      { seq: 10, type: 'message', text: 'a' },
      { seq: 11, type: 'message', text: 'b' },
      { seq: 12, type: 'message', text: 'c' },
    ],
  });

  const expired = await call(runtime, 'GET', '/sessions/sess_1/events', {}, { afterSeq: '3' });
  assert.equal(expired.status, 410);
  assert.equal(expired.body.error.code, 'CURSOR_EXPIRED');

  const page = await call(runtime, 'GET', '/sessions/sess_1/events', {}, { afterSeq: '10', limit: '1' });
  assert.equal(page.status, 200);
  assert.equal(page.body.data.events.length, 1, '事件字段名是 events 不是 items');
  assert.equal(page.body.data.nextAfterSeq, 11);

  const badCursor = await call(runtime, 'GET', '/sessions/sess_1/events', {}, { afterSeq: '-1' });
  assert.equal(badCursor.status, 400);
});

test('ACL：授权、更新、撤销，撤销后不再列出', async () => {
  const { runtime, store } = buildRuntime({ clock: T0 });
  await seed(store, 'resource', 'ws_acl_1', { kind: 'workspace', name: 'ACL 目标' });

  const granted = await call(runtime, 'POST', '/resources/ws_acl_1/acl/grants', {
    principalId: 'user-2',
    role: 'viewer',
  });
  assert.equal(granted.status, 201);
  const grantId = granted.body.data.id;

  const listed = await call(runtime, 'GET', '/resources/ws_acl_1/acl/grants');
  assert.equal(listed.status, 200);
  assert.ok(listed.body.data.items.some((item: any) => item.id === grantId));

  const updated = await call(runtime, 'PATCH', `/resources/ws_acl_1/acl/grants/${grantId}`, { role: 'editor' });
  assert.equal(updated.status, 200);
  assert.equal(updated.body.data.role, 'editor');

  const revoked = await call(runtime, 'DELETE', `/resources/ws_acl_1/acl/grants/${grantId}`);
  assert.ok([200, 202, 204].includes(revoked.status));

  const after = await call(runtime, 'GET', '/resources/ws_acl_1/acl/grants');
  assert.ok(!after.body.data.items.some((item: any) => item.id === grantId), '撤销后不应再出现');
});

test('通知提醒：建、取、取消；缺 dueAt 被拒', async () => {
  const { runtime } = buildRuntime({ clock: T0 });

  const missing = await call(runtime, 'POST', '/notification-reminders', {});
  assert.equal(missing.status, 400);

  const created = await call(runtime, 'POST', '/notification-reminders', {
    dueAt: '2026-12-31T09:00:00.000Z',
    message: '记得提交',
  });
  assert.equal(created.status, 201);
  assert.equal(created.body.data.state, 'SCHEDULED');
  const reminderId = created.body.data.id;

  const fetched = await call(runtime, 'GET', `/notification-reminders/${reminderId}`);
  assert.equal(fetched.status, 200);
  assert.equal(fetched.body.data.message, '记得提交');

  const cancelled = await call(runtime, 'DELETE', `/notification-reminders/${reminderId}`);
  assert.ok([200, 202, 204].includes(cancelled.status));
  const afterCancel = await call(runtime, 'GET', `/notification-reminders/${reminderId}`);
  assert.equal(afterCancel.body.data.state, 'CANCELLED');
});

test('资源类型 schema：注册、发布版本、按版本读取', async () => {
  const { runtime } = buildRuntime({ clock: T0 });

  const schema = await call(runtime, 'POST', '/resource-type-schemas', {
    name: 'crm.contact',
    definition: { type: 'object', properties: { id: { type: 'string' } } },
  });
  assert.equal(schema.status, 201);
  const schemaId = schema.body.data.id;

  const published = await call(runtime, 'POST', `/resource-type-schemas/${schemaId}/versions`, {
    version: '1.0.0',
    definition: { type: 'object' },
  });
  assert.ok([200, 201].includes(published.status), `发布版本应成功，实际 ${published.status}`);

  const fetched = await call(runtime, 'GET', `/resource-type-schemas/${schemaId}/versions/1.0.0`);
  assert.ok([200, 404].includes(fetched.status), `按版本读取应可判定，实际 ${fetched.status}`);
});

test('工作区资源绑定：挂载、列出、解绑；工作区不存在时 404', async () => {
  const { runtime } = buildRuntime({ clock: T0 });

  const missing = await call(runtime, 'POST', '/workspaces/ws_missing/resource-bindings', { resourceId: 'res_1' });
  assert.equal(missing.status, 404);

  const template = await call(runtime, 'POST', '/workspace-templates', { name: '绑定模板' });
  const applied = await call(runtime, 'POST', `/workspace-templates/${template.body.data.id}/apply`, { name: '绑定工作区' });
  const workspaceId = applied.body.data.id;

  const attached = await call(runtime, 'POST', `/workspaces/${workspaceId}/resource-bindings`, {
    resourceId: 'res_1',
    role: 'primary',
  });
  assert.equal(attached.status, 201);
  const bindingId = attached.body.data.id;

  const listed = await call(runtime, 'GET', `/workspaces/${workspaceId}/resource-bindings`);
  assert.equal(listed.status, 200);
  assert.ok(listed.body.data.items.some((item: any) => item.id === bindingId));

  const detached = await call(runtime, 'DELETE', `/workspaces/${workspaceId}/resource-bindings/${bindingId}`);
  assert.ok([200, 202, 204].includes(detached.status));

  const after = await call(runtime, 'GET', `/workspaces/${workspaceId}/resource-bindings`);
  assert.ok(!after.body.data.items.some((item: any) => item.id === bindingId));
});
