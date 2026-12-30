/**
 * 审计链：多机协作的"过程记录"要能证明"没被事后改过"。
 *
 * 钉住四件事：
 *   1) 每一次任务动作都留痕：谁、哪台设备、哪个渠道、对哪个任务、做了什么
 *   2) seq 连续、链式哈希可校验（verified=true）
 *   3) 任何一条被篡改，verify 指出断在第几条
 *   4) 按任务过滤能只看到这条任务的历史
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildServer } from '../src/server.ts';
import { FixedClock } from '../../../packages/kernel/src/index.ts';
import { MemoryDocumentStore } from '../../../packages/store/src/index.ts';

const T0 = new FixedClock('2026-12-30T04:00:00.000Z');
const TENANT = 'tenant-audit';

const headers = (principal = 'alice', device = 'DEV-A', channel?: string) => ({
  authorization: 'Bearer audit-test',
  'x-tenant-id': TENANT,
  'x-principal-id': principal,
  'x-device-id': device,
  ...(channel ? { 'x-channel': channel } : {}),
  'x-scopes': 'task.read,task.write',
  'idempotency-key': `aud-${Math.random().toString(36).slice(2)}`,
});

const app = (store?: MemoryDocumentStore) => buildServer({ clock: T0, ...(store ? { store } : {}) });

const audit = (server: ReturnType<typeof app>, query = '') =>
  server.inject({ method: 'GET', url: `/api/roam/v1/audit${query}`, headers: headers() });

test('任务全生命周期都留痕，且能按任务过滤', async () => {
  const server = app();
  const task = (
    await server.inject({ method: 'POST', url: '/api/roam/v1/tasks', headers: headers('alice', 'DEV-A', 'dsh'), payload: { title: '审计用任务' } })
  ).json().data;

  await server.inject({ method: 'POST', url: `/api/roam/v1/tasks/${task.taskId}/claim`, headers: headers('alice', 'DEV-B', 'dsh'), payload: { leaseSeconds: 60 } });
  await server.inject({
    method: 'POST',
    url: `/api/roam/v1/tasks/${task.taskId}/discussion`,
    headers: headers('bob', 'DEV-PEER', 'a2a'),
    payload: { body: '对端补充一条' },
  });
  await server.inject({ method: 'POST', url: `/api/roam/v1/tasks/${task.taskId}/transition`, headers: headers('alice', 'DEV-B'), payload: { to: 'COMPLETED' } });

  const res = await audit(server, `?taskId=${task.taskId}`);
  assert.equal(res.statusCode, 200, res.body);
  const data = res.json().data;
  assert.equal(data.verified, true, '链必须可校验');
  assert.equal(data.brokenAt, null);

  const actions = data.items.map((item: any) => `${item.type}:${item.action}`);
  assert.deepEqual(actions, ['task:created', 'task:claimed', 'discussion:comment', 'task:transitioned']);

  const claimed = data.items.find((item: any) => item.action === 'claimed');
  assert.equal(claimed.actor, 'alice');
  assert.equal(claimed.deviceId, 'DEV-B', '换设备要能看出来');
  assert.equal(claimed.source, 'dsh');

  const discussed = data.items.find((item: any) => item.type === 'discussion');
  assert.equal(discussed.actor, 'bob');
  assert.equal(discussed.source, 'a2a', '渠道要记对');
});

test('seq 连续递增，链头是 genesis', async () => {
  const server = app();
  for (let i = 0; i < 3; i += 1) {
    await server.inject({ method: 'POST', url: '/api/roam/v1/tasks', headers: headers(), payload: { title: `任务 ${i}` } });
  }
  const data = (await audit(server)).json().data;
  assert.deepEqual(data.items.map((item: any) => item.seq), [1, 2, 3]);
  assert.equal(data.items[0].prevHash, 'genesis');
  assert.equal(data.verified, true);
});

test('篡改任意一条：verify 指出断在第几条，不假装没事', async () => {
  const store = new MemoryDocumentStore();
  const server = app(store);
  await server.inject({ method: 'POST', url: '/api/roam/v1/tasks', headers: headers(), payload: { title: '将被篡改' } });
  await server.inject({ method: 'POST', url: '/api/roam/v1/tasks', headers: headers(), payload: { title: '第二条' } });

  const before = (await audit(server)).json().data;
  assert.equal(before.verified, true);

  // 绕过接口，直接改库：把第 1 条的动作改掉
  const docs = await store.list(TENANT, 'audit_event', { limit: 100 });
  const first = docs.items.sort((a, b) => Number(a.data.seq) - Number(b.data.seq))[0];
  await store.put({
    id: first.id,
    tenantId: TENANT,
    collection: 'audit_event',
    expectedVersion: first.version,
    data: { ...first.data, action: 'tampered' },
  });

  const after = (await audit(server)).json().data;
  assert.equal(after.verified, false, '改过就必须报不通过');
  assert.equal(after.brokenAt, 1, `应指出断在第 1 条，实际 ${after.brokenAt}`);
});

test('审批动作也进审计（申请 / 批准）', async () => {
  const server = app();
  const task = (
    await server.inject({ method: 'POST', url: '/api/roam/v1/tasks', headers: headers('alice'), payload: { title: '交接' } })
  ).json().data;
  await server.inject({ method: 'POST', url: `/api/roam/v1/tasks/${task.taskId}/approval`, headers: headers('bob', 'DEV-B'), payload: { decision: 'request' } });
  await server.inject({ method: 'POST', url: `/api/roam/v1/tasks/${task.taskId}/approval`, headers: headers('alice'), payload: { decision: 'approve' } });

  const data = (await audit(server, `?taskId=${task.taskId}`)).json().data;
  const approvals = data.items.filter((item: any) => item.type === 'approval').map((item: any) => item.action);
  assert.deepEqual(approvals, ['requested', 'approved']);
  assert.equal(data.verified, true);
});

test('审计条数超过一页时，链校验仍然通过（回归：只读一页会误报被篡改）', async () => {
  const server = app();
  // 250 条事件 > 单次 list 上限，逼出"只读一页就把 #1 当 genesis 校验"的误报
  for (let i = 0; i < 250; i += 1) {
    await server.inject({ method: 'POST', url: '/api/roam/v1/tasks', headers: headers(), payload: { title: `批量 ${i}` } });
  }
  const data = (await audit(server, '?limit=1000')).json().data;
  assert.ok(data.total >= 250, `应有至少 250 条事件，实际 ${data.total}`);
  assert.equal(data.verified, true, `链被误报为不通过，断点 ${data.brokenAt}`);
  assert.equal(data.brokenAt, null);
});

test('并发写入时 seq 不重复、链不断（单进程串行化）', async () => {
  const server = app();
  const task = (await server.inject({ method: 'POST', url: '/api/roam/v1/tasks', headers: headers(), payload: { title: '并发' } })).json().data;
  await Promise.all(
    Array.from({ length: 12 }, (_, index) =>
      server.inject({ method: 'POST', url: `/api/roam/v1/tasks/${task.taskId}/discussion`, headers: headers(), payload: { body: `并发第 ${index} 条` } }),
    ),
  );
  const data = (await audit(server, '?limit=1000')).json().data;
  const seqs = data.items.map((item: any) => item.seq);
  assert.equal(new Set(seqs).size, seqs.length, '出现重复 seq');
  assert.equal(data.verified, true, `并发写入后链断了，断点 ${data.brokenAt}`);
});

test('审计链头文档：每次追加都推进 seq 与 hash，可据此跨进程分配', async () => {
  const store = new MemoryDocumentStore();
  const server = app(store);
  await server.inject({ method: 'POST', url: '/api/roam/v1/tasks', headers: headers(), payload: { title: '链头' } });
  await server.inject({ method: 'POST', url: '/api/roam/v1/tasks', headers: headers(), payload: { title: '链头二' } });

  const head = await store.get(TENANT, 'audit_head', 'head');
  assert.ok(head, '没有链头文档，跨进程就没法原子分配 seq');
  const events = await store.list(TENANT, 'audit_event', { limit: 100 });
  const last = events.items.sort((a, b) => Number(a.data.seq) - Number(b.data.seq)).at(-1);
  assert.equal(Number(head!.data.seq), Number(last!.data.seq), '链头 seq 应等于最后一条的 seq');
  assert.equal(String(head!.data.hash), String(last!.data.hash), '链头 hash 应等于最后一条的 hash');
});

test('链头 CAS：两个写入者抢同一个 seq 时只有一个成功', async () => {
  const store = new MemoryDocumentStore();
  const head = await store.put({ id: 'head', tenantId: TENANT, collection: 'audit_head', data: { seq: 7, hash: 'h7' } });
  await assert.rejects(
    () =>
      store.put({
        id: 'head',
        tenantId: TENANT,
        collection: 'audit_head',
        data: { seq: 8, hash: 'h8' },
        expectedVersion: head.version - 1,
      }),
    (error: any) => error.code === 'VERSION_CONFLICT',
  );
  // 版本对得上才写得进去
  const next = await store.put({
    id: 'head',
    tenantId: TENANT,
    collection: 'audit_head',
    data: { seq: 8, hash: 'h8' },
    expectedVersion: head.version,
  });
  assert.equal(Number(next.data.seq), 8);
});

test('对账自愈：head 超前（抢了 seq 没写成）时补 recovered，链恢复可校验', async () => {
  const store = new MemoryDocumentStore();
  const server = app(store);
  await server.inject({ method: 'POST', url: '/api/roam/v1/tasks', headers: headers(), payload: { title: '将出现空洞' } });

  const head = await store.get(TENANT, 'audit_head', 'head');
  assert.ok(head, '缺少链头');
  // 模拟"抢到 #N 之后进程崩了"：把 head 推到 +2，事件却没写
  await store.put({
    id: 'head',
    tenantId: TENANT,
    collection: 'audit_head',
    data: { seq: Number(head!.data.seq) + 2, hash: 'deadbeef' + 'x'.repeat(56), updatedAt: head!.data.updatedAt },
    expectedVersion: head!.version,
  });

  const before = (await audit(server, '?limit=1000')).json().data;
  assert.equal(before.verified, true, `对账后链应可校验，断点 ${before.brokenAt}`);
  assert.equal(before.reconciliation?.action, 'gap-repaired', JSON.stringify(before.reconciliation));
  assert.equal(before.reconciliation?.repaired, 2, '应补 2 条 recovered');

  const recovered = before.items.filter((item: any) => item.action === 'recovered');
  assert.equal(recovered.length, 2);
  assert.equal(recovered[0].actor, 'system:reconcile');
  assert.equal(recovered[0].source, 'system');

  // 再读一次：已对齐，不该重复补
  const again = (await audit(server, '?limit=1000')).json().data;
  assert.equal(again.verified, true);
  assert.equal(again.items.filter((item: any) => item.action === 'recovered').length, 2, '不能重复补');
});

test('对账：head 落后于事件时自动前移（旧版本升级场景）', async () => {
  const store = new MemoryDocumentStore();
  const server = app(store);
  await server.inject({ method: 'POST', url: '/api/roam/v1/tasks', headers: headers(), payload: { title: '播种' } });
  const head = await store.get(TENANT, 'audit_head', 'head');
  await store.put({
    id: 'head',
    tenantId: TENANT,
    collection: 'audit_head',
    data: { seq: 0, hash: 'genesis' },
    expectedVersion: head!.version,
  });
  const data = (await audit(server, '?limit=1000')).json().data;
  assert.equal(data.verified, true);
  const after = await store.get(TENANT, 'audit_head', 'head');
  const events = await store.list(TENANT, 'audit_event', { limit: 100 });
  const last = events.items.sort((a, b) => Number(a.data.seq) - Number(b.data.seq)).at(-1);
  assert.equal(Number(after!.data.seq), Number(last!.data.seq), 'head 应被推进到最新');
});

test('A2A 调用也留痕（走 task-port 的路径不能被审计漏掉）', async () => {
  const server = app();
  const rpc = await server.inject({
    method: 'POST',
    url: '/a2a',
    headers: {
      authorization: 'Bearer audit-test',
      'x-tenant-id': TENANT,
      'x-principal-id': 'peer:bob',
      'x-device-id': 'DEV-PEER',
      'x-scopes': 'task.read,task.write',
      'idempotency-key': 'a2a-audit-key-1',
    },
    payload: {
      jsonrpc: '2.0',
      id: '1',
      method: 'SendMessage',
      params: { message: { role: 'user', messageId: 'm-1', parts: [{ kind: 'text', text: 'A2A 建任务' }] } },
    },
  });
  assert.equal(rpc.statusCode, 200, rpc.body);
  const taskId = rpc.json().result.id;

  const data = (await audit(server, `?taskId=${taskId}`)).json().data;
  const a2aEntry = data.items.find((item: any) => item.action === 'a2a-created');
  assert.ok(a2aEntry, `审计里没有 A2A 建任务：${JSON.stringify(data.items.map((i: any) => i.action))}`);
  assert.equal(a2aEntry.source, 'a2a', '渠道应记为 a2a');
  assert.equal(a2aEntry.actor, 'peer:bob');
  assert.equal(a2aEntry.deviceId, 'DEV-PEER');
  assert.equal(a2aEntry.detail?.state, 'QUEUED');
  assert.equal(data.verified, true);
});

test('保留期：超过上限时归档最老的，并从检查点往后校验', async () => {
  const { mkdtempSync, readFileSync: readFs } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = mkdtempSync(join(tmpdir(), 'roam-audit-archive-'));
  const previousLimit = process.env.ROAM_AUDIT_MAX_EVENTS;
  const previousDir = process.env.ROAM_AUDIT_ARCHIVE_DIR;
  process.env.ROAM_AUDIT_MAX_EVENTS = '60';
  process.env.ROAM_AUDIT_ARCHIVE_DIR = dir;

  try {
    const server = app();
    // 每条任务会写 1 条审计；造 80 条，超过上限 60
    for (let i = 0; i < 80; i += 1) {
      await server.inject({ method: 'POST', url: '/api/roam/v1/tasks', headers: headers(), payload: { title: `归档 ${i}` } });
    }

    const first = (await audit(server, '?limit=1000')).json().data;
    assert.ok(first.total <= 60, `库里应只剩不超过 60 条，实际 ${first.total}`);
    assert.equal(first.verified, true, `归档后链应可校验，断点 ${first.brokenAt}`);
    assert.ok(first.verifiedFrom > 1, `应报告从第几条起可校验，实际 ${first.verifiedFrom}`);
    assert.ok(first.archived, '缺少归档信息');
    assert.equal(first.archived.upToSeq, first.verifiedFrom - 1);

    // 归档文件真的写了，且指纹对得上
    const lines = readFs(first.archived.file, 'utf8').trim().split('\n');
    assert.equal(lines.length, first.archived.upToSeq, '归档条数应等于被裁掉的条数');
    assert.equal(first.archived.sha256.length, 64, '应记录文件 sha256');

    // 再读一次不应重复归档
    const second = (await audit(server, '?limit=1000')).json().data;
    assert.equal(second.verified, true);
    assert.equal(second.total, first.total, '不该重复裁剪');
  } finally {
    if (previousLimit === undefined) delete process.env.ROAM_AUDIT_MAX_EVENTS;
    else process.env.ROAM_AUDIT_MAX_EVENTS = previousLimit;
    if (previousDir === undefined) delete process.env.ROAM_AUDIT_ARCHIVE_DIR;
    else process.env.ROAM_AUDIT_ARCHIVE_DIR = previousDir;
  }
});

test('归档后篡改保留下来的条目，校验依然报得出来', async () => {
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = mkdtempSync(join(tmpdir(), 'roam-audit-archive2-'));
  const previousLimit = process.env.ROAM_AUDIT_MAX_EVENTS;
  const previousDir = process.env.ROAM_AUDIT_ARCHIVE_DIR;
  process.env.ROAM_AUDIT_MAX_EVENTS = '30';
  process.env.ROAM_AUDIT_ARCHIVE_DIR = dir;

  try {
    const store = new MemoryDocumentStore();
    const server = app(store);
    for (let i = 0; i < 40; i += 1) {
      await server.inject({ method: 'POST', url: '/api/roam/v1/tasks', headers: headers(), payload: { title: `篡改 ${i}` } });
    }
    const before = (await audit(server, '?limit=1000')).json().data;
    assert.equal(before.verified, true);

    const docs = await store.list(TENANT, 'audit_event', { limit: 100 });
    const target = docs.items.sort((a, b) => Number(a.data.seq) - Number(b.data.seq))[2];
    await store.put({
      id: target.id,
      tenantId: TENANT,
      collection: 'audit_event',
      expectedVersion: target.version,
      data: { ...target.data, action: 'tampered' },
    });

    const after = (await audit(server, '?limit=1000')).json().data;
    assert.equal(after.verified, false, '归档不应让篡改逃过校验');
    assert.equal(after.brokenAt, Number(target.data.seq));
  } finally {
    if (previousLimit === undefined) delete process.env.ROAM_AUDIT_MAX_EVENTS;
    else process.env.ROAM_AUDIT_MAX_EVENTS = previousLimit;
    if (previousDir === undefined) delete process.env.ROAM_AUDIT_ARCHIVE_DIR;
    else process.env.ROAM_AUDIT_ARCHIVE_DIR = previousDir;
  }
});

test('归档校验：正常文件 hashMatches 且链内自洽', async () => {
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = mkdtempSync(join(tmpdir(), 'roam-audit-verify-'));
  const before = { limit: process.env.ROAM_AUDIT_MAX_EVENTS, dir: process.env.ROAM_AUDIT_ARCHIVE_DIR };
  process.env.ROAM_AUDIT_MAX_EVENTS = '20';
  process.env.ROAM_AUDIT_ARCHIVE_DIR = dir;
  try {
    const server = app();
    for (let i = 0; i < 30; i += 1) {
      await server.inject({ method: 'POST', url: '/api/roam/v1/tasks', headers: headers(), payload: { title: `校验 ${i}` } });
    }
    const data = (await audit(server, '?limit=1000&verifyArchive=1')).json().data;
    assert.ok(data.archiveIntegrity, '缺少 archiveIntegrity');
    assert.equal(data.archiveIntegrity.exists, true);
    assert.equal(data.archiveIntegrity.entries, data.archived.upToSeq);
    assert.equal(data.archiveIntegrity.hashMatches, true, '刚归档的文件哈希应该一致');
    assert.equal(data.archiveIntegrity.chainVerified, true, '归档段自身链应自洽');
    assert.equal(data.archiveIntegrity.expectedSha256, data.archiveIntegrity.actualSha256);
  } finally {
    if (before.limit === undefined) delete process.env.ROAM_AUDIT_MAX_EVENTS;
    else process.env.ROAM_AUDIT_MAX_EVENTS = before.limit;
    if (before.dir === undefined) delete process.env.ROAM_AUDIT_ARCHIVE_DIR;
    else process.env.ROAM_AUDIT_ARCHIVE_DIR = before.dir;
  }
});

test('归档校验：文件被改一个字就报不一致，改内容也报链断', async () => {
  const { mkdtempSync, readFileSync: readFs, writeFileSync: writeFs } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = mkdtempSync(join(tmpdir(), 'roam-audit-verify2-'));
  const before = { limit: process.env.ROAM_AUDIT_MAX_EVENTS, dir: process.env.ROAM_AUDIT_ARCHIVE_DIR };
  process.env.ROAM_AUDIT_MAX_EVENTS = '20';
  process.env.ROAM_AUDIT_ARCHIVE_DIR = dir;
  try {
    const server = app();
    for (let i = 0; i < 30; i += 1) {
      await server.inject({ method: 'POST', url: '/api/roam/v1/tasks', headers: headers(), payload: { title: `改档 ${i}` } });
    }
    const first = (await audit(server, '?limit=1000&verifyArchive=1')).json().data;
    assert.equal(first.archiveIntegrity.hashMatches, true);

    // 1) 只改空白：整文件哈希就不一致了
    const file = first.archiveIntegrity.file;
    writeFs(file, readFs(file, 'utf8') + '\n', 'utf8');
    const afterWhitespace = (await audit(server, '?limit=1000&verifyArchive=1')).json().data;
    assert.equal(afterWhitespace.archiveIntegrity.hashMatches, false, '文件被改动却报一致');

    // 2) 改内容：hash 对不上，链内校验也要报出来
    const lines = readFs(file, 'utf8').split('\n').filter((line: string) => line.trim().length > 0);
    const target = JSON.parse(lines[0]);
    target.action = 'tampered';
    lines[0] = JSON.stringify(target);
    writeFs(file, lines.join('\n') + '\n', 'utf8');
    const afterTamper = (await audit(server, '?limit=1000&verifyArchive=1')).json().data;
    assert.equal(afterTamper.archiveIntegrity.chainVerified, false, '内容被改却报链自洽');
    assert.equal(afterTamper.archiveIntegrity.brokenAtSeq, Number(target.seq));
  } finally {
    if (before.limit === undefined) delete process.env.ROAM_AUDIT_MAX_EVENTS;
    else process.env.ROAM_AUDIT_MAX_EVENTS = before.limit;
    if (before.dir === undefined) delete process.env.ROAM_AUDIT_ARCHIVE_DIR;
    else process.env.ROAM_AUDIT_ARCHIVE_DIR = before.dir;
  }
});

test('A2A 状态级审计：能回答"谁把任务从哪推到哪"', async () => {
  const server = app();
  const headersA2A = {
    authorization: 'Bearer audit-test',
    'x-tenant-id': TENANT,
    'x-principal-id': 'peer:bob',
    'x-device-id': 'DEV-PEER',
    'x-scopes': 'task.read,task.write',
    'idempotency-key': 'a2a-state-1',
  };
  const created = await server.inject({
    method: 'POST',
    url: '/a2a',
    headers: headersA2A,
    payload: {
      jsonrpc: '2.0',
      id: '1',
      method: 'SendMessage',
      params: { message: { role: 'user', messageId: 'm-state-1', parts: [{ kind: 'text', text: '派个活' }] } },
    },
  });
  const taskId = created.json().result.id;

  const cancelled = await server.inject({
    method: 'POST',
    url: '/a2a',
    headers: { ...headersA2A, 'idempotency-key': 'a2a-state-2' },
    payload: {
      jsonrpc: '2.0',
      id: '2',
      method: 'CancelTask',
      params: { id: taskId },
    },
  });
  assert.equal(cancelled.statusCode, 200, cancelled.body);

  const data = (await audit(server, `?taskId=${taskId}`)).json().data;
  const actions = data.items.map((item: any) => item.action);
  assert.ok(actions.includes('a2a-created'), `缺 a2a-created：${JSON.stringify(actions)}`);
  const transition = data.items.find((item: any) => item.action === 'a2a-transition');
  assert.ok(transition, `缺 a2a-transition：${JSON.stringify(actions)}`);
  assert.equal(transition.detail.from, 'QUEUED');
  assert.equal(transition.detail.to, 'CANCELLED');
  assert.equal(transition.detail.requested, 'cancel');
  assert.equal(transition.actor, 'peer:bob');
  assert.equal(transition.source, 'a2a');
  assert.equal(data.verified, true);
});

test('归档轮转：超过大小上限就切新文件，分段校验仍然通过', async () => {
  const { mkdtempSync, readdirSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = mkdtempSync(join(tmpdir(), 'roam-audit-rotate-'));
  const before = {
    limit: process.env.ROAM_AUDIT_MAX_EVENTS,
    dir: process.env.ROAM_AUDIT_ARCHIVE_DIR,
    bytes: process.env.ROAM_AUDIT_ROTATE_BYTES,
  };
  process.env.ROAM_AUDIT_MAX_EVENTS = '20';
  process.env.ROAM_AUDIT_ARCHIVE_DIR = dir;
  process.env.ROAM_AUDIT_ROTATE_BYTES = '2048'; // 2 KB 就切，逼出多分段
  try {
    const server = app();
    for (let i = 0; i < 120; i += 1) {
      await server.inject({ method: 'POST', url: '/api/roam/v1/tasks', headers: headers(), payload: { title: `轮转 ${i}` } });
      if (i % 20 === 0) {
        // 每次触发一次读，让裁剪有机会运行
        await audit(server, '?limit=1000');
      }
    }
    const data = (await audit(server, '?limit=1000&verifyArchive=1')).json().data;
    assert.equal(data.verified, true, `链校验失败，断点 ${data.brokenAt}`);

    const files = readdirSync(dir).filter((name: string) => name.endsWith('.jsonl'));
    assert.ok(files.length >= 2, `应切成至少 2 个归档文件，实际 ${files.length}：${files.join(', ')}`);
    assert.ok(data.archiveIntegrity.segments.length >= 2, '分段清单里应有多段');
    assert.equal(data.archiveIntegrity.hashMatches, true, '分段哈希应全部一致');
    assert.equal(data.archiveIntegrity.chainVerified, true, '跨分段也应接得上');
    for (const segment of data.archiveIntegrity.segments) {
      assert.equal(segment.chainVerified, true, `分段 ${segment.file} 校验失败`);
      assert.ok(segment.entries > 0, '分段不该是空的');
    }
    // 分段之间 seq 连续：后一段的 fromSeq = 前一段的 toSeq + 1
    const sorted = [...data.archiveIntegrity.segments].sort((a: any, b: any) => a.fromSeq - b.fromSeq);
    for (let i = 1; i < sorted.length; i += 1) {
      assert.equal(sorted[i].fromSeq, sorted[i - 1].toSeq + 1, `分段 seq 不连续：${sorted[i - 1].toSeq} → ${sorted[i].fromSeq}`);
    }
  } finally {
    if (before.limit === undefined) delete process.env.ROAM_AUDIT_MAX_EVENTS;
    else process.env.ROAM_AUDIT_MAX_EVENTS = before.limit;
    if (before.dir === undefined) delete process.env.ROAM_AUDIT_ARCHIVE_DIR;
    else process.env.ROAM_AUDIT_ARCHIVE_DIR = before.dir;
    if (before.bytes === undefined) delete process.env.ROAM_AUDIT_ROTATE_BYTES;
    else process.env.ROAM_AUDIT_ROTATE_BYTES = before.bytes;
  }
});

test('归档分段只保留最近的若干段：老段删掉，但把"删到哪"记清楚', async () => {
  const { mkdtempSync, readdirSync, existsSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = mkdtempSync(join(tmpdir(), 'roam-audit-prune-'));
  const before = {
    limit: process.env.ROAM_AUDIT_MAX_EVENTS,
    dir: process.env.ROAM_AUDIT_ARCHIVE_DIR,
    bytes: process.env.ROAM_AUDIT_ROTATE_BYTES,
    keep: process.env.ROAM_AUDIT_KEEP_SEGMENTS,
  };
  process.env.ROAM_AUDIT_MAX_EVENTS = '20';
  process.env.ROAM_AUDIT_ARCHIVE_DIR = dir;
  process.env.ROAM_AUDIT_ROTATE_BYTES = '1024'; // 1 KB 就切，很快就有很多段
  process.env.ROAM_AUDIT_KEEP_SEGMENTS = '2';
  try {
    const server = app();
    for (let i = 0; i < 200; i += 1) {
      await server.inject({ method: 'POST', url: '/api/roam/v1/tasks', headers: headers(), payload: { title: `裁段 ${i}` } });
      if (i % 10 === 0) await audit(server, '?limit=1000');
    }
    const data = (await audit(server, '?limit=1000&verifyArchive=1')).json().data;

    assert.equal(data.verified, true, `链校验失败，断点 ${data.brokenAt}`);
    assert.ok(data.archiveIntegrity.segments.length <= 2, `最多留 2 段，实际 ${data.archiveIntegrity.segments.length}`);
    assert.ok(data.archived.prunedUpTo > 0, '应记录被删到的位置');
    assert.ok(data.archived.prunedSegments > 0, '应记录删了几段');
    assert.ok(
      data.archived.prunedUpTo < data.verifiedFrom,
      `删除位置应早于可校验起点：${data.archived.prunedUpTo} vs ${data.verifiedFrom}`,
    );

    // 磁盘上真的只剩这么多分段文件
    const files = readdirSync(dir).filter((name: string) => name.endsWith('.jsonl'));
    assert.ok(files.length <= 2, `磁盘上留了 ${files.length} 个文件`);
    for (const segment of data.archiveIntegrity.segments) {
      assert.ok(existsSync(segment.file), `清单里的分段应存在：${segment.file}`);
    }
    assert.equal(data.archiveIntegrity.hashMatches, true);
  } finally {
    if (before.limit === undefined) delete process.env.ROAM_AUDIT_MAX_EVENTS;
    else process.env.ROAM_AUDIT_MAX_EVENTS = before.limit;
    if (before.dir === undefined) delete process.env.ROAM_AUDIT_ARCHIVE_DIR;
    else process.env.ROAM_AUDIT_ARCHIVE_DIR = before.dir;
    if (before.bytes === undefined) delete process.env.ROAM_AUDIT_ROTATE_BYTES;
    else process.env.ROAM_AUDIT_ROTATE_BYTES = before.bytes;
    if (before.keep === undefined) delete process.env.ROAM_AUDIT_KEEP_SEGMENTS;
    else process.env.ROAM_AUDIT_KEEP_SEGMENTS = before.keep;
  }
});
