// @ts-nocheck
// 画布服务是 .mjs（无类型声明），测试直接用 node:test 跑运行时行为，故在此关闭类型检查。
/**
 * 画布测试：布局稳定性、状态分列、空账本、HTTP 路由。
 * 不断言像素，只断言"画布能拿到正确的数据模型"。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCanvasServer, toBoard } from '../server.mjs';

const NOW = new Date('2026-12-27T00:00:00.000Z');

function ledger(): any {
  return {
    schemaVersion: 1,
    tasks: {
      task_a: { taskId: 'task_a', title: '接入审批', state: 'QUEUED', priority: 'high', createdAt: '2026-12-26T01:00:00.000Z', updatedAt: '2026-12-26T01:00:00.000Z' },
      task_b: { taskId: 'task_b', title: '画布原型', state: 'RUNNING', createdAt: '2026-12-26T02:00:00.000Z', updatedAt: '2026-12-26T03:00:00.000Z', lastNote: '画到第二屏' },
      task_c: { taskId: 'task_c', title: '等评审', state: 'WAITING', createdAt: '2026-12-26T03:00:00.000Z' },
      task_d: { taskId: 'task_d', title: '已完成', state: 'COMPLETED', createdAt: '2026-12-26T04:00:00.000Z' },
    },
    bindings: {},
  };
}

test('按状态分列，列内按创建时间排序，坐标稳定', () => {
  const board = toBoard(ledger(), NOW);
  assert.equal(board.tasks.length, 4);
  assert.equal(board.generatedAt, NOW.toISOString());

  const queued = board.tasks.find((t) => t.id === 'task_a');
  const running = board.tasks.find((t) => t.id === 'task_b');
  const waiting = board.tasks.find((t) => t.id === 'task_c');
  assert.ok(queued && running && waiting);

  // QUEUED 在第 0 列、RUNNING 第 1 列、WAITING 第 2 列
  assert.equal(queued.x, 40);
  assert.equal(running.x, 40 + (220 + 24));
  assert.equal(waiting.x, 40 + 2 * (220 + 24));
  // 同列第一行的 y 相同
  assert.equal(queued.y, 90);
  assert.equal(queued.h, 84);
  assert.equal(queued.w, 220);
});

test('同列多个任务纵向排列，不重叠', () => {
  const data = ledger();
  data.tasks.task_e = { taskId: 'task_e', title: '第二个待办', state: 'QUEUED', createdAt: '2026-12-26T05:00:00.000Z' };
  const board = toBoard(data, NOW);
  const queued = board.tasks.filter((t) => t.state === 'QUEUED').sort((a: any, b: any) => a.y - b.y);
  assert.equal(queued.length, 2);
  assert.equal(queued[0].y, 90);
  assert.equal(queued[1].y, 90 + 96);
  assert.ok(queued[1].y > queued[0].y + queued[0].h);
});

test('空账本与缺失账本都返回空板，不抛错', () => {
  assert.deepEqual(toBoard({ tasks: {}, bindings: {} }, NOW).tasks, []);
  assert.deepEqual(toBoard(null, NOW).tasks, []);
  assert.deepEqual(toBoard({}, NOW).tasks, []);
});

test('未知状态归入 QUEUED 列（不让任务消失）', () => {
  const data = ledger();
  data.tasks.task_x = { taskId: 'task_x', title: '奇怪状态', state: 'WEIRD' };
  const board = toBoard(data, NOW);
  assert.equal(board.tasks.find((t: any) => t.id === 'task_x').state, 'QUEUED');
});

test('HTTP：/ 返回画布页，/api/board 返回数据，未知路径 404', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'roam-canvas-'));
  const ledgerPath = join(dir, 'tasks.json');
  await writeFile(ledgerPath, JSON.stringify(ledger()), 'utf8');

  const server = createCanvasServer({ ledgerPath, now: () => NOW });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  const base = `http://127.0.0.1:${port}`;

  const page = await fetch(`${base}/`);
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-type') ?? '', /text\/html/);
  const html = await page.text();
  assert.match(html, /id="canvas"/);
  assert.match(html, /worldToScreen/);
  assert.match(html, /['\"]wheel['\"]/);

  const boardResponse = await fetch(`${base}/api/board`);
  assert.equal(boardResponse.status, 200);
  const board = (await boardResponse.json()) as { tasks: Array<{ id: string }>; generatedAt: string };
  assert.equal(board.tasks.length, 4);
  assert.equal(board.generatedAt, NOW.toISOString());

  const health = await fetch(`${base}/healthz`);
  assert.equal(((await health.json()) as { status: string }).status, 'ok');

  const missing = await fetch(`${base}/nope`);
  assert.equal(missing.status, 404);

  server.closeAllConnections?.();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});
