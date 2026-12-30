/**
 * 共享看板的"数字自洽"用例。
 *
 * 真实问题（2026-12-30）：板子上有 25 条任务，roam_diagnostics 却写"远端 1 个"，
 * 列表头部写"共 15 个任务：已完成 4、待办 2"（总数来自合并、分状态来自本地）。
 * 根源是统计时用了**显示用**的 limit 取对端数据，而且 counts 只算本地。
 * 这两条用例钉住：合并后的总数与分状态必须一致，且对端条数不受显示 limit 影响。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const IMPL = join(import.meta.dirname, '..', 'impl', 'v1.js');

async function loadFresh() {
  return import(`${pathToFileURL(IMPL).href}?t=${Date.now()}${Math.random()}`);
}

function makeHost(remoteTasks) {
  const registered = new Map();
  const ctx = {
    tools: { register: (def) => { registered.set(def.name, def); return () => {}; } },
    on: () => () => {},
    effect: (fn) => fn(),
    inject: () => {},
    logger: { info() {}, warn() {}, error() {} },
    webServer: { register: () => () => {} },
  };
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes('/api/roam/v1/tasks')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({ data: { items: remoteTasks, nextCursor: undefined, hasMore: false } }),
      };
    }
    return { ok: true, status: 200, json: async () => ({ data: {} }) };
  };
  return { ctx, registered };
}

async function setup() {
  const home = await mkdtemp(join(tmpdir(), 'roam-board-count-'));
  process.env.DSH_HOME = home;
  await writeFile(join(home, 'roam-ledger.json'), JSON.stringify({ tasks: {}, bindings: {}, outbox: [] }), 'utf8');
  process.env.ROAM_API_URL = 'http://peer.test';
  process.env.ROAM_API_TOKEN = 'token';
  return home;
}

const remoteTask = (i, state) => ({
  taskId: `task_remote_${i}`,
  title: `远端任务 ${i}`,
  goal: 'g',
  state,
  priority: 'normal',
  version: 1,
  createdAt: '2026-12-30T00:00:00.000Z',
  updatedAt: `2026-12-30T00:00:${String(i).padStart(2, '0')}.000Z`,
  deviceId: 'PEER-001',
  tenantId: 'tenant-default',
});

test('25 条远端任务：列表总数与分状态一致，且远端计数不受显示 limit 影响', async () => {
  await setup();
  const tasks = [
    ...Array.from({ length: 12 }, (_, i) => remoteTask(i, 'QUEUED')),
    ...Array.from({ length: 6 }, (_, i) => remoteTask(100 + i, 'COMPLETED')),
    ...Array.from({ length: 4 }, (_, i) => remoteTask(200 + i, 'CANCELLED')),
    ...Array.from({ length: 2 }, (_, i) => remoteTask(300 + i, 'FAILED')),
    remoteTask(400, 'PAUSED'),
  ];
  const { ctx, registered } = makeHost(tasks);
  const impl = await loadFresh();
  await impl.apply(ctx);

  const def = registered.get('roam_task_list');
  const out = await def.execute({ limit: 5 }, { agent: { session: { id: 's1' } } });

  assert.equal(out.total, 25, `总数应为 25，实际 ${out.total}`);
  const sum = Object.values(out.counts).reduce((a, b) => a + b, 0);
  assert.equal(sum, out.total, `分状态之和应等于总数：counts=${JSON.stringify(out.counts)} total=${out.total}`);
  assert.equal(out.counts.QUEUED, 12);
  assert.equal(out.counts.COMPLETED, 6);
  assert.equal(out.board.remoteCount, 25, `远端条数不能因为 limit=5 变成 5，实际 ${out.board.remoteCount}`);
  assert.equal(out.items.length, 5, '显示仍然按 limit 截断');
  assert.equal(out.counts.QUEUED, 12, '待办数必须来自合并后的真实数据');
});
