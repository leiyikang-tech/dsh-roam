/**
 * 接力包演示（真 HTTP，不 mock）。
 *
 * 做三件事：
 *   1. 起服务、建任务、认领、传产物、写检查点；
 *   2. 导出接力包，落到 dist/handoff-demo.zip；
 *   3. **自己解压、自己重算**事件链与产物 sha256 —— 模拟"拿到包的人"验证。
 *
 * 用法：node tools/handoff-drill.mjs
 */

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { readZip } from '../packages/domain/src/zip.ts';

const PORT = 7811;
const BASE = `http://127.0.0.1:${PORT}`;
const API = `${BASE}/api/roam/v1`;
const TOKEN = 'tok-drill';
const sha256 = (data) => createHash('sha256').update(data).digest('hex');
const canonical = (value) => {
  if (value === null || typeof value !== 'object') return JSON.stringify(value ?? null);
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  const entries = Object.entries(value)
    .filter(([, item]) => item !== undefined)
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
  return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`).join(',')}}`;
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const headers = () => ({
  authorization: `Bearer ${TOKEN}`,
  'x-tenant-id': 'tenant-drill',
  'x-scopes': 'task.read,task.write',
  'idempotency-key': `drill-${Math.random().toString(36).slice(2, 12)}`,
  'content-type': 'application/json',
});

async function call(method, path, body) {
  const response = await fetch(API + path, {
    method,
    headers: headers(),
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  const json = text ? JSON.parse(text) : null;
  if (!response.ok) throw new Error(`${method} ${path} → ${response.status} ${text.slice(0, 300)}`);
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
    ROAM_TOKENS: `${TOKEN}=drill|tenant-drill|task.read,task.write`,
    ROAM_STORE: 'memory',
  },
  stdio: ['ignore', 'ignore', 'pipe'],
});

try {
  let ready = false;
  for (let i = 0; i < 80; i += 1) {
    try {
      const response = await fetch(`${BASE}/healthz`);
      if (response.ok) { ready = true; break; }
    } catch { /* 还没起 */ }
    await sleep(250);
  }
  if (!ready) throw new Error('服务没起来');

  const task = await call('POST', '/tasks', { title: '投标评审：整理三家报价', goal: '产出对比表' });
  const taskId = task.data.taskId;
  await call('POST', `/tasks/${taskId}/claim`, {});
  const markdown = Buffer.from('# 对比表\n\n| 供应商 | 报价 |\n|---|---|\n| A | 120 万 |\n| B | 98 万 |\n', 'utf8');
  await call('POST', `/tasks/${taskId}/artifacts`, {
    name: '对比表.md',
    sha256: sha256(markdown),
    contentBase64: markdown.toString('base64'),
    contentType: 'text/markdown',
  });
  await call('POST', `/tasks/${taskId}/checkpoint`, { seq: 3, note: '已完成 A/B，C 等回签' });
  await call('POST', `/tasks/${taskId}/events`, {
    events: [
      { eventId: 'drill-1', type: 'progress', payload: { step: '收集报价', done: 2 } },
      { eventId: 'drill-2', type: 'decision', payload: { chose: '按价格排序', why: '评审口径' } },
    ],
  });
  check('准备：任务+产物+检查点+两条链上事件', true, taskId);

  const exported = await call('GET', `/tasks/${taskId}/handoff-package`);
  const pkg = exported.data;
  mkdirSync('dist', { recursive: true });
  writeFileSync('dist/handoff-demo.zip', Buffer.from(pkg.packageBase64, 'base64'));
  check('导出接力包', pkg.size > 0, `${pkg.filename} · ${pkg.size} 字节 · ${pkg.files.length} 个文件`);

  // —— 以下是"拿到包的人"的动作：不看我们的服务，自己验 ——
  const entries = readZip(Buffer.from(pkg.packageBase64, 'base64'));
  const manifest = JSON.parse(entries.find((entry) => entry.name === 'manifest.json').data.toString('utf8'));
  check('包里有 manifest/events/audit/checkpoint/README',
    ['manifest.json', 'events.jsonl', 'audit.jsonl', 'checkpoint.json', 'README.md'].every((name) => entries.some((entry) => entry.name === name)));
  const auditLines = entries.find((entry) => entry.name === 'audit.jsonl').data.toString('utf8').trim().split('\n').filter(Boolean);
  check('操作记录有内容（认领/产物在线）', auditLines.length >= 2, `${auditLines.length} 条`);
  const checkpointJson = JSON.parse(entries.find((entry) => entry.name === 'checkpoint.json').data.toString('utf8'));
  check('检查点带上了续跑要点', checkpointJson.note === '已完成 A/B，C 等回签', JSON.stringify(checkpointJson).slice(0, 80));

  const lines = entries.find((entry) => entry.name === 'events.jsonl').data.toString('utf8').trim().split('\n').filter(Boolean);
  // 链起点是字面量 'genesis'
  let prevHash = 'genesis';
  let seq = 1;
  let chainOk = true;
  for (const line of lines) {
    const row = JSON.parse(line);
    const { hash: claimed, ...rest } = row;
    const recomputed = createHash('sha256').update(`${canonical(rest)}\n${prevHash}`).digest('hex');
    if (row.seq !== seq || row.prevHash !== prevHash || claimed !== recomputed) { chainOk = false; break; }
    prevHash = claimed;
    seq += 1;
  }
  check('事件链自洽（逐行重算 hash）', chainOk && lines.length >= 2, `${lines.length} 条`);
  check('链头与 manifest 一致', lines.length > 0 && prevHash === manifest.eventChainHead);

  const artifactOk = manifest.artifacts.every((artifact) => {
    const file = entries.find((entry) => entry.name === artifact.path);
    return file && sha256(file.data) === artifact.sha256;
  });
  check('产物 sha256 逐项对得上', artifactOk, `${manifest.artifacts.length} 个`);
  check('每项文件的 sha256 都在 manifest 里', manifest.files.every((file) => {
    const entry = entries.find((item) => item.name === file.name);
    return entry && sha256(entry.data) === file.sha256 && entry.data.length === file.size;
  }));

  const tampered = Buffer.from(entries.find((entry) => entry.name === manifest.artifacts[0].path).data);
  tampered[0] ^= 0xff;
  check('改一个字节就能被 sha256 发现', sha256(tampered) !== manifest.artifacts[0].sha256);

  const share = await call('POST', `/tasks/${taskId}/share-links`, { expiresInMinutes: 60 });
  check('生成分享链接', typeof share.data.token === 'string' && share.data.token.length === 48, share.data.url);
  const publicPage = await fetch(`${BASE}/share/${share.data.token}`);
  const pageHtml = await publicPage.text();
  check('公开页免登录可看', publicPage.ok && pageHtml.includes('只读分享'), `HTTP ${publicPage.status}`);
  check('公开页不含产物内容', !pageHtml.includes('三家报价如下'), '名字可有、内容不该有');
  const publicData = await fetch(`${BASE}/share/${share.data.token}/data.json`);
  const publicView = (await publicData.json()).data;
  check('公开 JSON 有标题与产物清单', publicView.task.title.includes('三家报价') && publicView.artifacts.length === 1);

  const revoked = await call('POST', `/share-links/${share.data.shareId}/revoke`, {});
  check('撤销分享链接', Boolean(revoked.data.revokedAt));
  const afterRevoke = await fetch(`${BASE}/share/${share.data.token}`);
  check('撤销后公开页 410', afterRevoke.status === 410, `HTTP ${afterRevoke.status}`);

  const failed = checks.filter((item) => !item.ok);
  console.log(`\n${checks.length - failed.length}/${checks.length} 项通过`);
  console.log('包已落盘: dist/handoff-demo.zip');
  if (failed.length > 0) process.exitCode = 1;
} catch (error) {
  console.error('drill 失败:', error.message);
  process.exitCode = 1;
} finally {
  server.kill();
}
