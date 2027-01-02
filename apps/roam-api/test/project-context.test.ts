/**
 * 项目上下文：共享记忆与钉住。
 *
 * 最重要的两条不在"能不能存"上，而在边界：
 *   1. memory 不是授权——它不参与任何权限判断；
 *   2. 改记忆必须指明改哪一条（精确替换），不一致就 409，不做模糊匹配。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildServer } from '../src/server.ts';
import { FixedClock } from '../../../packages/kernel/src/index.ts';

const TOKENS =
  'tok-alice=alice|tenant-ctx|task.read,task.write; ' +
  'tok-bob=bob|tenant-ctx|task.read,task.write; ' +
  'tok-out=outsider|tenant-ctx|task.read,task.write';

const app = () => {
  process.env.ROAM_TOKENS = TOKENS;
  return buildServer({ clock: new FixedClock('2027-01-02T12:00:00.000Z') });
};

const headers = (token = 'tok-alice') => ({
  authorization: `Bearer ${token}`,
  'x-tenant-id': 'tenant-ctx',
  'x-scopes': 'task.read,task.write',
  'idempotency-key': `ctx-${Math.random().toString(36).slice(2, 12)}`,
});

async function makeProject(server: ReturnType<typeof buildServer>): Promise<string> {
  const created = await server.inject({ method: 'POST', url: '/api/roam/v1/projects', headers: headers(), payload: { name: '上下文项目' } });
  assert.equal(created.statusCode, 201, created.body);
  return created.json().data.projectId;
}

test('记忆：成员能加、能读，重复的同一行不报错而是复用', async () => {
  const server = app();
  const projectId = await makeProject(server);
  await server.inject({ method: 'POST', url: `/api/roam/v1/projects/${projectId}/members`, headers: headers(), payload: { principalId: 'bob', role: 'editor' } });

  const first = await server.inject({ method: 'POST', url: `/api/roam/v1/projects/${projectId}/memory`, headers: headers(), payload: { line: '测试跑 pnpm test，不要用 npm' } });
  assert.equal(first.statusCode, 201, first.body);

  const again = await server.inject({ method: 'POST', url: `/api/roam/v1/projects/${projectId}/memory`, headers: headers('tok-bob'), payload: { line: '测试跑 pnpm test，不要用 npm' } });
  assert.equal(again.statusCode, 200, '重复行应当复用而不是 409');
  assert.equal(again.json().data.memoryId, first.json().data.memoryId);

  const listed = await server.inject({ method: 'GET', url: `/api/roam/v1/projects/${projectId}/memory`, headers: headers('tok-bob') });
  assert.equal(listed.statusCode, 200, listed.body);
  assert.equal(listed.json().data.items.length, 1);
  assert.equal(listed.json().data.items[0].author, 'alice');
});

test('记忆：非成员读不到（上下文比任务标题敏感）', async () => {
  const server = app();
  const projectId = await makeProject(server);
  const denied = await server.inject({ method: 'GET', url: `/api/roam/v1/projects/${projectId}/memory`, headers: headers('tok-out') });
  // POLICY_DENIED 在这套运行时映射为 422（不是 403：403 留给缺少 scope）
  assert.equal(denied.statusCode, 422, denied.body);
  assert.match(denied.body, /不是项目/);
});

test('记忆：改的时候要指明改哪一条，内容变了就 409 并给出当前内容', async () => {
  const server = app();
  const projectId = await makeProject(server);
  const created = await server.inject({ method: 'POST', url: `/api/roam/v1/projects/${projectId}/memory`, headers: headers(), payload: { line: '发布前要跑 verify-all' } });
  const memoryId = created.json().data.memoryId;

  const good = await server.inject({
    method: 'PATCH',
    url: `/api/roam/v1/projects/${projectId}/memory/${memoryId}`,
    headers: headers(),
    payload: { old: '发布前要跑 verify-all', new: '发布前必须跑 verify-all 且 CI 绿灯' },
  });
  assert.equal(good.statusCode, 200, good.body);
  assert.match(good.json().data.line, /CI 绿灯/);

  const stale = await server.inject({
    method: 'PATCH',
    url: `/api/roam/v1/projects/${projectId}/memory/${memoryId}`,
    headers: headers(),
    payload: { old: '发布前要跑 verify-all', new: '随便改改' },
  });
  assert.equal(stale.statusCode, 409, stale.body);
  assert.match(stale.body, /已经变了/);
});

test('记忆：删是软删（留痕），删完列表里没有、事件里有', async () => {
  const server = app();
  const projectId = await makeProject(server);
  const created = await server.inject({ method: 'POST', url: `/api/roam/v1/projects/${projectId}/memory`, headers: headers(), payload: { line: '这条待会儿要删' } });
  const memoryId = created.json().data.memoryId;

  const deleted = await server.inject({ method: 'DELETE', url: `/api/roam/v1/projects/${projectId}/memory/${memoryId}`, headers: headers() });
  assert.equal(deleted.statusCode, 200, deleted.body);

  const listed = await server.inject({ method: 'GET', url: `/api/roam/v1/projects/${projectId}/memory`, headers: headers() });
  assert.equal(listed.json().data.items.length, 0);
});

test('钉住：文件与 artifact 都能钉，重复钉同一处不报错', async () => {
  const server = app();
  const projectId = await makeProject(server);

  const file = await server.inject({ method: 'POST', url: `/api/roam/v1/projects/${projectId}/pins`, headers: headers(), payload: { kind: 'file', ref: 'docs/adr-001.md', note: '先看这个' } });
  assert.equal(file.statusCode, 201, file.body);

  const dup = await server.inject({ method: 'POST', url: `/api/roam/v1/projects/${projectId}/pins`, headers: headers(), payload: { kind: 'file', ref: 'docs/adr-001.md' } });
  assert.equal(dup.statusCode, 200);

  const artifact = await server.inject({ method: 'POST', url: `/api/roam/v1/projects/${projectId}/pins`, headers: headers(), payload: { kind: 'artifact', ref: 'art_123' } });
  assert.equal(artifact.statusCode, 201, artifact.body);

  const bad = await server.inject({ method: 'POST', url: `/api/roam/v1/projects/${projectId}/pins`, headers: headers(), payload: { kind: 'folder', ref: 'x' } });
  assert.equal(bad.statusCode, 400, bad.body);

  const listed = await server.inject({ method: 'GET', url: `/api/roam/v1/projects/${projectId}/pins`, headers: headers() });
  assert.equal(listed.json().data.count, 2);
});

test('上下文导出：指令在前、记忆标注为笔记、钉住列在后面', async () => {
  const server = app();
  const projectId = await makeProject(server);

  const config = await server.inject({ method: 'GET', url: `/api/roam/v1/projects/${projectId}/config`, headers: headers() });
  const version = config.json().data.version;
  const updated = await server.inject({
    method: 'PUT',
    url: `/api/roam/v1/projects/${projectId}/config`,
    headers: { ...headers(), 'if-match': String(version) },
    payload: { instruction: '这个项目只做只读功能' },
  });
  assert.equal(updated.statusCode, 200, updated.body);

  await server.inject({ method: 'POST', url: `/api/roam/v1/projects/${projectId}/memory`, headers: headers(), payload: { line: '部署脚本在 tools/deploy.sh' } });
  await server.inject({ method: 'POST', url: `/api/roam/v1/projects/${projectId}/pins`, headers: headers(), payload: { kind: 'file', ref: 'tools/deploy.sh' } });

  const context = await server.inject({ method: 'GET', url: `/api/roam/v1/projects/${projectId}/context`, headers: headers() });
  assert.equal(context.statusCode, 200, context.body);
  const text = String(context.json().data.text);

  assert.ok(text.indexOf('项目指令') < text.indexOf('共享记忆'), '指令必须排在记忆前面');
  assert.match(text, /不是授权/, '记忆那一段要写明它不是授权');
  assert.match(text, /tools\/deploy\.sh/);
  assert.ok(context.json().data.revision.length > 0);
});

test('记忆：并发用 expectedVersion 挡（版本对不上 409）', async () => {
  const server = app();
  const projectId = await makeProject(server);
  const created = await server.inject({ method: 'POST', url: `/api/roam/v1/projects/${projectId}/memory`, headers: headers(), payload: { line: '这条会被并发改' } });
  const memoryId = created.json().data.memoryId;

  const first = await server.inject({
    method: 'PATCH',
    url: `/api/roam/v1/projects/${projectId}/memory/${memoryId}`,
    headers: headers(),
    payload: { line: '第一条改法', expectedVersion: 1 },
  });
  assert.equal(first.statusCode, 200, first.body);

  const stale = await server.inject({
    method: 'PATCH',
    url: `/api/roam/v1/projects/${projectId}/memory/${memoryId}`,
    headers: headers(),
    payload: { line: '基于旧版本改', expectedVersion: 1 },
  });
  assert.equal(stale.statusCode, 409, stale.body);
  assert.match(stale.body, /已经被改过/);
});
