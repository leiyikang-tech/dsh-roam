/**
 * 行为测试：在空账本上按契约走真实流程，覆盖状态机、幂等、过期、越权、重放。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FixedClock } from '../../../packages/kernel/src/index.ts';
import { buildRuntime } from '../src/runtime.ts';
import { buildServer } from '../src/server.ts';

const T0 = new FixedClock('2026-01-01T00:00:00.000Z');

function headers(extra: Record<string, string> = {}) {
  return {
    authorization: 'Bearer token',
    'x-tenant-id': 'tenant-1',
    'x-principal-id': 'principal-1',
    'x-device-id': 'device-1',
    'x-scopes': '*',
    'idempotency-key': 'idem-behavior-000001',
    ...extra,
  };
}

let idempotencyCounter = 0;

async function call(
  runtime: ReturnType<typeof buildRuntime>['runtime'],
  method: string,
  pathWithQuery: string,
  body: unknown = {},
  extra: Record<string, string> = {},
) {
  const [path, search = ''] = pathWithQuery.split('?');
  const query: Record<string, string> = {};
  for (const [k, v] of new URLSearchParams(search)) query[k] = v;
  idempotencyCounter += 1;
  const response = await runtime.handle({
    method,
    path,
    query,
    headers: headers({ 'idempotency-key': `idem-auto-${String(idempotencyCounter).padStart(8, '0')}`, ...extra }),
    body,
  });
  return { status: response.status, body: response.body as any };
}

test('工作区：模板 → 应用 → 归档 → 恢复的完整链路', async () => {
  const { runtime, store } = buildRuntime({ clock: T0 });
  const created = await call(runtime, 'POST', '/workspace-templates', { name: '标准研发工作区' });
  assert.equal(created.status, 201);
  const templateId = created.body.data.id;

  const applied = await call(runtime, 'POST', `/workspace-templates/${templateId}/apply`, { name: '支付重构' });
  assert.equal(applied.status, 201);
  assert.equal(applied.body.data.state, 'ACTIVE');
  const workspaceId = applied.body.data.id;

  const archived = await call(runtime, 'POST', `/workspaces/${workspaceId}/archive`, {});
  assert.equal(archived.body.data.state, 'ARCHIVING');

  // 归档未完成时恢复会被状态机拒绝（ARCHIVING → RESTORING 非法）
  const early = await call(runtime, 'POST', `/workspaces/${workspaceId}/restore`, {});
  assert.equal(early.status, 409);
  assert.equal(early.body.error.code, 'STATE_CONFLICT');

  // 归档完成 → 恢复
  const doc = await store.get('tenant-1', 'workspace', workspaceId);
  await store.put({ id: workspaceId, tenantId: 'tenant-1', collection: 'workspace', data: { ...doc!.data, state: 'ARCHIVED' } });
  const restored = await call(runtime, 'POST', `/workspaces/${workspaceId}/restore`, {});
  assert.equal(restored.body.data.state, 'RESTORING');

  const lifecycle = await call(runtime, 'GET', `/workspaces/${workspaceId}/lifecycle`);
  assert.equal(lifecycle.body.data.state, 'RESTORING');
});

test('工作区层级：子树查询与成环拒绝', async () => {
  const { runtime, store } = createWithWorkspaces();
  const child = await store.put({
    id: 'ws_child',
    tenantId: 'tenant-1',
    collection: 'workspace',
    data: { name: '子工作区', state: 'ACTIVE', parentId: 'ws_root' },
  });
  assert.ok(child.version >= 1);

  const hierarchy = await call(runtime, 'GET', '/workspaces/ws_root/hierarchy');
  assert.equal(hierarchy.status, 200);
  assert.equal(hierarchy.body.data.id, 'ws_root');
  assert.equal(hierarchy.body.data.children.length, 1);
  assert.equal(hierarchy.body.data.children[0].id, 'ws_child');

  const cycle = await call(runtime, 'PUT', '/workspaces/ws_root/hierarchy', { parentId: 'ws_child' });
  assert.equal(cycle.status, 400);
  assert.equal(cycle.body.error.code, 'WORKSPACE_CYCLE_DETECTED');
});

function createWithWorkspaces() {
  const bundle = buildRuntime({ clock: T0 });
  void bundle.store.put({ id: 'ws_root', tenantId: 'tenant-1', collection: 'workspace', data: { name: '根', state: 'ACTIVE', parentId: null } });
  return bundle;
}

test('Session 事件补拉：afterSeq 增量、游标过期返回 410', async () => {
  const { runtime, store } = buildRuntime({ clock: T0 });
  await store.put({
    id: 'sess_1',
    tenantId: 'tenant-1',
    collection: 'session_projection',
    data: {
      state: 'ACTIVE',
      oldestAvailableSeq: 5,
      events: [
        { seq: 5, type: 'message.created' },
        { seq: 6, type: 'tool.called' },
        { seq: 7, type: 'message.created' },
      ],
    },
  });

  const ok = await call(runtime, 'GET', '/sessions/sess_1/events?afterSeq=5');
  assert.equal(ok.status, 200);
  assert.equal(ok.body.data.events.length, 2);
  assert.equal(ok.body.data.nextAfterSeq, 7);

  const expired = await call(runtime, 'GET', '/sessions/sess_1/events?afterSeq=1');
  assert.equal(expired.status, 410);
  assert.equal(expired.body.error.code, 'CURSOR_EXPIRED');
  assert.equal(expired.body.error.details.oldestAvailableSeq, 5);
});

test('Session 输入：202 接收、同 inputId 幂等、版本冲突 409', async () => {
  const { runtime, store } = buildRuntime({ clock: T0 });
  await store.put({
    id: 'sess_2',
    tenantId: 'tenant-1',
    collection: 'session_projection',
    data: { state: 'ACTIVE', events: [], sessionVersion: 3 },
  });

  const first = await call(runtime, 'POST', '/sessions/sess_2/input', {
    inputId: 'input-1',
    clientSequence: 1,
    expectedSessionVersion: 3,
    content: { text: 'hi' },
  });
  assert.equal(first.status, 202);
  assert.ok(['ACCEPTED', 'DISPATCHING'].includes(first.body.data.status));

  const replay = await call(
    runtime,
    'POST',
    '/sessions/sess_2/input',
    { inputId: 'input-1', clientSequence: 1, expectedSessionVersion: 3, content: { text: 'hi' } },
    { 'idempotency-key': 'idem-behavior-000002' },
  );
  assert.equal(replay.status, 200, '相同 inputId 应返回幂等结果（非重新受理）');
  assert.equal(replay.body.data.arbSeq, first.body.data.arbSeq);

  const conflict = await call(
    runtime,
    'POST',
    '/sessions/sess_2/input',
    { inputId: 'input-2', clientSequence: 2, expectedSessionVersion: 1, content: { text: 'newer' } },
    { 'idempotency-key': 'idem-behavior-000003' },
  );
  assert.equal(conflict.status, 409);
  assert.equal(conflict.body.error.code, 'STATE_CONFLICT');
});

async function seedInteraction(store: any, overrides: Record<string, unknown> = {}) {
  const { id, ...rest } = overrides;
  await store.put({
    id: typeof id === 'string' ? id : 'intr_1',
    tenantId: 'tenant-1',
    collection: 'interaction',
    data: {
      state: 'PENDING',
      assigneePrincipalIds: ['principal-1'],
      requestVersion: 2,
      targetOperationDigest: 'sha256:abc',
      expiresAt: '2026-01-01T01:00:00.000Z',
      usedNonces: [],
      ...rest,
    },
  });
}

test('交互响应：越权 403、摘要不符 409、过期 410、重放 409、批准后授权', async () => {
  const { runtime, store } = buildRuntime({ clock: T0 });

  await seedInteraction(store, { assigneePrincipalIds: ['someone-else'] });
  const denied = await call(runtime, 'POST', '/interactions/intr_1/respond', {
    decision: 'APPROVE',
    nonce: 'n-1',
    requestVersion: 2,
    targetOperationDigest: 'sha256:abc',
  });
  assert.equal(denied.status, 403);

  await seedInteraction(store);
  const digest = await call(runtime, 'POST', '/interactions/intr_1/respond', {
    decision: 'APPROVE',
    nonce: 'n-1',
    requestVersion: 2,
    targetOperationDigest: 'sha256:OTHER',
  });
  assert.equal(digest.status, 409);

  const approved = await call(runtime, 'POST', '/interactions/intr_1/respond', {
    decision: 'APPROVE',
    nonce: 'n-1',
    requestVersion: 2,
    targetOperationDigest: 'sha256:abc',
  });
  assert.equal(approved.status, 200);
  assert.equal(approved.body.data.state, 'APPROVED');
  assert.ok(approved.body.data.effectiveAuthorizationRef);

  const replay = await call(
    runtime,
    'POST',
    '/interactions/intr_1/respond',
    { decision: 'APPROVE', nonce: 'n-1', requestVersion: 2, targetOperationDigest: 'sha256:abc' },
    { 'idempotency-key': 'idem-behavior-000010' },
  );
  assert.equal(replay.status, 409);

  const authorized = await call(runtime, 'POST', '/interactions/intr_1/authorize', { targetOperationDigest: 'sha256:abc' });
  assert.equal(authorized.status, 200);
  assert.equal(authorized.body.data.authorized, true);

  await seedInteraction(store, { id: 'intr_expired', expiresAt: '2025-12-31T23:00:00.000Z' });
  const expired = await call(
    runtime,
    'POST',
    '/interactions/intr_expired/respond',
    { decision: 'APPROVE', nonce: 'n-9', requestVersion: 2, targetOperationDigest: 'sha256:abc' },
    { 'idempotency-key': 'idem-behavior-000011' },
  );
  assert.equal(expired.status, 410);
  assert.equal(expired.body.error.code, 'REQUEST_EXPIRED');
});

test('未批准时 authorize 被拒（不把审批当授权）', async () => {
  const { runtime, store } = buildRuntime({ clock: T0 });
  await seedInteraction(store);
  const response = await call(runtime, 'POST', '/interactions/intr_1/authorize', { targetOperationDigest: 'sha256:abc' });
  assert.equal(response.status, 422);
  assert.equal(response.body.error.code, 'POLICY_DENIED');
});

test('任务重试：缺白名单/对账标记 422，成功则回到 QUEUED 并记一次 attempt', async () => {
  const { runtime, store } = buildRuntime({ clock: T0 });
  await store.put({ id: 'task_1', tenantId: 'tenant-1', collection: 'task', data: { state: 'FAILED', attempts: 1 } });

  const rejected = await call(runtime, 'POST', '/tasks/task_1/retry', { retryAllowlisted: true });
  assert.equal(rejected.status, 422);

  const ok = await call(runtime, 'POST', '/tasks/task_1/retry', {
    retryAllowlisted: true,
    sideEffectsReconciled: true,
  });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.data.state, 'QUEUED');
  assert.equal(ok.body.data.attempts, 2);

  const attempts = await call(runtime, 'GET', '/tasks/task_1/attempts');
  assert.equal(attempts.body.data.items.length, 1);
  assert.equal(attempts.body.data.items[0].attemptNo, 2);
});

test('任务截止时间：设置/读取/取消，非法时间被拒', async () => {
  const { runtime, store } = buildRuntime({ clock: T0 });
  await store.put({ id: 'task_d', tenantId: 'tenant-1', collection: 'task', data: { state: 'RUNNING' } });

  const bad = await call(runtime, 'PUT', '/tasks/task_d/deadline', { dueAt: 'not-a-date' });
  assert.equal(bad.status, 400);

  const set = await call(runtime, 'PUT', '/tasks/task_d/deadline', { dueAt: '2026-01-02T00:00:00.000Z' });
  assert.equal(set.status, 200);
  assert.equal(set.body.data.state, 'SCHEDULED');

  const got = await call(runtime, 'GET', '/tasks/task_d/deadline');
  assert.equal(got.body.data.dueAt, '2026-01-02T00:00:00.000Z');

  const cancelled = await call(runtime, 'DELETE', '/tasks/task_d/deadline');
  assert.equal(cancelled.body.data.state, 'CANCELLED');
});

test('资源生命周期：合法迁移成功，非法迁移 409，未知状态 400', async () => {
  const { runtime, store } = buildRuntime({ clock: T0 });
  await store.put({ id: 'res_1', tenantId: 'tenant-1', collection: 'resource', data: { state: 'DRAFT' } });

  const published = await call(runtime, 'POST', '/resources/res_1/lifecycle/transitions', { to: 'PUBLISHED' });
  assert.equal(published.status, 200);
  assert.equal(published.body.data.state, 'PUBLISHED');

  const illegal = await call(runtime, 'POST', '/resources/res_1/lifecycle/transitions', { to: 'SUSPENDED' });
  assert.equal(illegal.status, 409);
  assert.equal(illegal.body.error.code, 'STATE_CONFLICT');

  const unknown = await call(runtime, 'POST', '/resources/res_1/lifecycle/transitions', { to: 'NOPE' });
  assert.equal(unknown.status, 400);
});

test('媒体：未扫描不可预览，AVAILABLE 后可预览', async () => {
  const { runtime, store } = buildRuntime({ clock: T0 });
  await store.put({ id: 'med_1', tenantId: 'tenant-1', collection: 'media', data: { state: 'SCANNING' } });

  const blocked = await call(runtime, 'GET', '/media/med_1/preview');
  assert.equal(blocked.status, 422);
  assert.equal(blocked.body.error.code, 'POLICY_DENIED');

  const doc = await store.get('tenant-1', 'media', 'med_1');
  await store.put({ id: 'med_1', tenantId: 'tenant-1', collection: 'media', data: { ...doc!.data, state: 'AVAILABLE' } });
  const preview = await call(runtime, 'GET', '/media/med_1/preview');
  assert.equal(preview.status, 200);
  assert.ok(preview.body.data.previewUrl);
});

test('凭证租约：签发带过期时间，撤销后不可续期', async () => {
  const { runtime } = buildRuntime({ clock: T0 });
  const issued = await call(runtime, 'POST', '/credential-broker/leases', { audience: 'vault.prod', ttlSeconds: 600 });
  assert.equal(issued.status, 201);
  const leaseId = issued.body.data.id;
  assert.equal(issued.body.data.expiresAt, '2026-01-01T00:10:00.000Z');
  assert.ok(String(issued.body.data.credentialRef).startsWith('vault://'));

  await call(runtime, 'DELETE', `/credential-broker/leases/${leaseId}`, {});
  const refresh = await call(
    runtime,
    'POST',
    `/credential-broker/leases/${leaseId}/refresh`,
    { ttlSeconds: 600 },
    { 'idempotency-key': 'idem-behavior-000020' },
  );
  assert.equal(refresh.status, 422);
  assert.equal(refresh.body.error.code, 'POLICY_DENIED');
});

test('ACL 授权：授予/列出/撤销', async () => {
  const { runtime, store } = buildRuntime({ clock: T0 });
  await store.put({ id: 'res_acl', tenantId: 'tenant-1', collection: 'resource', data: { state: 'ACTIVE' } });

  const granted = await call(runtime, 'POST', '/resources/res_acl/acl/grants', { principalId: 'principal-2', role: 'viewer' });
  assert.equal(granted.status, 201);
  const grantId = granted.body.data.id;

  const listed = await call(runtime, 'GET', '/resources/res_acl/acl/grants');
  assert.equal(listed.body.data.items.length, 1);

  const revoked = await call(runtime, 'DELETE', `/resources/res_acl/acl/grants/${grantId}`, {});
  assert.equal(revoked.body.data.deleted, true);
  const empty = await call(runtime, 'GET', '/resources/res_acl/acl/grants');
  assert.equal(empty.body.data.items.length, 0);
});

test('幂等：同 key 同体重放返回同一结果，同 key 异体 409', async () => {
  const { runtime } = buildRuntime({ clock: T0 });
  const key = 'idem-fixed-000001';
  const first = await call(runtime, 'POST', '/policies', { name: 'P', rules: [] }, { 'idempotency-key': key });
  assert.equal(first.status, 201);

  const replay = await call(runtime, 'POST', '/policies', { name: 'P', rules: [] }, { 'idempotency-key': key });
  assert.equal(replay.status, 201);
  assert.deepEqual(replay.body.data, first.body.data);

  const conflict = await call(runtime, 'POST', '/policies', { name: 'DIFFERENT', rules: [] }, { 'idempotency-key': key });
  assert.equal(conflict.status, 409);
  assert.equal(conflict.body.error.code, 'IDEMPOTENCY_CONFLICT');
});

test('BPM 回调：同 verdict 重复投递幂等', async () => {
  const { runtime } = buildRuntime({ clock: T0 });
  const first = await call(runtime, 'POST', '/integrations/bpm/callback', { approvalId: 'ap-1', verdict: 'APPROVED' });
  assert.equal(first.status, 200);
  const again = await call(
    runtime,
    'POST',
    '/integrations/bpm/callback',
    { approvalId: 'ap-1', verdict: 'APPROVED' },
    { 'idempotency-key': 'idem-behavior-000030' },
  );
  assert.equal(again.status, 200);
  assert.equal(again.body.data.verdict, 'APPROVED');
});

test('内部契约：Session 端口覆盖 create/version/archive/restore 与审批', async () => {
  const { native } = buildRuntime({ clock: T0 });
  const created = await native.create({ workspaceId: 'ws_1', title: '线上问题排查' });
  assert.equal(created.state, 'ACTIVE');
  assert.equal(await native.version(created.sessionId), 1);

  const archived = await native.archive(created.sessionId);
  assert.equal(archived.state, 'ARCHIVED');
  const restored = await native.restore(created.sessionId);
  assert.equal(restored.state, 'ACTIVE');

  const approval = await native.submitApproval({ taskId: 'task_1', reason: '需要人工确认' });
  assert.equal(approval.state, 'SUBMITTED');
  const queried = await native.queryApproval(approval.approvalId);
  assert.equal(queried.state, 'SUBMITTED');
  const cancelled = await native.cancelApproval(approval.approvalId);
  assert.equal(cancelled.state, 'CANCELLED');
});

test('Fastify 适配层：/healthz、SSE once、包络与 404', async () => {
  const app = buildServer({ clock: T0 });
  const health = await app.inject({ method: 'GET', url: '/healthz' });
  assert.equal(health.statusCode, 200);
  assert.ok(health.json().routes >= 85);

  const list = await app.inject({ method: 'GET', url: '/api/roam/v1/workspace-templates', headers: headers() });
  assert.equal(list.statusCode, 200);
  assert.ok(list.json().meta.requestId);

  const unauth = await app.inject({ method: 'GET', url: '/api/roam/v1/workspace-templates' });
  assert.equal(unauth.statusCode, 401);

  const missing = await app.inject({ method: 'GET', url: '/api/roam/v1/nope', headers: headers() });
  assert.equal(missing.statusCode, 404);
  await app.close();
});

test('服务发布文档：/.well-known/dsh-roam 免鉴权可读，含四要素', async () => {
  const app = buildServer({ clock: T0 });
  const response = await app.inject({ method: 'GET', url: '/.well-known/dsh-roam' });
  assert.equal(response.statusCode, 200);
  const doc = response.json();
  assert.equal(doc.schema, 'dsh-roam.publish/1');
  assert.ok(doc.serviceId.startsWith('roam_'));
  assert.ok(doc.api.baseUrl.startsWith('http'));
  assert.equal(doc.api.spec, '1.1.0');
  assert.ok(doc.api.operations >= 85);
  assert.equal(doc.auth.type, 'oauth2');
  assert.equal(doc.auth.protectedResourceMetadata, '/.well-known/oauth-protected-resource');
  assert.ok(Array.isArray(doc.capabilities) && doc.capabilities.includes('tasks.dispatch'));
  assert.equal(doc.tenant.hint, 'x-tenant-id');
  assert.ok(doc.ttlSeconds > 0);
  await app.close();
});

test('多人审批：2-of-2 才通过，同一人重复不算，发起人不能自己批', async () => {
  const { runtime, store } = buildRuntime({ clock: T0 });
  await store.put({
    id: 'intr_quorum',
    tenantId: 'tenant-1',
    collection: 'interaction',
    data: {
      state: 'PENDING',
      requesterId: 'principal-1',
      operation: 'workspace.export',
      targetOperationDigest: 'sha256:xyz',
      requestVersion: 1,
      expiresAt: '2026-01-01T01:00:00.000Z',
      usedNonces: [],
      approvalPolicy: { requiredApprovals: 2, approverRoles: [], expiresInSeconds: 3600, allowRequester: false },
    },
  });

  const body = { decision: 'APPROVE', nonce: 'q1', requestVersion: 1, targetOperationDigest: 'sha256:xyz' };

  // 发起人自己批 → 拒绝
  const self = await call(runtime, 'POST', '/interactions/intr_quorum/respond', body);
  assert.equal(self.status, 422);
  assert.equal(self.body.error.code, 'POLICY_DENIED');

  // 第二个人批 → 仍 PENDING，remaining 1
  const second = await call(runtime, 'POST', '/interactions/intr_quorum/respond', body, {
    'x-principal-id': 'principal-2',
    'idempotency-key': 'idem-quorum-0002',
  });
  assert.equal(second.status, 200);
  assert.equal(second.body.data.state, 'PENDING');
  assert.equal(second.body.data.remainingApprovals, 1);

  // 同一个人再来一次 → 重复计数被拒
  const duplicate = await call(
    runtime,
    'POST',
    '/interactions/intr_quorum/respond',
    { ...body, nonce: 'q2' },
    { 'x-principal-id': 'principal-2', 'idempotency-key': 'idem-quorum-0003' },
  );
  assert.equal(duplicate.status, 422);

  // 第三个人批 → 达到 2 人，APPROVED
  const third = await call(
    runtime,
    'POST',
    '/interactions/intr_quorum/respond',
    { ...body, nonce: 'q3' },
    { 'x-principal-id': 'principal-3', 'idempotency-key': 'idem-quorum-0004' },
  );
  assert.equal(third.status, 200);
  assert.equal(third.body.data.state, 'APPROVED');
  assert.ok(third.body.data.effectiveAuthorizationRef);
});