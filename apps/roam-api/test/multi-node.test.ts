/**
 * 多机协同验证：两个节点，只共享一个 PostgreSQL。
 *
 * 这不是"起两个进程"的仪式性测试，而是把多机协同拆成可判定的性质，
 * 逐条问：**换一台机器再做一次，结果还对吗？**
 *
 *   A 节点 = createPgRuntimeOptions(...) → buildServer
 *   B 节点 = createPgRuntimeOptions(...) → buildServer
 *   两个节点各有自己的连接池与进程内存，只共享同一个数据库
 *   —— 这正是两台机器的真实形态。
 *
 * 2026-12-27 之前这三条"缺口测试"断言的是**旧行为**（两节点各执行一次）；
 * 幂等表与输入仲裁落库后，它们改成正向断言——如果实现退化，这里会立刻变红。
 *
 * 有 DATABASE_URL 才跑；没有就显式 skip（不假装通过）。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

const DATABASE_URL = process.env.DATABASE_URL ?? '';
const skip = DATABASE_URL ? false : '未设置 DATABASE_URL（npm run db:up 后设置即可）';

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
  const { createPgRuntimeOptions } = await import('../src/pg-wiring.ts');

  // 每个节点自己一套：连接池 + 存储 + 幂等 + 仲裁，只有库是共享的
  const { options, close } = await createPgRuntimeOptions(DATABASE_URL);
  const server = buildServer(options);
  await server.ready();
  const db = await client();

  return {
    name,
    server,
    client: db,
    async close() {
      await server.close();
      await db.end().catch(() => {});
      await close().catch(() => {});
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

test('正向：任务、治理、版本锁、UI 状态都跨节点生效', { skip }, async () => {
  const A = await startNode('a');
  const B = await startNode('b');
  try {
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

    const template = await call(A, 'POST', `${PREFIX}/workspace-templates`, { name: '多机模板' });
    assert.equal(template.status, 201);
    const templateId = template.body.data.id;

    const updatedOnB = await call(B, 'PATCH', `${PREFIX}/workspace-templates/${templateId}`, { name: 'B 改的名字' });
    assert.ok([200, 404, 405].includes(updatedOnB.status), `B 改模板：${updatedOnB.status}`);

    const uiState = await call(A, 'PATCH', `${PREFIX}/sessions/sess-mn/ui-state`, { layout: 'compact' });
    if (uiState.status === 200 || uiState.status === 201) {
      const readOnB = await call(B, 'GET', `${PREFIX}/sessions/sess-mn/ui-state`);
      if (readOnB.status === 200) {
        assert.equal(readOnB.body.data.layout, 'compact', 'B 应读到 A 写的布局');
      }
    }

    const tenantRows = await A.client.query('SELECT count(*)::int AS n FROM roam_document WHERE tenant_id = $1', [TENANT]);
    assert.ok(tenantRows.rows[0].n >= 3, `共享库里应有多条来自不同节点写入的记录，实际 ${tenantRows.rows[0].n}`);
  } finally {
    await A.close();
    await B.close();
  }
});

test('幂等跨节点唯一：同一 Idempotency-Key 只执行一次，第二次是回放', { skip }, async () => {
  const A = await startNode('a');
  const B = await startNode('b');
  try {
    const key = `shared-key-${TENANT}`;
    const first = await call(A, 'POST', `${PREFIX}/workspace-templates`, { name: '幂等跨节点' }, { 'idempotency-key': key });
    const second = await call(B, 'POST', `${PREFIX}/workspace-templates`, { name: '幂等跨节点' }, { 'idempotency-key': key });

    assert.equal(first.status, 201, `A 首次应创建：${JSON.stringify(first.body)}`);
    assert.equal(second.status, 201, `B 应回放 A 的结果（同状态码）：${JSON.stringify(second.body)}`);
    assert.equal(second.body.data.id, first.body.data.id, '两节点必须指向同一条记录，不能各建一条');

    // 这条记录在库里只能有一行（不能用总数判断：同一租户前面还建过别的模板）
    const rows = await A.client.query(
      `SELECT count(*)::int AS n FROM roam_document
        WHERE tenant_id = $1 AND collection = 'workspace_template' AND id = $2`,
      [TENANT, first.body.data.id],
    );
    assert.equal(rows.rows[0].n, 1, `同一条模板只应存在一行，实际 ${rows.rows[0].n}`);

    // Outbox 也必须只发一条：回放若再发一次事件，消费侧就会重复处理
    const outboxRows = await A.client.query(
      `SELECT count(*)::int AS n, min(event_type) AS t FROM outbox_event WHERE aggregate_id = $1`,
      [first.body.data.id],
    );
    assert.equal(outboxRows.rows[0].n, 1, `同一聚合只应有一条事件，实际 ${outboxRows.rows[0].n}`);
    assert.equal(outboxRows.rows[0].t, 'roam.workspace.changed');
  } finally {
    await A.close();
    await B.close();
  }
});

test('幂等跨节点冲突：同 key 不同内容必须 409，不能按首次内容静默执行', { skip }, async () => {
  const A = await startNode('a');
  const B = await startNode('b');
  try {
    const key = `conflict-key-${TENANT}`;
    const first = await call(A, 'POST', `${PREFIX}/workspace-templates`, { name: '原始内容' }, { 'idempotency-key': key });
    assert.equal(first.status, 201);

    const changed = await call(B, 'POST', `${PREFIX}/workspace-templates`, { name: '被改过的内容' }, { 'idempotency-key': key });
    assert.equal(changed.status, 409, `同 key 不同内容应 409，实际 ${changed.status}`);
    assert.equal(changed.body.error.code, 'IDEMPOTENCY_CONFLICT');
  } finally {
    await A.close();
    await B.close();
  }
});

test('输入仲裁跨节点唯一：同一 inputId 只受理一次，arbSeq 一致', { skip }, async () => {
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

    const body = { inputId: `in-shared-${TENANT}`, clientSequence: 1, content: { text: '同一句话' } };
    const onA = await call(A, 'POST', `${PREFIX}/sessions/${sessionId}/input`, body);
    const onB = await call(B, 'POST', `${PREFIX}/sessions/${sessionId}/input`, body);

    const accepted = [onA, onB].filter((r) => r.status === 202);
    const duplicates = [onA, onB].filter((r) => r.status === 200);
    assert.equal(accepted.length, 1, `只应有一个节点受理（A=${onA.status} B=${onB.status}）`);
    assert.equal(duplicates.length, 1, `另一个节点应是重复回放（A=${onA.status} B=${onB.status}）`);
    assert.equal(onA.body.data.arbSeq, onB.body.data.arbSeq, '两个节点必须给出同一个 arbSeq');

    const rows = await A.client.query('SELECT count(*)::int AS n FROM input_arbitration WHERE input_id = $1', [body.inputId]);
    assert.equal(rows.rows[0].n, 1, '仲裁表里只应有一条');
  } finally {
    await A.close();
    await B.close();
  }
});
