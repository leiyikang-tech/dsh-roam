/**
 * 项目默认设置：建项目时复制，之后各走各的。
 *
 * 这条"复制不继承"的规则值得单独测：继承看着省事，但改一次默认值
 * 会把别人正在跑的老项目悄悄改掉。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildServer } from '../src/server.ts';
import { FixedClock } from '../../../packages/kernel/src/index.ts';

const TOKENS =
  'tok-admin=admin|tenant-def|task.read,task.write,admin; ' +
  'tok-alice=alice|tenant-def|task.read,task.write';

const app = () => {
  process.env.ROAM_TOKENS = TOKENS;
  return buildServer({ clock: new FixedClock('2027-01-02T17:00:00.000Z') });
};

const headers = (token = 'tok-admin') => ({
  authorization: `Bearer ${token}`,
  'x-tenant-id': 'tenant-def',
  'x-scopes': token === 'tok-admin' ? 'task.read,task.write,admin' : 'task.read,task.write',
  'idempotency-key': `def-${Math.random().toString(36).slice(2, 12)}`,
});

const setDefaults = (server: ReturnType<typeof buildServer>, payload: Record<string, unknown>, token = 'tok-admin') =>
  server.inject({ method: 'PUT', url: '/api/roam/v1/tenant/defaults', headers: headers(token), payload });

const makeProject = (server: ReturnType<typeof buildServer>, payload: Record<string, unknown> = {}) =>
  server.inject({ method: 'POST', url: '/api/roam/v1/projects', headers: headers('tok-admin'), payload: { name: '项目', ...payload } });

test('默认设置：空的时候读出来是中性值，不会假装配置过', async () => {
  const server = app();
  const got = await server.inject({ method: 'GET', url: '/api/roam/v1/tenant/defaults', headers: headers() });
  assert.equal(got.statusCode, 200, got.body);
  const data = got.json().data;
  assert.equal(data.instruction, '');
  assert.equal(data.threadModel.mode, 'same');
  assert.equal(data.machineIds.length, 0);
  assert.equal(data.version, 0);
  assert.match(data.hint, /复制/);
});

test('默认设置：只有租户管理员能改', async () => {
  const server = app();
  const denied = await setDefaults(server, { instruction: '偷偷改' }, 'tok-alice');
  assert.equal(denied.statusCode, 422, denied.body);
  assert.match(denied.body, /管理员/);
});

test('默认设置：建项目时复制进去，并说明抄了哪些', async () => {
  const server = app();
  const saved = await setDefaults(server, {
    instruction: '默认指令：先读 README',
    threadModel: { mode: 'allowlist', models: ['a', 'b'] },
    machineIds: ['m1'],
    budgetMonthlyTokens: 50000,
  });
  assert.equal(saved.statusCode, 200, saved.body);

  const created = await makeProject(server);
  assert.equal(created.statusCode, 201, created.body);
  const project = created.json().data;
  assert.equal(project.instruction, '默认指令：先读 README');
  assert.deepEqual(project.threadModel, { mode: 'allowlist', models: ['a', 'b'], orchestratorModel: '' });
  assert.deepEqual(project.machineIds, ['m1']);
  assert.equal(project.budgetMonthlyTokens, 50000);
  assert.ok(project.defaultsFrom, '要记下"当初抄的是哪一版"');
});

test('默认设置：复制不继承——改了默认值，老项目不变', async () => {
  const server = app();
  await setDefaults(server, { instruction: '第一版指令' });
  const first = await makeProject(server);
  const firstId = first.json().data.projectId;

  await setDefaults(server, { instruction: '第二版指令' });
  const second = await makeProject(server);

  assert.equal(second.json().data.instruction, '第二版指令');

  const reread = await server.inject({ method: 'GET', url: `/api/roam/v1/projects/${firstId}`, headers: headers() });
  assert.equal(reread.json().data.instruction, '第一版指令', '老项目不该被新默认值偷袭');
});

test('默认设置：显式传的值优先于默认值', async () => {
  const server = app();
  await setDefaults(server, { instruction: '默认指令' });
  const created = await makeProject(server, { instruction: '我自己写的' });
  assert.equal(created.json().data.instruction, '我自己写的');
});

test('默认设置：allowlist 空名单要被挡住', async () => {
  const server = app();
  const denied = await setDefaults(server, { threadModel: { mode: 'allowlist', models: [] } });
  assert.equal(denied.statusCode, 400, denied.body);
  assert.match(denied.body, /白名单/);
});

test('默认设置：expectedVersion 不对返回 409', async () => {
  const server = app();
  const first = await setDefaults(server, { instruction: 'x' });
  const version = first.json().data.version;
  const stale = await setDefaults(server, { instruction: 'y', expectedVersion: version + 5 });
  assert.equal(stale.statusCode, 409, stale.body);
  const ok = await setDefaults(server, { instruction: 'y', expectedVersion: version });
  assert.equal(ok.statusCode, 200, ok.body);
});
