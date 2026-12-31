/**
 * 跨机去重演练（必测清单 7.5）：本机账本与对端共享板合并时，同一条任务不能算两遍。
 *
 * 场景是真实会发生的那种：
 *   本机用工具建了 3 条 → 既写本地账本，也推到了控制面（A 实例）；
 *   另一个人直接在 A 上建了 3 条 → 本机账本里没有；
 *   本机再列看板时，本地 3 条与远端 6 条**有 3 条是同一个 taskId**。
 * 合并必须按 taskId 去重，否则会出现"工具说 9 条、板上只有 6 条"。
 *
 *   node tools/dedupe-drill.mjs
 */

import { spawn } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const PORT = 7835;
const BASE = `http://127.0.0.1:${PORT}`;
const TOKEN = 'tok-dedupe';
const TENANT = 'tenant-dedupe';
const sleep = (ms) => new Promise((resolvePromise) => setTimeout(resolvePromise, ms));

const peerHeaders = (key) => ({
  authorization: `Bearer ${TOKEN}`,
  'x-tenant-id': TENANT,
  'x-scopes': 'task.read,task.write',
  'idempotency-key': key,
  'content-type': 'application/json',
});

const checks = [];
const check = (name, ok, extra = '') => {
  checks.push({ name, ok });
  console.log(`  ${ok ? 'OK  ' : 'FAIL'} ${name}${extra ? '  ' + extra : ''}`);
};

const server = spawn(process.execPath, ['--experimental-strip-types', 'apps/roam-api/src/index.ts'], {
  env: { ...process.env, PORT: String(PORT), ROAM_TOKENS: `${TOKEN}=alice|${TENANT}|task.read,task.write`, ROAM_STORE: 'memory' },
  stdio: ['ignore', 'ignore', 'pipe'],
});

try {
  let ready = false;
  for (let i = 0; i < 80; i += 1) {
    try { if ((await fetch(`${BASE}/healthz`)).ok) { ready = true; break; } } catch { /* 等 */ }
    await sleep(250);
  }
  if (!ready) throw new Error('控制面没起来');

  // 隔离账本：不碰用户真实数据
  const sandbox = join(tmpdir(), `roam-dedupe-${Date.now().toString(36)}`);
  mkdirSync(join(sandbox, 'roam-ledger'), { recursive: true });

  process.env.DSH_HOME = sandbox;
  process.env.ROAM_API_URL = BASE;
  process.env.ROAM_API_TOKEN = TOKEN;
  process.env.ROAM_TENANT_ID = TENANT;
  process.env.ROAM_PRINCIPAL_ID = 'alice';

  const impl = await import(pathToFileURL(resolve('plugins/dsh-roam/impl/v1.js')).href);
  const tools = [];
  impl.apply({
    tools: { register: (definition) => { tools.push(definition); return () => {}; } },
    on: () => () => {},
    effect: (factory) => { try { factory(); } catch { /* 忽略 */ } return () => {}; },
    logger: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
    inject: (_services, callback) => { try { callback({ webServer: null }); } catch { /* 忽略 */ } },
    plugin: () => {},
  });
  const byName = new Map(tools.map((definition) => [definition.name, definition]));

  // 1) 本机用工具建 3 条：写本地账本 + 推控制面
  const localIds = [];
  for (let index = 0; index < 3; index += 1) {
    const created = await byName.get('roam_task_create').run({ title: `本机建的 ${index}`, goal: '验证去重' });
    localIds.push(created.taskId ?? created.data?.taskId);
  }
  check('本机工具建了 3 条', localIds.filter(Boolean).length === 3, localIds.join(',').slice(0, 60));

  // 2) 另一个人直接在控制面建 3 条：本机账本里没有
  const remoteIds = [];
  for (let index = 0; index < 3; index += 1) {
    const response = await fetch(`${BASE}/api/roam/v1/tasks`, {
      method: 'POST',
      headers: peerHeaders(`dedupe-remote-${index}-${Date.now()}`),
      body: JSON.stringify({ title: `对端建的 ${index}` }),
    });
    const json = await response.json();
    remoteIds.push(json.data.taskId);
  }
  check('对端另有 3 条（本机账本没有）', remoteIds.length === 3, remoteIds.join(',').slice(0, 60));

  // 3) 列看板：本地 3 + 远端 6，其中 3 条同 id
  const listed = await byName.get('roam_task_list').run({ limit: 50 });
  const items = Array.isArray(listed.items) ? listed.items : [];
  const ids = items.map((item) => item.taskId);
  const uniqueIds = new Set(ids);
  check('没有重复 taskId', ids.length === uniqueIds.size, `${ids.length} 条 / 去重后 ${uniqueIds.size} 条`);
  check('总数按去重后算（6 而不是 9）', Number(listed.total) === 6, `total=${listed.total}`);

  // 4) 本机那 3 条只出现一次
  const localAppearances = localIds.map((id) => ids.filter((candidate) => candidate === id).length);
  check('本机建的任务各只出现一次', localAppearances.every((count) => count === 1), localAppearances.join(','));

  // 5) 对端的 3 条也都能看到（合并而不是替换）
  const allRemoteVisible = remoteIds.every((id) => uniqueIds.has(id));
  check('对端建的任务也出现在列表里（合并不是替换）', allRemoteVisible);

  // 6) 拆分能解释总数
  const board = listed.board ?? {};
  const split = Number(board.localCount ?? 0) + Number(board.remoteCount ?? 0);
  check('本机/远端拆分能解释总数', split >= Number(listed.total), `local=${board.localCount} remote=${board.remoteCount} total=${listed.total} mode=${board.mode}`);

  // 7) counts 也要按去重后算
  const countsSum = Object.values(listed.counts ?? {}).reduce((sum, value) => sum + Number(value ?? 0), 0);
  check('counts 求和 = total（去重后口径）', countsSum === Number(listed.total), `counts=${countsSum} total=${listed.total}`);

  const failed = checks.filter((item) => !item.ok);
  console.log(`\n${checks.length - failed.length}/${checks.length} 项通过`);
  if (failed.length > 0) process.exitCode = 1;
} catch (error) {
  console.error('drill 失败:', error?.message ?? error);
  process.exitCode = 1;
} finally {
  server.kill();
}
