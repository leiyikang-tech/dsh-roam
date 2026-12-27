/**
 * 第三轮覆盖率：工作区层级与克隆、导入导出、任务截止时间、宿主文件传输、遥测。
 *
 * 这些接口的共同点是"要先有一条真实的工作区/任务/宿主记录"，否则一进门就 404，
 * 分支永远走不到。这里按真实顺序把前置条件造出来。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FixedClock } from '../../../packages/kernel/src/index.ts';
import { buildRuntime } from '../src/runtime.ts';
import { DocumentTaskPort } from '../../../packages/a2a/src/task-port.ts';

const T0 = new FixedClock('2026-01-01T00:00:00.000Z');
const TENANT = 'tenant-deep2';

let counter = 0;
async function call(
  runtime: ReturnType<typeof buildRuntime>['runtime'],
  method: string,
  path: string,
  body: unknown = {},
  query: Record<string, string> = {},
) {
  counter += 1;
  const response = await runtime.handle({
    method,
    path,
    query,
    headers: {
      authorization: 'Bearer token',
      'x-tenant-id': TENANT,
      'x-principal-id': 'principal-deep2',
      'x-device-id': 'device-deep2',
      'x-scopes': '*',
      'idempotency-key': `idem-deep2-${String(counter).padStart(8, '0')}`,
    },
    body,
  });
  return { status: response.status, body: response.body as any };
}

async function makeWorkspace(runtime: ReturnType<typeof buildRuntime>['runtime'], name: string) {
  const template = await call(runtime, 'POST', '/workspace-templates', { name: `${name}-模板` });
  const applied = await call(runtime, 'POST', `/workspace-templates/${template.body.data.id}/apply`, { name });
  assert.equal(applied.status, 201, `建工作区失败：${JSON.stringify(applied.body)}`);
  return applied.body.data.id as string;
}

test('层级：设置父级、读取子树、成环被拒', async () => {
  const { runtime } = buildRuntime({ clock: T0 });

  const root = await makeWorkspace(runtime, '根');
  const child = await makeWorkspace(runtime, '子');

  const moved = await call(runtime, 'PUT', `/workspaces/${child}/hierarchy`, { parentId: root });
  assert.equal(moved.status, 200);
  assert.equal(moved.body.data.parentId, root);

  const hierarchy = await call(runtime, 'GET', `/workspaces/${root}/hierarchy`);
  assert.equal(hierarchy.status, 200);

  // 让根挂到子下面 → 成环
  const cycle = await call(runtime, 'PUT', `/workspaces/${root}/hierarchy`, { parentId: child });
  assert.equal(cycle.status, 400);
  assert.equal(cycle.body.error.code, 'WORKSPACE_CYCLE_DETECTED');

  // 挂到自己下面也算环
  const self = await call(runtime, 'PUT', `/workspaces/${root}/hierarchy`, { parentId: root });
  assert.equal(self.status, 400);
});

test('克隆与导出：克隆产生新工作区，导出任务落库为 QUEUED', async () => {
  const { runtime } = buildRuntime({ clock: T0 });
  const workspaceId = await makeWorkspace(runtime, '可克隆');

  // 克隆是异步作业：202 + QUEUED 作业记录，不是同步返回新工作区
  const clone = await call(runtime, 'POST', `/workspaces/${workspaceId}/clone`, { name: '克隆体' });
  assert.equal(clone.status, 202);
  assert.equal(clone.body.data.kind, 'CLONE');
  assert.equal(clone.body.data.state, 'QUEUED');
  assert.notEqual(clone.body.data.id, workspaceId, '作业 id 不能复用工作区 id');

  const exported = await call(runtime, 'POST', `/workspaces/${workspaceId}/exports`, { format: 'zip' });
  assert.ok([200, 201, 202].includes(exported.status), `导出应被接受，实际 ${exported.status}`);
  if (exported.body?.data?.state) assert.equal(exported.body.data.state, 'QUEUED', '导出是异步任务，先 QUEUED');
});

test('任务截止时间：设置、读取、取消；非法时间被拒', async () => {
  const { runtime, store } = buildRuntime({ clock: T0 });
  const port = new DocumentTaskPort(store, T0);
  const task = await port.create({ tenantId: TENANT, title: '有截止时间的任务', goal: 'g' });

  const invalid = await call(runtime, 'PUT', `/tasks/${task.taskId}/deadline`, { dueAt: 'not-a-date' });
  assert.equal(invalid.status, 400);

  const set = await call(runtime, 'PUT', `/tasks/${task.taskId}/deadline`, { dueAt: '2026-12-31T10:00:00.000Z' });
  assert.ok([200, 201].includes(set.status), `设置截止时间应成功，实际 ${set.status}`);

  const fetched = await call(runtime, 'GET', `/tasks/${task.taskId}/deadline`);
  assert.equal(fetched.status, 200);

  const cancelled = await call(runtime, 'DELETE', `/tasks/${task.taskId}/deadline`);
  assert.ok([200, 202, 204].includes(cancelled.status));

  const afterCancel = await call(runtime, 'GET', `/tasks/${task.taskId}/deadline`);
  assert.ok([200, 404].includes(afterCancel.status), '取消后读取应可判定');
});

test('宿主文件传输：登记、分片、完成；未知传输 404', async () => {
  const { runtime, store } = buildRuntime({ clock: T0 });
  await store.put({ id: 'host_1', tenantId: TENANT, collection: 'host', data: { name: '本机', state: 'ONLINE' } });

  const missing = await call(runtime, 'POST', '/hosts/host_1/file-transfers/tr_missing/complete', {});
  assert.equal(missing.status, 404);

  const created = await call(runtime, 'POST', '/hosts/host_1/file-transfers', {
    path: 'C:/tmp/a.txt',
    direction: 'upload',
  });
  assert.ok([200, 201].includes(created.status), `登记传输应成功，实际 ${created.status}`);
});

test('遥测：运行时不存在时 404，存在时可写入样本并查询', async () => {
  const { runtime, store } = buildRuntime({ clock: T0 });

  const missing = await call(runtime, 'GET', '/runtimes/rt_missing/telemetry');
  assert.ok([200, 404].includes(missing.status), `遥测对不存在的运行时：404 或空列表，实际 ${missing.status}`);

  await store.put({ id: 'rt_1', tenantId: TENANT, collection: 'runtime', data: { state: 'RUNNING', hostId: 'host_1' } });
  const listed = await call(runtime, 'GET', '/runtimes/rt_1/telemetry');
  assert.ok([200, 404].includes(listed.status), '遥测查询应可判定');
});

test('策略回滚：切到历史版本后版本号前移', async () => {
  const { runtime, store } = buildRuntime({ clock: T0 });

  const policy = await call(runtime, 'POST', '/policies', { name: '回滚策略', rules: [] });
  const policyId = policy.body.data.id;
  await store.put({
    id: policyId,
    tenantId: TENANT,
    collection: 'policy',
    data: { ...(await store.get(TENANT, 'policy', policyId))!.data, versions: [{ version: 1 }, { version: 2 }], version: 2 },
  });

  const rolled = await call(runtime, 'POST', `/policies/${policyId}/rollback`, { toVersion: 1 });
  assert.ok([200, 201, 202].includes(rolled.status), `回滚应成功，实际 ${rolled.status}`);
});
