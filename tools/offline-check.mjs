/**
 * 断网/超时的时候，页面到底说了什么（清单 2.4 / 2.5）。
 *
 * 这两项原来标 ENV——"要真把网线拔了"。其实浏览器能自己模拟：
 * CDP 的 Network.emulateNetworkConditions 可以断网和限速，于是可自动化。
 *
 * 重点不是"断网会失败"（那是必然），而是**失败时页面有没有说人话**：
 *   · 空白页 = 用户以为产品挂了；
 *   · 明确提示 = 用户知道该等还是该找谁。
 *
 *   node tools/offline-check.mjs
 */

import { spawn } from 'node:child_process';

const PORT = 7860;
const BASE = `http://127.0.0.1:${PORT}`;
const CHROME = 'C:\\Users\\JA093188\\AppData\\Local\\ms-playwright\\chromium_headless_shell-1223\\chrome-headless-shell-win64\\chrome-headless-shell.exe';
const DEBUG_PORT = 9341;
const sleep = (ms) => new Promise((resolvePromise) => setTimeout(resolvePromise, ms));

const checks = [];
const check = (name, ok, extra = '') => {
  checks.push({ name, ok, extra });
  console.log(`  ${ok ? 'OK  ' : 'FAIL'} ${name}${extra ? '  ' + extra : ''}`);
};

const server = spawn(process.execPath, ['--experimental-strip-types', 'apps/roam-api/src/index.ts'], {
  env: {
    ...process.env,
    PORT: String(PORT),
    ROAM_TOKENS: 'tok-off=alice|tenant-off|task.read,task.write',
    ROAM_BOARD_TOKEN: 'tok-off',
    ROAM_STORE: 'memory',
  },
  stdio: ['ignore', 'ignore', 'pipe'],
});

let chrome = null;
try {
  let ready = false;
  for (let i = 0; i < 80; i += 1) {
    try { if ((await fetch(`${BASE}/healthz`)).ok) { ready = true; break; } } catch { /* 等 */ }
    await sleep(250);
  }
  if (!ready) throw new Error('控制面没起来');

  // 先建一条任务，页面才有东西可刷
  await fetch(`${BASE}/api/roam/v1/tasks`, {
    method: 'POST',
    headers: { authorization: 'Bearer tok-off', 'x-tenant-id': 'tenant-off', 'x-scopes': 'task.read,task.write', 'content-type': 'application/json', 'idempotency-key': 'off-seed' },
    body: JSON.stringify({ title: '断网巡检任务' }),
  });

  chrome = spawn(CHROME, [
    '--headless', '--disable-gpu', '--no-sandbox', '--hide-scrollbars',
    `--remote-debugging-port=${DEBUG_PORT}`,
    '--window-size=1280,900',
    `--user-data-dir=${process.env.TEMP}\\roam-offline-${Date.now().toString(36)}`,
    'about:blank',
  ], { stdio: 'ignore' });

  let target = null;
  for (let i = 0; i < 60; i += 1) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/list`)).json();
      target = list.find((item) => item.type === 'page');
      if (target) break;
    } catch { /* 等 */ }
    await sleep(250);
  }
  if (!target) throw new Error('CDP 连不上');

  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolvePromise, rejectPromise) => {
    ws.onopen = resolvePromise;
    ws.onerror = () => rejectPromise(new Error('WebSocket 打不开'));
  });
  let id = 0;
  const pending = new Map();
  ws.onmessage = (event) => {
    const message = JSON.parse(event.data);
    if (message.id && pending.has(message.id)) {
      pending.get(message.id)(message);
      pending.delete(message.id);
    }
  };
  const send = (method, params = {}) => new Promise((resolvePromise) => {
    const messageId = ++id;
    pending.set(messageId, resolvePromise);
    ws.send(JSON.stringify({ id: messageId, method, params }));
  });
  const evaluate = async (expression) => {
    const result = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    return result.result?.result?.value;
  };

  await send('Page.enable');
  await send('Runtime.enable');
  await send('Network.enable');
  await send('Network.setBlockedURLs', { urls: [] });

  // 1) 正常打开，确认基线：页面能读到任务
  await send('Page.navigate', { url: `${BASE}/board` });
  await sleep(1800);
  const onlineCards = await evaluate(`document.querySelectorAll('#board .card').length`);
  check('联网时看板能读到任务', Number(onlineCards) >= 1, `${onlineCards} 张卡`);

  // 2) 断网（拦掉所有 API 请求）后点刷新：要有人话，且不清空已有内容
  await send('Network.setBlockedURLs', { urls: ['*api/roam/*'] });
  await evaluate(`document.getElementById('refresh')?.click()`);
  await sleep(2500);
  const offlineState = await evaluate(`JSON.stringify({
    status: document.getElementById('status')?.textContent ?? '',
    toast: document.getElementById('toast')?.textContent ?? '',
    cards: document.querySelectorAll('#board .card').length,
    body: document.body.innerText.slice(0, 200)
  })`);
  const offline = JSON.parse(offlineState ?? '{}');
  const spokeUp = /失败|连不上|错误|网络|超时|重试/.test(String(offline.toast) + String(offline.status ?? ''));
  check('断网：页面明确提示，而不是静默空白', spokeUp, `toast=${String(offline.toast).slice(0, 40)}`);
  check('断网：已有的内容不会被清空', Number(offline.cards) >= 1, `仍有 ${offline.cards} 张卡`);

  // 3) 恢复网络后刷新能自愈
  await send('Network.setBlockedURLs', { urls: [] });
  await evaluate(`document.getElementById('refresh')?.click()`);
  await sleep(2000);
  const recovered = await evaluate(`document.querySelectorAll('#board .card').length`);
  check('恢复网络后刷新能自愈', Number(recovered) >= 1, `${recovered} 张卡`);

  // 4) 慢网（高延迟）：页面不能一直转圈不吭声
  await send('Network.emulateNetworkConditions', { offline: false, latency: 3000, downloadThroughput: 20000, uploadThroughput: 20000 });
  await evaluate(`document.getElementById('refresh')?.click()`);
  await sleep(5000);
  const slowState = await evaluate(`JSON.stringify({
    toast: document.getElementById('toast')?.textContent ?? '',
    cards: document.querySelectorAll('#board .card').length
  })`);
  const slow = JSON.parse(slowState ?? '{}');
  check('慢网：要么给出结果，要么给出等待/失败提示', Number(slow.cards) >= 1 || String(slow.toast).length > 0, `cards=${slow.cards} toast=${String(slow.toast).slice(0, 30)}`);

  // 5) 项目页同样要有提示（先把延迟复位，否则页面根本没加载出来）
  await send('Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
  await send('Network.setBlockedURLs', { urls: ['*api/roam/*'] });
  await send('Page.navigate', { url: `${BASE}/projects-ui` });
  await sleep(3000);
  const projectsOffline = await evaluate(`JSON.stringify({
    err: document.getElementById('err')?.textContent ?? '',
    body: document.body.innerText
  })`);
  const projectsState = JSON.parse(projectsOffline ?? '{}');
  const projectsSaysSomething = /连不上|失败|错误|重试|离线/.test(String(projectsState.err) + String(projectsState.body));
  check('断网打开项目页：给出人话，而不是白屏', projectsSaysSomething, ('err=' + String(projectsState.err)).slice(0, 80));

  await send('Network.setBlockedURLs', { urls: [] });

  const failed = checks.filter((item) => !item.ok);
  console.log(`\n  ${checks.length - failed.length}/${checks.length} 项通过`);
  if (failed.length > 0) process.exitCode = 1;
} catch (error) {
  console.error('  巡检崩了：', error?.message ?? error);
  process.exitCode = 1;
} finally {
  chrome?.kill();
  server.kill();
}
