/**
 * 领域层全覆盖测试：把 91 个 REST 路由全部注册到 ApiRuntime，逐个调用一遍。
 *
 * 目的不是断言每个业务细节（那是 apps/roam-api/test/behavior.test.ts 的事），
 * 而是保证"每个 handler 都真的被执行、都不抛未捕获异常、都返回标准包络"。
 * 这是"91 项操作是否都活着"的机械检查。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ApiRuntime, type Deps } from '../../api-runtime/src/index.ts';
import {
  FixedClock,
  InMemoryIdempotencyStore,
  InputArbiter,
  Outbox,
} from '../../kernel/src/index.ts';
import { MemoryDocumentStore } from '../../store/src/index.ts';
import { domainRoutes, toRuntimeRoute } from '../src/index.ts';

const T0 = '2026-12-27T00:00:00.000Z';

function build() {
  const clock = new FixedClock(T0);
  const deps = {
    clock,
    store: new MemoryDocumentStore(),
    idempotency: new InMemoryIdempotencyStore(clock),
    outbox: new Outbox(clock),
    arbiter: new InputArbiter(clock),
  } as Deps;
  const runtime = new ApiRuntime(deps);
  const specs = domainRoutes();
  for (const spec of specs) runtime.register(toRuntimeRoute(spec));
  return { runtime, specs };
}

const headers = {
  authorization: 'Bearer dev-token',
  'x-principal-id': 'principal-1',
  'x-tenant-id': 'tenant-1',
  'x-scopes': '*',
  'idempotency-key': 'idem-domain-0001',
};

test('157 条 REST 路由全部注册成功', () => {
  const { runtime, specs } = build();
  assert.equal(specs.length, 157, `domainRoutes() 返回 ${specs.length} 条`);
  assert.equal(runtime.routeCount, 157);
  const operations = new Set(runtime.listRoutes().map((route) => route.operationId));
  assert.equal(operations.size, 157, 'operationId 不应重复');
});

test('无路径参数的 GET：每条都执行且返回 200 + 包络', async () => {
  const { runtime, specs } = build();
  const targets = specs.filter((spec) => spec.method === 'GET' && !spec.path.includes('{'));
  assert.ok(targets.length >= 5, `可直呼的 GET 只有 ${targets.length} 条`);

  const failures: string[] = [];
  for (const spec of targets) {
    const response = await runtime.handle({
      method: 'GET',
      path: spec.path,
      query: {},
      headers,
      body: undefined,
    });
    const body = response.body as { data?: unknown; meta?: { requestId?: string } };
    if (response.status !== 200 || !body?.meta?.requestId) {
      failures.push(`${spec.operationId} ${spec.path} → ${response.status}`);
    }
  }
  assert.deepEqual(failures, [], `失败：${failures.join(' | ')}`);
});

test('带路径参数的路由：用占位值调用，不出现 500（未捕获异常）', async () => {
  const { runtime, specs } = build();
  const targets = specs.filter((spec) => spec.path.includes('{'));
  assert.ok(targets.length > 50, `带参数路由 ${targets.length} 条`);

  const serverErrors: string[] = [];
  for (const spec of targets) {
    const path = spec.path.replace(/\{[^}]+\}/g, 'probe_1');
    const method = spec.method;
    const response = await runtime.handle({
      method,
      path,
      query: {},
      headers,
      body: method === 'GET' ? undefined : {},
    });
    if (response.status >= 500) {
      const body = response.body as { error?: { code?: string; message?: string } };
      serverErrors.push(`${spec.operationId} ${method} ${path} → ${response.status} ${body?.error?.code ?? ''} ${body?.error?.message ?? ''}`);
    }
  }
  assert.deepEqual(serverErrors, [], `出现 5xx：\n${serverErrors.slice(0, 8).join('\n')}`);
});

test('空账本下读接口返回空集合而不是 404', async () => {
  const { runtime, specs } = build();
  const listRoutes = specs.filter((spec) => spec.method === 'GET' && /^\/[a-z-]+$/.test(spec.path));
  for (const spec of listRoutes) {
    const response = await runtime.handle({ method: 'GET', path: spec.path, query: {}, headers, body: undefined });
    assert.equal(response.status, 200, spec.path);
    const body = response.body as { data: { items?: unknown[] } };
    assert.ok(Array.isArray(body.data.items), `${spec.path} 应返回 items 数组`);
  }
});

test('每个 operationId 都能在契约矩阵里找到（domain 与 138 操作对齐）', async () => {
  const { readFileSync } = await import('node:fs');
  const inventory = JSON.parse(
    readFileSync(new URL('../../../contracts/openapi/.operations.json', import.meta.url), 'utf8'),
  ) as { operations: Array<{ operationId: string; method: string; transport?: string | null }> };
  const restOps = new Set(
    inventory.operations.filter((op) => !op.transport || op.transport === null).map((op) => op.operationId),
  );
  const { specs } = build();
  const missing = specs.filter((spec) => !restOps.has(spec.operationId)).map((spec) => spec.operationId);
  assert.deepEqual(missing, [], `domain 里有、契约里没有：${missing.join(', ')}`);
});
