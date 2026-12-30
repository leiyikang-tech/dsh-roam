/**
 * 就绪探针必须真的探到依赖。
 *
 * 真实缺陷（2026-12-30）：/healthz 以前只回 {status:'ok', routes:N}，不碰存储。
 * PG 没起来时 API 照样启动、healthz 照样 200，启动自检全绿，第一次真请求才 500。
 * 这条用例钉住：存储不可用时必须是 503，可用时 200 且带 store 字段。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildServer } from '../src/server.ts';
import { MemoryDocumentStore } from '../../../packages/store/src/index.ts';

test('存储可用：healthz 200，且回报 store.ok / 延迟 / 路由数', async () => {
  const server = buildServer({ store: new MemoryDocumentStore() });
  const res = await server.inject({ method: 'GET', url: '/healthz' });
  assert.equal(res.statusCode, 200);
  const body = res.json();
  assert.equal(body.status, 'ok');
  assert.equal(body.store.ok, true);
  assert.equal(typeof body.store.latencyMs, 'number');
  assert.ok(body.routes > 0);
  assert.equal(typeof body.uptimeSec, 'number');
});

test('存储不可用：healthz 必须 503，并且说清哪个依赖挂了', async () => {
  const broken = {
    list: async () => {
      throw new Error('connect ECONNREFUSED 127.0.0.1:55432');
    },
    get: async () => null,
    put: async () => {
      throw new Error('connect ECONNREFUSED 127.0.0.1:55432');
    },
    delete: async () => false,
  };
  const server = buildServer({ store: broken as any });
  const res = await server.inject({ method: 'GET', url: '/healthz' });
  assert.equal(res.statusCode, 503, `存储挂了必须是 503，实际 ${res.statusCode}`);
  const body = res.json();
  assert.equal(body.status, 'degraded');
  assert.equal(body.store.ok, false);
  assert.match(String(body.store.error), /ECONNREFUSED/);
});
