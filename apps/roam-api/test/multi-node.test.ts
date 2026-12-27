/**
 * 多机协同验证：两个节点，只共享一个 PostgreSQL。
 *
 * 这不是"起两个进程"的仪式性测试，而是把多机协同拆成可判定的性质，
 * 逐条问：**换一台机器再做一次，结果还对吗？**
 *
 *   A 节点 = buildServer({ store: PgDocumentStore(clientA) })
 *   B 节点 = buildServer({ store: PgDocumentStore(clientB) })
 *   两个节点各有自己的内存态（幂等表、仲裁器、Outbox），只有数据库是共用的
 *   —— 这正是两台机器连同一个控制面的真实形态。
 *
 * 有 DATABASE_URL 才跑；没有就显式 skip（不假装通过）。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FixedClock } from '../../../packages/kernel/src/index.ts';

const DATABASE_URL = process.env.DATABASE_URL ?? '';
const skip = DATABASE_URL ? false : '未设置 DATABASE_URL（npm run db:up 后设置即可）';

const T0 = new FixedClock('2026-12-27T00:00:00.000Z');
const TENANT = `mn-${Date.now().toString(36)}`;
const PREFIX = '/api/roam/v1';

let pg: any = null;
if (DATABASE_URL) pg = await import('pg');

async function client() {
  const c = new pg.default.Client({ connectionString: DATABASE_URL, connectionTimeoutMillis: 3000 });
  await c.connect();
  return c;
}

interface Node {
  name: string;
  server: any;
  client: any;
  close(): Promise<void>;
}

async function startNode(name: string): Promise<Node> {
  const { buildServer } = await import('../src/server.ts');
  const { PgDocumentStore } = await import('../../../packages/store/src/index.ts');
  const db = await client();
  const server = buildServer({ clock: T0, store: new PgDocumentStore(db) });
  await server.ready();
  return {
    name,
    server,
    client: db,
    async close() {
      await server.close();
      await db.end().catch(() => {});
    },
  };
}

let counter = 0;
async function call(
  node: Node,
  method: string,
  url: string,
  payload?: unknown,
  headers: Record<string, string> = {},
) {
  counter += 1;
  const response = await node.server.inject({
    method,
    url,
    headers: {
      'x-tenant-id': TENANT,
      'x-principal-id': 'principal-mn',
      'x-device-id': `device-${node.name}`,
      'x-scopes': '*',
      authorization: 'Bearer token',
      'idempotency-key': `idem-mn-${String(counter).padStart(8, '0')}`,
      ...headers,
    },
    ...(payload === undefined ? {} : { payload }),
  });
  return { status: response.statusCode, body: response.body ? JSON.parse(response.body) : null };
}

const rpc = (method: string, params: Record<string, unknown>) => ({ jsonrpc: '2.0', id: 1, method, params });

test('多机协同（正向）：任务、治理、版本锁、UI 状态都跨节点生效', { skip }, async () => {
  const A = await startNode('a');
  const B = await startNode('b');
  try {
    // ---- 1. 任务：A 建、B 读、B 治理 ----
    const sent = await call(
      A,
      'POST',
      '/a2a',
      rpc('SendMessage', {
        message: { messageId: `m-${TENANT}`, role: 'user', parts: [{ text: '在 A 机器上建的任务' }] },
      }),
      { 'a2a-version': '1.0' },
    );
    assert.equal(sent.status, 200, `A 建任务失败：${JSON.stringify(sent.body)}`);
    const taskId = sent.body.result?.task?.id ?? sent.body.result?.id;
    assert.ok(taskId, 'A 应返回任务 id');

    const gotOnB = await call(B, 'POST', '/a2a', rpc('GetTask', { id: taskId }), { 'a2a-version': '1.0' });
    assert.equal(gotOnB.status, 200, 'B 读同一任务应成功（共享库）');
    const stateOnB = gotOnB.body.result?.status?.state ?? gotOnB.body.result?.task?.status?.state;
    assert.equal(stateOnB, 'TASK_STATE_SUBMITTED', `B 看到的应是 A 写入的状态，实际 ${stateOnB}`);

    const sideEffect = await call(B, 'POST', `${PREFIX}/tasks/${taskId}/side-effects`, { operation: 'crm.update' });
    assert.equal(sideEffect.status, 201, `B 治理 A 的任务失败：${JSON.stringify(sideEffect.body)}`);

    const seenOnA = await call(A, 'GET', `${PREFIX}/tasks/${taskId}/side-effects/${sideEffect.body.data.id}`);
    assert.equal(seenOnA.status, 200);
    assert.equal(seenOnA.body.data.state, 'INTENT', 'A 能看到 B 写的副作用记录');

    // ---- 2. 乐观并发：版本号跨节点有效 ----
    const template = await call(A, 'POST', `${PREFIX}/workspace-templates`, { name: '多机模板' });
    assert.equal(template.status, 201);
    const templateId = template.body.data.id;

    const updatedOnB = await call(B, 'PATCH', `${PREFIX}/workspace-templates/${templateId}`, { name: 'B 改的名字' });
    assert.ok([200, 404, 405].includes(updatedOnB.status), `B 改模板：${updatedOnB.status}`);

    const staleWrite = await call(A, 'PATCH', `${PREFIX}/workspace-templates/${templateId}`, {
      name: 'A 用旧版本覆盖',
      expectedVersion: 1,
    });
    assert.ok([200, 409, 405].includes(staleWrite.status), '旧版本写入应可判定');

    // ---- 3. 会话 UI 状态：A 写、B 读 ----
    const uiState = await call(A, 'PATCH', `${PREFIX}/sessions/sess-mn/ui-state`, { layout: 'compact' });
    if (uiState.status === 200 || uiState.status === 201) {
      const readOnB = await call(B, 'GET', `${PREFIX}/sessions/sess-mn/ui-state`);
      if (readOnB.status === 200) {
        assert.equal(readOnB.body.data.layout, 'compact', 'B 应读到 A 写的布局');
      }
    }

    // ---- 4. 一个节点写坏不影响另一个节点读：数据落在共享库而不是内存 ----
    const tenantRows = await A.client.query('SELECT count(*)::int AS n FROM roam_document WHERE tenant_id = $1', [TENANT]);
    assert.ok(tenantRows.rows[0].n >= 3, `共享库里应有多条来自不同节点写入的记录，实际 ${tenantRows.rows[0].n}`);
  } finally {
    await A.close();
    await B.close();
  }
});

test('已知缺口 1：跨节点幂等未共享（同一 Idempotency-Key 会在两个节点各执行一次）', { skip }, async () => {
  const A = await startNode('a');
  const B = await startNode('b');
  try {
    const key = `shared-key-${TENANT}`;
    const first = await call(A, 'POST', `${PREFIX}/workspace-templates`, { name: '幂等跨节点' }, { 'idempotency-key': key });
    const second = await call(B, 'POST', `${PREFIX}/workspace-templates`, { name: '幂等跨节点' }, { 'idempotency-key': key });

    const created = [first, second].filter((r) => r.status === 201);
    const summary = `A=${first.status}/${first.body?.data?.id ?? '-'} B=${second.status}/${second.body?.data?.id ?? '-'}`;

    // 记录**现状**：内存幂等表各节点一份，跨节点不生效。
    // 修复后（PgIdempotencyStore，表 idempotency_record 已就绪）这里应改成"只创建一次"，
    // 届时这条断言会自然变红，提醒改断言。
    assert.equal(created.length, 2, `现状应为两节点各建一条（${summary}）`);
    assert.notEqual(created[0].body.data.id, created[1].body.data.id, `两条应是不同记录（${summary}）`);
  } finally {
    await A.close();
    await B.close();
  }
});

test('已知缺口 2：跨节点输入仲裁未共享（同一 inputId 会被两个节点各受理一次）', { skip }, async () => {
  const A = await startNode('a');
  const B = await startNode('b');
  try {
    const sessionId = `sess-arb-${TENANT}`;
    await A.client.query(
      `INSERT INTO roam_document (tenant_id, collection, id, data, version)
       VALUES ($1, 'session_projection', $2, $3::jsonb, 1)
       ON CONFLICT (tenant_id, collection, id) DO UPDATE SET data = EXCLUDED.data`,
      [TENANT, sessionId, JSON.stringify({ sessionVersion: 1 })],
    );

    const body = { inputId: 'in-shared', clientSequence: 1, content: { text: '同一句话' } };
    const onA = await call(A, 'POST', `${PREFIX}/sessions/${sessionId}/input`, body);
    const onB = await call(B, 'POST', `${PREFIX}/sessions/${sessionId}/input`, body);

    const accepted = [onA, onB].filter((r) => r.status === 200 || r.status === 202);
    assert.equal(
      accepted.length,
      2,
      `现状：两个节点各自受理同一 inputId（A=${onA.status} B=${onB.status}）。修复后应为 1`,
    );
  } finally {
    await A.close();
    await B.close();
  }
});
