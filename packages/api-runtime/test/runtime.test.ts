/**
 * API 运行时单测：不经过 Fastify，直接打 ApiRuntime.handle。
 * 覆盖鉴权分层、scope、幂等重放/冲突、包络、404/405。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ApiRuntime, type Deps, type Route } from '../src/index.ts';
import {
  FixedClock,
  InMemoryIdempotencyStore,
  InputArbiter,
  Outbox,
} from '../../kernel/src/index.ts';
import { MemoryDocumentStore } from '../../store/src/index.ts';

const T0 = '2026-12-27T00:00:00.000Z';

function buildDeps(): Deps {
  const clock = new FixedClock(T0);
  return {
    clock,
    store: new MemoryDocumentStore(),
    idempotency: new InMemoryIdempotencyStore(clock),
    outbox: new Outbox(clock),
    arbiter: new InputArbiter(clock),
  } as Deps;
}

const thingsRoute: Route = {
  operationId: 'listThings',
  method: 'GET',
  path: '/things',
  contract: 'API-TEST',
  scopes: ['thing.read'],
  handler: async () => ({ data: { items: [{ id: 'thing_1' }], nextCursor: null, hasMore: false } }),
};

const createThingRoute: Route = {
  operationId: 'createThing',
  method: 'POST',
  path: '/things',
  contract: 'API-TEST',
  scopes: ['thing.write'],
  idempotent: true,
  handler: async (input) => ({ data: { id: 'thing_new', echo: input.req.body } }),
};

const publicRoute: Route = {
  operationId: 'getHealth',
  method: 'GET',
  path: '/healthz',
  contract: 'API-TEST',
  public: true,
  handler: async () => ({ data: { status: 'ok' } }),
};

function build() {
  const runtime = new ApiRuntime(buildDeps());
  for (const route of [thingsRoute, createThingRoute, publicRoute]) runtime.register(route);
  return runtime;
}

const auth = (scopes = 'thing.read') => ({
  authorization: 'Bearer dev-token',
  'x-principal-id': 'principal-1',
  'x-tenant-id': 'tenant-1',
  'x-scopes': scopes,
});

const call = (runtime: ApiRuntime, method: string, path: string, headers: Record<string, string> = {}, body?: unknown) =>
  runtime.handle({ method, path, query: {}, headers, body });

test('无凭证 → 401，且错误包络完整', async () => {
  const runtime = build();
  const response = await call(runtime, 'GET', '/things');
  assert.equal(response.status, 401);
  const body = response.body as { error: { code: string }; meta: { requestId: string } };
  assert.equal(body.error.code, 'UNAUTHENTICATED');
  assert.ok(body.meta.requestId.startsWith('req_'));
});

test('public 路由免鉴权', async () => {
  const runtime = build();
  const response = await call(runtime, 'GET', '/healthz');
  assert.equal(response.status, 200);
});

test('有凭证缺 scope → 403，且指明缺哪个', async () => {
  const runtime = build();
  const response = await call(runtime, 'GET', '/things', auth('other.read'));
  assert.equal(response.status, 403);
  const body = response.body as { error: { code: string; message: string } };
  assert.equal(body.error.code, 'PERMISSION_DENIED');
  assert.match(body.error.message, /thing\.read/);
});

test('通配 scope 放行；正常返回 data + meta', async () => {
  const runtime = build();
  const response = await call(runtime, 'GET', '/things', auth('*'));
  assert.equal(response.status, 200);
  const body = response.body as { data: { items: unknown[] }; meta: { requestId: string; serverTime: string } };
  assert.equal(body.data.items.length, 1);
  assert.ok(body.meta.requestId);
  assert.equal(typeof body.meta.serverTime, 'string');
});

test('写操作缺 Idempotency-Key → 400', async () => {
  const runtime = build();
  const response = await call(runtime, 'POST', '/things', auth('thing.write'), { name: 'a' });
  assert.equal(response.status, 400);
  assert.equal((response.body as { error: { code: string } }).error.code, 'INVALID_ARGUMENT');
});

test('幂等重放：同一个 key 返回同一结果', async () => {
  const runtime = build();
  const headers = { ...auth('thing.write'), 'idempotency-key': 'idem-key-0001' };
  const first = await call(runtime, 'POST', '/things', headers, { name: 'a' });
  const second = await call(runtime, 'POST', '/things', headers, { name: 'a' });
  assert.equal(first.status, 200);
  assert.equal(second.status, 200);
  assert.deepEqual(first.body, second.body);
});

test('同一个 key 换 body → 409 冲突', async () => {
  const runtime = build();
  const headers = { ...auth('thing.write'), 'idempotency-key': 'idem-key-0002' };
  await call(runtime, 'POST', '/things', headers, { name: 'a' });
  const conflict = await call(runtime, 'POST', '/things', headers, { name: 'b' });
  assert.equal(conflict.status, 409);
  assert.equal((conflict.body as { error: { code: string } }).error.code, 'IDEMPOTENCY_CONFLICT');
});

test('未知路径 404，方法不匹配 405', async () => {
  const runtime = build();
  const missing = await call(runtime, 'GET', '/nope', auth('*'));
  assert.equal(missing.status, 404);
  const wrongMethod = await call(runtime, 'DELETE', '/things', auth('*'));
  assert.equal(wrongMethod.status, 405);
});

test('路径参数被解析进 ctx.params', async () => {
  const runtime = new ApiRuntime(buildDeps());
  runtime.register({
    operationId: 'getThing',
    method: 'GET',
    path: '/things/{thingId}',
    contract: 'API-TEST',
    scopes: [],
    handler: async (input) => ({ data: { id: input.params.thingId } }),
  });
  const response = await runtime.handle({ method: 'GET', path: '/things/thing_42', query: {}, headers: { authorization: 'Bearer t', 'x-principal-id': 'p', 'x-tenant-id': 't' }, body: undefined });
  assert.equal(response.status, 200);
  assert.equal((response.body as { data: { id: string } }).data.id, 'thing_42');
});

test('routeCount 与 listRoutes 反映注册结果', () => {
  const runtime = build();
  assert.equal(runtime.routeCount, 3);
  assert.deepEqual(
    runtime.listRoutes().map((route) => route.operationId).sort(),
    ['createThing', 'getHealth', 'listThings'],
  );
});
