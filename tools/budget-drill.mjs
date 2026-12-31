/**
 * 预算刹车演练：证明"超了会停"是真的会停，而不只是账面上写着超了。
 *
 * 用法：node tools/budget-drill.mjs
 */

import { spawn } from 'node:child_process';

const PORT = 7822;
const BASE = `http://127.0.0.1:${PORT}`;
const API = `${BASE}/api/roam/v1`;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const headers = () => ({
  authorization: 'Bearer tok-alice',
  'x-tenant-id': 'tenant-budget-drill',
  'x-scopes': 'task.read,task.write,usage.read.all',
  'idempotency-key': `bd-${Math.random().toString(36).slice(2, 12)}`,
  'content-type': 'application/json',
});

async function call(method, path, body) {
  const response = await fetch(API + path, { method, headers: headers(), ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const text = await response.text();
  const json = text ? JSON.parse(text) : null;
  if (!response.ok) {
    const error = new Error(`${method} ${path} → ${response.status} ${text.slice(0, 200)}`);
    error.status = response.status;
    error.body = json;
    throw error;
  }
  return json;
}

const checks = [];
const check = (name, ok, extra = '') => {
  checks.push({ name, ok });
  console.log(`  ${ok ? 'OK  ' : 'FAIL'} ${name}${extra ? '  ' + extra : ''}`);
};

const server = spawn(process.execPath, ['--experimental-strip-types', 'apps/roam-api/src/index.ts'], {
  env: { ...process.env, PORT: String(PORT), ROAM_TOKENS: 'tok-alice=alice|tenant-budget-drill|task.read,task.write,usage.read.all', ROAM_STORE: 'memory' },
  stdio: ['ignore', 'ignore', 'pipe'],
});

try {
  let ready = false;
  for (let i = 0; i < 80; i += 1) {
    try { if ((await fetch(`${BASE}/healthz`)).ok) { ready = true; break; } } catch { /* 等 */ }
    await sleep(250);
  }
  if (!ready) throw new Error('服务没起来');

  // 1) 先跑一条不设预算的：证明默认不拦
  const free = await call('POST', '/tasks', { title: '没预算时照常跑' });
  await call('POST', '/usage/records', { taskId: free.data.taskId, inputTokens: 5000, outputTokens: 2000 });
  await call('POST', `/tasks/${free.data.taskId}/claim`, {});
  check('没配预算时不拦（默认不误伤）', true, '认领成功');

  // 2) 配预算并打开刹车
  const quota = await call('POST', '/usage/quota', { monthlyTokens: 8000, enforce: true });
  check('预算已设置并开启刹车', quota.data.enforce === true && quota.data.monthlyTokens === 8000, `limit=${quota.data.monthlyTokens}`);

  // 3) 已经用掉 7000，还能再开一条；用爆之后再开会 422
  const second = await call('POST', '/tasks', { title: '预算内还能跑' });
  await call('POST', `/tasks/${second.data.taskId}/claim`, {});
  check('预算内还能认领', true);

  await call('POST', '/usage/records', { taskId: second.data.taskId, inputTokens: 3000, outputTokens: 1000 });

  const third = await call('POST', '/tasks', { title: '超预算应该被挡住' });
  let blocked = null;
  try {
    await call('POST', `/tasks/${third.data.taskId}/claim`, {});
  } catch (error) {
    blocked = error;
  }
  check('超预算后认领被拒（422）', blocked?.status === 422, blocked ? `${blocked.status} ${blocked.body?.error?.code}` : '居然放行了');
  check(
    '拒绝时给出上限与已用量（能判断该加预算还是少派活）',
    blocked?.body?.error?.details?.limit === 8000 && blocked?.body?.error?.details?.used === 11000, // 7000 + 4000
    `limit=${blocked?.body?.error?.details?.limit} used=${blocked?.body?.error?.details?.used}`,
  );

  // 4) 关掉刹车就恢复（不是不可逆的锁）
  await call('POST', '/usage/quota', { enforce: false });
  const reopened = await call('POST', `/tasks/${third.data.taskId}/claim`, {});
  check('关掉刹车后能继续（可逆）', String(reopened.data.assignee) === 'alice', `assignee=${reopened.data.assignee}`);

  // 5) 汇总里能直接看到当前预算状态
  const summary = await call('GET', '/usage/summary');
  check('汇总里能看到预算与开关状态', summary.data.budget?.monthlyTokens === 8000 && summary.data.budget?.enforce === false, JSON.stringify(summary.data.budget));

  const failed = checks.filter((item) => !item.ok);
  console.log(`\n${checks.length - failed.length}/${checks.length} 项通过`);
  if (failed.length > 0) process.exitCode = 1;
} catch (error) {
  console.error('drill 失败:', error.message);
  process.exitCode = 1;
} finally {
  server.kill();
}
