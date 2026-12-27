/**
 * 第四轮覆盖率：会话输入仲裁（幂等/版本冲突/忙）、策略回滚、资源用量聚合。
 *
 * 仲裁器的三条分支（accepted / version_conflict / busy）必须分别走到，
 * 否则"并发输入只处理一条"这条设计其实没被验证过。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FixedClock } from '../../../packages/kernel/src/index.ts';
import { buildRuntime } from '../src/runtime.ts';

const T0 = new FixedClock('2026-01-01T00:00:00.000Z');
const TENANT = 'tenant-deep3';

let counter = 0;
async function call(
  runtime: ReturnType<typeof buildRuntime>['runtime'],
  method: string,
  path: string,
  body: unknown = {},
  query: Record<string, string> = {},
  headers: Record<string, string> = {},
) {
  counter += 1;
  const response = await runtime.handle({
    method,
    path,
    query,
    headers: {
      authorization: 'Bearer token',
      'x-tenant-id': TENANT,
      'x-principal-id': 'principal-deep3',
      'x-device-id': 'device-deep3',
      'x-scopes': '*',
      'idempotency-key': `idem-deep3-${String(counter).padStart(8, '0')}`,
      ...headers,
    },
    body,
  });
  return { status: response.status, body: response.body as any };
}

const seedSession = (store: any, id: string, data: Record<string, unknown> = {}) =>
  store.put({ id, tenantId: TENANT, collection: 'session_projection', data: { sessionVersion: 1, ...data } });

test('会话输入：缺 inputId / 缺 clientSequence 都被拒', async () => {
  const { runtime, store } = buildRuntime({ clock: T0 });
  await seedSession(store, 'sess_in');

  const noInputId = await call(runtime, 'POST', '/sessions/sess_in/input', { clientSequence: 1 });
  assert.equal(noInputId.status, 400);
  assert.equal(noInputId.body.error.code, 'INVALID_ARGUMENT');

  const noSeq = await call(runtime, 'POST', '/sessions/sess_in/input', { inputId: 'in_1' });
  assert.equal(noSeq.status, 400);
  assert.equal(noSeq.body.error.code, 'INVALID_ARGUMENT');
});

test('会话输入：版本不符 409；同 inputId 重放幂等；随后提交被接受', async () => {
  const { runtime, store } = buildRuntime({ clock: T0 });
  await seedSession(store, 'sess_arb', { sessionVersion: 5 });

  const stale = await call(runtime, 'POST', '/sessions/sess_arb/input', {
    inputId: 'in_a',
    clientSequence: 1,
    expectedSessionVersion: 4,
  });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.error.code, 'STATE_CONFLICT');

  const first = await call(runtime, 'POST', '/sessions/sess_arb/input', {
    inputId: 'in_a',
    clientSequence: 2,
    content: { text: '你好' },
  });
  assert.ok([200, 202].includes(first.status), `首次提交应被接受，实际 ${first.status}`);
  assert.equal(first.body.data.inputId, 'in_a');

  const replay = await call(runtime, 'POST', '/sessions/sess_arb/input', {
    inputId: 'in_a',
    clientSequence: 2,
    content: { text: '你好' },
  });
  // 首次是 202（新受理），重放是 200（已存在），两者都算成功但不能产生新记录
  assert.equal(replay.status, 200, '同 inputId 同摘要应幂等返回 200');
  assert.equal(replay.body.data.arbSeq, first.body.data.arbSeq, '不应产生新的仲裁序号');
});

test('会话输入：同 inputId 不同内容被拒（不能偷偷改内容）', async () => {
  const { runtime, store } = buildRuntime({ clock: T0 });
  await seedSession(store, 'sess_dup');

  const first = await call(runtime, 'POST', '/sessions/sess_dup/input', {
    inputId: 'in_same',
    clientSequence: 1,
    content: { text: '原始' },
  });
  assert.ok([200, 202].includes(first.status));

  const changed = await call(runtime, 'POST', '/sessions/sess_dup/input', {
    inputId: 'in_same',
    clientSequence: 1,
    content: { text: '被改过' },
  });
  assert.equal(changed.status, 409, '同 id 不同内容必须 409');
  assert.equal(changed.body.error.code, 'IDEMPOTENCY_CONFLICT');
});

test('会话输入：两个设备同时提交，第二个拿到 busy 或排队', async () => {
  const { runtime, store } = buildRuntime({ clock: T0 });
  await seedSession(store, 'sess_busy');

  const a = await call(runtime, 'POST', '/sessions/sess_busy/input', {
    inputId: 'in_dev_a',
    clientSequence: 1,
    content: { text: 'A' },
  });
  const b = await call(runtime, 'POST', '/sessions/sess_busy/input', {
    inputId: 'in_dev_b',
    clientSequence: 1,
    content: { text: 'B' },
  });

  assert.ok([200, 202].includes(a.status), `A 应被接受，实际 ${a.status}`);
  // B 要么被接受（串行排队），要么被 429 退避——但不能静默丢弃
  assert.ok([200, 202, 429].includes(b.status), `B 应被显式处理，实际 ${b.status}`);
  if (b.status === 429) assert.equal(b.body.error.code, 'QUOTA_EXCEEDED');
});

test('策略回滚：到不存在的历史版本被拒', async () => {
  const { runtime } = buildRuntime({ clock: T0 });
  const policy = await call(runtime, 'POST', '/policies', { name: '回滚边界', rules: [] });
  const policyId = policy.body.data.id;

  const rolled = await call(runtime, 'POST', `/policies/${policyId}/rollback`, { toVersion: 99 });
  assert.ok([400, 404, 409, 422].includes(rolled.status), `回滚到不存在的版本应被拒，实际 ${rolled.status}`);
});

test('资源用量：多条记录可按资源聚合查询', async () => {
  const { runtime } = buildRuntime({ clock: T0 });

  for (const tokens of [100, 200, 300]) {
    const recorded = await call(runtime, 'POST', '/resource-usage', {
      resourceId: 'ws_agg',
      period: '2026-01',
      tokens,
    });
    assert.equal(recorded.status, 201);
  }

  const listed = await call(runtime, 'GET', '/resource-usage', {}, { resourceId: 'ws_agg' });
  assert.equal(listed.status, 200);
  assert.equal(listed.body.data.items.length, 3);
  const total = listed.body.data.items.reduce((sum: number, item: any) => sum + Number(item.tokens ?? 0), 0);
  assert.equal(total, 600);
});
