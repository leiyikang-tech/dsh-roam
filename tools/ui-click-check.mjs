/**
 * 真点一遍：用无头浏览器驱动真实页面，验证"新建项目""邀请协作者"到底能不能用。
 *
 * 为什么不用 inject：inject 走的是 HTTP 层，页面能不能点、点完会发生什么它看不见。
 * 用户的抱怨（"根本没法创建项目/邀请协作者"）只有真点才能确认或否证。
 *
 * 实现：Chrome DevTools Protocol（Node 24 自带 WebSocket，不需要额外依赖）。
 *
 *   node tools/ui-click-check.mjs
 */

import { spawn } from 'node:child_process';
import { mkdirSync } from 'node:fs';

const PORT = 7841;
const BASE = `http://127.0.0.1:${PORT}`;
const CHROME = 'C:\\Users\\JA093188\\AppData\\Local\\ms-playwright\\chromium_headless_shell-1223\\chrome-headless-shell-win64\\chrome-headless-shell.exe';
const DEBUG_PORT = 9333;
const sleep = (ms) => new Promise((resolvePromise) => setTimeout(resolvePromise, ms));

const checks = [];
const check = (name, ok, extra = '') => {
  checks.push({ name, ok, extra });
  console.log(`  ${ok ? 'OK  ' : 'FAIL'} ${name}${extra ? '  ' + extra : ''}`);
};

const server = spawn(process.execPath, ['--experimental-strip-types', 'apps/roam-api/src/index.ts'], {
  env: { ...process.env, PORT: String(PORT), ROAM_TOKENS: 'tok-ui=alice|tenant-ui|task.read,task.write; tok-peer=bob|tenant-ui|task.read,task.write', ROAM_STORE: 'memory' },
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

  mkdirSync('dist/screens', { recursive: true });
  chrome = spawn(CHROME, [
    '--headless', '--disable-gpu', '--no-sandbox', '--hide-scrollbars',
    `--remote-debugging-port=${DEBUG_PORT}`,
    '--window-size=1360,900',
    `--user-data-dir=${process.env.TEMP}\\roam-ui-${Date.now().toString(36)}`,
    'about:blank',
  ], { stdio: 'ignore' });

  // 等 CDP 端口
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
  const send = (method, params = {}) =>
    new Promise((resolvePromise) => {
      const messageId = ++id;
      pending.set(messageId, resolvePromise);
      ws.send(JSON.stringify({ id: messageId, method, params }));
    });

  /** 在页面里求值，返回 JSON 化的结果 */
  const evaluate = async (expression) => {
    const result = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (result.result?.exceptionDetails) {
      return { error: result.result.exceptionDetails.text + ' ' + (result.result.exceptionDetails.exception?.description ?? '') };
    }
    return { value: result.result?.result?.value };
  };

  await send('Page.enable');
  await send('Runtime.enable');
  await send('Page.navigate', { url: `${BASE}/projects-ui` });
  await sleep(1500);

  // 页面自身状态
  const boot = await evaluate(`JSON.stringify({ hasBtnNew: !!document.getElementById('btn-new'), hasDlg: !!document.getElementById('dlg-new'), hasForm: !!document.getElementById('form-new'), err: document.getElementById('err')?.textContent ?? '', msg: document.getElementById('msg')?.textContent ?? '' })`);
  const bootState = JSON.parse(boot.value ?? '{}');
  check('页面加载且"新建项目"按钮存在', bootState.hasBtnNew === true, JSON.stringify(bootState));

  // 1) 点"新建项目" → 弹窗出现
  await evaluate(`document.getElementById('btn-new').click()`);
  await sleep(300);
  const dialogOpen = await evaluate(`document.getElementById('dlg-new').open === true`);
  check('点"新建项目"能弹出对话框', dialogOpen.value === true);

  // 2) 填名称 → 点"创建"
  const clicked = await evaluate(`(function(){
    var name = document.getElementById('new-name');
    name.value = 'UI 点击验证项目';
    name.dispatchEvent(new Event('input', { bubbles: true }));
    var buttons = [...document.querySelectorAll('#form-new button')];
    var create = buttons.find(function (b) { return b.value === 'create'; });
    if (!create) return JSON.stringify({ clicked: false, buttons: buttons.map(function (b) { return b.value || b.textContent; }) });
    create.click();
    return JSON.stringify({ clicked: true });
  })()`);
  const clickState = JSON.parse(clicked.value ?? '{}');
  check('对话框里有"创建"按钮并可点击', clickState.clicked === true, clickState.buttons ? `按钮：${clickState.buttons.join('/')}` : '');
  await sleep(1200);

  const afterCreate = await evaluate(`JSON.stringify({ err: document.getElementById('err')?.textContent ?? '', msg: document.getElementById('msg')?.textContent ?? '', items: [...document.querySelectorAll('#projects li, #project-list li, .proj-item')].map(function (n) { return n.textContent.trim(); }), body: document.body.innerText.slice(0, 200) })`);
  const created = JSON.parse(afterCreate.value ?? '{}');
  const projectsOnServer = await (await fetch(`${BASE}/api/roam/v1/projects`, { headers: { authorization: 'Bearer tok-ui', 'x-tenant-id': 'tenant-ui', 'x-scopes': 'task.read,task.write' } })).json();
  const serverProjects = projectsOnServer?.data?.items ?? [];
  check('点"创建"后服务端真的多了一个项目', serverProjects.length === 1, `服务端 ${serverProjects.length} 个${created.err ? '｜页面报错：' + created.err : ''}`);

  // 3) 邀请协作者
  const inviteResult = await evaluate(`(async function(){
    var result = { before: null, after: null, err: '' };
    var project = document.querySelector('#projects li, .proj-item');
    if (project) project.click();
    await new Promise(function (r) { setTimeout(r, 800); });
    var btn = document.getElementById('btn-invite');
    if (!btn) return JSON.stringify({ missingButton: true });
    btn.click();
    await new Promise(function (r) { setTimeout(r, 900); });
    result.after = document.getElementById('invite-token')?.textContent ?? '';
    result.boxHidden = document.getElementById('invite-box')?.hidden;
    result.err = document.getElementById('err')?.textContent ?? '';
    return JSON.stringify(result);
  })()`);
  const invite = JSON.parse(inviteResult.value ?? '{}');
  check('点"生成邀请链接"能拿到令牌', Boolean(invite.after && invite.after.length > 8), `token=${(invite.after ?? '').slice(0, 12)}… boxHidden=${invite.boxHidden}`);

  // 4) 邀请的另一半：对方怎么加入？（页面里有没有"用令牌申请加入"的入口）
  const joinUi = await evaluate(`JSON.stringify({
    hasJoinInput: !!document.querySelector('input[placeholder*="邀请"], input[placeholder*="令牌"], #join-token'),
    inputs: [...document.querySelectorAll('input,textarea')].map(function (n) { return n.id || n.placeholder || n.type; }),
    buttons: [...document.querySelectorAll('button')].map(function (n) { return n.textContent.trim(); })
  })`);
  const join = JSON.parse(joinUi.value ?? '{}');
  check('页面里有"用邀请令牌加入"的入口', join.hasJoinInput === true, `输入框：${(join.inputs ?? []).join(' / ')}`);


  // 5) 加入流程走通：对方用令牌申请 → 管理员批准 → 成员列表出现对方
  const joinFlow = await evaluate(`(async function(){
    var out = {};
    var token = document.getElementById('invite-token').textContent.trim();
    // 换 bob 的令牌直接调接口（模拟"另一台机器上的人"粘令牌点加入）
    return JSON.stringify({ token: token });
  })()`);
  const inviteToken = JSON.parse(joinFlow.value ?? '{}').token ?? '';

  const applyAsBob = await fetch(`${BASE}/api/roam/v1/project-invites/apply`, {
    method: 'POST',
    headers: { authorization: 'Bearer tok-peer', 'x-tenant-id': 'tenant-ui', 'x-scopes': 'task.read,task.write', 'content-type': 'application/json', 'idempotency-key': 'apply-' + Date.now() },
    body: JSON.stringify({ token: inviteToken }),
  });
  const applyBody = await applyAsBob.json();
  check('对方能用令牌申请加入', applyAsBob.ok, `${applyAsBob.status} ${applyBody?.error?.code ?? 'ok'}`);

  // 管理员批准
  const inviteId = applyBody?.data?.inviteId ?? '';
  const decide = await fetch(`${BASE}/api/roam/v1/project-invites/${inviteId}/decide`, {
    method: 'POST',
    headers: { authorization: 'Bearer tok-ui', 'x-tenant-id': 'tenant-ui', 'x-scopes': 'task.read,task.write', 'content-type': 'application/json', 'idempotency-key': 'decide-' + Date.now() },
    body: JSON.stringify({ decision: 'approve' }),
  });
  check('管理员批准邀请', decide.ok, `${decide.status}`);

  const members = await (await fetch(`${BASE}/api/roam/v1/projects/${serverProjects[0].projectId}/members`, {
    headers: { authorization: 'Bearer tok-ui', 'x-tenant-id': 'tenant-ui', 'x-scopes': 'task.read,task.write' },
  })).json();
  const names = (members?.data?.items ?? []).map((item) => item.principalId);
  check('批准后对方真的在成员列表里', names.includes('bob'), names.join(','));

  console.log(`\n  ---- 页面上的按钮 ----\n  ${(join.buttons ?? []).join(' ｜ ')}`);

  const failed = checks.filter((item) => !item.ok);
  console.log(`\n${checks.length - failed.length}/${checks.length} 项通过`);
  if (failed.length > 0) process.exitCode = 1;
} catch (error) {
  console.error('  检查崩了：', error?.message ?? error);
  process.exitCode = 1;
} finally {
  chrome?.kill();
  server.kill();
}
