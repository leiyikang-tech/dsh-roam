/**
 * 无人值守演练：模拟"一条会话把看板上的任务从头跑到尾"，全程不需要人在旁边点头。
 *
 * 要证明的是：**除了"人先把 goal 授权打开"这一次以外，整条链路不需要人工介入**——
 * 认领、执行、写事件、存检查点、报用量、完成任务，全部由会话里的工具调用驱动。
 *
 * 同时也证明边界还在：别人抢不走已认领的任务（租约），事件链完整可校验。
 *
 * 用法：node tools/unattended-drill.mjs
 */

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';

const PORT = 7820;
const BASE = `http://127.0.0.1:${PORT}`;
const API = `${BASE}/api/roam/v1`;
const ALICE = 'tok-alice';
const BOB = 'tok-bob';
const sha256 = (data) => createHash('sha256').update(data).digest('hex');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const headers = (token) => ({
  authorization: `Bearer ${token}`,
  'x-tenant-id': 'tenant-unattended',
  'x-scopes': 'task.read,task.write',
  'idempotency-key': `drill-${Math.random().toString(36).slice(2, 12)}`,
  'content-type': 'application/json',
});

async function call(token, method, path, body) {
  const response = await fetch(API + path, { method, headers: headers(token), ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const text = await response.text();
  const json = text ? JSON.parse(text) : null;
  if (!response.ok) throw new Error(`${method} ${path} → ${response.status} ${text.slice(0, 320)}`);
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
    ROAM_TOKENS: `${ALICE}=alice|tenant-unattended|task.read,task.write; ${BOB}=bob|tenant-unattended|task.read,task.write`,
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

  // 1) 看板上有一条待办（人只做了"把任务写上去"这一步，或者由别的系统写进去）
  const project = await call(ALICE, 'POST', '/projects', { name: '无人值守演练' });
  const projectId = project.data.projectId;
  const created = await call(ALICE, 'POST', '/tasks', {
    title: '把三家报价整理成对比表',
    goal: '产出 markdown 对比表，标注每家报价与交付周期',
    projectId,
  });
  const taskId = created.data.taskId;
  check('看板上有待办任务', created.data.state === 'QUEUED' || Boolean(taskId), taskId);

  // 2) 会话自己找活：列 QUEUED 里最老的一条（模拟 roam_task_list + roam_task_claim）
  const list = await call(ALICE, 'GET', '/tasks?state=QUEUED&limit=20');
  const mine = (list.data.items ?? []).find((item) => item.taskId === taskId);
  check('会话能自己找到这条待办', Boolean(mine), `QUEUED 共 ${list.data.items?.length ?? 0} 条`);

  const claimed = await call(ALICE, 'POST', `/tasks/${taskId}/claim`, {});
  check('认领成功（拿到租约）', claimed.data.state === 'RUNNING' || claimed.data.assignee === 'alice', `assignee=${claimed.data.assignee ?? '?'} epoch=${claimed.data.leaseEpoch ?? '?'}`);

  // 3) 别人抢不走：租约期内第二次认领被拒
  let blocked = null;
  try {
    await call(BOB, 'POST', `/tasks/${taskId}/claim`, {});
  } catch (error) {
    blocked = error.message;
  }
  check('别人抢不走已认领的任务', Boolean(blocked), blocked ? blocked.slice(0, 80) : '居然抢到了');

  // 4) 干活：写事件（链）、存检查点、交产物、报用量、标记完成
  await call(ALICE, 'POST', `/tasks/${taskId}/events`, {
    events: [
      { eventId: 'run-1', type: 'progress', payload: { step: '抓取三家报价', done: true } },
      { eventId: 'run-2', type: 'progress', payload: { step: '生成对比表', done: true } },
    ],
  });
  const markdown = Buffer.from('# 对比表\n\n| 供应商 | 报价 | 交付周期 |\n|---|---|---|\n| A | 120 万 | 30 天 |\n| B | 98 万 | 45 天 |\n', 'utf8');
  await call(ALICE, 'POST', `/tasks/${taskId}/artifacts`, {
    name: '对比表.md',
    sha256: sha256(markdown),
    contentBase64: markdown.toString('base64'),
    contentType: 'text/markdown',
  });
  await call(ALICE, 'POST', `/tasks/${taskId}/checkpoint`, { seq: 2, note: '三家已录入，等评审' });
  await call(ALICE, 'POST', '/usage/records', { taskId, inputTokens: 4200, outputTokens: 1100, model: 'deepseek-chat' });
  const done = await call(ALICE, 'POST', `/tasks/${taskId}/transition`, { to: 'COMPLETED' });
  check('任务跑到完成（全程无人工）', done.data.state === 'COMPLETED', done.data.state);

  // 5) 事后可核：事件链完整、产物在、用量归到项目
  const events = await call(ALICE, 'GET', `/tasks/${taskId}/events`);
  const integrity = events.data.integrity ?? {};
  check('事件链完整（可离线校验）', integrity.ok === true && integrity.brokenAtSeq === null, `checked=${integrity.checked} 条`);
  const artifacts = await call(ALICE, 'GET', `/tasks/${taskId}/artifacts`);
  check('产物已入库', (artifacts.data.items ?? []).length === 1, artifacts.data.items?.[0]?.name ?? '');
  const usage = await call(ALICE, 'GET', '/usage/summary?groupBy=project');
  const group = (usage.data.groups ?? []).find((item) => item.key === projectId);
  check('用量归到了这个项目', group?.totalTokens === 5300, `${group?.totalTokens ?? 0} tokens`);

  // 6) 边界仍在：已完成是终态，不能被"放回待办"（防止有人把做完的活偷偷重开）
  let reopenBlocked = null;
  try {
    await call(ALICE, 'POST', `/tasks/${taskId}/transition`, { to: 'QUEUED' });
  } catch (error) {
    reopenBlocked = error.message;
  }
  check('已完成是终态，不可重开', Boolean(reopenBlocked) && reopenBlocked.includes('终态'), (reopenBlocked ?? '').slice(0, 70));

  const failed = checks.filter((item) => !item.ok);
  console.log(`\n${checks.length - failed.length}/${checks.length} 项通过`);
  if (failed.length > 0) process.exitCode = 1;
} catch (error) {
  console.error('drill 失败:', error.message);
  process.exitCode = 1;
} finally {
  server.kill();
}
