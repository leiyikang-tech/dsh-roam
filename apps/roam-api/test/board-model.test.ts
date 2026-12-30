/**
 * 队列视图与甘特图的规则用例。
 *
 * 这两样都是"算给人看的"：算错了不会报错，只会让人看错。
 * 所以把口径钉死在用例里：谁算谁的任务、队列怎么排、甘特从哪算到哪。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildQueueView, buildGanttView, descendantsOf, nestReplies, ownerOf, visibleThread } from '../src/board-model.mjs';

const T0 = Date.parse('2026-12-30T10:00:00.000Z');
const hoursAgo = (hours: number) => new Date(T0 - hours * 3_600_000).toISOString();

const task = (overrides: Record<string, unknown> = {}) => ({
  taskId: 'task_1',
  title: '一个任务',
  state: 'QUEUED',
  priority: 'normal',
  assignee: 'alice',
  createdAt: hoursAgo(5),
  updatedAt: hoursAgo(5),
  ...overrides,
});

test('任务算谁的：认领人优先，其次归属人，都没有算未分配', () => {
  assert.equal(ownerOf({ taskId: 'a', title: '', state: 'QUEUED', assignee: 'alice', owner: 'bob' }), 'alice');
  assert.equal(ownerOf({ taskId: 'a', title: '', state: 'QUEUED', owner: 'bob' }), 'bob');
  assert.equal(ownerOf({ taskId: 'a', title: '', state: 'QUEUED' }), '(未分配)');
});

test('队列只收没结束的任务，终态不计入但在统计里', () => {
  const view = buildQueueView(
    [
      task({ taskId: 'open', state: 'RUNNING' }),
      task({ taskId: 'done', state: 'COMPLETED' }),
      task({ taskId: 'cancel', state: 'CANCELLED' }),
    ],
    T0,
  );
  const group = view.groups.find((item) => item.user === 'alice');
  assert.equal(group?.open, 1);
  assert.equal(group?.total, 3);
  assert.deepEqual(group?.queue.map((item) => item.taskId), ['open']);
  assert.equal(group?.byState.COMPLETED, 1);
});

test('队列排序：高优先级在前，同优先级放得越久越靠前', () => {
  const view = buildQueueView(
    [
      task({ taskId: 'low', priority: 'low', createdAt: hoursAgo(1) }),
      task({ taskId: 'high-old', priority: 'high', createdAt: hoursAgo(30) }),
      task({ taskId: 'normal', priority: 'normal', createdAt: hoursAgo(10) }),
      task({ taskId: 'high-new', priority: 'high', createdAt: hoursAgo(2) }),
    ],
    T0,
  );
  assert.deepEqual(
    view.groups[0].queue.map((item) => item.taskId),
    ['high-old', 'high-new', 'normal', 'low'],
  );
});

test('每人一组，按在办数量排，用户列表与分组一致', () => {
  const view = buildQueueView(
    [
      task({ taskId: 'a1', assignee: 'alice' }),
      task({ taskId: 'a2', assignee: 'alice' }),
      task({ taskId: 'b1', assignee: 'bob' }),
    ],
    T0,
  );
  assert.deepEqual(view.users, ['alice', 'bob']);
  assert.equal(view.groups[0].open, 2);
  assert.equal(view.groups[1].open, 1);
});

test('逾期任务被标出来（有截止时间且已过）', () => {
  const view = buildQueueView(
    [
      task({ taskId: 'overdue', dueAt: hoursAgo(1) }),
      task({ taskId: 'future', dueAt: new Date(T0 + 3_600_000).toISOString() }),
      task({ taskId: 'none' }),
    ],
    T0,
  );
  const byId = Object.fromEntries(view.groups[0].queue.map((item) => [item.taskId, item]));
  assert.equal(byId.overdue.overdue, true);
  assert.equal(byId.future.overdue, false);
  assert.equal(byId.none.overdue, false);
});

test('甘特：认领过的从认领时间起算，没认领的从创建时间起算', () => {
  const view = buildGanttView(
    [
      task({ taskId: 'claimed', claimedAt: hoursAgo(4), updatedAt: hoursAgo(1) }),
      task({ taskId: 'created-only', createdAt: hoursAgo(6), updatedAt: hoursAgo(2) }),
    ],
    { from: T0 - 8 * 3_600_000, to: T0 },
  );
  const claimed = view.bars.find((bar) => bar.taskId === 'claimed');
  const createdOnly = view.bars.find((bar) => bar.taskId === 'created-only');
  assert.equal(claimed?.startField, 'claimedAt');
  assert.equal(createdOnly?.startField, 'createdAt');
  assert.equal(claimed?.start, hoursAgo(4));
  assert.equal(createdOnly?.start, hoursAgo(6));
});

test('甘特：未结束的任务画到"现在"，终态画到更新时间', () => {
  const view = buildGanttView(
    [
      task({ taskId: 'running', state: 'RUNNING', claimedAt: hoursAgo(3) }),
      task({ taskId: 'done', state: 'COMPLETED', claimedAt: hoursAgo(5), updatedAt: hoursAgo(2) }),
    ],
    { from: T0 - 6 * 3_600_000, to: T0 },
  );
  const running = view.bars.find((bar) => bar.taskId === 'running');
  const done = view.bars.find((bar) => bar.taskId === 'done');
  assert.equal(running?.endField, 'now');
  assert.equal(done?.endField, 'updatedAt');
  assert.equal(done?.end, hoursAgo(2));
});

test('甘特的横向位置在 0–100% 之间，宽度为正', () => {
  const view = buildGanttView(
    [task({ taskId: 'x', claimedAt: hoursAgo(5), updatedAt: hoursAgo(1) })],
    { from: T0 - 6 * 3_600_000, to: T0 },
  );
  const bar = view.bars[0];
  assert.ok(bar.left >= 0 && bar.left <= 100, `left 越界：${bar.left}`);
  assert.ok(bar.width > 0 && bar.width <= 100, `width 越界：${bar.width}`);
  assert.ok(bar.left + bar.width <= 100.5, `右端越界：${bar.left + bar.width}`);
});

test('甘特按人分组：同一人的任务排在一起', () => {
  const view = buildGanttView(
    [
      task({ taskId: 'b1', assignee: 'bob', createdAt: hoursAgo(1) }),
      task({ taskId: 'a1', assignee: 'alice', createdAt: hoursAgo(2) }),
      task({ taskId: 'b2', assignee: 'bob', createdAt: hoursAgo(3) }),
    ],
    { to: T0 },
  );
  assert.deepEqual(view.bars.map((bar) => bar.taskId), ['a1', 'b2', 'b1']);
  assert.deepEqual(view.users, ['alice', 'bob']);
});

test('甘特超出上限时给出被裁掉的条数，不静默丢弃', () => {
  const tasks = Array.from({ length: 5 }, (_, index) => task({ taskId: `t${index}`, createdAt: hoursAgo(index + 1) }));
  const view = buildGanttView(tasks, { to: T0, limit: 3 });
  assert.equal(view.bars.length, 3);
  assert.equal(view.clipped, 2);
});

test('甘特可以只看某个人', () => {
  const view = buildGanttView(
    [task({ taskId: 'a', assignee: 'alice' }), task({ taskId: 'b', assignee: 'bob' })],
    { to: T0, user: 'bob' },
  );
  assert.deepEqual(view.bars.map((bar) => bar.taskId), ['b']);
});

// ---------------------------------------------------------------- 讨论的回复关系

const entry = (seq: number, replyTo: string | null = null) => ({ entryId: `e${seq}`, seq, replyTo });

test('回复挂到被回复那条下面，而不是排到最后', () => {
  const nodes = nestReplies([entry(1), entry(2), entry(3, 'e1')]);
  assert.deepEqual(nodes.map((node) => node.entry.seq), [1, 3, 2]);
  assert.equal(nodes[1].depth, 1);
  assert.equal(nodes[1].parentSeq, 1);
  assert.equal(nodes[1].orphan, false);
});

test('回复的回复：深度继续加，链不串行', () => {
  const nodes = nestReplies([entry(1), entry(2, 'e1'), entry(3, 'e2'), entry(4)]);
  const third = nodes.find((node) => node.entry.seq === 3);
  assert.equal(third?.depth, 2);
  assert.equal(third?.parentSeq, 2);
  assert.deepEqual(nodes.map((node) => node.entry.seq), [1, 2, 3, 4]);
});

test('被回复的那条不在本页：当根节点但标出来，不静默丢', () => {
  const nodes = nestReplies([entry(5, 'e999')]);
  assert.equal(nodes.length, 1);
  assert.equal(nodes[0].depth, 0);
  assert.equal(nodes[0].orphan, true);
});

test('同层按序号排，不按返回顺序', () => {
  const nodes = nestReplies([entry(3, 'e1'), entry(1), entry(2, 'e1')]);
  assert.deepEqual(nodes.map((node) => node.entry.seq), [1, 2, 3]);
});

test('互相回复（环）也只渲染一次，不会丢条目', () => {
  const nodes = nestReplies([entry(1, 'e2'), entry(2, 'e1')]);
  assert.equal(nodes.length, 2);
  assert.deepEqual([...new Set(nodes.map((node) => node.entry.seq))].sort(), [1, 2]);
});

test('自己回复自己也只算一条', () => {
  const nodes = nestReplies([entry(1, 'e1')]);
  assert.equal(nodes.length, 1);
  assert.equal(nodes[0].depth, 0);
});

// ---------------------------------------------------------------- 折叠（BBS 的"展开 N 条回复"）

test('子孙计数：只数挂在它下面的，不数自己', () => {
  const nodes = nestReplies([entry(1), entry(2, 'e1'), entry(3, 'e2'), entry(4)]);
  assert.equal(descendantsOf(nodes, 1), 2);
  assert.equal(descendantsOf(nodes, 2), 1);
  assert.equal(descendantsOf(nodes, 4), 0);
});

test('收起父层：父还在，子孙都不出现', () => {
  const nodes = nestReplies([entry(1), entry(2, 'e1'), entry(3, 'e2'), entry(4)]);
  const visible = visibleThread(nodes, new Set(['1']));
  assert.deepEqual(visible.map((node) => node.entry.seq), [1, 4]);
});

test('收起中间层：只影响它下面的，不影响它的兄弟', () => {
  const nodes = nestReplies([entry(1), entry(2, 'e1'), entry(3, 'e1'), entry(4, 'e2')]);
  const visible = visibleThread(nodes, new Set(['2']));
  assert.deepEqual(visible.map((node) => node.entry.seq), [1, 2, 3]);
});

test('不收起时全都在', () => {
  const nodes = nestReplies([entry(1), entry(2, 'e1')]);
  assert.equal(visibleThread(nodes, new Set()).length, 2);
});

test('父楼层已被删：给一个占位楼层接住回复，而不是丢到末尾', () => {
  const nodes = nestReplies([
    { entryId: 'e4', seq: 4, replyTo: 'gone', replyToSeq: 2 },
    { entryId: 'e5', seq: 5, replyTo: null },
  ]);
  // #2 的占位排在 #4 该在的位置（顺序是 2 然后 4），#5 是独立楼层
  assert.deepEqual(nodes.map((node) => [node.entry.seq, node.depth, node.placeholder]), [[2, 0, true], [4, 1, false], [5, 0, false]]);
});

test('replyToSeq 指向本页已有的楼层时不造占位', () => {
  const nodes = nestReplies([
    { entryId: 'e1', seq: 1 },
    { entryId: 'e3', seq: 3, replyTo: 'e1', replyToSeq: 1 },
  ]);
  assert.equal(nodes.filter((node) => node.placeholder).length, 0);
  assert.deepEqual(nodes.map((node) => node.entry.seq), [1, 3]);
});
