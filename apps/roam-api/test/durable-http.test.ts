/**
 * durable 工作流的 HTTP 用例：走真接口，钉住"协作 + 授权 + 重启接续"。
 *
 * 关键一条是最后的重启用例：换一个 server 实例、共用同一个存储，
 * 模拟进程重启——检查点留在库里，所以工作流能从断点继续，而不是从头再来。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildServer } from '../src/server.ts';
import { FixedClock } from '../../../packages/kernel/src/index.ts';
import { MemoryDocumentStore } from '../../../packages/store/src/index.ts';

const T0 = new FixedClock('2026-12-30T10:00:00.000Z');

const owner = () => ({
  authorization: 'Bearer wf-owner',
  'idempotency-key': `k-${Math.random().toString(36).slice(2)}`,
});

const peer = () => ({
  authorization: 'Bearer wf-peer',
  'idempotency-key': `k-${Math.random().toString(36).slice(2)}`,
});

process.env.ROAM_TOKENS =
  'wf-owner=dsh:desktop:alice|tenant-wf|task.read,task.write; wf-peer=peer:agent:bob|tenant-wf|task.read,task.write';

const app = (store?: MemoryDocumentStore) => buildServer({ clock: T0, ...(store ? { store } : {}) });

const createWorkflow = async (server: any, body: Record<string, unknown>) => {
  const created = await server.inject({ method: 'POST', url: '/api/roam/v1/workflows', headers: owner(), payload: body });
  assert.equal(created.statusCode, 201, `建工作流应 201，实际 ${created.statusCode}: ${created.body}`);
  return created.json().data;
};

const tick = async (server: any, workflowId: string) => {
  const response = await server.inject({
    method: 'POST',
    url: `/api/roam/v1/workflows/${workflowId}/tick`,
    headers: owner(),
    payload: {},
  });
  assert.equal(response.statusCode, 200, `推进应 200，实际 ${response.statusCode}: ${response.body}`);
  return response.json().data;
};

const completeTask = async (server: any, taskId: string) => {
  const running = await server.inject({
    method: 'POST',
    url: `/api/roam/v1/tasks/${taskId}/transition`,
    headers: owner(),
    payload: { to: 'RUNNING' },
  });
  assert.equal(running.statusCode, 200, `开始应 200：${running.body}`);
  const done = await server.inject({
    method: 'POST',
    url: `/api/roam/v1/tasks/${taskId}/transition`,
    headers: owner(),
    payload: { to: 'COMPLETED' },
  });
  assert.equal(done.statusCode, 200, `完成应 200：${done.body}`);
};

test('三个任务按依赖依次开工，最后一个完成时大任务完成', async () => {
  const server = app();
  const workflow = await createWorkflow(server, {
    title: '给客户演示跨机协作',
    steps: [
      { stepId: 'design', name: '出方案' },
      { stepId: 'build', name: '做实现', dependsOn: ['design'] },
      { stepId: 'verify', name: '验一遍', dependsOn: ['build'] },
    ],
  });
  assert.equal(workflow.state, 'RUNNING');
  assert.ok(workflow.parentTaskId, '大任务本身要有任务号，看板上才看得见');

  // 第一次推进：只有第一步能开工
  const first = await tick(server, workflow.workflowId);
  assert.deepEqual(first.created, ['design']);
  assert.equal(first.stepStates.design.status, 'RUNNING');
  assert.equal(first.stepStates.build.status, 'PENDING');

  // 第一步没做完，第二步不会开工（幂等：再推一次也不多建）
  const again = await tick(server, workflow.workflowId);
  assert.deepEqual(again.created, []);

  await completeTask(server, first.stepStates.design.taskId);
  const second = await tick(server, workflow.workflowId);
  assert.deepEqual(second.created, ['build']);
  assert.equal(second.stepStates.design.status, 'DONE');

  await completeTask(server, second.stepStates.build.taskId);
  const third = await tick(server, workflow.workflowId);
  assert.deepEqual(third.created, ['verify']);

  await completeTask(server, third.stepStates.verify.taskId);
  const final = await tick(server, workflow.workflowId);
  assert.equal(final.state, 'COMPLETED');
  assert.deepEqual(
    Object.values(final.stepStates).map((state: any) => state.status),
    ['DONE', 'DONE', 'DONE'],
  );
});

test('跨人协作：不在白名单的人接不了，工作流停在等授权', async () => {
  const server = app();
  const workflow = await createWorkflow(server, {
    title: '两个人接力',
    steps: [
      { stepId: 'mine', name: '我先做' },
      { stepId: 'theirs', name: '他接手', dependsOn: ['mine'], assignee: 'peer:agent:bob' },
    ],
    authorization: { allowed: ['peer:agent:bob'], requireApproval: true },
  });

  const first = await tick(server, workflow.workflowId);
  await completeTask(server, first.stepStates.mine.taskId);
  const blocked = await tick(server, workflow.workflowId);
  assert.deepEqual(blocked.created, [], '没批之前不许给他建任务');
  assert.equal(blocked.stepStates.theirs.status, 'BLOCKED');
  assert.equal(blocked.stepStates.theirs.blockedReason, 'approval-required');
  assert.equal(blocked.state, 'WAITING_APPROVAL');

  const approved = await server.inject({
    method: 'POST',
    url: `/api/roam/v1/workflows/${workflow.workflowId}/approve`,
    headers: owner(),
    payload: { principal: 'peer:agent:bob', decision: 'approved', note: '他这台机器是干净的' },
  });
  assert.equal(approved.statusCode, 200, `审批应 200：${approved.body}`);

  const released = await tick(server, workflow.workflowId);
  assert.deepEqual(released.created, ['theirs']);
  assert.equal(released.state, 'RUNNING');
});

test('别人不能替所有者审批，也不能越权中止', async () => {
  const server = app();
  const workflow = await createWorkflow(server, {
    title: '权限边界',
    steps: [{ stepId: 'a', name: 'a' }],
    authorization: { allowed: ['peer:agent:bob'], requireApproval: true },
  });

  const deniedApproval = await server.inject({
    method: 'POST',
    url: `/api/roam/v1/workflows/${workflow.workflowId}/approve`,
    headers: peer(),
    payload: { principal: 'peer:agent:bob', decision: 'approved' },
  });
  assert.equal(deniedApproval.statusCode, 403, `应 403，实际 ${deniedApproval.statusCode}`);

  const deniedAbort = await server.inject({
    method: 'POST',
    url: `/api/roam/v1/workflows/${workflow.workflowId}/abort`,
    headers: peer(),
    payload: {},
  });
  assert.equal(deniedAbort.statusCode, 403, `应 403，实际 ${deniedAbort.statusCode}`);

  const aborted = await server.inject({
    method: 'POST',
    url: `/api/roam/v1/workflows/${workflow.workflowId}/abort`,
    headers: owner(),
    payload: {},
  });
  assert.equal(aborted.statusCode, 200);
  assert.equal(aborted.json().data.state, 'ABORTED');
});

test('中止会连子任务一起收掉，板上不留还在跑的子任务', async () => {
  const server = app();
  const workflow = await createWorkflow(server, {
    title: '中途叫停',
    steps: [{ stepId: 'a', name: 'a' }, { stepId: 'b', name: 'b', dependsOn: ['a'] }],
  });
  const advanced = await tick(server, workflow.workflowId);
  const parentId = workflow.parentTaskId;

  const aborted = await server.inject({
    method: 'POST',
    url: `/api/roam/v1/workflows/${workflow.workflowId}/abort`,
    headers: owner(),
    payload: {},
  });
  assert.equal(aborted.json().data.cancelledTasks, 1, '第一步的任务要被取消');

  const child = await server.inject({
    method: 'GET',
    url: `/api/roam/v1/tasks/${advanced.stepStates.a.taskId}`,
    headers: owner(),
  });
  assert.equal(child.json().data.state, 'CANCELLED');

  const parent = await server.inject({
    method: 'GET',
    url: `/api/roam/v1/tasks/${parentId}`,
    headers: owner(),
  });
  assert.equal(parent.json().data.state, 'CANCELLED');
});

test('重启接续：换一个 server 实例，检查点在库里，工作流接着走', async () => {
  const store = new MemoryDocumentStore();
  const before = app(store);
  const workflow = await createWorkflow(before, {
    title: '重启也不能丢进度',
    steps: [
      { stepId: 'one', name: '第一步' },
      { stepId: 'two', name: '第二步', dependsOn: ['one'] },
    ],
  });
  const started = await tick(before, workflow.workflowId);
  assert.deepEqual(started.created, ['one']);

  // 模拟进程重启：旧实例不再使用，新实例共用同一份存储
  const after = app(store);
  const resumed = await tick(after, workflow.workflowId);
  assert.deepEqual(resumed.created, [], '第一步还在跑，重启后不该重复建');
  assert.equal(resumed.stepStates.one.status, 'RUNNING');

  await completeTask(after, resumed.stepStates.one.taskId ?? started.stepStates.one.taskId);
  const next = await tick(after, workflow.workflowId);
  assert.deepEqual(next.created, ['two'], '重启后照样能推进到第二步');
});
