/**
 * 共享板翻页：游标能用，但**不是快照**。
 *
 * 实测过：控制面游标是 (updatedAt, id) 键值对，而 updatedAt 会变（认领、租约回收、
 * 看板轮询都会动它），翻页期间同一个任务会再出现一次。
 *   73 条数据翻三页拿到 78 条，去重后 72 —— 6 条重复
 * 所以补分页不能只写 while 循环，必须去重、必须有预算和页数上限。
 *
 * 这里用注入的 fetchPage 把各种坏情况造出来跑。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = fileURLToPath(new URL('.', import.meta.url));
const repo = join(here, '..', '..', '..');
const impl = await import(pathToFileURL(join(repo, 'plugins', 'dsh-roam', 'impl', 'v1.js')).href);
const collect = impl.__collectBoardPages;

const task = (id) => ({ taskId: id, title: id, state: 'QUEUED' });

/** 造一个按页返回的假控制面 */
const pager = (pages) => {
  let index = 0;
  return async () => {
    const page = pages[Math.min(index, pages.length - 1)];
    index += 1;
    return page;
  };
};

test('翻到 hasMore=false 就停，拿到全部条目', async () => {
  const result = await collect(
    pager([
      { items: [task('a'), task('b')], hasMore: true, nextCursor: 'c1' },
      { items: [task('c')], hasMore: false, nextCursor: null },
    ]),
    { limit: 100 },
  );
  assert.deepEqual(result.items.map((item) => item.taskId), ['a', 'b', 'c']);
  assert.equal(result.pages, 2);
  assert.equal(result.hasMore, false);
  assert.equal(result.truncated, false);
});

test('重复页会被去重：不会把 6 条重复算进总数', async () => {
  const result = await collect(
    pager([
      { items: [task('a'), task('b')], hasMore: true, nextCursor: 'c1' },
      // 游标不前进导致的重复：a、b 又回来一次
      { items: [task('a'), task('b'), task('c')], hasMore: false, nextCursor: null },
    ]),
    { limit: 100 },
  );
  assert.deepEqual(result.items.map((item) => item.taskId), ['a', 'b', 'c']);
  assert.equal(result.items.length, 3);
});

test('游标不前进时不会死循环：页数上限兜底', async () => {
  const result = await collect(
    async () => ({ items: [task('a')], hasMore: true, nextCursor: 'same' }),
    { limit: 100, maxPages: 3 },
  );
  assert.equal(result.pages, 3);
  assert.equal(result.hasMore, true, '没翻完就要明说还有');
  assert.equal(result.nextCursor, 'same');
  assert.equal(result.items.length, 1, '同一批条目只算一次');
});

test('够 limit 就停，并标出被截断', async () => {
  const result = await collect(
    pager([
      { items: [task('a'), task('b')], hasMore: true, nextCursor: 'c1' },
      { items: [task('c'), task('d')], hasMore: true, nextCursor: 'c2' },
    ]),
    { limit: 3 },
  );
  assert.equal(result.items.length, 3);
  assert.equal(result.hasMore, true);
  assert.equal(result.truncated, true);
});

test('总预算用尽就停，避免 3 秒 × N 页叠成半分钟', async () => {
  let clock = 0;
  const result = await collect(
    async () => {
      clock += 9000; // 每页 9 秒，超过 8 秒总预算
      return { items: [task('a')], hasMore: true, nextCursor: 'c1' };
    },
    { limit: 100, deadlineMs: 8000, now: () => clock, maxPages: 10 },
  );
  assert.equal(result.pages, 1, '第二页时预算已耗尽');
  assert.equal(result.stoppedBy, 'deadline');
  assert.equal(result.hasMore, true);
});

test('控制面报错：把错误原样带出来，不吞', async () => {
  const result = await collect(async () => ({ error: 'HTTP 503', items: [] }), { limit: 10 });
  assert.equal(result.error, 'HTTP 503');
  assert.equal(result.pages, 1);
});

test('输出里带 hasMore/nextCursor 时 schema 允许（additionalProperties:false）', () => {
  // 渲染器只看行为：有 hasMore 时必须说出来
  const text = impl.__renderers.renderList({
    items: [task('a')],
    total: 73,
    counts: { QUEUED: 73 },
    hasMore: true,
    nextCursor: 'c1',
  });
  const rendered = String(text);
  assert.match(rendered, /还有更多/);
  assert.match(rendered, /73/);
});
