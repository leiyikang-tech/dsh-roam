/**
 * 项目资产库：配额、版本、权限。这三样只要有一条不成立，"资产库"就退化成文件列表。
 *
 * 所以用例按"会红的场景"写，不是把 happy path 抄一遍：
 *   · 配额是算当前版本，还是把所有历史版本加起来？（后者会让用户莫名其妙没空间）
 *   · 同内容再上传，会不会造一个一模一样的新版本？
 *   · viewer 能不能传？非成员能不能看？
 *   · 删了之后配额有没有真的放回来？
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { buildServer } from '../src/server.ts';
import { FixedClock } from '../../../packages/kernel/src/index.ts';
import { usageOf } from '../../../packages/domain/src/assets.ts';

const TOKENS =
  'tok-alice=alice|tenant-ast|task.read,task.write; ' +
  'tok-bob=bob|tenant-ast|task.read,task.write; ' +
  'tok-carol=carol|tenant-ast|task.read,task.write; ' +
  'tok-dave=dave|tenant-ast|task.read,task.write';

const app = () => {
  process.env.ROAM_TOKENS = TOKENS;
  return buildServer({ clock: new FixedClock('2026-12-31T08:30:00.000Z') });
};

const headers = (token: string) => ({
  authorization: `Bearer ${token}`,
  'x-tenant-id': 'tenant-ast',
  'x-scopes': 'task.read,task.write',
  'idempotency-key': `ast-${Math.random().toString(36).slice(2, 12)}`,
});

const sha = (content: Buffer) => createHash('sha256').update(content).digest('hex');

async function setup(server: ReturnType<typeof buildServer>, quotaBytes?: number) {
  const created = await server.inject({
    method: 'POST',
    url: '/api/roam/v1/projects',
    headers: headers('tok-alice'),
    payload: { name: '素材库测试', ...(quotaBytes ? { assetQuotaBytes: quotaBytes } : {}) },
  });
  assert.equal(created.statusCode, 201, created.body);
  const projectId = created.json().data.projectId as string;

  // bob 作为 editor、carol 作为 viewer 入组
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

test('入库：算 sha256、返回用量；清单不带内容', async () => {
  const server = app();
  const projectId = await setup(server);
  const content = Buffer.from('# 投标要点\n第一条\n', 'utf8');

  const created = await server.inject({
    method: 'POST',
    url: `/api/roam/v1/projects/${projectId}/assets`,
    headers: headers('tok-alice'),
    payload: { name: '投标要点.md', kind: 'markdown', contentType: 'text/markdown', contentBase64: content.toString('base64') },
  });
  assert.equal(created.statusCode, 201, created.body);
  const data = created.json().data;
  assert.equal(data.size, content.length);
  assert.equal(data.sha256, sha(content), '不给 sha256 时服务端自己算，且要一致');
  assert.equal(data.currentVersion, 1);

  const list = await server.inject({ method: 'GET', url: `/api/roam/v1/projects/${projectId}/assets`, headers: headers('tok-alice') });
  const items = list.json().data.items;
  assert.equal(items.length, 1);
  assert.equal(items[0].size, content.length);
  assert.equal(items[0].versionCount, 1);
  assert.equal(items[0].contentBase64, undefined, '清单不该带内容');
});

test('sha256 对不上就拒（不许把截断的文件存成资产）', async () => {
  const server = app();
  const projectId = await setup(server);
  const content = Buffer.from('real content', 'utf8');
  const response = await server.inject({
    method: 'POST',
    url: `/api/roam/v1/projects/${projectId}/assets`,
    headers: headers('tok-alice'),
    payload: { name: 'x.md', sha256: 'a'.repeat(64), contentBase64: content.toString('base64') },
  });
  assert.equal(response.statusCode, 400, response.body);
  assert.match(response.json().error.message, /sha256/);
});

test('版本：v2 追加但不覆盖 v1，配额按当前版本算（不是所有版本相加）', async () => {
  const server = app();
  const projectId = await setup(server);
  const v1 = Buffer.alloc(1000, 0x41);
  const v2 = Buffer.alloc(1500, 0x42);

  const created = await server.inject({
    method: 'POST',
    url: `/api/roam/v1/projects/${projectId}/assets`,
    headers: headers('tok-alice'),
    payload: { name: '大文件.bin', contentBase64: v1.toString('base64') },
  });
  const assetId = created.json().data.assetId as string;

  const bumped = await server.inject({
    method: 'POST',
    url: `/api/roam/v1/projects/${projectId}/assets/${assetId}/versions`,
    headers: headers('tok-alice'),
    payload: { contentBase64: v2.toString('base64'), note: '第二版' },
  });
  assert.equal(bumped.statusCode, 200, bumped.body);
  assert.equal(bumped.json().data.currentVersion, 2);

  const detail = await server.inject({ method: 'GET', url: `/api/roam/v1/projects/${projectId}/assets/${assetId}`, headers: headers('tok-alice') });
  const versions = detail.json().data.versions;
  assert.equal(versions.length, 2, '旧版本必须留着');
  assert.equal(versions[0].size, 1000);
  assert.equal(versions[1].size, 1500);
  assert.equal(versions[1].note, '第二版');

  const usage = await server.inject({ method: 'GET', url: `/api/roam/v1/projects/${projectId}/usage`, headers: headers('tok-alice') });
  assert.equal(usage.json().data.usedBytes, 1500, '算当前版本 1500，不是 1000+1500');
  assert.equal(usage.json().data.assetCount, 1);
});

test('同内容再传：幂等返回，不造一模一样的新版本', async () => {
  const server = app();
  const projectId = await setup(server);
  const content = Buffer.from('same', 'utf8');
  const created = await server.inject({
    method: 'POST',
    url: `/api/roam/v1/projects/${projectId}/assets`,
    headers: headers('tok-alice'),
    payload: { name: 'a.txt', contentBase64: content.toString('base64') },
  });
  const assetId = created.json().data.assetId as string;

  const again = await server.inject({
    method: 'POST',
    url: `/api/roam/v1/projects/${projectId}/assets/${assetId}/versions`,
    headers: headers('tok-alice'),
    payload: { contentBase64: content.toString('base64') },
  });
  assert.equal(again.statusCode, 200, again.body);
  assert.equal(again.json().data.duplicate, true);
  assert.equal(again.json().data.currentVersion, 1);

  const detail = await server.inject({ method: 'GET', url: `/api/roam/v1/projects/${projectId}/assets/${assetId}`, headers: headers('tok-alice') });
  assert.equal(detail.json().data.versions.length, 1);
});

test('配额：超了明确拒，并说清已用/本次/上限', async () => {
  const server = app();
  const projectId = await setup(server, 2000);
  const ok = await server.inject({
    method: 'POST',
    url: `/api/roam/v1/projects/${projectId}/assets`,
    headers: headers('tok-alice'),
    payload: { name: 'a.bin', contentBase64: Buffer.alloc(1500, 1).toString('base64') },
  });
  assert.equal(ok.statusCode, 201, ok.body);

  const tooBig = await server.inject({
    method: 'POST',
    url: `/api/roam/v1/projects/${projectId}/assets`,
    headers: headers('tok-alice'),
    payload: { name: 'b.bin', contentBase64: Buffer.alloc(600, 2).toString('base64') },
  });
  assert.equal(tooBig.statusCode, 409, tooBig.body);
  const details = tooBig.json().error.details;
  assert.equal(details.usedBytes, 1500);
  assert.equal(details.incomingBytes, 600);
  assert.equal(details.quotaBytes, 2000);
});

test('权限：viewer 只能看不能传，非成员连看都不行', async () => {
  const server = app();
  const projectId = await setup(server);
  const content = Buffer.from('x', 'utf8');

  const byEditor = await server.inject({
    method: 'POST',
    url: `/api/roam/v1/projects/${projectId}/assets`,
    headers: headers('tok-bob'),
    payload: { name: 'by-bob.txt', contentBase64: content.toString('base64') },
  });
  assert.equal(byEditor.statusCode, 201, 'editor 能传');

  const byViewer = await server.inject({
    method: 'POST',
    url: `/api/roam/v1/projects/${projectId}/assets`,
    headers: headers('tok-carol'),
    payload: { name: 'by-carol.txt', contentBase64: content.toString('base64') },
  });
  assert.ok([403, 422].includes(byViewer.statusCode), `viewer 不该能传：${byViewer.statusCode}`);

  const byViewerList = await server.inject({ method: 'GET', url: `/api/roam/v1/projects/${projectId}/assets`, headers: headers('tok-carol') });
  assert.equal(byViewerList.statusCode, 200, 'viewer 能看清单');

  // 真正的非成员（dave 没被邀请）
  const outsider = await server.inject({ method: 'GET', url: `/api/roam/v1/projects/${projectId}/assets`, headers: headers('tok-dave') });
  assert.ok([403, 422].includes(outsider.statusCode), `非成员不该看到资产：${outsider.statusCode}`);
  assert.ok(['POLICY_DENIED', 'PERMISSION_DENIED'].includes(outsider.json().error.code));
});

test('删除：软删、立刻从清单消失、配额放回来，且能追溯', async () => {
  const server = app();
  const projectId = await setup(server);
  const created = await server.inject({
    method: 'POST',
    url: `/api/roam/v1/projects/${projectId}/assets`,
    headers: headers('tok-alice'),
    payload: { name: 'temp.txt', contentBase64: Buffer.alloc(800, 3).toString('base64') },
  });
  const assetId = created.json().data.assetId as string;

  const removed = await server.inject({
    method: 'POST',
    url: `/api/roam/v1/projects/${projectId}/assets/${assetId}/delete`,
    headers: headers('tok-alice'),
    payload: {},
  });
  assert.equal(removed.statusCode, 200, removed.body);
  assert.equal(removed.json().data.usedBytes, 0, '删掉后配额要立刻放回来');

  const list = await server.inject({ method: 'GET', url: `/api/roam/v1/projects/${projectId}/assets`, headers: headers('tok-alice') });
  assert.equal(list.json().data.items.length, 0);

  const detail = await server.inject({ method: 'GET', url: `/api/roam/v1/projects/${projectId}/assets/${assetId}`, headers: headers('tok-alice') });
  assert.equal(detail.statusCode, 409, '删掉的资产再直接读应报已删除');

  const activity = await server.inject({ method: 'GET', url: `/api/roam/v1/projects/${projectId}/activity`, headers: headers('tok-alice') });
  const actions = activity.json().data.items.map((item: { action: string }) => item.action);
  assert.ok(actions.includes('asset.created'), actions.join(','));
  assert.ok(actions.includes('asset.deleted'), actions.join(','));
});

test('引用已有工件入库：不重复传内容，sha256/size 与工件一致', async () => {
  const server = app();
  const projectId = await setup(server);
  const content = Buffer.from('来自任务产物\n', 'utf8');

  const task = await server.inject({
    method: 'POST',
    url: '/api/roam/v1/tasks',
    headers: headers('tok-alice'),
    payload: { title: '产出一个工件' },
  });
  const taskId = task.json().data.taskId as string;
  const artifact = await server.inject({
    method: 'POST',
    url: `/api/roam/v1/tasks/${taskId}/artifacts`,
    headers: headers('tok-alice'),
    payload: { name: 'r.md', sha256: sha(content), contentBase64: content.toString('base64') },
  });
  const artifactId = artifact.json().data.artifactId as string;

  const created = await server.inject({
    method: 'POST',
    url: `/api/roam/v1/projects/${projectId}/assets`,
    headers: headers('tok-alice'),
    payload: { name: '来自产物的报告.md', artifactId },
  });
  assert.equal(created.statusCode, 201, created.body);
  assert.equal(created.json().data.sha256, sha(content));
  assert.equal(created.json().data.size, content.length);
});

test('usageOf 是纯函数：只算当前版本、跳过已删', () => {
  const usage = usageOf([
    { kind: 'doc', currentVersion: 2, versions: [{ version: 1, size: 100 }, { version: 2, size: 250 }] },
    { kind: 'image', currentVersion: 1, versions: [{ version: 1, size: 50 }] },
    { kind: 'doc', currentVersion: 1, versions: [{ version: 1, size: 999 }], deletedAt: '2026-12-31T00:00:00Z' },
  ]);
  assert.equal(usage.usedBytes, 300);
  assert.equal(usage.assetCount, 2);
  assert.deepEqual(usage.byKind, { doc: 250, image: 50 });
});
