/**
 * 线程模型策略：same / orchestrator / allowlist。
 *
 * 真正要证明的是"agent 不能自己挑模型"——这是花钱的入口，
 * 所以每条拒绝都要说清规则与可用值，让 agent 能自己改对。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildServer } from '../src/server.ts';
import { FixedClock } from '../../../packages/kernel/src/index.ts';

const TOKENS = 'tok-alice=alice|tenant-tm|task.read,task.write; tok-bob=bob|tenant-tm|task.read,task.write';

const app = () => {
  process.env.ROAM_TOKENS = TOKENS;
  return buildServer({ clock: new FixedClock('2027-01-02T15:00:00.000Z') });
};

const headers = (token = 'tok-alice') => ({
  authorization: `Bearer ${token}`,
  'x-tenant-id': 'tenant-tm',
  'x-scopes': 'task.read,task.write',
  'idempotency-key': `tm-${Math.random().toString(36).slice(2, 12)}`,
});

async function makeProject(server: ReturnType<typeof buildServer>): Promise<string> {
  const created = await server.inject({ method: 'POST', url: '/api/roam/v1/projects', headers: headers(), payload: { name: '模型项目' } });
  assert.equal(created.statusCode, 201, created.body);
  return created.json().data.projectId;
}

const setMode = (server: ReturnType<typeof buildServer>, projectId: string, payload: Record<string, unknown>) =>
  server.inject({ method: 'PUT', url: `/api/roam/v1/projects/${projectId}/thread-model`, headers: headers(), payload });

const makeTask = (server: ReturnType<typeof buildServer>, projectId: string, payload: Record<string, unknown>) =>
  server.inject({ method: 'POST', url: '/api/roam/v1/tasks', headers: headers(), payload: { title: '线程', projectId, ...payload } });

test('线程模型：默认 same，不指定模型时照常建任务', async () => {
  const server = app();
  const projectId = await makeProject(server);

  const got = await server.inject({ method: 'GET', url: `/api/roam/v1/projects/${projectId}/thread-model`, headers: headers() });
  assert.equal(got.statusCode, 200, got.body);
  assert.equal(got.json().data.mode, 'same');
  assert.match(got.json().data.hint, /同一个模型/);

  const task = await makeTask(server, projectId, {});
  assert.equal(task.statusCode, 201, task.body);
});

test('线程模型：same 模式下指定别的模型要被拒（并说出父模型是什么）', async () => {
  const server = app();
  const projectId = await makeProject(server);

  const denied = await makeTask(server, projectId, { model: 'gpt-expensive', parentModel: 'claude-cheap' });
  assert.equal(denied.statusCode, 422, denied.body);
  assert.match(denied.body, /同一个模型/);
  assert.match(denied.body, /claude-cheap/);

  const same = await makeTask(server, projectId, { model: 'claude-cheap', parentModel: 'claude-cheap' });
  assert.equal(same.statusCode, 201, same.body);
});

test('线程模型：allowlist 要挡白名单外的模型，并列出可用项', async () => {
  const server = app();
  const projectId = await makeProject(server);

  const empty = await setMode(server, projectId, { mode: 'allowlist', models: [] });
  assert.equal(empty.statusCode, 400, 'allowlist 空名单没意义，要拒绝');

  const saved = await setMode(server, projectId, { mode: 'allowlist', models: ['model-a', 'model-b'] });
  assert.equal(saved.statusCode, 200, saved.body);
  assert.equal(saved.json().data.mode, 'allowlist');

  const denied = await makeTask(server, projectId, { model: 'model-z' });
  assert.equal(denied.statusCode, 422, denied.body);
  assert.match(denied.body, /白名单/);
  assert.match(denied.body, /model-a/);

  const allowed = await makeTask(server, projectId, { model: 'model-b' });
  assert.equal(allowed.statusCode, 201, allowed.body);
});

test('线程模型：orchestrator 模式下子线程不许自己挑', async () => {
  const server = app();
  const projectId = await makeProject(server);
  await setMode(server, projectId, { mode: 'orchestrator', orchestratorModel: 'orch-model' });

  const denied = await makeTask(server, projectId, { model: 'self-picked' });
  assert.equal(denied.statusCode, 422, denied.body);
  assert.match(denied.body, /编排者决定/);

  const inherited = await makeTask(server, projectId, {});
  assert.equal(inherited.statusCode, 201, '不指定就让编排者决定，允许');

  const matches = await makeTask(server, projectId, { model: 'orch-model' });
  assert.equal(matches.statusCode, 201, '跟编排者选的一样就允许');
});

test('线程模型：只有 owner/admin 能改策略', async () => {
  const server = app();
  const projectId = await makeProject(server);

  const invite = await server.inject({
    method: 'POST',
    url: `/api/roam/v1/projects/${projectId}/members`,
    headers: headers(),
    payload: { principalId: 'bob', role: 'viewer' },
  });
  assert.ok(invite.statusCode < 300, invite.body);

  const denied = await server.inject({
    method: 'PUT',
    url: `/api/roam/v1/projects/${projectId}/thread-model`,
    headers: headers('tok-bob'),
    payload: { mode: 'allowlist', models: ['x'] },
  });
  assert.equal(denied.statusCode, 422, denied.body);
  assert.match(denied.body, /owner/);
});

test('线程模型：expectedVersion 不对返回 409', async () => {
  const server = app();
  const projectId = await makeProject(server);

  const stale = await setMode(server, projectId, { mode: 'same', expectedVersion: 99 });
  assert.equal(stale.statusCode, 409, stale.body);

  const fresh = await setMode(server, projectId, { mode: 'same', expectedVersion: 1 });
  assert.equal(fresh.statusCode, 200, fresh.body);
});
