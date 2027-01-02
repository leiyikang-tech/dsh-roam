/**
 * 生成物与自定义视图：能列出、能钉成标签、widget 必须 sandbox、上限 12。
 *
 * 真正要守的边界：**widget 是别人的脚本**。它不该能读到控制面的 DOM 或 cookie，
 * 所以接口明确给 `sandboxed: true`，页面据此用 sandbox iframe 渲染。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildServer } from '../src/server.ts';
import { FixedClock } from '../../../packages/kernel/src/index.ts';

const TOKENS =
  'tok-alice=alice|tenant-art|task.read,task.write; ' +
  'tok-out=outsider|tenant-art|task.read,task.write';

const app = () => {
  process.env.ROAM_TOKENS = TOKENS;
  return buildServer({ clock: new FixedClock('2027-01-02T13:00:00.000Z') });
};

const headers = (token = 'tok-alice') => ({
  authorization: `Bearer ${token}`,
  'x-tenant-id': 'tenant-art',
  'x-scopes': 'task.read,task.write',
  'idempotency-key': `art-${Math.random().toString(36).slice(2, 12)}`,
});

async function makeProject(server: ReturnType<typeof buildServer>): Promise<string> {
  const created = await server.inject({ method: 'POST', url: '/api/roam/v1/projects', headers: headers(), payload: { name: '生成物项目' } });
  assert.equal(created.statusCode, 201, created.body);
  return created.json().data.projectId;
}

const addArtifact = (server: ReturnType<typeof buildServer>, projectId: string, payload: Record<string, unknown>) =>
  server.inject({ method: 'POST', url: `/api/roam/v1/projects/${projectId}/artifacts`, headers: headers(), payload });

test('生成物：能建、能列，文档给预览、widget 不给', async () => {
  const server = app();
  const projectId = await makeProject(server);

  const doc = await addArtifact(server, projectId, { kind: 'document', title: '发布说明', content: '# v1\n这次修了结账' });
  assert.equal(doc.statusCode, 201, doc.body);

  const widget = await addArtifact(server, projectId, { kind: 'widget', title: '进度面板', content: '<div id="x">9</div>' });
  assert.equal(widget.statusCode, 201, widget.body);

  const listed = await server.inject({ method: 'GET', url: `/api/roam/v1/projects/${projectId}/artifacts`, headers: headers() });
  assert.equal(listed.statusCode, 200, listed.body);
  const items = listed.json().data.items;
  assert.equal(items.length, 2);
  const document = items.find((item: { title: string }) => item.title === '发布说明');
  const panel = items.find((item: { title: string }) => item.title === '进度面板');
  assert.match(document.preview, /这次修了结账/, '文档要给正文预览');
  assert.equal(panel.preview, '', 'widget 不给预览（要打开才知道）');
});

test('生成物：非成员看不到，也建不了', async () => {
  const server = app();
  const projectId = await makeProject(server);
  const listed = await server.inject({ method: 'GET', url: `/api/roam/v1/projects/${projectId}/artifacts`, headers: headers('tok-out') });
  assert.equal(listed.statusCode, 422, listed.body);
  const created = await server.inject({ method: 'POST', url: `/api/roam/v1/projects/${projectId}/artifacts`, headers: headers('tok-out'), payload: { title: '偷建', kind: 'document', content: 'x' } });
  assert.equal(created.statusCode, 422, created.body);
});

test('生成物：kind 只允许三种，标题不能空', async () => {
  const server = app();
  const projectId = await makeProject(server);
  const badKind = await addArtifact(server, projectId, { kind: 'video', title: 'x', content: 'y' });
  assert.equal(badKind.statusCode, 400, badKind.body);
  const emptyTitle = await addArtifact(server, projectId, { kind: 'document', title: '  ', content: 'y' });
  assert.equal(emptyTitle.statusCode, 400, emptyTitle.body);
});

test('生成物：改动内容会换 contentHash（页面据此提示"已更新，点一下重载"）', async () => {
  const server = app();
  const projectId = await makeProject(server);
  const created = await addArtifact(server, projectId, { kind: 'widget', title: '看板', content: '<b>1</b>' });
  const artifactId = created.json().data.artifactId;
  const before = created.json().data.contentHash;

  const updated = await server.inject({
    method: 'PATCH',
    url: `/api/roam/v1/projects/${projectId}/artifacts/${artifactId}`,
    headers: headers(),
    payload: { content: '<b>2</b>' },
  });
  assert.equal(updated.statusCode, 200, updated.body);
  assert.notEqual(updated.json().data.contentHash, before);

  const opened = await server.inject({ method: 'GET', url: `/api/roam/v1/projects/${projectId}/artifacts/${artifactId}`, headers: headers() });
  assert.equal(opened.json().data.sandboxed, true, 'widget 必须标 sandbox');
  assert.match(opened.json().data.content, /<b>2<\/b>/);
});

test('视图：钉成标签、重复钉幂等、删视图不删生成物', async () => {
  const server = app();
  const projectId = await makeProject(server);
  const created = await addArtifact(server, projectId, { kind: 'board', title: '进度看板', content: 'b' });
  const artifactId = created.json().data.artifactId;

  const view = await server.inject({ method: 'POST', url: `/api/roam/v1/projects/${projectId}/artifact-views`, headers: headers(), payload: { artifactId } });
  assert.equal(view.statusCode, 201, view.body);
  const viewId = view.json().data.viewId;

  const dup = await server.inject({ method: 'POST', url: `/api/roam/v1/projects/${projectId}/artifact-views`, headers: headers(), payload: { artifactId } });
  assert.equal(dup.statusCode, 200, '重复钉不报错');

  const listed = await server.inject({ method: 'GET', url: `/api/roam/v1/projects/${projectId}/artifact-views`, headers: headers() });
  assert.equal(listed.json().data.count, 1);

  const removed = await server.inject({ method: 'DELETE', url: `/api/roam/v1/projects/${projectId}/artifact-views/${viewId}`, headers: headers() });
  assert.equal(removed.statusCode, 200, removed.body);

  const artifactsAfter = await server.inject({ method: 'GET', url: `/api/roam/v1/projects/${projectId}/artifacts`, headers: headers() });
  assert.equal(artifactsAfter.json().data.items.length, 1, '删视图不能删生成物');
  assert.equal(artifactsAfter.json().data.items[0].pinned, false);
});

test('视图：上限 12，第 13 个要被挡住并说清原因', async () => {
  const server = app();
  const projectId = await makeProject(server);

  for (let i = 0; i < 12; i += 1) {
    const created = await addArtifact(server, projectId, { kind: 'document', title: `文档 ${i}`, content: `内容 ${i}` });
    const pinned = await server.inject({ method: 'POST', url: `/api/roam/v1/projects/${projectId}/artifact-views`, headers: headers(), payload: { artifactId: created.json().data.artifactId } });
    assert.equal(pinned.statusCode, 201, `第 ${i + 1} 个视图应当成功：${pinned.body}`);
  }

  const extra = await addArtifact(server, projectId, { kind: 'document', title: '第 13 个', content: 'x' });
  const blocked = await server.inject({ method: 'POST', url: `/api/roam/v1/projects/${projectId}/artifact-views`, headers: headers(), payload: { artifactId: extra.json().data.artifactId } });
  assert.equal(blocked.statusCode, 400, blocked.body);
  assert.match(blocked.body, /最多 12 个/);
});

test('视图：钉别的项目的生成物要 404（不能靠 artifactId 越界）', async () => {
  const server = app();
  const mine = await makeProject(server);
  const other = await makeProject(server);
  const created = await addArtifact(server, other, { kind: 'document', title: '别人的', content: 'x' });

  const stolen = await server.inject({
    method: 'POST',
    url: `/api/roam/v1/projects/${mine}/artifact-views`,
    headers: headers(),
    payload: { artifactId: created.json().data.artifactId },
  });
  assert.equal(stolen.statusCode, 404, stolen.body);
});
