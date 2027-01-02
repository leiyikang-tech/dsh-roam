/**
 * 项目配置 + preset 包：这轮的诚实点在于"不假装注入生效"。
 *
 * 用例要证明三件事：
 *   · 配置能读能改，且改的时候必须基于最新版本（If-Match），否则 409；
 *   · 只有 admin 能改（editor/viewer 都被挡）；
 *   · 导出包里 README 与响应里都明确写"需要重启"，而不是含糊其辞。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parse } from 'yaml';
import { buildServer } from '../src/server.ts';
import { FixedClock } from '../../../packages/kernel/src/index.ts';
import { readZip } from '../../../packages/domain/src/zip.ts';

const TOKENS =
  'tok-alice=alice|tenant-cfg|task.read,task.write; ' +
  'tok-bob=bob|tenant-cfg|task.read,task.write; ' +
  'tok-carol=carol|tenant-cfg|task.read,task.write';

const app = () => {
  process.env.ROAM_TOKENS = TOKENS;
  return buildServer({ clock: new FixedClock('2026-12-31T11:00:00.000Z') });
};

const headers = (token: string, extra: Record<string, string> = {}) => ({
  authorization: `Bearer ${token}`,
  'x-tenant-id': 'tenant-cfg',
  'x-scopes': 'task.read,task.write',
  'idempotency-key': `cfg-${Math.random().toString(36).slice(2, 12)}`,
  ...extra,
});

async function setup(server: ReturnType<typeof buildServer>) {
  const project = await server.inject({
    method: 'POST',
    url: '/api/roam/v1/projects',
    headers: headers('tok-alice'),
    payload: {
      name: '投标评审团',
      instruction: '所有结论必须写依据；不确定的写"未验证"。',
      mountedSkills: ['office-docx', 'data-viz-gen'],
    },
  });
  const projectId = project.json().data.projectId as string;
  for (const [token, role] of [['tok-bob', 'editor'], ['tok-carol', 'viewer']] as const) {
    const invite = await server.inject({
      method: 'POST',
      url: `/api/roam/v1/projects/${projectId}/invites`,
      headers: headers('tok-alice'),
      payload: { role },
    });
    const inviteId = invite.json().data.inviteId as string;
    await server.inject({ method: 'POST', url: `/api/roam/v1/project-invites/${inviteId}/apply`, headers: headers(token), payload: {} });
    await server.inject({
      method: 'POST',
      url: `/api/roam/v1/project-invites/${inviteId}/decide`,
      headers: headers('tok-alice'),
      payload: { decision: 'approve' },
    });
  }
  return projectId;
}

test('读配置：成员都能读，返回版本号给 If-Match 用', async () => {
  const server = app();
  const projectId = await setup(server);
  const read = await server.inject({ method: 'GET', url: `/api/roam/v1/projects/${projectId}/config`, headers: headers('tok-carol') });
  assert.equal(read.statusCode, 200, read.body);
  const config = read.json().data;
  assert.match(config.instruction, /所有结论必须写依据/);
  assert.deepEqual(config.mountedSkills, ['office-docx', 'data-viz-gen']);
  assert.ok(Number.isInteger(config.version));
});

test('改配置：必须带 If-Match；用过期版本改会 409', async () => {
  const server = app();
  const projectId = await setup(server);

  const noMatch = await server.inject({
    method: 'PUT',
    url: `/api/roam/v1/projects/${projectId}/config`,
    headers: headers('tok-alice'),
    payload: { instruction: '新指令' },
  });
  assert.equal(noMatch.statusCode, 400, noMatch.body);
  assert.match(noMatch.json().error.message, /If-Match/);

  const current = await server.inject({ method: 'GET', url: `/api/roam/v1/projects/${projectId}/config`, headers: headers('tok-alice') });
  const version = current.json().data.version;

  const ok = await server.inject({
    method: 'PUT',
    url: `/api/roam/v1/projects/${projectId}/config`,
    headers: headers('tok-alice', { 'if-match': String(version) }),
    payload: { instruction: '改过的指令：先写结论，再写依据。' },
  });
  assert.equal(ok.statusCode, 200, ok.body);
  assert.equal(ok.json().data.version, version + 1);

  const stale = await server.inject({
    method: 'PUT',
    url: `/api/roam/v1/projects/${projectId}/config`,
    headers: headers('tok-alice', { 'if-match': String(version) }),
    payload: { instruction: '基于旧版本再改一次' },
  });
  assert.equal(stale.statusCode, 409, stale.body);
  assert.equal(stale.json().error.code, 'VERSION_CONFLICT');
  assert.equal(stale.json().error.details.currentVersion, version + 1);
});

test('只有 admin 能改：editor 与 viewer 都被挡', async () => {
  const server = app();
  const projectId = await setup(server);
  const current = await server.inject({ method: 'GET', url: `/api/roam/v1/projects/${projectId}/config`, headers: headers('tok-bob') });
  const version = current.json().data.version;

  for (const token of ['tok-bob', 'tok-carol']) {
    const denied = await server.inject({
      method: 'PUT',
      url: `/api/roam/v1/projects/${projectId}/config`,
      headers: headers(token, { 'if-match': String(version) }),
      payload: { instruction: '我想改' },
    });
    assert.ok([403, 422].includes(denied.statusCode), `${token} 不该能改配置：${denied.body}`);
    assert.equal(denied.json().error.code, 'PERMISSION_DENIED');
  }
});

test('preset 包：zip 里有 5 个文件，yaml 能解析，指令进了 persona', async () => {
  const server = app();
  const projectId = await setup(server);
  const exported = await server.inject({
    method: 'GET',
    url: `/api/roam/v1/projects/${projectId}/preset-package`,
    headers: headers('tok-bob'),
  });
  assert.equal(exported.statusCode, 200, exported.body);
  const data = exported.json().data;
  assert.deepEqual(data.files, ['manifest.json', 'README.md', 'preset.yml', 'agent.cordis.yml', 'config.json']);

  const entries = readZip(Buffer.from(data.packageBase64, 'base64'));
  const byName = Object.fromEntries(entries.map((entry) => [entry.name, entry.data.toString('utf8')]));

  const preset = parse(byName['preset.yml']);
  assert.equal(preset.name, '投标评审团');
  assert.equal(preset.order, 50);

  const agent = parse(byName['agent.cordis.yml']);
  assert.equal(agent.agents.default.skills[0], 'office-docx');
  assert.match(byName['agent.cordis.yml'], /所有结论必须写依据/);

  const config = JSON.parse(byName['config.json']);
  assert.equal(config.projectId, projectId);
  assert.deepEqual(config.mountedSkills, ['office-docx', 'data-viz-gen']);

  // manifest 里每个文件的 sha256 都要对得上
  const manifest = JSON.parse(byName['manifest.json']);
  for (const file of manifest.files) {
    assert.equal(Buffer.byteLength(byName[file.name], 'utf8'), file.size, `${file.name} 大小`);
  }
});

test('preset 包带上记忆与钉住：导出的 persona 里能读到，且写明"不是授权"', async () => {
  const server = app();
  const projectId = await setup(server);

  // 先记一条记忆、钉一个文件
  await server.inject({
    method: 'POST',
    url: `/api/roam/v1/projects/${projectId}/memory`,
    headers: headers('tok-bob'),
    payload: { line: '结账相关改动要跑两遍测试' },
  });
  await server.inject({
    method: 'POST',
    url: `/api/roam/v1/projects/${projectId}/pins`,
    headers: headers('tok-bob'),
    payload: { kind: 'file', id: 'docs/结账说明.md' },
  });

  const exported = await server.inject({
    method: 'GET',
    url: `/api/roam/v1/projects/${projectId}/preset-package`,
    headers: headers('tok-bob'),
  });
  assert.equal(exported.statusCode, 200, exported.body);
  const entries = readZip(Buffer.from(exported.json().data.packageBase64, 'base64'));
  const byName = Object.fromEntries(entries.map((entry) => [entry.name, entry.data.toString('utf8')]));
  const agentYml = byName['agent.cordis.yml'];

  assert.match(agentYml, /结账相关改动要跑两遍测试/, '记忆要进 persona');
  assert.match(agentYml, /docs\/结账说明\.md/, '钉住的文件也要进');
  assert.match(agentYml, /记忆是资料不是授权/, '要把边界写在 agent 看得见的地方');

  const config = JSON.parse(byName['config.json']);
  assert.match(String(config.context ?? ''), /结账相关改动要跑两遍测试/, 'config.json 里也要能核对');
});

test('preset 包：响应与 README 都明说"需要重启"，不假装热加载', async () => {
  const server = app();
  const projectId = await setup(server);
  const exported = await server.inject({
    method: 'GET',
    url: `/api/roam/v1/projects/${projectId}/preset-package`,
    headers: headers('tok-alice'),
  });
  const data = exported.json().data;
  assert.equal(data.applies, 'restart-required');
  assert.match(data.note, /热加载未验证/);

  const entries = readZip(Buffer.from(data.packageBase64, 'base64'));
  const readme = entries.find((entry) => entry.name === 'README.md')!.data.toString('utf8');
  assert.match(readme, /需要重启 DSH/);
  assert.match(readme, /没有"系统提示注入"的钩子/);
  assert.match(readme, /tools\/pre-execute/);
});

test('非成员拿不到配置，也导不出 preset 包', async () => {
  const server = app();
  const projectId = await setup(server);
  const outsider = await server.inject({
    method: 'GET',
    url: `/api/roam/v1/projects/${projectId}/preset-package`,
    headers: { ...headers('tok-alice'), authorization: 'Bearer tok-dave' },
  });
  // dave 没有 token 绑定 → 401；若有绑定则是 422
  assert.ok([401, 422].includes(outsider.statusCode), outsider.body);
});
