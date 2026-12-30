/**
 * 测试数据清理的规则用例。
 *
 * 删除不可逆，所以规则本身要被钉住：宁可少删，也不能误删还在跑的任务、真实任务，
 * 更不能删"来路不明"（没有来源）或别人建的任务。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { planPurge, DEFAULT_PATTERNS, DEFAULT_SOURCES, TERMINAL_STATES } from '../src/purge-plan.ts';

const task = (overrides: Partial<Parameters<typeof planPurge>[0][number]> = {}) => ({
  taskId: 'task_1',
  title: 'UI 验收 10:00：任务板',
  state: 'COMPLETED',
  source: 'ui-acceptance',
  createdBy: 'dsh:desktop:JA093188',
  createdAt: '2026-12-30T02:00:00.000Z',
  parentTaskId: null,
  ...overrides,
});

test('来源未知（没有 source）一律不删——这是防止删别人的第一道门', () => {
  const plan = planPurge([task({ taskId: 'nosource', source: undefined })]);
  assert.deepEqual(plan.remove, []);
  assert.match(plan.keep[0].reason, /来源未知/);
});

test('真实渠道建的任务不删（dsh / web / a2a / api 都不在默认白名单里）', () => {
  for (const source of ['dsh', 'web', 'a2a', 'api']) {
    const plan = planPurge([task({ taskId: source, source, title: 'UI 验收 别人建的' })]);
    assert.deepEqual(plan.remove, [], `${source} 不该被删`);
    assert.match(plan.keep[0].reason, /不在允许清单/);
  }
  assert.ok(!DEFAULT_SOURCES.includes('dsh' as never));
  assert.ok(!DEFAULT_SOURCES.includes('web' as never));
});

test('自己造的测试来源会删（probe / e2e / selftest / ui-acceptance）', () => {
  const plan = planPurge(DEFAULT_SOURCES.map((source) => task({ taskId: `t-${source}`, source })));
  assert.equal(plan.remove.length, DEFAULT_SOURCES.length);
});

test('只删终态：待办/进行中再像测试也不删', () => {
  const plan = planPurge([
    task({ taskId: 'a', state: 'COMPLETED' }),
    task({ taskId: 'b', state: 'CANCELLED' }),
    task({ taskId: 'c', state: 'FAILED' }),
    task({ taskId: 'd', state: 'QUEUED' }),
    task({ taskId: 'e', state: 'RUNNING' }),
    task({ taskId: 'f', state: 'WAITING' }),
  ]);
  assert.deepEqual(plan.remove.map((item) => item.taskId), ['a', 'b', 'c']);
  assert.deepEqual([...TERMINAL_STATES], ['COMPLETED', 'CANCELLED', 'FAILED']);
});

test('只删像测试的：标题正常的测试来源任务也留着', () => {
  const plan = planPurge([
    task({ taskId: 'test', title: '控制面自检 15:04:14' }),
    task({ taskId: 'real', title: '给客户出的接口清单' }),
  ]);
  assert.deepEqual(plan.remove.map((item) => item.taskId), ['test']);
});

test('默认规则覆盖前几轮攒下来的那几类痕迹', () => {
  const titles = ['UI 验收 07:04：任务板与讨论抽屉', 'UI 新建：点出来的一条', '控制面自检 15:01', '共享板探针 08:40', '真库链路', '压测 1', '诊断 2'];
  for (const title of titles) {
    assert.ok(DEFAULT_PATTERNS.some((pattern) => pattern.test(title)), `默认规则应该认得出：${title}`);
  }
});

test('--created-by 进一步收窄：只删自己建的', () => {
  const plan = planPurge(
    [task({ taskId: 'mine' }), task({ taskId: 'other', createdBy: 'peer:agent:B' })],
    { createdBy: 'dsh:desktop:JA093188' },
  );
  assert.deepEqual(plan.remove.map((item) => item.taskId), ['mine']);
  assert.match(plan.keep[0].reason, /不是 dsh:desktop/);
});

test('有子任务要留时，父任务不能单独删', () => {
  const plan = planPurge([
    task({ taskId: 'parent', title: 'UI 验收 父' }),
    task({ taskId: 'child-keep', source: 'dsh', parentTaskId: 'parent', title: '真实子任务', state: 'QUEUED' }),
  ]);
  assert.deepEqual(plan.remove, []);
  assert.match(plan.keep.find((item) => item.taskId === 'parent')?.reason ?? '', /有子任务要保留/);
});

test('子任务也在删除集合里时，父子一起删', () => {
  const plan = planPurge([
    task({ taskId: 'parent', title: 'UI 验收 父' }),
    task({ taskId: 'child', parentTaskId: 'parent', title: 'UI 验收 子' }),
  ]);
  assert.deepEqual(plan.remove.map((item) => item.taskId).sort(), ['child', 'parent']);
});

test('--protect 点名保护优先级最高', () => {
  const plan = planPurge([task({ taskId: 'keep-me' })], { protect: ['keep-me'] });
  assert.deepEqual(plan.remove, []);
  assert.equal(plan.keep[0].reason, '被显式保护');
});

test('--before 只删这个时间之前的', () => {
  const plan = planPurge(
    [
      task({ taskId: 'old', createdAt: '2026-12-30T01:00:00.000Z' }),
      task({ taskId: 'new', createdAt: '2026-12-30T05:00:00.000Z' }),
    ],
    { before: '2026-12-30T03:00:00.000Z' },
  );
  assert.deepEqual(plan.remove.map((item) => item.taskId), ['old']);
});

test('--max 防手抖：超出的不删并说明原因', () => {
  const tasks = Array.from({ length: 5 }, (_, index) => task({ taskId: `t${index}` }));
  const plan = planPurge(tasks, { max: 2 });
  assert.equal(plan.remove.length, 2);
  assert.equal(plan.keep.filter((item) => item.reason.includes('超过上限')).length, 3);
});

test('自定义来源白名单：只想清 selftest 时，probe 也不动', () => {
  const plan = planPurge([task({ taskId: 'p', source: 'probe' }), task({ taskId: 's', source: 'selftest' })], {
    sources: ['selftest'],
  });
  assert.deepEqual(plan.remove.map((item) => item.taskId), ['s']);
});
