/**
 * 双机协同的端到端实测：用真实的插件实现 + 真实的控制面（127.0.0.1:7788）。
 *
 * 不碰宿主账本：用临时 DSH_HOME，避免把演示数据写进本机任务账本。
 * 验证链路：插件建任务 → 板子上能看到 → 认领（状态机 QUEUED→RUNNING + assignee）
 *          → 完成（COMPLETED）→ 板子上状态一致。
 */
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const BASE = process.env.ROAM_API_URL ?? 'http://127.0.0.1:7788';
const TOKEN = process.env.ROAM_API_TOKEN ?? 'roam-local';

const home = await mkdtemp(join(tmpdir(), 'roam-e2e-'));
await mkdir(join(home, 'roam-ledger'), { recursive: true });
await writeFile(join(home, 'roam-ledger', 'tasks.json'), JSON.stringify({ schemaVersion: 1, tasks: {}, clientKeys: {}, bindings: {} }), 'utf8');
process.env.DSH_HOME = home;
process.env.ROAM_API_URL = BASE;
process.env.ROAM_API_TOKEN = TOKEN;

const impl = await import('file:///D:/work/dsh-roam/plugins/dsh-roam/impl/v1.js');
const tools = new Map();
impl.apply({
  tools: { register: (definition) => { tools.set(definition.name, definition); return () => {}; } },
  on: () => () => {},
  effect: (factory) => factory(),
  inject: () => {},
  logger: { info() {}, warn() {}, error() {} },
});

const call = (name, args = {}) => tools.get(name).run(args, {});

const boardState = async (taskId) => {
  const response = await fetch(`${BASE}/api/roam/v1/tasks?limit=100`, {
    headers: { authorization: `Bearer ${TOKEN}` },
  });
  const payload = await response.json();
  return payload.data.items.find((task) => task.taskId === taskId);
};

const fail = (message) => {
  console.error('✖ ' + message);
  process.exit(1);
};

// 1. 插件建任务（应直接落到控制面）
const created = await call('roam_task_create', {
  title: '双机协同端到端验证',
  goal: '插件建 → 板上可见 → 认领 → 完成',
  priority: 'normal',
});
if (!created.taskId) fail('建任务失败: ' + JSON.stringify(created));
console.log('1. 插件建任务:', created.taskId);

const onBoard = await boardState(created.taskId);
if (!onBoard) fail('板子上找不到刚建的任务——说明还是各写各的');
console.log('2. 板子上可见:', onBoard.title, '｜', onBoard.state, '｜ taskId 一致:', onBoard.taskId === created.taskId);

// 3. 认领
const claimed = await call('roam_task_claim', {});
if (claimed.code) fail('认领失败: ' + JSON.stringify(claimed));
if (claimed.state !== 'RUNNING') fail('认领后状态应为 RUNNING，实际 ' + claimed.state);
const boardAfterClaim = await boardState(claimed.taskId);
console.log('3. 认领:', claimed.taskId, '｜ 本地状态', claimed.state, '｜ 板上状态', boardAfterClaim?.state, '｜ assignee', boardAfterClaim?.assignee);
if (boardAfterClaim?.state !== 'RUNNING') fail('板上状态没跟着变');

// 4. 完成
const done = await call('roam_task_update', { taskId: claimed.taskId, action: 'complete', note: '端到端验证通过' });
if (done.code) fail('完成失败: ' + JSON.stringify(done));
const boardAfterDone = await boardState(claimed.taskId);
console.log('4. 完成:', done.state, '｜ 板上状态', boardAfterDone?.state);
if (boardAfterDone?.state !== 'COMPLETED') fail('板上没到 COMPLETED');

// 5. 非法转换必须被服务端拒绝
const illegal = await call('roam_task_update', { taskId: claimed.taskId, action: 'start' });
console.log('5. 对已完成任务再 start:', illegal.code ?? '(竟然成功)');
if (illegal.code === undefined) fail('终态任务竟然还能推进');

// 6. 版本冲突：拿过期版本推进，必须被拒而不是静默覆盖
const fresh = await call('roam_task_create', { title: '版本冲突验证' });
const staleVersion = fresh.version;
await call('roam_task_update', { taskId: fresh.taskId, action: 'start' });
const conflict = await fetch(`${BASE}/api/roam/v1/tasks/${fresh.taskId}/transition`, {
  method: 'POST',
  headers: {
    authorization: `Bearer ${TOKEN}`,
    'content-type': 'application/json',
    'idempotency-key': `e2e-conflict-${Date.now()}`,
  },
  body: JSON.stringify({ to: 'COMPLETED', expectedVersion: staleVersion }),
}).then(async (response) => ({ status: response.status, body: await response.json() }));
console.log('6. 过期版本推进:', conflict.status, '｜', conflict.body?.error?.message ?? '');
if (conflict.status !== 409) fail(`过期版本应 409，实际 ${conflict.status}`);

// 7. 离线补推：先假装控制面不可达建一条，再恢复，看它自己上板
process.env.ROAM_API_URL = 'http://127.0.0.1:1';
const offlineTask = await call('roam_task_create', { title: '离线期间建的任务' });
if (!offlineTask.taskId) fail('离线建任务失败: ' + JSON.stringify(offlineTask));
process.env.ROAM_API_URL = BASE;
await call('roam_task_list', {});
const afterFlush = await fetch(`${BASE}/api/roam/v1/tasks?limit=100`, {
  headers: { authorization: `Bearer ${TOKEN}` },
}).then((response) => response.json());
const foundOffline = afterFlush.data.items.find((task) => task.title === '离线期间建的任务');
console.log('7. 离线建的任务恢复后上板:', foundOffline ? foundOffline.taskId : '(没有)');
if (!foundOffline) fail('离线补推没生效——恢复联网后板上仍看不到');

console.log('\n✔ 端到端通过：插件与共享板是同一份事实，离线改动会自己补上');
