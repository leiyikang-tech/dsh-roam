/**
 * 真库（PostgreSQL）单元用例：把只在内存库跑过的关键行为，在真库上再验一遍。
 *
 * 为什么单开一个文件而不是让全套都跑真库：
 *   内存库每次 buildServer() 都是一张白纸，真库是共享的、有持久化语义的。
 *   让 23 个测试文件都改成真库，等于同时改"被测对象"和"隔离方式"，容易测出假问题。
 *   这里只挑与存储语义强相关的：认领并发、审计链、讨论追加、归档裁剪。
 *
 * 跑法：
 *   ROAM_PG_TEST_URL=postgres://roam:roam@127.0.0.1:55432/roam \
 *     node --experimental-strip-types --test apps/roam-api/test/pg-store.test.ts
 *   没设这个环境变量就整体跳过（本地跑 npm test 不受影响）。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildServer } from '../src/server.ts';
import { createPgRuntimeOptions } from '../src/pg-wiring.ts';

const PG_URL = process.env.ROAM_PG_TEST_URL ?? '';
const skip = PG_URL ? false : '未设置 ROAM_PG_TEST_URL，跳过真库用例';

/** 每个用例一个独立租户，避免并行/重复运行时互相污染 */
const tenantOf = () => `tenant-pg-${Math.random().toString(36).slice(2, 10)}`;

const headers = (tenantId: string, principal = 'alice', device = 'DEV-A', channel?: string) => ({
  authorization: 'Bearer pg-test',
  'x-tenant-id': tenantId,
  'x-principal-id': principal,
  'x-device-id': device,
  ...(channel ? { 'x-channel': channel } : {}),
  'x-scopes': 'task.read,task.write',
  'idempotency-key': `pg-${Math.random().toString(36).slice(2)}`,
});

async function withPg(fn: (server: ReturnType<typeof buildServer>, tenantId: string) => Promise<void>) {
  const runtime = await createPgRuntimeOptions(PG_URL, { applicationName: 'dsh-roam-test' });
  try {
    const server = buildServer(runtime.options);
    await fn(server, tenantOf());
  } finally {
    await runtime.close();
  }
}

test('真库：建 → 认领 → 完成，审计链可校验', { skip }, async () => {
  await withPg(async (server, tenantId) => {
    const created = await server.inject({
      method: 'POST',
      url: '/api/roam/v1/tasks',
      headers: headers(tenantId),
      payload: { title: '真库链路' },
    });
    assert.equal(created.statusCode, 201, created.body);
    const taskId = created.json().data.taskId;

    const claimed = await server.inject({
      method: 'POST',
      url: `/api/roam/v1/tasks/${taskId}/claim`,
      headers: headers(tenantId),
      payload: { leaseSeconds: 60 },
    });
    assert.equal(claimed.statusCode, 200, claimed.body);

    const done = await server.inject({
      method: 'POST',
      url: `/api/roam/v1/tasks/${taskId}/transition`,
      headers: headers(tenantId),
      payload: { to: 'COMPLETED' },
    });
    assert.equal(done.statusCode, 200, done.body);
    assert.equal(done.json().data.state, 'COMPLETED');

    const audit = (
      await server.inject({ method: 'GET', url: `/api/roam/v1/audit?taskId=${taskId}`, headers: headers(tenantId) })
    ).json().data;
    const actions = audit.items.map((item: any) => item.action);
    assert.deepEqual(actions, ['created', 'claimed', 'transitioned']);
    assert.equal(audit.verified, true, `链校验失败，断点 ${audit.brokenAt}`);
  });
});

test('真库：无主任务被两个人同时认领，只有一个拿到', { skip }, async () => {
  await withPg(async (server, tenantId) => {
    // 走 A2A 建任务：这条路不设 owner，两个人都可以认领，才会真的撞在一起
    const rpc = await server.inject({
      method: 'POST',
      url: '/a2a',
      headers: headers(tenantId, 'peer:agent:X', 'DEV-X', 'a2a'),
      payload: {
        jsonrpc: '2.0',
        id: '1',
        method: 'SendMessage',
        params: { message: { role: 'user', messageId: `m-${Math.random().toString(36).slice(2)}`, parts: [{ kind: 'text', text: '无主任务' }] } },
      },
    });
    assert.equal(rpc.statusCode, 200, rpc.body);
    const taskId = rpc.json().result.id;

    const [first, second] = await Promise.all([
      server.inject({ method: 'POST', url: `/api/roam/v1/tasks/${taskId}/claim`, headers: headers(tenantId, 'alice', 'DEV-A'), payload: {} }),
      server.inject({ method: 'POST', url: `/api/roam/v1/tasks/${taskId}/claim`, headers: headers(tenantId, 'bob', 'DEV-B'), payload: {} }),
    ]);
    const codes = [first.statusCode, second.statusCode].sort();
    assert.deepEqual(codes, [200, 409], `应一个成功一个冲突，实际 ${JSON.stringify(codes)}：${first.body} / ${second.body}`);

    const view = (await server.inject({ method: 'GET', url: `/api/roam/v1/tasks/${taskId}`, headers: headers(tenantId) })).json().data;
    assert.equal(view.state, 'RUNNING');
    assert.ok(['alice', 'bob'].includes(view.assignee), `认领人应是其中一个人，实际 ${view.assignee}`);
  });
});

test('真库：跨用户认领需要批准（不是靠并发碰运气）', { skip }, async () => {
  await withPg(async (server, tenantId) => {
    const created = await server.inject({
      method: 'POST',
      url: '/api/roam/v1/tasks',
      headers: headers(tenantId, 'alice', 'DEV-A'),
      payload: { title: 'alice 的任务' },
    });
    const taskId = created.json().data.taskId;

    const bob = await server.inject({
      method: 'POST',
      url: `/api/roam/v1/tasks/${taskId}/claim`,
      headers: headers(tenantId, 'bob', 'DEV-B'),
      payload: {},
    });
    assert.equal(bob.statusCode, 422, `跨用户认领应被策略拒绝（422），实际 ${bob.statusCode}`);
    assert.equal(bob.json().error.code, 'POLICY_DENIED');
    assert.equal(bob.json().error.details?.required, 'approval=approved');

    // 同一个人的两台设备重复认领是幂等的，不该报错
    const first = await server.inject({ method: 'POST', url: `/api/roam/v1/tasks/${taskId}/claim`, headers: headers(tenantId, 'alice', 'DEV-A'), payload: {} });
    const again = await server.inject({ method: 'POST', url: `/api/roam/v1/tasks/${taskId}/claim`, headers: headers(tenantId, 'alice', 'DEV-B'), payload: {} });
    assert.equal(first.statusCode, 200, first.body);
    assert.equal(again.statusCode, 200, `同人重复认领应幂等，实际 ${again.statusCode}`);
  });
});

test('真库：讨论追加与回复落库，seq 从 1 开始且连续', { skip }, async () => {
  await withPg(async (server, tenantId) => {
    const created = await server.inject({
      method: 'POST',
      url: '/api/roam/v1/tasks',
      headers: headers(tenantId),
      payload: { title: '真库讨论' },
    });
    const taskId = created.json().data.taskId;

    const first = await server.inject({
      method: 'POST',
      url: `/api/roam/v1/tasks/${taskId}/discussion`,
      headers: headers(tenantId, 'alice', 'DEV-A', 'dsh'),
      payload: { kind: 'comment', body: '第一条' },
    });
    assert.equal(first.statusCode, 201, first.body);
    const reply = await server.inject({
      method: 'POST',
      url: `/api/roam/v1/tasks/${taskId}/discussion`,
      headers: headers(tenantId, 'bob', 'DEV-B', 'a2a'),
      payload: { kind: 'comment', body: '回复第一条', replyTo: first.json().data.entryId },
    });
    assert.equal(reply.statusCode, 201, reply.body);

    const thread = (
      await server.inject({ method: 'GET', url: `/api/roam/v1/tasks/${taskId}/discussion`, headers: headers(tenantId) })
    ).json().data;
    assert.deepEqual(thread.items.map((item: any) => item.seq), [1, 2]);
    assert.equal(thread.items[1].replyTo, first.json().data.entryId);
    assert.equal(thread.items[1].source, 'a2a');
  });
});

test('真库：超过保留期归档，归档文件可校验', { skip }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'roam-pg-archive-'));
  const before = {
    limit: process.env.ROAM_AUDIT_MAX_EVENTS,
    dir: process.env.ROAM_AUDIT_ARCHIVE_DIR,
    keep: process.env.ROAM_AUDIT_KEEP_SEGMENTS,
  };
  process.env.ROAM_AUDIT_MAX_EVENTS = '15';
  process.env.ROAM_AUDIT_ARCHIVE_DIR = dir;
  process.env.ROAM_AUDIT_KEEP_SEGMENTS = '5';
  try {
    await withPg(async (server, tenantId) => {
      for (let i = 0; i < 30; i += 1) {
        await server.inject({
          method: 'POST',
          url: '/api/roam/v1/tasks',
          headers: headers(tenantId),
          payload: { title: `真库归档 ${i}` },
        });
      }
      const data = (
        await server.inject({ method: 'GET', url: '/api/roam/v1/audit?limit=200&verifyArchive=1', headers: headers(tenantId) })
      ).json().data;
      assert.ok(data.total <= 15, `库内应 ≤15 条，实际 ${data.total}`);
      assert.equal(data.verified, true, `链校验失败，断点 ${data.brokenAt}`);
      assert.equal(data.archiveIntegrity.exists, true, '应有归档文件');
      assert.equal(data.archiveIntegrity.hashMatches, true, '归档哈希应一致');
      assert.equal(data.archiveIntegrity.chainVerified, true, '归档段链应自洽');
    });
  } finally {
    if (before.limit === undefined) delete process.env.ROAM_AUDIT_MAX_EVENTS;
    else process.env.ROAM_AUDIT_MAX_EVENTS = before.limit;
    if (before.dir === undefined) delete process.env.ROAM_AUDIT_ARCHIVE_DIR;
    else process.env.ROAM_AUDIT_ARCHIVE_DIR = before.dir;
    if (before.keep === undefined) delete process.env.ROAM_AUDIT_KEEP_SEGMENTS;
    else process.env.ROAM_AUDIT_KEEP_SEGMENTS = before.keep;
  }
});

test('真库：同一 Idempotency-Key 重复建任务只落一条', { skip }, async () => {
  await withPg(async (server, tenantId) => {
    const key = `pg-idem-${Math.random().toString(36).slice(2)}`;
    const send = () =>
      server.inject({
        method: 'POST',
        url: '/api/roam/v1/tasks',
        headers: { ...headers(tenantId), 'idempotency-key': key },
        payload: { title: '幂等建任务' },
      });
    const first = await send();
    const second = await send();
    assert.equal(first.statusCode, 201);
    assert.equal(second.statusCode, 201);
    assert.equal(second.json().data.taskId, first.json().data.taskId, '同一个幂等键应返回同一个任务');

    const list = (
      await server.inject({ method: 'GET', url: '/api/roam/v1/tasks', headers: headers(tenantId) })
    ).json().data;
    assert.equal(list.items.length, 1, `应只有一个任务，实际 ${list.items.length}`);
  });
});
