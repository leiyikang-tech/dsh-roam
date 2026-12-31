/**
 * 契约一致性测试：验证 136 项 REST 操作全部注册、方法/路径与冻结 spec 一致，
 * 且每个操作都能返回规范包络（成功 data+meta / 失败 error+meta）。
 * 这是"完整实现"的最低门槛：没有漏项、没有野生路由。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { FixedClock } from '../../../packages/kernel/src/index.ts';
import { buildRuntime } from '../src/runtime.ts';
import { domainRoutes } from '../../../packages/domain/src/index.ts';

const here = dirname(fileURLToPath(import.meta.url));
const inventory = JSON.parse(readFileSync(resolve(here, '../../../contracts/openapi/.operations.json'), 'utf8'));

const restOps = inventory.operations.filter((o: any) => o.source === 'paths');
const routes = domainRoutes();

const authHeaders = {
  authorization: 'Bearer test-token',
  'x-tenant-id': 'tenant-1',
  'x-principal-id': 'principal-1',
  'x-device-id': 'device-1',
  'x-scopes': '*',
  'idempotency-key': 'idem-contract-0000001',
};

test('136 项 REST 操作全部注册，无遗漏无多余', () => {
  const registered = new Set(routes.map((r) => r.operationId));
  const missing = restOps.filter((op: any) => !registered.has(op.operationId)).map((op: any) => op.operationId);
  assert.deepEqual(missing, [], `未实现的 REST 操作：${missing.join(', ')}`);

  const known = new Set(restOps.map((op: any) => op.operationId));
  const extra = routes.filter((r) => !known.has(r.operationId)).map((r) => r.operationId);
  assert.deepEqual(extra, [], `spec 里不存在的路由：${extra.join(', ')}`);
  assert.equal(routes.length, restOps.length);
});

test('每个操作的方法与路径和 spec 完全一致', () => {
  const byId = new Map(restOps.map((op: any) => [op.operationId, op]));
  for (const route of routes) {
    const spec = byId.get(route.operationId) as any;
    assert.ok(spec, `${route.operationId} 不在 spec 中`);
    assert.equal(route.method, spec.method, `${route.operationId} 方法不一致`);
    assert.equal(route.path, spec.path, `${route.operationId} 路径不一致`);
    assert.equal(route.contract, spec.contract, `${route.operationId} 契约标注不一致`);
  }
});

test('25 个契约包全部有实现', () => {
  const implemented = new Set(routes.map((r) => r.contract));
  const contracts = new Set(restOps.map((op: any) => op.contract));
  const missing = [...contracts].filter((c) => !implemented.has(c as string));
  assert.deepEqual(missing, [], `未覆盖的契约包：${missing.join(', ')}`);
});

test('未认证请求一律 401，缺 scope 一律 403', async () => {
  const { runtime } = buildRuntime({ clock: new FixedClock('2026-01-01T00:00:00.000Z') });

  const anonymous = await runtime.handle({
    method: 'GET',
    path: '/workspace-templates',
    query: {},
    headers: {},
    body: {},
  });
  assert.equal(anonymous.status, 401);
  assert.equal((anonymous.body as any).error.code, 'UNAUTHENTICATED');

  const noScope = await runtime.handle({
    method: 'GET',
    path: '/workspace-templates',
    query: {},
    headers: { ...authHeaders, 'x-scopes': 'session.read' },
    body: {},
  });
  assert.equal(noScope.status, 403);
  assert.equal((noScope.body as any).error.code, 'PERMISSION_DENIED');
});

test('每个操作在空账本下都返回规范包络（不 500、不裸奔）', async () => {
  const { runtime } = buildRuntime({ clock: new FixedClock('2026-01-01T00:00:00.000Z') });
  const failures: string[] = [];

  for (const route of routes) {
    const path = route.path.replace(/\{([a-zA-Z0-9_]+)\}/g, 'missing-id');
    const response = await runtime.handle({
      method: route.method,
      path,
      query: {},
      headers: authHeaders,
      body: { name: 'x', dueAt: '2026-02-01T00:00:00.000Z', to: 'ACTIVE', principalId: 'p1', resourceId: 'r1' },
    });
    const body = response.body as any;
    const hasEnvelope = Boolean(body?.meta && (body.data !== undefined || body.error));
    if (!hasEnvelope) failures.push(`${route.operationId} 返回体不含包络`);
    if (response.status >= 500) failures.push(`${route.operationId} 返回 ${response.status}`);
    if (response.status === 422 && body?.error?.code === 'VALIDATION_FAILED') {
      failures.push(`${route.operationId} 参数校验异常`);
    }
  }
  assert.deepEqual(failures, []);
});

test('未知路径 404，已知路径错误方法 405 且带 Allow', async () => {
  const { runtime } = buildRuntime();
  const notFound = await runtime.handle({ method: 'GET', path: '/nope', query: {}, headers: authHeaders, body: {} });
  assert.equal(notFound.status, 404);

  const wrongMethod = await runtime.handle({
    method: 'PUT',
    path: '/workspace-templates',
    query: {},
    headers: authHeaders,
    body: {},
  });
  assert.equal(wrongMethod.status, 405);
  assert.ok((wrongMethod.headers.allow ?? '').includes('POST'));
});
