/**
 * Durable 工作流的规则用例。
 *
 * 这一层是"算"的部分（不碰 IO），所以能把边界全钉住：
 * 依赖顺序、崩溃重排与上限、跨人授权、三种完成策略、幂等。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  advance,
  authorizeStep,
  dependenciesMet,
  outcomeOfTask,
  type WorkflowDoc,
  type WorkflowStepSpec,
} from '../../../packages/domain/src/durable.ts';

const NOW = '2026-12-30T10:00:00.000Z';

const workflow = (overrides: Partial<WorkflowDoc> = {}): WorkflowDoc => ({
  workflowId: 'wf_1',
  title: '大任务',
  state: 'RUNNING',
  policy: 'allSettled',
  authorization: { owner: 'alice', allowed: [], requireApproval: false, approvals: {} },
  restartLimit: 2,
  steps: [],
  stepStates: {},
  createdAt: NOW,
  updatedAt: NOW,
  ...overrides,
});

const step = (stepId: string, overrides: Partial<WorkflowStepSpec> = {}): WorkflowStepSpec => ({
  stepId,
  name: stepId,
  dependsOn: [],
  ...overrides,
});

const withSteps = (steps: WorkflowStepSpec[], overrides: Partial<WorkflowDoc> = {}): WorkflowDoc =>
  workflow({
    steps,
    stepStates: Object.fromEntries(
      steps.map((item) => [item.stepId, { status: 'PENDING', attempts: 0, restarts: 0 } as const]),
    ),
    ...overrides,
  });

test('依赖没完成时，后面的步骤不排', () => {
  const doc = withSteps([step('a'), step('b', { dependsOn: ['a'] })]);
  const result = advance(doc, { now: NOW, taskStates: {} });
  assert.deepEqual(result.create.map((item) => item.stepId), ['a']);
  assert.equal(result.stepStates.b.status, 'PENDING');
  assert.equal(dependenciesMet(doc.steps[1], result.stepStates), false);
});

test('上游完成之后，下游才排上来', () => {
  const doc = withSteps([step('a'), step('b', { dependsOn: ['a'] })]);
  doc.stepStates.a = { status: 'RUNNING', taskId: 'task_a', attempts: 1, restarts: 0, startedAt: NOW };
  const result = advance(doc, { now: NOW, taskStates: { task_a: { state: 'COMPLETED', updatedAt: NOW } } });
  assert.equal(result.stepStates.a.status, 'DONE');
  assert.deepEqual(result.create.map((item) => item.stepId), ['b']);
});

test('上游失败：下游直接跳过，不再排', () => {
  const doc = withSteps([step('a'), step('b', { dependsOn: ['a'] })], { policy: 'allSettled' });
  doc.stepStates.a = { status: 'RUNNING', taskId: 'task_a', attempts: 1, restarts: 0, startedAt: NOW };
  const result = advance(doc, { now: NOW, taskStates: { task_a: { state: 'FAILED', updatedAt: NOW } } });
  assert.equal(result.stepStates.a.status, 'FAILED');
  assert.equal(result.stepStates.b.status, 'SKIPPED');
  assert.deepEqual(result.create, []);
});

test('崩溃恢复：租约过期的步骤重排，restarts 加一', () => {
  const doc = withSteps([step('a')], { restartLimit: 3 });
  doc.stepStates.a = { status: 'RUNNING', taskId: 'task_a', attempts: 1, restarts: 0, startedAt: '2026-12-30T09:00:00.000Z' };
  const result = advance(doc, {
    now: NOW,
    leaseSeconds: 300,
    taskStates: { task_a: { state: 'RUNNING', updatedAt: '2026-12-30T09:00:00.000Z' } },
  });
  assert.equal(result.stepStates.a.status, 'READY');
  assert.equal(result.restarted[0].restarts, 1);
  assert.equal(result.restarted[0].exhausted, false);
});

test('崩溃循环有上限：超过之后判失败，不再无限重试', () => {
  const doc = withSteps([step('a')], { restartLimit: 1 });
  doc.stepStates.a = { status: 'RUNNING', taskId: 'task_a', attempts: 1, restarts: 1, startedAt: '2026-12-30T09:00:00.000Z' };
  const result = advance(doc, {
    now: NOW,
    leaseSeconds: 300,
    taskStates: { task_a: { state: 'RUNNING', updatedAt: '2026-12-30T09:00:00.000Z' } },
  });
  assert.equal(result.stepStates.a.status, 'FAILED');
  assert.equal(result.restarted[0].exhausted, true);
  assert.match(result.stepStates.a.outcome ?? '', /被中断|超过上限/);
});

test('任务丢失也算被打断，不会永远挂在 RUNNING', () => {
  const doc = withSteps([step('a')]);
  doc.stepStates.a = { status: 'RUNNING', taskId: 'task_gone', attempts: 1, restarts: 0 };
  const result = advance(doc, { now: NOW, taskStates: {} });
  assert.equal(result.stepStates.a.status, 'READY');
  assert.equal(result.restarted[0].restarts, 1);
});

test('跨人协作：不在白名单的人不许做，卡在 BLOCKED 而不是等人批', () => {
  const doc = withSteps([step('a', { assignee: 'bob' })], {
    authorization: { owner: 'alice', allowed: [], requireApproval: false, approvals: {} },
  });
  const result = advance(doc, { now: NOW, taskStates: {} });
  assert.deepEqual(result.create, []);
  assert.equal(result.stepStates.a.status, 'BLOCKED');
  assert.equal(result.stepStates.a.blockedReason, 'not-allowed');
  assert.equal(result.workflowState, 'WAITING_APPROVAL');
});

test('白名单内但要求审批：没批就等，批了才排', () => {
  const base = withSteps([step('a', { assignee: 'bob' })], {
    authorization: { owner: 'alice', allowed: ['bob'], requireApproval: true, approvals: {} },
  });
  const waiting = advance(base, { now: NOW, taskStates: {} });
  assert.equal(waiting.stepStates.a.status, 'BLOCKED');
  assert.equal(waiting.stepStates.a.blockedReason, 'approval-required');

  const approved = structuredClone(base);
  approved.authorization.approvals.bob = { decision: 'approved', by: 'alice', at: NOW };
  const running = advance(approved, { now: NOW, taskStates: {} });
  assert.equal(running.stepStates.a.status, 'READY');
  assert.deepEqual(running.create.map((item) => item.stepId), ['a']);
});

test('审批被驳回：不许做，且原因写清楚', () => {
  const doc = withSteps([step('a', { assignee: 'bob' })], {
    authorization: {
      owner: 'alice',
      allowed: ['bob'],
      requireApproval: true,
      approvals: { bob: { decision: 'rejected', by: 'alice', at: NOW } },
    },
  });
  const result = advance(doc, { now: NOW, taskStates: {} });
  assert.equal(result.stepStates.a.status, 'BLOCKED');
  assert.equal(result.stepStates.a.blockedReason, 'approval-rejected');
  assert.deepEqual(result.create, []);
});

test('所有者自己做不需要审批', () => {
  const decision = authorizeStep(
    workflow({ authorization: { owner: 'alice', allowed: [], requireApproval: true, approvals: {} } }),
    step('a', { assignee: 'alice' }),
  );
  assert.deepEqual(decision, { allowed: true, reason: 'owner' });
});

test('策略 failFast：一个失败就整体失败', () => {
  const doc = withSteps([step('a'), step('b')], { policy: 'failFast' });
  doc.stepStates.a = { status: 'RUNNING', taskId: 'task_a', attempts: 1, restarts: 0 };
  const result = advance(doc, { now: NOW, taskStates: { task_a: { state: 'FAILED', updatedAt: NOW } } });
  assert.equal(result.workflowState, 'FAILED');
});

test('策略 allSettled：有失败也要等其余跑完再判', () => {
  const doc = withSteps([step('a'), step('b')], { policy: 'allSettled' });
  doc.stepStates.a = { status: 'RUNNING', taskId: 'task_a', attempts: 1, restarts: 0 };
  const result = advance(doc, { now: NOW, taskStates: { task_a: { state: 'FAILED', updatedAt: NOW } } });
  assert.equal(result.stepStates.b.status, 'READY');
  assert.equal(result.workflowState, undefined, '还有步骤没跑完，不该提前判');
});

test('策略 any：一个成功就整体完成', () => {
  const doc = withSteps([step('a'), step('b')], { policy: 'any' });
  doc.stepStates.a = { status: 'RUNNING', taskId: 'task_a', attempts: 1, restarts: 0 };
  doc.stepStates.b = { status: 'RUNNING', taskId: 'task_b', attempts: 1, restarts: 0 };
  const result = advance(doc, {
    now: NOW,
    taskStates: { task_a: { state: 'COMPLETED', updatedAt: NOW }, task_b: { state: 'RUNNING', updatedAt: NOW } },
  });
  assert.equal(result.workflowState, 'COMPLETED');
});

test('全部完成 → 工作流完成', () => {
  const doc = withSteps([step('a')]);
  doc.stepStates.a = { status: 'RUNNING', taskId: 'task_a', attempts: 1, restarts: 0 };
  const result = advance(doc, { now: NOW, taskStates: { task_a: { state: 'COMPLETED', updatedAt: NOW } } });
  assert.equal(result.workflowState, 'COMPLETED');
});

test('幂等：连推两次，第二次不会重复建任务', () => {
  const doc = withSteps([step('a')]);
  const first = advance(doc, { now: NOW, taskStates: {} });
  assert.deepEqual(first.create.map((item) => item.stepId), ['a']);

  // 模拟"第一次已经建了任务并回填"
  const after = structuredClone(doc);
  after.stepStates = first.stepStates;
  after.stepStates.a = { ...after.stepStates.a, status: 'READY', taskId: 'task_created' };
  const second = advance(after, { now: NOW, taskStates: { task_created: { state: 'QUEUED', updatedAt: NOW } } });
  assert.deepEqual(second.create, [], '已有任务就不该再建');
  assert.deepEqual(second.markRunning, ['a']);
});

test('任务状态到步骤结局的映射', () => {
  assert.equal(outcomeOfTask('COMPLETED'), 'DONE');
  assert.equal(outcomeOfTask('FAILED'), 'FAILED');
  assert.equal(outcomeOfTask('CANCELLED'), 'SKIPPED');
  assert.equal(outcomeOfTask('RUNNING'), null);
});
