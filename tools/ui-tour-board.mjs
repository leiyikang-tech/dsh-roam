/**
 * 任务板页（/board）按钮巡检：和项目页那套一样，点完核对"真的变了吗"。
 *
 * 板子是所有人第一眼看到的东西，它坏了比什么都严重；
 * 而且板子上的操作（建任务/认领/推进状态/发讨论）都是"点一下应该改变状态"的，
 * 正好适合用结果断言。
 *
 *   node tools/ui-tour-board.mjs
 */

import { spawn } from 'node:child_process';

const PORT = 7848;
const BASE = `http://127.0.0.1:${PORT}`;
const CHROME = 'C:\\Users\\JA093188\\AppData\\Local\\ms-playwright\\chromium_headless_shell-1223\\chrome-headless-shell-win64\\chrome-headless-shell.exe';
const DEBUG_PORT = 9337;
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
      authorization: 'Bearer tok-board',
      'x-tenant-id': 'tenant-board',
      'x-scopes': 'task.read,task.write',
      'content-type': 'application/json',
      'idempotency-key': `board-${Math.random().toString(36).slice(2, 12)}`,
      ...(options.headers ?? {}),
    },
  });

const server = spawn(process.execPath, ['--experimental-strip-types', 'apps/roam-api/src/index.ts'], {
  env: {
    ...process.env,
    PORT: String(PORT),
    ROAM_TOKENS: 'tok-board=alice|tenant-board|task.read,task.write',
    // 让页面和巡检用同一个令牌 → 同一个租户
    ROAM_BOARD_TOKEN: 'tok-board',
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

  chrome = spawn(CHROME, [
    '--headless', '--disable-gpu', '--no-sandbox', '--hide-scrollbars',
    `--remote-debugging-port=${DEBUG_PORT}`,
    '--window-size=1440,1000',
    `--user-data-dir=${process.env.TEMP}\\roam-board-tour-${Date.now().toString(36)}`,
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

  await send('Page.enable');
  await send('Runtime.enable');
  await send('Page.navigate', { url: `${BASE}/board` });
  await sleep(1800);

  const boot = await evaluate(`JSON.stringify({
    cards: document.querySelectorAll('#board [data-testid="card"], #board .card').length,
    identity: document.getElementById('identity')?.textContent ?? '',
    hint: document.getElementById('mode-hint')?.textContent ?? '',
    hasNew: !!document.getElementById('new'),
    hasSeed: !!document.getElementById('seed')
  })`);
  const booted = JSON.parse(boot.value ?? '{}');
  check('板子能打开、能认身份', booted.hasNew === true && String(booted.identity).length > 0, JSON.stringify(booted).slice(0, 100));

  // 1) 灌演示数据
  await evaluate(`document.getElementById('seed')?.click()`);
  await sleep(1500);
  const seeded = await (await api('/tasks?limit=50')).json();
  check('灌演示数据：服务端真的多了任务', (seeded?.data?.items ?? []).length >= 3, `${(seeded?.data?.items ?? []).length} 条`);

  // 2) 新建任务
  const created = await evaluate(`(async function(){
    document.getElementById('new')?.click();
    await new Promise(function(r){ setTimeout(r, 500); });
    var dialog = document.getElementById('dialog');
    var form = document.getElementById('form');
    if (!form) return JSON.stringify({ missing: 'form', dialogOpen: dialog?.open });
    var inputs = [...form.querySelectorAll('input,textarea,select')].map(function(n){ return n.id || n.name || n.type; });
    var titleInput = document.getElementById('title') || form.querySelector('input[type="text"], input:not([type])');
    if (!titleInput) return JSON.stringify({ missing: 'title', inputs: inputs });
    titleInput.value = '巡检新建的任务';
    titleInput.dispatchEvent(new Event('input', { bubbles: true }));
    var submit = form.querySelector('button[type="submit"]') || [...form.querySelectorAll('button')].find(function(b){ return /创建|确定|保存/.test(b.textContent); });
    if (submit) submit.click();
    await new Promise(function(r){ setTimeout(r, 1800); });
    return JSON.stringify({ inputs: inputs, clicked: !!submit, submitText: submit ? submit.textContent.trim() : '' });
  })()`);
  const formState = JSON.parse(created.value ?? '{}');
  const afterCreate = await (await api('/tasks?limit=50')).json();
  const titles = (afterCreate?.data?.items ?? []).map((item) => item.title);
  check('新建任务：服务端出现这条任务', titles.includes('巡检新建的任务'), `titles=${titles.slice(0, 4).join(' | ')}`);

  // 3) 认领：点卡片上的认领 → 状态变 RUNNING 且有 assignee
  const claimed = await evaluate(`(async function(){
    var buttons = [...document.querySelectorAll('#board button')].map(function(b){ return b.textContent.trim(); });
    var claim = [...document.querySelectorAll('#board button')].find(function(b){ return /开始|认领|领取|Claim/.test(b.textContent); });
    if (!claim) return JSON.stringify({ missing: true, buttons: buttons.slice(0, 12) });
    claim.click();
    await new Promise(function(r){ setTimeout(r, 1600); });
    return JSON.stringify({ clicked: true });
  })()`);
  const claimState = JSON.parse(claimed.value ?? '{}');
  const afterClaim = await (await api('/tasks?limit=50')).json();
  const afterClaimItems = afterClaim?.data?.items ?? [];
  const distribution = afterClaimItems.reduce((acc, item) => { acc[item.state] = (acc[item.state] ?? 0) + 1; return acc; }, {});
  const running = afterClaimItems.filter((item) => item.state === 'RUNNING');
  check('认领：点"开始"后有条目进入 RUNNING', claimState.missing ? false : running.length >= 1, claimState.missing ? `卡片上没有认领按钮：${(claimState.buttons ?? []).join(' / ')}` : `RUNNING ${running.length} 条，分布 ${JSON.stringify(distribution)}`);

  // 4) 打开抽屉 + 发一条讨论
  const discussed = await evaluate(`(async function(){
    // 卡片本身不打开讨论，卡片上的讨论按钮才是入口
    var card = document.querySelector('#board .card');
    if (!card) return JSON.stringify({ missing: 'card' });
    var talk = [...card.querySelectorAll('button')].find(function(b){ return /讨论/.test(b.textContent); });
    if (!talk) return JSON.stringify({ missing: 'talk-button', buttons: [...card.querySelectorAll('button')].map(function(b){ return b.textContent.trim(); }) });
    talk.click();
    await new Promise(function(r){ setTimeout(r, 1400); });
    var drawerOpen = document.getElementById('drawer')?.classList.contains('open') || document.getElementById('drawer')?.hidden === false;
    var body = document.getElementById('entry-body');
    if (!body) return JSON.stringify({ drawerOpen: drawerOpen, missing: 'entry-body' });
    body.value = '巡检发的讨论';
    body.dispatchEvent(new Event('input', { bubbles: true }));
    document.getElementById('entry-send')?.click();
    await new Promise(function(r){ setTimeout(r, 1600); });
    return JSON.stringify({ drawerOpen: drawerOpen, thread: document.getElementById('thread')?.textContent?.slice(0, 60) ?? '' });
  })()`);
  const talkState = JSON.parse(discussed.value ?? '{}');
  const drawerTaskId = await evaluate(`(function(){
    var sub = document.getElementById('thread-sub')?.textContent ?? '';
    var title = document.getElementById('thread-title')?.textContent ?? '';
    return JSON.stringify({ sub: sub.slice(0, 60), title: title.slice(0, 40) });
  })()`);
  const drawerState = JSON.parse(drawerTaskId.value ?? '{}');
  let foundIn = '';
  for (const item of afterClaimItems) {
    const thread = await (await api(`/tasks/${item.taskId}/discussion`)).json();
    const entries = thread?.data?.items ?? [];
    if (entries.some((entry) => String(entry.body).includes('巡检发的讨论'))) { foundIn = item.taskId; break; }
  }
  check('发讨论：服务端真的多了一条', Boolean(foundIn), `入口${talkState.drawerOpen ? '已打开' : '没打开'}｜落在 ${foundIn || '（没找到）'}`);

  // 5) 刷新按钮
  await evaluate(`document.getElementById('refresh')?.click()`);
  await sleep(1500);
  const errText = await evaluate(`document.getElementById('toast')?.textContent ?? ''`);
  // 分享页有人留言 → 看板卡片上要能看到"有几条留言"
  {
    const targetTask = (seeded?.data?.items ?? []).find((item) => item?.taskId);
    if (targetTask) {
      const share = await (await api(`/tasks/${targetTask.taskId}/share-links`, { method: 'POST', body: JSON.stringify({ allowComment: true }) })).json();
      await fetch(`${BASE}/share/${share.data.token}/comments`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ author: '外部评审', text: '看板上能看出这条有讨论吗' }),
      });
      await send('Page.navigate', { url: `${BASE}/board` });
      await sleep(2000);
      const badge = await evaluate(`JSON.stringify({
        text: [...document.querySelectorAll('.card-comments')].map((node) => node.textContent).join(' | ')
      })`);
      const badgeState = JSON.parse(badge?.value ?? badge ?? '{}');
      check('看板卡片上显示留言数', /条留言/.test(String(badgeState.text)), String(badgeState.text).slice(0, 40));
    }
  }

  // 线程视图：给一条任务写进度，看板上要能看到这一行
  {
    const targetTask = (seeded?.data?.items ?? []).find((item) => item?.taskId);
    if (targetTask) {
      await api(`/tasks/${targetTask.taskId}/thread`, {
        method: 'POST',
        body: JSON.stringify({ line: '巡检写入的进度：正在核对结账逻辑', steps: [{ title: '读代码', done: true }, { title: '写补丁' }] }),
      });
      await send('Page.navigate', { url: `${BASE}/board` });
      await sleep(1500);
      const view = await evaluate(`JSON.stringify({
        lines: [...document.querySelectorAll('.thread-line')].map((node) => node.textContent).join(' | '),
        metas: [...document.querySelectorAll('.thread-meta')].map((node) => node.textContent).join(' | ')
      })`);
      const state = JSON.parse(view?.value ?? view ?? '{}');
      check('看板显示线程进度行', /正在核对结账逻辑/.test(String(state.lines)), String(state.lines).slice(0, 40));
      check('看板显示步骤与状态', /步骤 1\/2|步骤/.test(String(state.metas)), String(state.metas).slice(0, 40));
    }
  }

  // 线程消掉：卡片上有按钮；接口消掉之后，卡片真的显示"已消掉"
  {
    const target = (seeded?.data?.items ?? []).find((item) => item?.taskId);
    if (target) {
      const buttons = await evaluate("(function(){ var nodes = document.querySelectorAll('[data-thread-resolve]'); return JSON.stringify({ count: nodes.length, text: nodes.length ? nodes[0].textContent : '' }); })()");
      const found = JSON.parse(String(buttons?.value ?? '{}'));
      check('任务板：卡片上有消掉按钮', found.count > 0 && /消掉|恢复/.test(String(found.text)), JSON.stringify(found));

      const h = { authorization: 'Bearer tok-board', 'x-scopes': 'task.read,task.write', 'x-tenant-id': 'tenant-board', 'content-type': 'application/json', 'idempotency-key': 'tour-resolve-' + Date.now() };
      const posted = await fetch(BASE + '/api/roam/v1/tasks/' + target.taskId + '/thread', { method: 'POST', headers: h, body: JSON.stringify({ resolve: true }) });
      const postedBody = await posted.json().catch(() => ({}));
      check('任务板：接口消掉线程返回 resolved', posted.ok && postedBody?.data?.group === 'resolved', 'status=' + posted.status);

      await evaluate('(function(){ var button = document.getElementById("refresh"); if (button) button.click(); })()');
      await sleep(1800);
      const shown = await evaluate("(function(){ var metas = document.querySelectorAll('.thread-meta'); var hit = 0; for (var i = 0; i < metas.length; i += 1) { if (/已消掉/.test(metas[i].textContent)) hit += 1; } return hit; })()");
      check('任务板：消掉之后卡片显示已消掉', Number(shown?.value ?? 0) > 0, 'hits=' + (shown?.value ?? 0));
    }
  }

  // 干完但没给结论：卡片上要出现「等你判断」（由服务端 settle 现算出来的）
  {
    const h = { authorization: 'Bearer tok-board', 'x-scopes': 'task.read,task.write', 'x-tenant-id': 'tenant-board', 'content-type': 'application/json' };
    const created = await (await fetch(BASE + '/api/roam/v1/tasks', { method: 'POST', headers: { ...h, 'idempotency-key': 'tour-settle-a-' + Date.now() }, body: JSON.stringify({ title: '干完没结论的任务' }) })).json();
    const taskId = created?.data?.taskId ?? '';
    if (taskId) {
      const move = (to, key) => fetch(BASE + '/api/roam/v1/tasks/' + taskId + '/transition', { method: 'POST', headers: { ...h, 'idempotency-key': key + Date.now() }, body: JSON.stringify({ to }) });
      await move('RUNNING', 'tour-settle-b-');
      await move('COMPLETED', 'tour-settle-c-');
      const detail = await (await fetch(BASE + '/api/roam/v1/tasks/' + taskId, { headers: h })).json();
      const settle = detail?.data?.thread?.settle ?? null;
      check('线程干完没有结论时，服务端说要判断', settle?.needed === true, JSON.stringify(settle).slice(0, 60));

      await evaluate("(function () { var button = document.getElementById('refresh'); if (button) button.click(); })()");
      await sleep(1800);
      const label = await evaluate("(function () { var metas = document.querySelectorAll('.thread-meta'); for (var i = 0; i < metas.length; i += 1) { if (/等你判断/.test(metas[i].textContent)) return 'yes'; } return 'no'; })()");
      check('看板：该判断的线程标出等你判断', String(label?.value ?? label) === 'yes', String(label?.value ?? label));
    }
  }

  check('刷新：不报错', !/错误|失败/.test(errText.value ?? ''), String(errText.value ?? '').slice(0, 40));


  // 6) 只读模式：页面该明说"只能看"，而且写操作真的不生效
  const readonlyPort = PORT + 1;
  const readonlyBase = `http://127.0.0.1:${readonlyPort}`;
  const readonlyServer = spawn(process.execPath, ['--experimental-strip-types', 'apps/roam-api/src/index.ts'], {
    env: {
      ...process.env,
      PORT: String(readonlyPort),
      ROAM_TOKENS: 'tok-board=alice|tenant-board|task.read,task.write; tok-ro=viewer|tenant-board|task.read',
      ROAM_BOARD_TOKEN: 'tok-ro',
      ROAM_BOARD_READONLY: '1',
      ROAM_STORE: 'memory',
    },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  try {
    for (let i = 0; i < 80; i += 1) {
      try { if ((await fetch(`${readonlyBase}/healthz`)).ok) break; } catch { /* 等 */ }
      await sleep(250);
    }
    await send('Page.navigate', { url: `${readonlyBase}/board` });
    await sleep(1600);
    const ro = await evaluate(`JSON.stringify({
      hint: document.getElementById('readonly-hint')?.hidden === false ? (document.getElementById('readonly-hint')?.textContent ?? '') : '',
      mode: document.getElementById('mode-hint')?.textContent ?? '',
      buttons: [...document.querySelectorAll('#board button')].map(function(b){ return b.textContent.trim(); }).slice(0, 8)
    })`);
    const readonlyPage = JSON.parse(ro.value ?? '{}');
    check('只读模式：页面明说只能看', String(readonlyPage.mode).includes('只读') || Boolean(readonlyPage.hint), `mode=${readonlyPage.mode}`);

    // 先用写令牌灌一条，确保"只读令牌写被拒"这条真被执行到（否则会静默跳过）
    await fetch(`${readonlyBase}/api/roam/v1/tasks`, {
      method: 'POST',
      headers: { authorization: 'Bearer tok-board', 'x-scopes': 'task.read,task.write', 'content-type': 'application/json', 'idempotency-key': 'ro-seed-' + Date.now() },
      body: JSON.stringify({ title: '只读模式下的任务' }),
    });
    const before = await (await fetch(`${readonlyBase}/api/roam/v1/tasks?limit=50`, { headers: { authorization: 'Bearer tok-ro', 'x-scopes': 'task.read' } })).json();
    const anyTask = (before?.data?.items ?? [])[0];
    check('只读模式：板子上没有可写的按钮', !(readonlyPage.buttons ?? []).some((label) => /开始|认领|完成|新建/.test(label)), `按钮=${(readonlyPage.buttons ?? []).join('/')}`);
    check('只读模式：服务端确实有任务可试', Boolean(anyTask), `${(before?.data?.items ?? []).length} 条`);
    if (anyTask) {
      const attempt = await fetch(`${readonlyBase}/api/roam/v1/tasks/${anyTask.taskId}/claim`, {
        method: 'POST',
        headers: { authorization: 'Bearer tok-ro', 'x-scopes': 'task.read', 'content-type': 'application/json', 'idempotency-key': 'ro-' + Date.now() },
        body: JSON.stringify({}),
      });
      check('只读令牌写操作被服务端拒绝', attempt.status === 403, `status=${attempt.status}`);
    }
  } finally {
    readonlyServer.kill();
  }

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
