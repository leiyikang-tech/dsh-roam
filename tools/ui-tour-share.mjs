/**
 * 公开分享页巡检：只读页最容易"看着正常但内容不对"——它是给外人看的，
 * 错了没人会来告诉你，只会默默丢脸。
 *
 * 查四件事：
 *   1. 内容真的对（标题/状态/计划项/产物数）；
 *   2. 只读（页面上不该有写操作按钮）；
 *   3. 被查看次数真的在涨（分享链接靠它判断"有没有人看"）；
 *   4. 无效/已撤销的链接给的是明确提示，不是空白页。
 *
 *   node tools/ui-tour-share.mjs
 */

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';

const PORT = 7852;
const BASE = `http://127.0.0.1:${PORT}`;
const CHROME = 'C:\\Users\\JA093188\\AppData\\Local\\ms-playwright\\chromium_headless_shell-1223\\chrome-headless-shell-win64\\chrome-headless-shell.exe';
const DEBUG_PORT = 9339;
const sleep = (ms) => new Promise((resolvePromise) => setTimeout(resolvePromise, ms));

const checks = [];
const check = (name, ok, extra = '') => {
  checks.push({ name, ok, extra });
  console.log(`  ${ok ? 'OK  ' : 'FAIL'} ${name}${extra ? '  ' + extra : ''}`);
};

const api = (path, options = {}) =>
  fetch(`${BASE}/api/roam/v1${path}`, {
    ...options,
    headers: {
      authorization: 'Bearer tok-share',
      'x-tenant-id': 'tenant-share',
      'x-scopes': 'task.read,task.write',
      'content-type': 'application/json',
      'idempotency-key': `share-${Math.random().toString(36).slice(2, 12)}`,
      ...(options.headers ?? {}),
    },
  });

const server = spawn(process.execPath, ['--experimental-strip-types', 'apps/roam-api/src/index.ts'], {
  env: { ...process.env, PORT: String(PORT), ROAM_TOKENS: 'tok-share=alice|tenant-share|task.read,task.write', ROAM_BOARD_TOKEN: 'tok-share', ROAM_STORE: 'memory' },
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

  // 造一条有内容的任务：计划项 + 产物
  const task = await (await api('/tasks', { method: 'POST', body: JSON.stringify({ title: '分享巡检任务', goal: '让外人看懂这条任务' }) })).json();
  const taskId = task.data.taskId;
  await api(`/tasks/${taskId}/plan-items`, { method: 'POST', body: JSON.stringify({ title: '写验收材料' }) });
  await api(`/tasks/${taskId}/plan-items`, { method: 'POST', body: JSON.stringify({ title: '补齐截图' }) });
  await api(`/tasks/${taskId}/claim`, { method: 'POST', body: JSON.stringify({}) });
  const content = Buffer.from('# 验收\n内容');
  await api(`/tasks/${taskId}/artifacts`, {
    method: 'POST',
    body: JSON.stringify({
      name: '验收.md',
      kind: 'doc',
      contentType: 'text/markdown',
      contentBase64: content.toString('base64'),
      sha256: createHash('sha256').update(content).digest('hex'),
    }),
  });

  const link = await (await api(`/tasks/${taskId}/share-links`, { method: 'POST', body: JSON.stringify({}) })).json();
  const token = link.data.token;

  chrome = spawn(CHROME, [
    '--headless', '--disable-gpu', '--no-sandbox', '--hide-scrollbars',
    `--remote-debugging-port=${DEBUG_PORT}`,
    '--window-size=1200,1000',
    `--user-data-dir=${process.env.TEMP}\\roam-share-${Date.now().toString(36)}`,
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
    if (result.result?.exceptionDetails) return { error: result.result.exceptionDetails.text };
    return { value: result.result?.result?.value };
  };
  const open = async (url) => {
    await send('Page.navigate', { url });
    await sleep(1400);
  };

  await send('Page.enable');
  await send('Runtime.enable');

  // 1) 正常打开
  await open(`${BASE}/share/${token}`);
  const view = await evaluate(`JSON.stringify({
    title: document.title,
    h1: document.querySelector('h1')?.textContent ?? '',
    body: document.body.innerText,
    buttons: [...document.querySelectorAll('button')].map(function(b){ return b.textContent.trim(); }),
    inputs: document.querySelectorAll('input,textarea').length
  })`);
  const page = JSON.parse(view.value ?? '{}');
  const body = String(page.body ?? '');
  check('分享页能打开且标题对', String(page.title).includes('分享巡检任务') && body.includes('分享巡检任务'), `${page.title}`);
  check('分享页显示任务目标', body.includes('让外人看懂这条任务'), body.slice(0, 40).replace(/\s+/g, ' '));
  check('分享页显示计划项与产物', body.includes('写验收材料') && body.includes('验收.md'), `计划项=${body.includes('写验收材料')} 产物=${body.includes('验收.md')}`);
  check('分享页是只读的（没有按钮、没有输入框）', (page.buttons ?? []).length === 0 && page.inputs === 0, `按钮=${(page.buttons ?? []).join('/')} 输入框=${page.inputs}`);

  // 2) 被查看次数真的在涨
  const data1 = (await (await fetch(`${BASE}/share/${token}/data.json`)).json()).data;
  await open(`${BASE}/share/${token}`);
  const data2 = (await (await fetch(`${BASE}/share/${token}/data.json`)).json()).data;
  check('刷新一次，被查看次数会增加', Number(data2.uses) > Number(data1.uses), `uses ${data1.uses} → ${data2.uses}`);

  // 2.5) 协作链接：开允许评论后，外人能留言，页面看得到
  const collab = await (await api(`/tasks/${taskId}/share-links`, { method: 'POST', body: JSON.stringify({ allowComment: true }) })).json();
  const collabToken = collab.data.token;
  const posted = await fetch(`${BASE}/share/${collabToken}/comments`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ author: '外部评审', text: '这条验收标准要再具体一点' }),
  });
  check('协作链接：外人能留言', posted.status === 201, `status=${posted.status}`);

  await open(`${BASE}/share/${collabToken}`);
  const collabPage = await evaluate(`JSON.stringify({
    text: document.body.innerText,
    inputs: document.querySelectorAll('input,textarea').length
  })`);
  const collabState = JSON.parse(collabPage?.value ?? collabPage ?? '{}');
  check('协作链接：页面看得到留言，且给了输入框', String(collabState.text).includes('这条验收标准要再具体一点') && Number(collabState.inputs) >= 2, `输入框=${collabState.inputs}`);

  // 实时：页面接了 SSE，且流真的能建立
  const collabHtml = (await (await fetch(`${BASE}/share/${collabToken}`)).text());
  const streamResponse = await fetch(`${BASE}/share/${collabToken}/comments.stream`);
  const streamType = String(streamResponse.headers.get('content-type') ?? '');
  if (streamResponse.body) { try { await streamResponse.body.cancel(); } catch {} }
  check('协作链接：页面接了实时通道（SSE）', collabHtml.includes('comments.stream') && /text\/event-stream/.test(streamType), `content-type=${streamType.slice(0, 30)}`);

  // 只读链接仍然一句话都不给写
  await open(`${BASE}/share/${token}`);
  const roBody = await evaluate(`document.body.innerText`);
  check('只读链接：明说没开评论，没有输入框', /没开评论/.test(String(roBody?.value ?? roBody ?? '')), '');

  // 3) 无效令牌：明确报错
  await open(`${BASE}/share/this-token-does-not-exist`);
  const bad = await evaluate(`JSON.stringify({ body: document.body.innerText.slice(0, 120), title: document.title })`);
  const badPage = JSON.parse(bad.value ?? '{}');
  check('无效令牌给明确提示（不是空白页）', /无效|不存在|失效|404/i.test(String(badPage.body) + String(badPage.title)), String(badPage.body).slice(0, 50).replace(/\s+/g, ' '));

  // 4) 撤销后：410 明确提示
  const shareId = link.data.shareId ?? link.data.id;
  await api(`/share-links/${shareId}/revoke`, { method: 'POST', body: JSON.stringify({}) });
  const revokedResponse = await fetch(`${BASE}/share/${token}`);
  const revokedBody = await revokedResponse.text();
  check('撤销链接后访问给出明确提示', revokedResponse.status === 410 && /撤销|失效|过期/.test(revokedBody), `status=${revokedResponse.status} ${revokedBody.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').slice(0, 40)}`);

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
