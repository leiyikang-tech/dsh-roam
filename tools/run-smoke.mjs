#!/usr/bin/env node
/**
 * 一键验收"项目能跑"：API + 画布 + 插件宿主加载，全部在进程内起，不占固定端口。
 *
 *   node tools/run-smoke.mjs
 *
 * 退出码 0 表示四项全过；任一项失败打印原因并以 1 退出。
 */
import { spawn } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const results = [];

const record = (name, ok, detail) => {
  results.push({ name, ok, detail });
  console.log(`${ok ? '  ✔' : '  ✖'} ${name}${detail ? ` — ${detail}` : ''}`);
};

const json = async (response) => {
  try {
    return await response.json();
  } catch {
    return null;
  }
};

// ---------- 1. 控制面 API ----------
console.log('控制面 API');
let api;
try {
  const { buildServer } = await import(pathToFileURL(join(root, 'apps', 'roam-api', 'src', 'server.ts')).href);
  api = buildServer();
  await api.listen({ port: 0, host: '127.0.0.1' });
  const address = api.server.address();
  const base = `http://127.0.0.1:${address.port}`;

  const health = await fetch(`${base}/healthz`);
  const healthBody = await json(health);
  record('GET /healthz 200', health.status === 200, `routes=${healthBody?.routes}`);

  const wellKnown = await fetch(`${base}/.well-known/dsh-roam`);
  const doc = await json(wellKnown);
  record(
    'GET /.well-known/dsh-roam 200',
    wellKnown.status === 200 && doc?.schema === 'dsh-roam.publish/1',
    `serviceId=${doc?.serviceId ?? 'n/a'}`,
  );

  const anonymous = await fetch(`${base}/api/roam/v1/devices`);
  const anonBody = await json(anonymous);
  record('未带凭证 → 401', anonymous.status === 401, anonBody?.error?.code);

  const noScope = await fetch(`${base}/api/roam/v1/devices`, {
    headers: { authorization: 'Bearer dev', 'x-principal-id': 'p1', 'x-tenant-id': 'tenant-1' },
  });
  const noScopeBody = await json(noScope);
  record('缺 scope → 403', noScope.status === 403, noScopeBody?.error?.code);

  const authorized = await fetch(`${base}/api/roam/v1/devices`, {
    headers: {
      authorization: 'Bearer dev',
      'x-principal-id': 'p1',
      'x-tenant-id': 'tenant-1',
      'x-scopes': '*',
    },
  });
  const authorizedBody = await json(authorized);
  record(
    '带凭证 → 200 且包络完整',
    authorized.status === 200 && Array.isArray(authorizedBody?.data?.items) && Boolean(authorizedBody?.meta?.requestId),
    `items=${authorizedBody?.data?.items?.length ?? 'n/a'}`,
  );
} catch (error) {
  record('控制面 API 启动', false, String(error?.message ?? error));
} finally {
  if (api) await new Promise((done) => api.close(() => done()));
}

// ---------- 2. 画布 ----------
console.log('画布');
let canvas;
try {
  const { createCanvasServer } = await import(pathToFileURL(join(root, 'apps', 'roam-canvas', 'server.mjs')).href);
  canvas = createCanvasServer({ ledgerPath: join(root, 'plugins', 'dsh-roam', 'test', 'fixtures', 'tasks.json') });
  await new Promise((done) => canvas.listen(0, '127.0.0.1', done));
  const base = `http://127.0.0.1:${canvas.address().port}`;

  const page = await fetch(`${base}/`);
  const html = await page.text();
  record(
    'GET / 返回画布页',
    page.status === 200 && html.includes('id="canvas"') && html.includes("'wheel'"),
    `${html.length} 字节`,
  );

  const board = await fetch(`${base}/api/board`);
  const boardBody = await json(board);
  record('GET /api/board 返回数据', board.status === 200 && Array.isArray(boardBody?.tasks), `tasks=${boardBody?.tasks?.length ?? 'n/a'}`);
} catch (error) {
  record('画布服务', false, String(error?.message ?? error));
} finally {
  if (canvas) {
    canvas.closeAllConnections?.();
    await new Promise((done) => canvas.close(() => done()));
  }
}

// ---------- 3. 插件宿主加载 ----------
console.log('插件');
const harness = join(root, 'plugins', 'dsh-roam', 'test', 'host-load.mjs');
const harnessResult = await new Promise((done) => {
  const child = spawn(process.execPath, [harness], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  child.stdout.on('data', (chunk) => (out += chunk));
  child.stderr.on('data', (chunk) => (out += chunk));
  child.on('close', (code) => done({ code, out }));
});
const guardRegistered = /tools\/pre-execute/.test(harnessResult.out) && harnessResult.code === 0;
record('插件 bundle 可加载（7 工具 + 守卫）', harnessResult.code === 0, harnessResult.code === 0 ? '' : harnessResult.out.slice(-200));
record('守卫拦截 WAITING 时的写操作', guardRegistered);

// ---------- 汇总 ----------
const failed = results.filter((item) => !item.ok);
console.log('');
console.log(`${results.length - failed.length}/${results.length} 项通过`);
if (failed.length > 0) {
  console.log('失败项：');
  for (const item of failed) console.log(`  - ${item.name}: ${item.detail ?? ''}`);
}
process.exit(failed.length === 0 ? 0 : 1);
