/**
 * 工具层检查：把插件里的工具函数真的跑一遍，看它渲染出来的东西对不对。
 *
 * 为什么单独一个脚本：3.5/3.6/3.7/3.8/5.5 验的不是服务端，而是**工具卡片说了什么**——
 * 「还有更多」提示、counts 口径、本机/远端拆分、讨论里的 #seq 与作者。
 * 这些只能拿到工具的真实输出来断言，靠 HTTP 面看不出工具有没有说瞎话。
 *
 *   node tools/tool-layer-check.mjs
 */

import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { resolve, join } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdirSync } from 'node:fs';

const PORT = 7833;
const BASE = `http://127.0.0.1:${PORT}`;
const API = `${BASE}/api/roam/v1`;
const TOKEN = 'tok-layer';
const sleep = (ms) => new Promise((resolvePromise) => setTimeout(resolvePromise, ms));

const headers = () => ({
  authorization: `Bearer ${TOKEN}`,
  'x-tenant-id': 'tenant-layer',
  'x-scopes': 'task.read,task.write',
  'idempotency-key': `layer-${Math.random().toString(36).slice(2, 12)}`,
  'content-type': 'application/json',
});

async function call(method, path, body) {
  const response = await fetch(API + path, { method, headers: headers(), ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const text = await response.text();
  if (!response.ok) throw new Error(`${method} ${path} → ${response.status} ${text.slice(0, 200)}`);
  return text ? JSON.parse(text) : null;
}

const results = [];
const record = (id, name, status, detail) => {
  results.push({ id, name, status, detail });
  console.log(`${status === 'PASS' ? 'PASS' : status === 'FAIL' ? 'FAIL' : 'SKIP'} ${id.padEnd(5)} ${name}${detail ? ` ｜ ${detail}` : ''}`);
};

const server = spawn(process.execPath, ['--experimental-strip-types', 'apps/roam-api/src/index.ts'], {
  env: { ...process.env, PORT: String(PORT), ROAM_TOKENS: `${TOKEN}=alice|tenant-layer|task.read,task.write`, ROAM_STORE: 'memory' },
  stdio: ['ignore', 'ignore', 'pipe'],
});

try {
  let ready = false;
  for (let i = 0; i < 80; i += 1) {
    try { if ((await fetch(`${BASE}/healthz`)).ok) { ready = true; break; } } catch { /* 等 */ }
    await sleep(250);
  }
  if (!ready) throw new Error('服务没起来');

  // 种 7 条任务（一页放不下），其中一条带讨论
  const ids = [];
  for (let index = 0; index < 7; index += 1) {
    const created = await call('POST', '/tasks', { title: `工具层任务 ${index}` });
    ids.push(created.data.taskId);
  }
  await call('POST', `/tasks/${ids[0]}/discussion`, { kind: 'comment', body: '第一条讨论' });
  await call('POST', `/tasks/${ids[0]}/discussion`, { kind: 'decision', body: '第二条讨论' });

  // 让插件指向这个服务；账本也指到临时目录——否则会读到用户真实账本，
  // "本机 7 条 + 测试 7 条 = 14" 会被误判成 counts 口径错误
  const sandbox = join(tmpdir(), `roam-layer-${Date.now().toString(36)}`);
  mkdirSync(join(sandbox, 'roam-ledger'), { recursive: true });
  process.env.DSH_HOME = sandbox;
  process.env.ROAM_API_URL = BASE;
  process.env.ROAM_API_TOKEN = TOKEN;
  process.env.ROAM_PRINCIPAL_ID = 'alice';
  process.env.ROAM_TENANT_ID = 'tenant-layer';

  const impl = await import(pathToFileURL(resolve('plugins/dsh-roam/impl/v1.js')).href);
  const captured = { tools: [], hooks: [], routes: [] };
  const fakeCtx = {
    tools: { register: (definition) => { captured.tools.push(definition); return () => {}; } },
    on: (event, handler) => { captured.hooks.push({ event, handler }); return () => {}; },
    effect: (factory) => { try { factory(); } catch { /* 忽略 */ } return () => {}; },
    logger: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
    inject: (_services, callback) => { try { callback({ webServer: null }); } catch { /* 忽略 */ } },
    plugin: () => {},
  };
  impl.apply(fakeCtx);

  const byName = new Map(captured.tools.map((definition) => [definition.name, definition]));
  record('0.0', '工具注册成功', byName.size >= 10 ? 'PASS' : 'FAIL', `${byName.size} 个工具`);

  const listTool = byName.get('roam_task_list');
  if (!listTool) throw new Error('没有 roam_task_list');

  // ---------------------------------------------------------------- 3.5 截断明示
  const limited = await listTool.run({ limit: 3 });
  const rendered = typeof limited === 'string' ? limited : JSON.stringify(limited);
  const hasMoreHint = /还有更多|更多|truncated|hasMore/i.test(rendered);
  record('3.5', '工具截断有明示（limit=3 时提示还有更多）', hasMoreHint ? 'PASS' : 'FAIL', hasMoreHint ? '输出里有提示' : `输出：${rendered.slice(0, 120)}`);

  // ---------------------------------------------------------------- 3.6 工具与 HTTP 面一致
  const httpList = await call('GET', '/tasks?limit=3');
  const httpItems = httpList.data.items ?? [];
  const toolItems = Array.isArray(limited?.items) ? limited.items : Array.isArray(limited?.data?.items) ? limited.data.items : [];
  const sameOrder = toolItems.length > 0 && toolItems.every((item, index) => item.taskId === httpItems[index]?.taskId);
  record('3.6', '工具与 HTTP 面一致（顺序/条数）', sameOrder ? 'PASS' : 'FAIL', `工具 ${toolItems.length} 条 / HTTP ${httpItems.length} 条`);

  // ---------------------------------------------------------------- 3.7 counts 口径
  const full = await call('GET', '/tasks?limit=200');
  const fullTotal = full.data.total ?? (full.data.items ?? []).length;
  const counts = limited?.counts ?? limited?.data?.counts;
  const countsSum = counts ? Object.values(counts).reduce((sum, value) => sum + Number(value ?? 0), 0) : null;
  record('3.7', 'counts 是全量统计（各状态之和 = total）', countsSum === null ? 'SKIP' : countsSum === fullTotal ? 'PASS' : 'FAIL', counts ? `求和 ${countsSum} / total ${fullTotal}` : '工具输出没有 counts');

  // ---------------------------------------------------------------- 3.8 本机/远端拆分
  const board = limited?.board ?? limited?.data?.board ?? {};
  const localCount = Number(board.localCount ?? 0);
  const remoteCount = Number(board.remoteCount ?? 0);
  const total = Number(limited?.total ?? toolItems.length);
  // 拆分要能解释总数：本机 + 远端 ≥ 总数（有重叠时远端会更大，这是合并去重的正常结果）
  const explainable = localCount + remoteCount >= total;
  record('3.8', '本机/远端拆分能解释总数', explainable ? 'PASS' : 'FAIL', `mode=${board.mode ?? '?'} local=${localCount} remote=${remoteCount} total=${total}`);

  // ---------------------------------------------------------------- 5.5 讨论渲染读对对象
  const threadTool = byName.get('roam_task_thread');
  if (threadTool) {
    const thread = await threadTool.run({ taskId: ids[0] });
    const threadText = typeof thread === 'string' ? thread : JSON.stringify(thread);
    const hasSeq = /#\s*1|seq["':\s]+1/.test(threadText);
    const hasAuthor = /alice/.test(threadText);
    record('5.5', '讨论渲染带真实 #seq 与作者', hasSeq && hasAuthor ? 'PASS' : 'FAIL', `seq=${hasSeq} author=${hasAuthor}｜${threadText.slice(0, 80)}`);
  } else {
    record('5.5', '讨论渲染带真实 #seq 与作者', 'SKIP', '没有 roam_task_thread 工具');
  }

  const failed = results.filter((item) => item.status === 'FAIL');
  console.log(`\n工具层合计 ${results.length} 项：通过 ${results.filter((item) => item.status === 'PASS').length} ｜ 失败 ${failed.length} ｜ 跳过 ${results.filter((item) => item.status === 'SKIP').length}`);
  if (failed.length > 0) process.exitCode = 1;
} catch (error) {
  console.error('检查自己崩了：', error?.message ?? error);
  process.exitCode = 1;
} finally {
  server.kill();
}
