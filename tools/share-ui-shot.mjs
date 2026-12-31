/**
 * 公开分享页截图：起真服务、建任务、生成链接、用无头浏览器打开（不带任何 cookie）。
 * 用法：node tools/share-ui-shot.mjs
 */
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { createHash } from 'node:crypto';

const sha256 = (data) => createHash('sha256').update(data).digest('hex');

const PORT = 7812;
const BASE = `http://127.0.0.1:${PORT}`;
const API = `${BASE}/api/roam/v1`;
const TOKEN = 'tok-shot';
const CHROME = 'C:\\Users\\JA093188\\AppData\\Local\\ms-playwright\\chromium_headless_shell-1223\\chrome-headless-shell-win64\\chrome-headless-shell.exe';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const headers = () => ({
  authorization: `Bearer ${TOKEN}`,
  'x-tenant-id': 'tenant-shot',
  'x-scopes': 'task.read,task.write',
  'idempotency-key': `shot-${Math.random().toString(36).slice(2, 12)}`,
  'content-type': 'application/json',
});

async function call(method, path, body) {
  const response = await fetch(API + path, { method, headers: headers(), ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const text = await response.text();
  if (!response.ok) throw new Error(`${method} ${path} → ${response.status} ${text.slice(0, 200)}`);
  return text ? JSON.parse(text) : null;
}

const server = spawn(process.execPath, ['--experimental-strip-types', 'apps/roam-api/src/index.ts'], {
  env: { ...process.env, PORT: String(PORT), ROAM_TOKENS: `${TOKEN}=alice|tenant-shot|task.read,task.write`, ROAM_STORE: 'memory' },
  stdio: ['ignore', 'ignore', 'pipe'],
});

try {
  for (let i = 0; i < 80; i += 1) {
    try { if ((await fetch(`${BASE}/healthz`)).ok) break; } catch { /* 等 */ }
    await sleep(250);
  }

  const task = await call('POST', '/tasks', { title: '投标评审：三家报价对比', goal: '给出可对外说明的评审结论' });
  const taskId = task.data.taskId;
  await call('POST', `/tasks/${taskId}/claim`, {});
  await call('POST', `/tasks/${taskId}/plan-items`, { title: '收集三家报价单', dueAt: '2027-01-04T10:00:00.000Z' });
  const done = await call('POST', `/tasks/${taskId}/plan-items`, { title: '出评审结论初稿', dueAt: '2027-01-06T10:00:00.000Z' });
  await call('POST', `/plan-items/${done.data.planItemId}/status`, { status: 'doing' });
  const md = Buffer.from('# 对比表\n', 'utf8');
  await call('POST', `/tasks/${taskId}/artifacts`, { name: '对比表.md', sha256: sha256(md), contentBase64: md.toString('base64') });
  const pdf = Buffer.alloc(4096, 3);
  await call('POST', `/tasks/${taskId}/artifacts`, { name: '评审结论-v2.pdf', sha256: sha256(pdf), contentBase64: pdf.toString('base64') });

  const share = await call('POST', `/tasks/${taskId}/share-links`, { expiresInMinutes: 1440 });
  const url = `${BASE}/share/${share.data.token}`;
  console.log('  公开页:', url);

  mkdirSync('dist/screens', { recursive: true });
  const shot = spawnSync(
    CHROME,
    ['--headless', '--disable-gpu', '--hide-scrollbars', '--no-sandbox', '--window-size=1280,900',
     '--virtual-time-budget=4000', `--screenshot=dist/screens/share-page.png`, url],
    { encoding: 'utf8' },
  );
  if (shot.status !== 0) console.error('  截图失败:', (shot.stderr || '').slice(0, 300));
  else console.log('  截图: dist/screens/share-page.png');
} catch (error) {
  console.error('  shot 失败:', error.message);
  process.exitCode = 1;
} finally {
  server.kill();
}
