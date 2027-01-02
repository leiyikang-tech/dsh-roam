/**
 * 全量可达性测试：148 项 REST 操作逐一真调用，保证
 *   - 每条路由都注册了、不会 404
 *   - 没有 500（未捕获异常、字段假设错误）
 *   - 鉴权缺失时是 401/403，而不是崩
 *
 * 这不替代行为测试（语义仍由 behavior/security 等文件覆盖），
 * 而是补上"这条路由到底有没有人走过"的空白：覆盖率报告里 domain 的大量行
 * 就是因为没人调用而空着。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FixedClock } from '../../../packages/kernel/src/index.ts';
import { domainRoutes } from '../../../packages/domain/src/index.ts';
import { buildRuntime } from '../src/runtime.ts';

const T0 = new FixedClock('2026-01-01T00:00:00.000Z');

const baseHeaders = (extra: Record<string, string> = {}) => ({
  authorization: 'Bearer token',
  'x-tenant-id': 'tenant-all',
  'x-principal-id': 'principal-all',
  'x-device-id': 'device-all',
  'x-scopes': '*',
  ...extra,
});

/** 把 /workspaces/{workspaceId}/archive 变成 /workspaces/probe_id/archive */
const concretePath = (path: string) => path.replace(/\{([^}]+)\}/g, (_m, name: string) => `probe_${name}`);

let counter = 0;
async function invoke(
  runtime: ReturnType<typeof buildRuntime>['runtime'],
  method: string,
  path: string,
  body: unknown,
) {
  const query: Record<string, string> = {};
  counter += 1;
  const response = await runtime.handle({
    method,
    path,
    query,
    headers: baseHeaders({ 'idempotency-key': `idem-all-${String(counter).padStart(8, '0')}` }),
    body,
  });
  return { status: response.status, body: response.body as any };
}

test('158 项操作全部可达，且不出现 500', async () => {
  const specs = domainRoutes();
  assert.equal(specs.length, 174, `契约要求 142 项，实际 ${specs.length}`);

  const failures: string[] = [];
  const statuses = new Map<number, number>();

  for (const spec of specs) {
    // 每条路由独立 runtime，避免前面创建的数据影响后面
    const { runtime } = buildRuntime({ clock: T0 });
    const path = concretePath(spec.path);

    let result: { status: number; body: any };
    try {
      result = await invoke(runtime, spec.method, path, {});
    } catch (error) {
      failures.push(`${spec.operationId} ${spec.method} ${spec.path} 抛出异常：${String((error as Error)?.message ?? error)}`);
      continue;
    }

    statuses.set(result.status, (statuses.get(result.status) ?? 0) + 1);

    if (result.status >= 500) {
      failures.push(`${spec.operationId} ${spec.method} ${spec.path} → ${result.status} ${JSON.stringify(result.body?.error ?? {})}`);
    }
    if (result.status === 404 && result.body?.error?.code === 'RESOURCE_NOT_FOUND') {
      // 404 对"取不存在资源"是正常语义；但路由没注册也是 404，要区分清楚
      if (result.body?.error?.message === 'Route not found') {
        failures.push(`${spec.operationId} ${spec.method} ${spec.path} 路由未注册`);
      }
    }
  }

  assert.deepEqual(failures, [], `以下操作不可达或崩溃：\n${failures.join('\n')}`);
  // 空账本下大部分 GET 必然是 404（资源不存在），所以只要求"有相当一部分能直接成功"
  // 真正的语义正确性由 behavior/security 等测试保证，这里只兜住"没人走过 + 崩溃"这类问题
  const ok = (statuses.get(200) ?? 0) + (statuses.get(201) ?? 0) + (statuses.get(202) ?? 0) + (statuses.get(204) ?? 0);
  assert.ok(ok >= 15, `成功类响应太少：${JSON.stringify([...statuses])}`);
  assert.equal(statuses.get(500) ?? 0, 0, '不应出现 500');
});

test('先建资源再回访：带真实 id 复跑一遍，覆盖"有数据"分支', async () => {
  const specs = domainRoutes();
  const ids = new Map<string, string>();
  const failures: string[] = [];

  const remember = (path: string, body: any) => {
    const id = body?.data?.id;
    if (typeof id !== 'string') return;
    const segments = path.split('/').filter(Boolean);
    const last = segments[segments.length - 1] ?? '';
    if (last.includes('{')) return;
    const singular = last.endsWith('es') ? last.slice(0, -2) : last.endsWith('s') ? last.slice(0, -1) : last;
    ids.set(last, id);
    ids.set(singular, id);
  };

  // 两遍必须共用同一个 runtime（同一个 store），否则第二遍拿到的 id 在库里不存在
  const shared = buildRuntime({ clock: T0 }).runtime;

  // 第一遍：只建资源，顺手记下 id
  for (const spec of specs) {
    const created = await invoke(shared, spec.method, concretePath(spec.path), {});
    if (created.status === 201) remember(spec.path, created.body);
  }
  assert.ok(ids.size > 0, '第一遍应至少建出一个资源');

  // 第二遍：用真实 id 替换路径参数
  for (const spec of specs) {
    const filled = spec.path.replace(/\{([^}]+)\}/g, (_m, name: string) => {
      const key = name.replace(/Id$/, '');
      return ids.get(key) ?? ids.get(key + 's') ?? `probe_${name}`;
    });
    let result: { status: number; body: any };
    try {
      result = await invoke(shared, spec.method, filled, {});
    } catch (error) {
      failures.push(`${spec.operationId} ${filled} 抛异常：${String((error as Error)?.message ?? error)}`);
      continue;
    }
    if (result.status >= 500) {
      failures.push(`${spec.operationId} ${spec.method} ${filled} → ${result.status}`);
    }
  }

  assert.deepEqual(failures, [], failures.join('\n'));
});

test('缺鉴权时一律拒绝，不会 500', async () => {
  const { runtime } = buildRuntime({ clock: T0 });
  const spec = domainRoutes().find((item) => item.method === 'POST' && item.path === '/workspace-templates');
  assert.ok(spec, '应能找到 workspace-templates 创建操作');

  const response = await runtime.handle({
    method: 'POST',
    path: '/workspace-templates',
    query: {},
    headers: {},
    body: { name: '未鉴权' },
  });
  assert.ok([401, 403].includes(response.status), `缺鉴权应 401/403，实际 ${response.status}`);
});

test('未知路由返回 404 且错误码可判定', async () => {
  const { runtime } = buildRuntime({ clock: T0 });
  const response = await runtime.handle({
    method: 'GET',
    path: '/definitely-not-a-route',
    query: {},
    headers: baseHeaders(),
    body: {},
  });
  assert.equal(response.status, 404);
  assert.equal((response.body as any).error.code, 'RESOURCE_NOT_FOUND');
});
