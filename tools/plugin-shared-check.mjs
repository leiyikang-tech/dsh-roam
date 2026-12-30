// 共享板（远程控制面）路径的端到端探针：直接调 11 个工具里出问题的那几个
//
// 用法（先起控制面）：
//   $env:ROAM_API_URL="http://127.0.0.1:7788"; $env:ROAM_API_TOKEN="roam-local"
//   node tools/plugin-shared-check.mjs
//
// 它做的事：按宿主的方式加载插件 → 建任务 → start → wait(带 waitingOn) → resume → discuss → thread → claim
// 每一步都断言"没有 peer_error / 没有 undefined 渲染 / 数据真的落到控制面"。

import { mkdtempSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const repo = resolve(import.meta.dirname, '..');
const bundlePath = join(repo, 'plugins', 'dsh-roam', 'index.js');
const home = mkdtempSync(join(tmpdir(), 'roam-shared-check-'));
mkdirSync(join(home, 'roam-ledger'), { recursive: true });

process.env.DSH_HOME = home;
process.env.ROAM_API_URL = process.env.ROAM_API_URL ?? 'http://127.0.0.1:7788';
process.env.ROAM_API_TOKEN = process.env.ROAM_API_TOKEN ?? 'roam-local';
// 否则加载到的是"已安装的旧版本"，改工作树等于没测（这台机器上第一次就是这么被骗的）
if (process.env.ROAM_CHECK_INSTALLED !== '1') process.env.ROAM_PLUGIN_DIR = join(repo, 'plugins', 'dsh-roam');
// 探针建的任务要标 probe：清理时只认来源，否则残留在板上删不掉
process.env.ROAM_CHANNEL = process.env.ROAM_CHANNEL ?? 'probe';

const results = [];
const check = (name, ok, detail) => {
  results.push({ name, ok, detail });
  console.log(`  ${ok ? '✔' : '✖'} ${name}${detail ? ` — ${detail}` : ''}`);
};

const mod = await import(pathToFileURL(bundlePath).href);
const tools = [];
const ctx = {
  tools: { register: (tool) => (tools.push(tool), tool) },
  on() {},
  inject() {},
  slots: { inject() {} },
  logger: { info() {}, warn() {}, error() {} },
};
await mod.apply(ctx);

const tool = (name) => tools.find((t) => (t.name ?? t?.definition?.name) === name);
const nonEmpty = (value) => typeof value === 'string' && value.trim().length > 0;

console.log(`共享板：${process.env.ROAM_API_URL} ｜ 账本目录 ${home}`);

// ---------------------------------------------------------------- 1. 建任务
const created = await tool('roam_task_create').execute({ title: `共享板探针 ${new Date().toISOString().slice(11, 19)}`, goal: '验证守卫转换、讨论、镜像字段' }, {});
check('建任务成功且返回 id', nonEmpty(created?.taskId), created?.taskId ?? JSON.stringify(created));
const taskId = created?.taskId;

// ---------------------------------------------------------------- 2. start
const started = await tool('roam_task_update').execute({ taskId, action: 'start' }, {});
check('start 成功（QUEUED → RUNNING）', started?.state === 'RUNNING', `state=${started?.state} code=${started?.code ?? '-'}`);

// ---------------------------------------------------------------- 3. wait 带守卫证据（这是原来 422 的那一步）
const waited = await tool('roam_task_update').execute({ taskId, action: 'wait', waitingOn: '等对方确认接口字段' }, {});
check(
  'wait 带 waitingOn 在共享模式下能过（原 422）',
  waited?.state === 'WAITING',
  `state=${waited?.state} code=${waited?.code ?? '-'}${waited?.message ? ` msg=${waited.message}` : ''}`,
);
check('wait 没有变成看不懂的 peer_error', waited?.code !== 'peer_error', waited?.code ?? '(无错误码)');

// ---------------------------------------------------------------- 4. resume
const resumed = await tool('roam_task_update').execute({ taskId, action: 'resume', resolution: '对方已确认字段' }, {});
check('resume 成功（WAITING → RUNNING）', resumed?.state === 'RUNNING', `state=${resumed?.state} code=${resumed?.code ?? '-'}`);

// ---------------------------------------------------------------- 5. 讨论：真的写进去了吗
const discussed = await tool('roam_task_discuss').execute({ taskId, body: '共享板探针：这条必须真的落库', kind: 'comment' }, {});
check('讨论写入返回了 entryId 与 seq', nonEmpty(discussed?.entryId) && Number(discussed?.seq) > 0, `#${discussed?.seq} ${discussed?.entryId ?? ''}`);
check('讨论渲染里没有 undefined', !JSON.stringify(discussed ?? {}).includes('undefined'), JSON.stringify(discussed).slice(0, 120));

// ---------------------------------------------------------------- 6. 读回讨论
const thread = await tool('roam_task_thread').execute({ taskId, limit: 20 }, {});
check('读讨论拿到 >= 1 条', Number(thread?.count) >= 1, `count=${thread?.count}`);
const texts = thread?.items?.map((item) => item.body ?? '') ?? [];
check('读回的内容就是刚写的那条', texts.some((body) => body.includes('必须真的落库')), texts.join(' | ').slice(0, 80));

// ---------------------------------------------------------------- 7. 认领后的镜像字段
const claimTarget = await tool('roam_task_create').execute({ title: `共享板认领探针 ${new Date().toISOString().slice(11, 19)}` }, {});
const claimed = await tool('roam_task_claim').execute({ taskId: claimTarget?.taskId }, {});
check('认领成功', claimed?.state === 'RUNNING', `state=${claimed?.state} code=${claimed?.code ?? '-'}`);
check('镜像里有 claimedAt（原为空）', nonEmpty(claimed?.claimedAt), claimed?.claimedAt ?? '(空)');
check('镜像里有 leaseExpiresAt', nonEmpty(claimed?.leaseExpiresAt), claimed?.leaseExpiresAt ?? '(空)');

// ---------------------------------------------------------------- 8. 收尾：把探针任务推到终态
for (const id of [taskId, claimTarget?.taskId]) {
  if (nonEmpty(id)) await tool('roam_task_update').execute({ taskId: id, action: 'complete' }, {});
}

const failed = results.filter((r) => !r.ok);
console.log(`\n合计 ${results.length} 项，失败 ${failed.length} 项`);
if (failed.length > 0) {
  for (const item of failed) console.log(`  失败：${item.name} — ${item.detail}`);
  process.exit(1);
}
writeFileSync(join(home, 'last-run.json'), JSON.stringify(results, null, 2));
process.exit(0);
