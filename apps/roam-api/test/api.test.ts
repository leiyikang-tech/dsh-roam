import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { FastifyInstance } from 'fastify';
import { buildServer } from '../src/server.ts';
import { FixedClock } from '../../../packages/kernel/src/index.ts';
import { Store } from '../src/store.ts';

let app: FastifyInstance;
let clock: FixedClock;

const headers = (extra: Record<string, string> = {}) => ({
  'x-tenant-id': 'tenant_a',
  'x-principal-id': 'principal_alice',
  'x-device-id': 'dev_phone',
  ...extra,
});

async function post(url: string, payload: unknown, extra: Record<string, string> = {}) {
  const res = await app.inject({
    method: 'POST',
    url,
    headers: headers({ 'content-type': 'application/json', ...extra }),
    payload: JSON.stringify(payload),
  });
  return { status: res.statusCode, body: res.json() };
}

async function get(url: string, extra: Record<string, string> = {}) {
  const res = await app.inject({ method: 'GET', url, headers: headers(extra) });
  return { status: res.statusCode, body: res.json() };
}

before(async () => {
  clock = new FixedClock('2026-12-25T08:00:00Z');
  const store = new Store(clock);
  store.seedSession('sess_1', 'tenant_a', 5);
  app = buildServer({ store });
  await app.ready();
});

after(async () => {
  await app.close();
});

describe('包络与错误语义', () => {
  test('健康检查不需要认证与幂等键', async () => {
    const res = await app.inject({ method: 'GET', url: '/healthz' });
    assert.equal(res.statusCode, 200);
    assert.equal(res.json().status, 'ok');
  });

  test('成功响应是 {data, meta} 且 meta 四要素齐全', async () => {
    const { status, body } = await get('/api/roam/v1/sessions/sess_1/events?afterSeq=0');
    assert.equal(status, 200);
    assert.ok(Array.isArray(body.data.events));
    assert.equal(body.data.events.length, 5);
    assert.deepEqual(Object.keys(body.meta).sort(), ['requestId', 'schemaVersion', 'serverTime', 'traceId']);
    assert.match(body.meta.traceId, /^trace_/);
  });

  test('未知路由返回 404 错误包络而不是默认 HTML', async () => {
    const res = await app.inject({ method: 'GET', url: '/nope' });
    assert.equal(res.statusCode, 404);
    const body = res.json();
    assert.equal(body.error.code, 'RESOURCE_NOT_FOUND');
    assert.equal(body.error.retryable, false);
    assert.ok(body.meta.traceId);
  });

  test('写操作缺少 Idempotency-Key 返回 400 错误包络', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/roam/v1/sessions/sess_1/input',
      headers: headers({ 'content-type': 'application/json' }),
      payload: JSON.stringify({ inputId: 'in_x', clientSequence: 1 }),
    });
    assert.equal(res.statusCode, 400);
    assert.equal(res.json().error.code, 'INVALID_ARGUMENT');
  });

  test('游标早于保留窗口返回 410 CURSOR_EXPIRED', async () => {
    const store = new Store(clock);
    store.seedSession('sess_old', 'tenant_a', 3);
    store.sessions.get('sess_old')!.oldestAvailableSeq = 100;
    const local = buildServer({ store });
    await local.ready();
    const res = await local.inject({
      method: 'GET',
      url: '/api/roam/v1/sessions/sess_old/events?afterSeq=5',
      headers: headers(),
    });
    assert.equal(res.statusCode, 410);
    assert.equal(res.json().error.code, 'CURSOR_EXPIRED');
    assert.equal(res.json().error.details.oldestAvailableSeq, 100);
    await local.close();
  });
});

describe('跨端输入：幂等与仲裁', () => {
  test('首次提交 202，携带 arbSeq 且状态为 DISPATCHING', async () => {
    const { status, body } = await post(
      '/api/roam/v1/sessions/sess_1/input',
      { inputId: 'in_1', clientSequence: 1, content: { text: '继续执行' } },
      { 'idempotency-key': 'idem-in-1' },
    );
    assert.equal(status, 202);
    assert.equal(body.data.inputId, 'in_1');
    assert.equal(body.data.status, 'DISPATCHING');
    assert.ok(body.data.arbSeq >= 1);
  });

  test('同幂等键 + 同内容：返回首次结果且不重复入队', async () => {
    const payload = { inputId: 'in_2', clientSequence: 2, content: { text: '同一请求' } };
    const first = await post('/api/roam/v1/sessions/sess_1/input', payload, { 'idempotency-key': 'idem-in-2' });
    const second = await post('/api/roam/v1/sessions/sess_1/input', payload, { 'idempotency-key': 'idem-in-2' });
    assert.equal(first.status, 202);
    assert.equal(second.status, 202);
    assert.equal(first.body.data.arbSeq, second.body.data.arbSeq);
  });

  test('同幂等键 + 不同内容：409 IDEMPOTENCY_CONFLICT', async () => {
    await post(
      '/api/roam/v1/sessions/sess_1/input',
      { inputId: 'in_3', clientSequence: 3, content: { text: 'A' } },
      { 'idempotency-key': 'idem-in-3' },
    );
    const conflict = await post(
      '/api/roam/v1/sessions/sess_1/input',
      { inputId: 'in_3', clientSequence: 3, content: { text: 'B' } },
      { 'idempotency-key': 'idem-in-3' },
    );
    assert.equal(conflict.status, 409);
    assert.equal(conflict.body.error.code, 'IDEMPOTENCY_CONFLICT');
  });

  test('expectedSessionVersion 不匹配：409 STATE_CONFLICT', async () => {
    const { status, body } = await post(
      '/api/roam/v1/sessions/sess_1/input',
      { inputId: 'in_4', clientSequence: 4, expectedSessionVersion: 99, content: { text: 'x' } },
      { 'idempotency-key': 'idem-in-4' },
    );
    assert.equal(status, 409);
    assert.equal(body.error.code, 'STATE_CONFLICT');
    assert.equal(body.error.details.actualVersion, 1);
  });

  test('缺少 inputId：400 INVALID_ARGUMENT', async () => {
    const { status, body } = await post(
      '/api/roam/v1/sessions/sess_1/input',
      { clientSequence: 5 },
      { 'idempotency-key': 'idem-in-5' },
    );
    assert.equal(status, 400);
    assert.equal(body.error.code, 'INVALID_ARGUMENT');
  });
});

describe('交互响应：八步校验', () => {
  const seed = async (over: Record<string, unknown> = {}) =>
    post(
      '/api/roam/v1/_seed/interaction',
      { requestId: 'intr_1', digest: 'sha256:abc', assignees: ['principal_alice'], ...over },
      { 'idempotency-key': `seed-${Math.random()}` },
    );

  const respond = (payload: Record<string, unknown>, extra: Record<string, string> = {}) =>
    post('/api/roam/v1/interactions/intr_1/respond', payload, {
      'idempotency-key': `respond-${Math.random()}`,
      ...extra,
    });

  test('非指派 Principal 被拒绝（403，设备身份不参与）', async () => {
    await seed();
    const res = await respond(
      { decision: 'APPROVE', requestVersion: 1, targetOperationDigest: 'sha256:abc', nonce: 'n1' },
      { 'x-principal-id': 'principal_mallory' },
    );
    assert.equal(res.status, 403);
    assert.equal(res.body.error.code, 'PERMISSION_DENIED');
  });

  test('摘要不一致 → 409（批准失效）', async () => {
    await seed();
    const res = await respond({
      decision: 'APPROVE',
      requestVersion: 1,
      targetOperationDigest: 'sha256:other',
      nonce: 'n2',
    });
    assert.equal(res.status, 409);
    assert.match(res.body.error.message, /摘要/);
  });

  test('版本不一致 → 409', async () => {
    await seed();
    const res = await respond({
      decision: 'APPROVE',
      requestVersion: 99,
      targetOperationDigest: 'sha256:abc',
      nonce: 'n3',
    });
    assert.equal(res.status, 409);
  });

  test('过期请求 → 410 REQUEST_EXPIRED', async () => {
    await seed({ requestId: 'intr_exp', expiresInMs: -1000 });
    const res = await post(
      '/api/roam/v1/interactions/intr_exp/respond',
      { decision: 'APPROVE', requestVersion: 1, targetOperationDigest: 'sha256:abc', nonce: 'n4' },
      { 'idempotency-key': 'respond-exp' },
    );
    assert.equal(res.status, 410);
    assert.equal(res.body.error.code, 'REQUEST_EXPIRED');
  });

  test('委托失效 → 422 POLICY_DENIED', async () => {
    await seed({ requestId: 'intr_deleg', delegationActive: false });
    const res = await post(
      '/api/roam/v1/interactions/intr_deleg/respond',
      { decision: 'APPROVE', requestVersion: 1, targetOperationDigest: 'sha256:abc', nonce: 'n5' },
      { 'idempotency-key': 'respond-deleg' },
    );
    assert.equal(res.status, 422);
    assert.equal(res.body.error.code, 'POLICY_DENIED');
  });

  test('正常批准返回一次性授权引用；重放 nonce 被拒绝；终态不可再次响应', async () => {
    await seed({ requestId: 'intr_ok' });
    const okRes = await post(
      '/api/roam/v1/interactions/intr_ok/respond',
      { decision: 'APPROVE', requestVersion: 1, targetOperationDigest: 'sha256:abc', nonce: 'n6' },
      { 'idempotency-key': 'respond-ok-1' },
    );
    assert.equal(okRes.status, 200);
    assert.equal(okRes.body.data.status, 'APPROVED');
    assert.match(okRes.body.data.effectiveAuthorizationRef, /^authz_dec_/);

    const again = await post(
      '/api/roam/v1/interactions/intr_ok/respond',
      { decision: 'APPROVE', requestVersion: 1, targetOperationDigest: 'sha256:abc', nonce: 'n6' },
      { 'idempotency-key': 'respond-ok-2' },
    );
    assert.equal(again.status, 409);
    assert.equal(again.body.error.code, 'STATE_CONFLICT');
  });
});

describe('任务状态机', () => {
  test('合法转换推进版本；非法转换 409；守卫未满足 422', async () => {
    await post('/api/roam/v1/_seed/task', { taskId: 'task_1' }, { 'idempotency-key': 'seed-task-1' });

    const start = await post(
      '/api/roam/v1/tasks/task_1/transitions',
      { to: 'RUNNING', expectedVersion: 1 },
      { 'idempotency-key': 'idem-task-transition-0001' },
    );
    assert.equal(start.status, 200);
    assert.equal(start.body.data.state, 'RUNNING');
    assert.equal(start.body.data.version, 2);

    const illegal = await post(
      '/api/roam/v1/tasks/task_1/transitions',
      { to: 'QUEUED' },
      { 'idempotency-key': 'idem-task-transition-0002' },
    );
    assert.equal(illegal.status, 409);
    assert.equal(illegal.body.error.code, 'STATE_CONFLICT');
    assert.equal(illegal.body.error.details.failure, 'ILLEGAL_TRANSITION');

    const wait = await post(
      '/api/roam/v1/tasks/task_1/transitions',
      { to: 'WAITING', satisfiedGuards: ['interactionPendingOrExternalDep'] },
      { 'idempotency-key': 'idem-task-transition-0003' },
    );
    assert.equal(wait.status, 200);

    const noGuard = await post(
      '/api/roam/v1/tasks/task_1/transitions',
      { to: 'RUNNING' },
      { 'idempotency-key': 'idem-task-transition-0004' },
    );
    assert.equal(noGuard.status, 422);
    assert.equal(noGuard.body.error.code, 'POLICY_DENIED');

    const withGuard = await post(
      '/api/roam/v1/tasks/task_1/transitions',
      { to: 'RUNNING', satisfiedGuards: ['decisionApprovedAndDelegationValid'] },
      { 'idempotency-key': 'idem-task-transition-0005' },
    );
    assert.equal(withGuard.status, 200);
    assert.equal(withGuard.body.data.state, 'RUNNING');
  });

  test('版本冲突返回 409 VERSION_CONFLICT 并给出当前版本', async () => {
    await post('/api/roam/v1/_seed/task', { taskId: 'task_2' }, { 'idempotency-key': 'seed-task-2' });
    const res = await post(
      '/api/roam/v1/tasks/task_2/transitions',
      { to: 'RUNNING', expectedVersion: 99 },
      { 'idempotency-key': 'idem-task-transition-0006' },
    );
    assert.equal(res.status, 409);
    assert.equal(res.body.error.code, 'VERSION_CONFLICT');
    assert.equal(res.body.error.details.currentVersion, 1);
  });
});

describe('SSE 事件流', () => {
  test('建流推送事件帧与心跳，帧内有 id 与 event 类型', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/roam/v1/sessions/sess_1/stream?afterSeq=3&once=1',
      headers: headers(),
    });
    assert.equal(res.statusCode, 200);
    assert.match(res.headers['content-type'] as string, /text\/event-stream/);
    const text = res.payload;
    assert.match(text, /event: session_event/);
    assert.match(text, /event: heartbeat/);
    const ids = [...text.matchAll(/^id: (\d+)$/gm)].map((m) => Number(m[1]));
    assert.deepEqual(ids, [4, 5], '只推送 afterSeq 之后的事件且序号单调');
  });

  test('游标过期时推送 reset_required 而不是猜测缺口', async () => {
    const store = new Store(clock);
    store.seedSession('sess_r', 'tenant_a', 3);
    store.sessions.get('sess_r')!.oldestAvailableSeq = 50;
    const local = buildServer({ store });
    await local.ready();
    const res = await local.inject({
      method: 'GET',
      url: '/api/roam/v1/sessions/sess_r/stream?afterSeq=1&once=1',
      headers: headers(),
    });
    assert.match(res.payload, /event: reset_required/);
    assert.match(res.payload, /FULL_RESYNC/);
    await local.close();
  });
});
