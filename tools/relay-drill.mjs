/**
 * 多人接力演练（D6 的"多人协作"那半）。
 *
 * 要证明的是一条 1:n 的接力链，而不是把 WorkBuddy 的"任务↔会话 1:1"照搬过来：
 *   A 认出任务 → 干了一半 → 写检查点 → 放回待办（交回给大家）
 *   → B 申请接手 → 所有者批准 → B 认领 → 读到 A 的检查点与事件，接着干完。
 *
 * 顺带盯三件事：
 *   · 放回待办必须清空认领人（否则任务变成谁都拿不动的孤岛）
 *   · 没批准之前 B 拿不走（共享板不能变成"谁手快谁拿走"）
 *   · 事件链跨两个会话仍然连续（seq 接着涨，hash 能串起来）
 *
 * 用法：node tools/relay-drill.mjs
 */

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';

const PORT = 7821;
const BASE = `http://127.0.0.1:${PORT}`;
const API = `${BASE}/api/roam/v1`;
const ALICE = 'tok-alice';
const BOB = 'tok-bob';
const sha256 = (data) => createHash('sha256').update(data).digest('hex');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const headers = (token) => ({
  authorization: `Bearer ${token}`,
  'x-tenant-id': 'tenant-relay',
  'x-scopes': 'task.read,task.write',
  'idempotency-key': `relay-${Math.random().toString(36).slice(2, 12)}`,
  'content-type': 'application/json',
});

async function call(token, method, path, body) {
  const response = await fetch(API + path, { method, headers: headers(token), ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const text = await response.text();
  const json = text ? JSON.parse(text) : null;
  if (!response.ok) {
    const error = new Error(`${method} ${path} → ${response.status} ${text.slice(0, 240)}`);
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
  env: {
    ...process.env,
    PORT: String(PORT),
    ROAM_TOKENS: `${ALICE}=alice|tenant-relay|task.read,task.write; ${BOB}=bob|tenant-relay|task.read,task.write`,
    ROAM_STORE: 'memory',
  },
  stdio: ['ignore', 'ignore', 'pipe'],
});

try {
  let ready = false;
  for (let i = 0; i < 80; i += 1) {
    try { if ((await fetch(`${BASE}/healthz`)).ok) { ready = true; break; } } catch { /* 等 */ }
    await sleep(250);
  }
  if (!ready) throw new Error('服务没起来');

  // === 会话 A：认出任务，干一半 ===
  const created = await call(ALICE, 'POST', '/tasks', { title: '整理三家报价并出结论', goal: '先录数据，再写结论' });
  const taskId = created.data.taskId;
  await call(ALICE, 'POST', `/tasks/${taskId}/claim`, {});
  await call(ALICE, 'POST', `/tasks/${taskId}/events`, {
    events: [{ eventId: 'a-1', type: 'progress', payload: { step: '录入三家报价', by: 'alice' } }],
  });
  const sheet = Buffer.from('A,120万,30天\nB,98万,45天\n', 'utf8');
  await call(ALICE, 'POST', `/tasks/${taskId}/artifacts`, { name: '报价.csv', sha256: sha256(sheet), contentBase64: sheet.toString('base64') });
  await call(ALICE, 'POST', `/tasks/${taskId}/checkpoint`, { seq: 1, note: '三家数据已录，结论待写（下一位接着写）' });
  check('A 干了一半并留下检查点', true, '报价.csv + checkpoint seq=1');

  // === A 交回待办：必须清空认领人，否则没人能接 ===
  await call(ALICE, 'POST', `/tasks/${taskId}/transition`, { to: 'PAUSED', satisfiedGuards: ['safePointReached'] });
  const requeued = await call(ALICE, 'POST', `/tasks/${taskId}/transition`, { to: 'QUEUED' });
  check('放回待办后认领人为空', requeued.data.assignee === '' || requeued.data.assignee === undefined, `assignee=${JSON.stringify(requeued.data.assignee)}`);
  check('放回待办推进了 epoch（旧凭据失效）', Number(requeued.data.leaseEpoch) >= 2, `epoch=${requeued.data.leaseEpoch}`);

  // === B 想接：没批准拿不走 ===
  let denied = null;
  try {
    await call(BOB, 'POST', `/tasks/${taskId}/claim`, {});
  } catch (error) {
    denied = error;
  }
  check('没批准之前 B 拿不走', Boolean(denied), denied ? `${denied.status} ${denied.body?.error?.code ?? ''}` : '居然拿到了');

  const requested = await call(BOB, 'POST', `/tasks/${taskId}/approval`, { decision: 'request', note: '我来写结论' });
  check('B 发起接手申请（approval=pending）', String(requested.data.approval) === 'pending', String(requested.data.approval));

  const approved = await call(ALICE, 'POST', `/tasks/${taskId}/approval`, { decision: 'approve', note: '交给 B' });
  check('所有者批准', String(approved.data.approval) === 'approved', String(approved.data.approval));

  // === B 认领并接着干 ===
  const claimedByBob = await call(BOB, 'POST', `/tasks/${taskId}/claim`, {});
  check('B 认领成功', String(claimedByBob.data.assignee) === 'bob', `assignee=${claimedByBob.data.assignee} epoch=${claimedByBob.data.leaseEpoch}`);

  // B 能读到 A 留下的东西
  const checkpoint = await call(BOB, 'GET', `/tasks/${taskId}`);
  check('B 读到 A 的检查点', String(checkpoint.data.resumePoint?.note ?? '').includes('结论待写'), String(checkpoint.data.resumePoint?.note ?? '').slice(0, 20));
  const artifacts = await call(BOB, 'GET', `/tasks/${taskId}/artifacts`);
  check('B 看到 A 的产物', (artifacts.data.items ?? []).some((item) => item.name === '报价.csv'));

  // 事件链要接上（不是另起一条）
  const before = await call(BOB, 'GET', `/tasks/${taskId}/events`);
  const beforeMaxSeq = Math.max(...(before.data.items ?? []).map((item) => Number(item.seq ?? 0)));
  await call(BOB, 'POST', `/tasks/${taskId}/events`, {
    events: [{ eventId: 'b-1', type: 'progress', payload: { step: '写结论', by: 'bob' } }],
  });
  const after = await call(BOB, 'GET', `/tasks/${taskId}/events`);
  const afterMaxSeq = Math.max(...(after.data.items ?? []).map((item) => Number(item.seq ?? 0)));
  check('事件链接着涨（不另起一条）', afterMaxSeq > beforeMaxSeq, `seq ${beforeMaxSeq} → ${afterMaxSeq}`);
  check('跨会话事件链仍完整', after.data.integrity?.ok === true, `checked=${after.data.integrity?.checked}`);

  const finished = await call(BOB, 'POST', `/tasks/${taskId}/transition`, { to: 'COMPLETED' });
  check('B 把任务做完', String(finished.data.state) === 'COMPLETED', String(finished.data.state));

  const failed = checks.filter((item) => !item.ok);
  console.log(`\n${checks.length - failed.length}/${checks.length} 项通过`);
  if (failed.length > 0) process.exitCode = 1;
} catch (error) {
  console.error('drill 失败:', error.message);
  process.exitCode = 1;
} finally {
  server.kill();
}
