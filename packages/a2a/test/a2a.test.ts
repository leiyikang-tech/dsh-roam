import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  A2A_AGENT_CARD_PATH,
  A2A_SPEC_VERSION,
  A2A_TERMINAL_STATES,
  buildAgentCard,
  checkA2AVersion,
  fromA2ATask,
  ROAM_EXTENSION_URI,
  toA2ATask,
  type RoamTaskState,
} from '../src/index.ts';

const task = (state: RoamTaskState, extra: Record<string, unknown> = {}) => ({
  taskId: 'task_1',
  title: '接入 A2A',
  goal: '让第三方 Agent 能接续任务',
  state,
  priority: 'high',
  version: 3,
  createdAt: '2026-12-27T00:00:00.000Z',
  updatedAt: '2026-12-27T01:00:00.000Z',
  tenantId: 'tenant-1',
  ...extra,
});

test('七个 Roam 状态都能映射成 A2A 状态', () => {
  const expected: Record<RoamTaskState, string> = {
    QUEUED: 'TASK_STATE_SUBMITTED',
    RUNNING: 'TASK_STATE_WORKING',
    WAITING: 'TASK_STATE_INPUT_REQUIRED',
    PAUSED: 'TASK_STATE_WORKING',
    COMPLETED: 'TASK_STATE_COMPLETED',
    FAILED: 'TASK_STATE_FAILED',
    CANCELLED: 'TASK_STATE_CANCELED',
  };
  for (const [roam, a2a] of Object.entries(expected)) {
    const mapped = toA2ATask(task(roam as RoamTaskState));
    assert.equal(mapped.status.state, a2a, `${roam} → ${a2a}`);
  }
});

test('PAUSED 用扩展元数据保留，不用 A2A 的 WORKING 覆盖掉真实语义', () => {
  const mapped = toA2ATask(task('PAUSED'));
  assert.equal(mapped.status.state, 'TASK_STATE_WORKING');
  assert.equal(mapped.metadata['dsh-roam'].paused, true);
  assert.equal(mapped.metadata['dsh-roam'].state, 'PAUSED');
});

test('A2A → Roam 往返不丢状态（七个全过）', () => {
  const states: RoamTaskState[] = ['QUEUED', 'RUNNING', 'WAITING', 'PAUSED', 'COMPLETED', 'FAILED', 'CANCELLED'];
  for (const state of states) {
    const roundTrip = fromA2ATask(toA2ATask(task(state)));
    assert.equal(roundTrip.state, state, state);
    assert.equal(roundTrip.taskId, 'task_1');
  }
});

test('缺扩展元数据时按枚举映射：REJECTED→FAILED、AUTH_REQUIRED→WAITING', () => {
  assert.equal(fromA2ATask({ id: 'x', status: { state: 'TASK_STATE_REJECTED' } }).state, 'FAILED');
  assert.equal(fromA2ATask({ id: 'x', status: { state: 'TASK_STATE_AUTH_REQUIRED' } }).state, 'WAITING');
  assert.equal(fromA2ATask({ id: 'x', status: { state: 'TASK_STATE_UNSPECIFIED' } }).state, null);
  assert.equal(fromA2ATask({ id: 'x' }).state, null);
});

test('完成回执里要请对端给结论（settle），失败时的措辞不一样', () => {
  const base = {
    taskId: 'task_9',
    title: '结账重构',
    state: 'COMPLETED' as const,
    version: 5,
    createdAt: '2027-01-01T00:00:00.000Z',
    updatedAt: '2027-01-02T00:00:00.000Z',
  };
  const done = toA2ATask(base);
  // 除了那句人话，还要有一份结构化的：对端 agent 直接选，不用解析文本
  const meta = (done.metadata as Record<string, unknown>)['dsh-roam'] as Record<string, unknown>;
  const settleMeta = meta.settle as { needed?: boolean; options?: string[] } | undefined;
  assert.equal(settleMeta?.needed, true);
  assert.deepEqual(settleMeta?.options, ['ready', 'waiting', 'idle']);
  assert.equal(done.status.state, 'TASK_STATE_COMPLETED');
  assert.match(String(done.status.message?.parts[0].text ?? ''), /请给出结论/);
  assert.match(String(done.status.message?.parts[0].text ?? ''), /等你看/);

  const failed = toA2ATask({ ...base, state: 'FAILED' });
  assert.equal(failed.status.state, 'TASK_STATE_FAILED');
  assert.match(String(failed.status.message?.parts[0].text ?? ''), /失败了/);

  // 还在跑的时候不该催结论：催了就是噪音
  const running = toA2ATask({ ...base, state: 'RUNNING' });
  assert.equal(running.status.message, undefined);
  assert.equal(((running.metadata as Record<string, unknown>)['dsh-roam'] as Record<string, unknown>).settle, undefined);
});

test('等待原因带上 message，且 messageId 含版本（可去重）', () => {
  const mapped = toA2ATask(task('WAITING', { waitingOn: '等审批决定' }));
  assert.equal(mapped.status.message?.parts[0].text, '等审批决定');
  assert.equal(mapped.status.message?.messageId, 'msg_task_1_3');
  assert.equal(mapped.status.message?.role, 'agent');
});

test('终态集合覆盖规范列出的四个', () => {
  for (const state of ['TASK_STATE_COMPLETED', 'TASK_STATE_FAILED', 'TASK_STATE_CANCELED', 'TASK_STATE_REJECTED'] as const) {
    assert.equal(A2A_TERMINAL_STATES.has(state), true, state);
  }
  assert.equal(A2A_TERMINAL_STATES.has('TASK_STATE_WORKING'), false);
  assert.equal(A2A_TERMINAL_STATES.has('TASK_STATE_INPUT_REQUIRED'), false);
});

test('A2A-Version 头：缺头放行，同主版本放行，跨主版本拒', () => {
  assert.equal(checkA2AVersion(undefined).ok, true);
  assert.equal(checkA2AVersion('1.0').ok, true);
  assert.equal(checkA2AVersion('1.7').ok, true);
  const mismatch = checkA2AVersion('2.0');
  assert.equal(mismatch.ok, false);
  assert.match((mismatch as { reason: string }).reason, /unsupported A2A-Version/);
});

test('Agent Card：位置、协议版本、能力、技能、鉴权、扩展', () => {
  assert.equal(A2A_AGENT_CARD_PATH, '/.well-known/agent-card.json');
  const card = buildAgentCard({
    name: 'DSH Roam',
    description: '跨设备任务接续与治理',
    url: 'https://roam.example.com/a2a',
    version: '0.5.3',
    skillIds: ['session.resume', 'task.dispatch'],
    auth: 'oauth2',
    authorizationServer: 'https://auth.example.com',
    provider: { organization: 'DSH Roam', url: 'https://dsh-roam.dev' },
  });

  assert.equal(card.protocolVersion, A2A_SPEC_VERSION);
  assert.equal(card.protocolVersion, '1.0');
  assert.equal(card.capabilities.streaming, true);
  assert.deepEqual(card.skills.map((s) => s.id), ['session.resume', 'task.dispatch']);
  assert.ok(card.securitySchemes.oauth2);
  const flows = (card.securitySchemes.oauth2 as { flows: { authorizationCode: { tokenUrl: string } } }).flows;
  assert.equal(flows.authorizationCode.tokenUrl, 'https://auth.example.com/oauth/token');
  assert.equal(card.extensions[0].uri, ROAM_EXTENSION_URI);
  assert.equal(card.extensions[0].required, false);
  assert.equal(card.provider?.organization, 'DSH Roam');
});

test('mTLS / bearer 两种鉴权方案的卡片结构', () => {
  const mtls = buildAgentCard({ name: 'a', description: 'd', url: 'https://x', version: '1', skillIds: [], auth: 'mtls' });
  assert.deepEqual(mtls.securitySchemes, { mtls: { type: 'mutualTLS' } });
  const bearer = buildAgentCard({ name: 'a', description: 'd', url: 'https://x', version: '1', skillIds: [], auth: 'bearer' });
  assert.deepEqual(bearer.securitySchemes, { bearer: { type: 'http', scheme: 'bearer' } });
});
