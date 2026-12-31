/**
 * 输入白名单：能被拼进页面的字段必须在服务端就守住。
 *
 * 起因（用户实测）：`priority = x" onmouseover="alert(1)` 建任务返回 201，
 * 页面把 priority 直接拼进 `class="prio ..."` → 存储型 XSS。
 * 页面那边已改成白名单映射 + 转义，但**服务端也必须拒**——不然别的客户端照样中招。
 *
 * 顺带钉住 limit 上限：以前 9999 会被悄悄截断成 200，调用方以为拿到 9999 条。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildServer } from '../src/server.ts';
import { FixedClock } from '../../../packages/kernel/src/index.ts';

const clock = new FixedClock('2026-12-31T03:00:00.000Z');
const app = () => buildServer({ clock });

const headers = (extra: Record<string, string> = {}) => ({
  authorization: 'Bearer field-guard',
  'x-tenant-id': 'tenant-field-guard',
  'x-scopes': 'task.read,task.write',
  'idempotency-key': `fg-${Math.random().toString(36).slice(2, 12)}`,
  ...extra,
});

test('priority 只认 high / normal / low', async () => {
  const server = app();
  const injected = await server.inject({
    method: 'POST',
    url: '/api/roam/v1/tasks',
    headers: headers(),
    payload: { title: '属性注入', priority: 'x" onmouseover="alert(1)' },
  });
  assert.equal(injected.statusCode, 400, injected.body);
  assert.equal(injected.json().error.code, 'INVALID_ARGUMENT');
  assert.match(injected.json().error.message, /priority/);

  for (const priority of ['high', 'normal', 'low']) {
    const ok = await server.inject({
      method: 'POST',
      url: '/api/roam/v1/tasks',
      headers: headers(),
      payload: { title: `优先级 ${priority}`, priority },
    });
    assert.equal(ok.statusCode, 201, ok.body);
    assert.equal(ok.json().data.priority, priority);
  }

  const notString = await server.inject({
    method: 'POST',
    url: '/api/roam/v1/tasks',
    headers: headers(),
    payload: { title: '数字优先级', priority: 1 },
  });
  assert.equal(notString.statusCode, 400, notString.body);
});

test('limit 超出 1..200 要明确 400', async () => {
  const server = app();
  for (const limit of ['9999', '0', '-3', 'abc']) {
    const response = await server.inject({ method: 'GET', url: `/api/roam/v1/tasks?limit=${limit}`, headers: headers() });
    assert.equal(response.statusCode, 400, `limit=${limit} 应 400：${response.body}`);
    assert.equal(response.json().error.code, 'INVALID_ARGUMENT');
  }
  const fine = await server.inject({ method: 'GET', url: '/api/roam/v1/tasks?limit=200', headers: headers() });
  assert.equal(fine.statusCode, 200, fine.body);
});

test('任务一定有 taskId：早期只有 id 的文档要补上', async () => {
  const server = app();
  const created = await server.inject({
    method: 'POST',
    url: '/api/roam/v1/tasks',
    headers: headers(),
    payload: { title: '有 taskId 的任务' },
  });
  assert.equal(created.statusCode, 201, created.body);
  const listed = await server.inject({ method: 'GET', url: '/api/roam/v1/tasks?limit=50', headers: headers() });
  assert.equal(listed.statusCode, 200, listed.body);
  for (const item of listed.json().data.items) {
    assert.ok(typeof item.taskId === 'string' && item.taskId.length > 0, `缺 taskId：${JSON.stringify(item).slice(0, 120)}`);
  }
});
