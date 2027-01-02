/**
 * 机器：勾选、至少留一台、没勾的机器不能启线程。
 *
 * 这是护栏不是锁——真正危险的是"agent 自己决定去哪台机器跑"，
 * 所以拒绝必须发生在写入口，而不是靠提示词劝。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildServer } from '../src/server.ts';
import { FixedClock } from '../../../packages/kernel/src/index.ts';

const TOKENS = 'tok-alice=alice|tenant-mach|task.read,task.write';

const app = () => {
  process.env.ROAM_TOKENS = TOKENS;
  return buildServer({ clock: new FixedClock('2027-01-02T14:00:00.000Z') });
};

const headers = () => ({
  authorization: 'Bearer tok-alice',
  'x-tenant-id': 'tenant-mach',
  'x-scopes': 'task.read,task.write',
  'idempotency-key': `mach-${Math.random().toString(36).slice(2, 12)}`,
});

async function makeProject(server: ReturnType<typeof buildServer>): Promise<string> {
  const created = await server.inject({ method: 'POST', url: '/api/roam/v1/projects', headers: headers(), payload: { name: '机器项目' } });
  assert.equal(created.statusCode, 201, created.body);
  return created.json().data.projectId;
}

const addMachine = (server: ReturnType<typeof buildServer>, projectId: string, payload: Record<string, unknown>) =>
  server.inject({ method: 'POST', url: `/api/roam/v1/projects/${projectId}/machines`, headers: headers(), payload });

test('机器：第一台默认勾选，没配置时只认 local', async () => {
  const server = app();
  const projectId = await makeProject(server);

  const empty = await server.inject({ method: 'GET', url: `/api/roam/v1/projects/${projectId}/machines`, headers: headers() });
  assert.equal(empty.statusCode, 200, empty.body);
  assert.equal(empty.json().data.items.length, 0);
  assert.equal(empty.json().data.leastBusy, null);

  const first = await addMachine(server, projectId, { machineId: 'mac-mini', folder: '/work/proj' });
  assert.equal(first.statusCode, 201, first.body);
  assert.equal(first.json().data.ticked, true, '第一台要默认勾选，不能让项目一台可用的都没有');

  const listed = await server.inject({ method: 'GET', url: `/api/roam/v1/projects/${projectId}/machines`, headers: headers() });
  assert.equal(listed.json().data.tickedCount, 1);
  assert.equal(listed.json().data.leastBusy, 'mac-mini');
});

test('机器：可以勾多台，最闲的那台会被推荐', async () => {
  const server = app();
  const projectId = await makeProject(server);
  await addMachine(server, projectId, { machineId: 'a' });
  await addMachine(server, projectId, { machineId: 'b', ticked: true });

  // 在 a 上启一条线程（a 就忙了）
  const task = await server.inject({ method: 'POST', url: '/api/roam/v1/tasks', headers: headers(), payload: { title: '跑在 a 上', projectId, machineId: 'a' } });
  assert.equal(task.statusCode, 201, task.body);

  const listed = await server.inject({ method: 'GET', url: `/api/roam/v1/projects/${projectId}/machines`, headers: headers() });
  const items = listed.json().data.items;
  assert.equal(items.find((item: { machineId: string }) => item.machineId === 'a').openThreads, 1);
  assert.equal(items.find((item: { machineId: string }) => item.machineId === 'b').openThreads, 0);
  assert.equal(listed.json().data.leastBusy, 'b', '建议要用最闲的那台');
});

test('机器：没勾的机器上不能启线程（拒绝在写入口）', async () => {
  const server = app();
  const projectId = await makeProject(server);
  await addMachine(server, projectId, { machineId: 'allowed' });
  await addMachine(server, projectId, { machineId: 'unplugged', ticked: false });

  const denied = await server.inject({ method: 'POST', url: '/api/roam/v1/tasks', headers: headers(), payload: { title: '想去没勾的机器', projectId, machineId: 'unplugged' } });
  assert.equal(denied.statusCode, 422, denied.body);
  assert.match(denied.body, /没有在这个项目里勾选/);

  const ok = await server.inject({ method: 'POST', url: '/api/roam/v1/tasks', headers: headers(), payload: { title: '在勾选的机器上', projectId, machineId: 'allowed' } });
  assert.equal(ok.statusCode, 201, ok.body);
});

test('机器：不能取消最后一台（否则项目没地方跑）', async () => {
  const server = app();
  const projectId = await makeProject(server);
  await addMachine(server, projectId, { machineId: 'only' });

  const denied = await server.inject({
    method: 'PATCH',
    url: `/api/roam/v1/projects/${projectId}/machines/only`,
    headers: headers(),
    payload: { ticked: false },
  });
  assert.equal(denied.statusCode, 400, denied.body);
  assert.match(denied.body, /至少要留一台/);
});

test('机器：没配置机器时只认 local，别的机器照样被拒', async () => {
  const server = app();
  const projectId = await makeProject(server);
  const denied = await server.inject({ method: 'POST', url: '/api/roam/v1/tasks', headers: headers(), payload: { title: '凭空指定机器', projectId, machineId: 'ghost' } });
  assert.equal(denied.statusCode, 422, denied.body);
  assert.match(denied.body, /local/);
  const local = await server.inject({ method: 'POST', url: '/api/roam/v1/tasks', headers: headers(), payload: { title: '默认机器', projectId, machineId: 'local' } });
  assert.equal(local.statusCode, 201, local.body);
});

test('勾选一台已登记的机器：不会凭空多出一台同名机器', async () => {
  const server = app();
  const projectId = await makeProject(server);

  await server.inject({
    method: 'POST',
    url: `/api/roam/v1/projects/${projectId}/machines`,
    headers: headers(),
    payload: { machineId: 'builder-2' },
  });
  const patched = await server.inject({
    method: 'PATCH',
    url: `/api/roam/v1/projects/${projectId}/machines/builder-2`,
    headers: headers(),
    payload: { ticked: true },
  });
  assert.equal(patched.statusCode, 200, patched.body);

  const listed = await server.inject({ method: 'GET', url: `/api/roam/v1/projects/${projectId}/machines`, headers: headers() });
  const items = listed.json().data.items as Array<{ machineId: string; ticked: boolean }>;
  const same = items.filter((item) => item.machineId === 'builder-2');
  // 曾经的 bug：更新时拿 machineId 当文档 id 去 put，于是新增了一条，页面上同名两台
  assert.equal(same.length, 1, JSON.stringify(items));
  assert.equal(same[0].ticked, true);
});
