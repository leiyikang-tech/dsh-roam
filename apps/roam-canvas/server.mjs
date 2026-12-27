#!/usr/bin/env node
/**
 * 画布服务：静态页 + 只读 board JSON。
 * 数据源默认读插件的账本（%APPDATA%\dsh-desktop\harness\roam-ledger\tasks.json），
 * 可用 ROAM_LEDGER 覆盖；没有账本时返回空板而不是报错。
 *
 *   node apps/roam-canvas/server.mjs            # http://127.0.0.1:7799
 */
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const DEFAULT_LEDGER = join(
  process.env.APPDATA ?? process.env.HOME ?? '.',
  'dsh-desktop',
  'harness',
  'roam-ledger',
  'tasks.json',
);

const COLUMN_ORDER = ['QUEUED', 'RUNNING', 'WAITING', 'PAUSED', 'COMPLETED', 'FAILED', 'CANCELLED'];
const CARD = { w: 220, h: 84, gapX: 24, gapY: 96 };

export async function readLedger(path = process.env.ROAM_LEDGER ?? DEFAULT_LEDGER) {
  try {
    const raw = await readFile(path, 'utf8');
    return JSON.parse(raw);
  } catch {
    return { tasks: {}, bindings: {} };
  }
}

/** 稳定布局：按状态分列，列内按创建时间排序；纯函数，便于测试 */
export function toBoard(ledger, now = new Date()) {
  const tasks = Object.values(ledger?.tasks ?? {}).filter((task) => task && task.taskId);
  const byState = new Map(COLUMN_ORDER.map((state) => [state, []]));
  for (const task of tasks) {
    const state = COLUMN_ORDER.includes(task.state) ? task.state : 'QUEUED';
    byState.get(state).push(task);
  }

  const placed = [];
  COLUMN_ORDER.forEach((state, columnIndex) => {
    const column = byState.get(state).sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
    column.forEach((task, rowIndex) => {
      placed.push({
        id: task.taskId,
        title: String(task.title ?? '(无标题)'),
        state,
        priority: task.priority ?? null,
        goal: task.goal ?? null,
        lastNote: task.lastNote ?? null,
        updatedAt: task.updatedAt ?? null,
        createdAt: task.createdAt ?? null,
        x: 40 + columnIndex * (CARD.w + CARD.gapX),
        y: 90 + rowIndex * CARD.gapY,
        w: CARD.w,
        h: CARD.h,
      });
    });
  });

  const edges = Object.values(ledger?.bindings ?? {})
    .map((binding) => binding?.taskId)
    .filter(Boolean)
    .slice(0, 0)
    .map((id) => ({ from: id, to: id }));

  return { tasks: placed, edges, generatedAt: now.toISOString(), source: 'roam-ledger' };
}

export function createCanvasServer(options = {}) {
  const ledgerPath = options.ledgerPath ?? process.env.ROAM_LEDGER ?? DEFAULT_LEDGER;
  return createServer(async (req, res) => {
    const url = new URL(String(req.url), 'http://127.0.0.1');
    if (url.pathname === '/healthz') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok' }));
      return;
    }
    if (url.pathname === '/api/board') {
      const ledger = await readLedger(ledgerPath);
      const board = toBoard(ledger, options.now ? options.now() : new Date());
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(JSON.stringify(board));
      return;
    }
    if (url.pathname === '/' || url.pathname === '/index.html') {
      try {
        const html = await readFile(join(here, 'index.html'), 'utf8');
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(html);
      } catch (error) {
        res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
        res.end(`读取页面失败：${error.message}`);
      }
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'not found' }));
  });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT ?? 7799);
  createCanvasServer().listen(port, '127.0.0.1', () => {
    console.log(`DSH Roam 画布：http://127.0.0.1:${port}`);
    console.log(`数据源：${process.env.ROAM_LEDGER ?? DEFAULT_LEDGER}`);
  });
}
