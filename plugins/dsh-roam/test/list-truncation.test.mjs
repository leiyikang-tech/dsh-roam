/**
 * 两条列任务的入口必须说一样的话。
 *
 * 踩过的坑（0.1.54 → 0.1.55）：分页只补了 listBoard（HTTP 面 GET /tasks），
 * 而工具 roam_task_list 走的是另一份 listTasks，于是工具里依旧静默截断、
 * 不显示「还有更多」。用户在别的机器上一眼就看出来了。
 *
 * 现在两份实现合并成 presentBoardPage 一份，这里钉住三件事：
 *   1) 超过 limit 时，工具输出必须带 hasMore
 *   2) 不超 limit 时不能画蛇添足
 *   3) 两条路径对同一批数据给出相同的 total / hasMore / items 数量
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';

const here = fileURLToPath(new URL('.', import.meta.url));
const repo = join(here, '..', '..', '..');
const implPath = join(repo, 'plugins', 'dsh-roam', 'impl', 'v1.js');

/** 每次用独立的 DSH_HOME，避免读到真账本 */
async function withLedger(taskCount, run) {
  const home = mkdtempSync(join(tmpdir(), 'roam-list-'));
  const previous = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  try {
    const tasks = {};
    for (let index = 0; index < taskCount; index += 1) {
      const id = `task_${String(index).padStart(4, '0')}`;
      tasks[id] = {
        taskId: id,
        title: `任务 ${index}`,
        state: index % 2 === 0 ? 'QUEUED' : 'RUNNING',
        priority: 'normal',
        createdAt: new Date(Date.UTC(2026, 0, 1, 0, index)).toISOString(),
        updatedAt: new Date(Date.UTC(2026, 0, 1, 0, index)).toISOString(),
        version: 1,
      };
    }
    mkdirSync(join(home, 'roam-ledger'), { recursive: true });
    writeFileSync(join(home, 'roam-ledger', 'tasks.json'), JSON.stringify({ schemaVersion: 1, tasks, clientKeys: {}, bindings: {}, outbox: [], idMap: {} }), 'utf8');
    // 不配置远端：只验本地这条路径的分页语义
    delete process.env.ROAM_API_URL;
    const impl = await import(`${pathToFileURL(implPath).href}?case=${taskCount}`);
    return await run(impl);
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previous;
    rmSync(home, { recursive: true, force: true });
  }
}

test('工具路径：超过 limit 必须带 hasMore，并从渲染里说出来', async () => {
  await withLedger(30, async (impl) => {
    const result = await impl.__listTasks({ limit: 5 });
    assert.equal(result.items.length, 5);
    assert.equal(result.total, 30);
    assert.equal(result.hasMore, true, `工具输出要标出还有更多：${JSON.stringify({ ...result, items: result.items.length })}`);

    const rendered = String(impl.__renderers.renderList(result));
    assert.match(rendered, /还有更多/);
    assert.match(rendered, /30/);
  });
});

test('工具路径：没超过 limit 时不能说"还有更多"', async () => {
  await withLedger(3, async (impl) => {
    const result = await impl.__listTasks({ limit: 20 });
    assert.equal(result.items.length, 3);
    assert.equal(result.hasMore, undefined);
    const rendered = String(impl.__renderers.renderList(result));
    assert.ok(!/还有更多/.test(rendered), `不该说还有更多：\n${rendered}`);
  });
});

test('两条入口说法一致：total / hasMore / items 数量必须相同', async () => {
  await withLedger(30, async (impl) => {
    const viaTool = await impl.__listTasks({ limit: 5 });
    const viaHttp = await impl.__listBoard({ limit: 5 });
    assert.equal(viaTool.total, viaHttp.total, '总数要一致');
    assert.equal(viaTool.hasMore, viaHttp.hasMore, '截断标记要一致');
    assert.equal(viaTool.items.length, viaHttp.items.length, '返回条数要一致');
    assert.deepEqual(
      viaTool.items.map((task) => task.taskId),
      viaHttp.items.map((task) => task.taskId),
      '顺序也要一致，否则"工具说 A、面板说 B"',
    );
  });
});

test('截断时计数仍然按全量算，不能只数这一页', async () => {
  await withLedger(30, async (impl) => {
    const result = await impl.__listTasks({ limit: 5 });
    const sum = Object.values(result.counts).reduce((acc, value) => acc + value, 0);
    assert.equal(sum, 30, `counts 应是全量统计，实际 ${JSON.stringify(result.counts)}`);
  });
});
