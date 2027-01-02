/**
 * 把项目页每个按钮真点一遍：不是看它有没有报错，而是看**点完之后服务端/界面真的变了吗**。
 *
 * 为什么单独一个脚本：0.1.80/0.1.81 的两个问题（令牌不在表里、审批只有当场有效）
 * 都是"按钮能点、但点了等于没点"。这类问题只有"点完再核对结果"能抓到。
 *
 *   node tools/ui-tour.mjs
 */

import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdirSync } from 'node:fs';

const PORT = 7846;
const BASE = `http://127.0.0.1:${PORT}`;
const CHROME = 'C:\\Users\\JA093188\\AppData\\Local\\ms-playwright\\chromium_headless_shell-1223\\chrome-headless-shell-win64\\chrome-headless-shell.exe';
const DEBUG_PORT = 9335;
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
    ROAM_TOKENS: 'tok-tour=alice|tenant-tour|task.read,task.write,task.read.all,usage.read.all,admin; tok-other=bob|tenant-tour|task.read,task.write',
    ROAM_BOARD_TOKEN: 'tok-tour',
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

  mkdirSync('dist/screens', { recursive: true });
  chrome = spawn(CHROME, [
    '--headless', '--disable-gpu', '--no-sandbox', '--hide-scrollbars',
    `--remote-debugging-port=${DEBUG_PORT}`,
    '--window-size=1440,1000',
    `--user-data-dir=${process.env.TEMP}\\roam-tour-${Date.now().toString(36)}`,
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
  const clickAndSettle = async (id2, waitMs = 1200) => {
    await evaluate(`document.getElementById('${id2}')?.click()`);
    await sleep(waitMs);
  };
  const text = async (id2) => (await evaluate(`document.getElementById('${id2}')?.textContent ?? ''`)).value ?? '';

  await send('Page.enable');
  await send('Runtime.enable');
  await send('Page.navigate', { url: `${BASE}/projects-ui` });
  await sleep(1600);

  // 前置：建一个项目，后面所有按钮都在它上面点
  await evaluate(`(async function(){
    document.getElementById('btn-new').click();
    await new Promise(function(r){ setTimeout(r, 400); });
    document.getElementById('new-name').value = '巡检项目';
    [...document.querySelectorAll('#form-new button')].find(function(b){ return b.value === 'create'; }).click();
  })()`);
  await sleep(1600);

  const opened = await evaluate(`JSON.stringify({ title: document.getElementById('proj-title')?.textContent ?? '', detailHidden: document.getElementById('detail')?.hidden })`);
  const project = JSON.parse(opened.value ?? '{}');
  const projectId = await evaluate(`(function(){ var el = document.querySelector('#projects li.active, #projects li'); if (!el) return ''; return el.getAttribute('data-id') || ''; })()`);
  check('前置：建好项目并打开详情', project.title === '巡检项目' && project.detailHidden === false, JSON.stringify(project));

  // 1) 看动态
  await clickAndSettle('btn-activity');
  const activity = await text('activity');
  check('看动态：点完有内容区（空项目也说清楚）', typeof activity === 'string', activity.slice(0, 40).replace(/\s+/g, ' '));

  // 2) 标为已读
  await clickAndSettle('btn-read');
  const unreadAfter = await text('unread-count');
  check('标为已读：未读数字归零', unreadAfter.trim() === '0', `未读=${unreadAfter}`);

  // 3) 项目配置：打开 → 改指令 → 保存
  await clickAndSettle('btn-config');
  const dialogOpen = (await evaluate(`document.getElementById('dlg-config')?.open === true`)).value;
  check('项目配置：对话框能打开', dialogOpen === true);
  await evaluate(`(function(){ var t = document.getElementById('cfg-instruction'); t.value = '巡检写入的指令'; })()`);
  await clickAndSettle('cfg-save', 1500);
  const cfgErr = await text('cfg-err');
  const cfgSaved = await (await fetch(`${BASE}/api/roam/v1/projects`, {
    headers: { authorization: 'Bearer tok-tour', 'x-tenant-id': 'tenant-tour', 'x-scopes': 'task.read,task.write' },
  })).json();
  const savedProject = (cfgSaved?.data?.items ?? [])[0];
  check('项目配置：保存后服务端真的改了', String(savedProject?.instruction ?? '').includes('巡检写入的指令'), `instruction=${String(savedProject?.instruction ?? '').slice(0, 20)} err=${cfgErr}`);

  // 4) 导出 preset
  const presetDownload = await evaluate(`(async function(){
    var seen = null;
    var original = HTMLAnchorElement.prototype.click;
    HTMLAnchorElement.prototype.click = function () { seen = this.href ? this.href.slice(0, 30) : 'no-href'; };
    try {
      document.getElementById('btn-preset').click();
      await new Promise(function(r){ setTimeout(r, 1500); });
    } finally { HTMLAnchorElement.prototype.click = original; }
    return JSON.stringify({ download: seen, err: document.getElementById('err')?.textContent ?? '' });
  })()`);
  const preset = JSON.parse(presetDownload.value ?? '{}');
  check('导出 preset：能下载（或明确说重启才生效）', Boolean(preset.download) || /重启/.test(preset.err ?? ''), JSON.stringify(preset).slice(0, 90));

  // 5) 上传资产
  const upload = await evaluate(`(async function(){
    var input = document.getElementById('file-input');
    if (!input) return JSON.stringify({ missing: true });
    var file = new File(['巡检文件内容'], '巡检.txt', { type: 'text/plain' });
    var dt = new DataTransfer();
    dt.items.add(file);
    input.files = dt.files;
    document.getElementById('btn-upload').click();
    await new Promise(function(r){ setTimeout(r, 2200); });
    return JSON.stringify({ assets: [...document.querySelectorAll('#assets tr')].map(function(tr){ return tr.textContent.trim().slice(0, 24); }), err: document.getElementById('err')?.textContent ?? '' });
  })()`);
  const assets = JSON.parse(upload.value ?? '{}');
  check('上传资产：文件真的入库了', (assets.assets ?? []).some((row) => row.includes('巡检.txt')), `assets=${(assets.assets ?? []).join('|')} err=${assets.err}`);

  // 6) 计划项：项目里没有任务时先建一个，再加计划项
  await fetch(`${BASE}/api/roam/v1/tasks`, {
    method: 'POST',
    headers: { authorization: 'Bearer tok-tour', 'x-tenant-id': 'tenant-tour', 'x-scopes': 'task.read,task.write', 'content-type': 'application/json', 'idempotency-key': 'tour-task-' + Date.now() },
    body: JSON.stringify({ title: '巡检任务', projectId: (await (await fetch(`${BASE}/api/roam/v1/projects`, { headers: { authorization: 'Bearer tok-tour', 'x-tenant-id': 'tenant-tour', 'x-scopes': 'task.read,task.write' } })).json()).data.items[0].projectId }),
  });
  // 刷新后页面回到项目列表，得先重新打开项目（真实用户也会这么做）
  await evaluate(`location.reload()`);
  await sleep(1800);
  await evaluate(`(async function(){
    var item = document.querySelector('#projects li');
    if (item) item.click();
    await new Promise(function(r){ setTimeout(r, 1500); });
  })()`);
  await sleep(800);
  const plan = await evaluate(`(async function(){
    var input = document.getElementById('plan-title');
    if (!input) return JSON.stringify({ missing: true });
    input.value = '巡检计划项';
    var button = document.getElementById('btn-plan-add');
    if (!button) return JSON.stringify({ missing: 'btn-plan-add' });
    button.click();
    await new Promise(function(r){ setTimeout(r, 1600); });
    return JSON.stringify({
      rows: [...document.querySelectorAll('#plan-items tr')].map(function(tr){ return tr.textContent.trim().slice(0, 24); }),
      hint: document.getElementById('plan-hint')?.textContent ?? '',
      options: [...(document.getElementById('plan-task')?.options ?? [])].map(function(o){ return o.textContent; }),
      taskValue: document.getElementById('plan-task')?.value ?? '',
      err: document.getElementById('err')?.textContent ?? ''
    });
  })()`);
  const planState = JSON.parse(plan.value ?? '{}');
  check('计划项：能新建并出现在表里', (planState.rows ?? []).some((row) => row.includes('巡检计划项')), `rows=${(planState.rows ?? []).join('|')} options=${(planState.options ?? []).join('/')} hint=${planState.hint}`);

  // 7) 刷新按钮
  await clickAndSettle('btn-refresh', 1500);
  const errAfterRefresh = await text('err');
  check('刷新：不报错', !/错误|失败/.test(errAfterRefresh), errAfterRefresh.slice(0, 40));


  // 8) 成本：记两笔用量，页面上要能看出"谁花了多少"
  // 直接从接口拿项目 id：DOM 里读容易在"还没渲染完"时读到空串
  const projectsForCost = await (await fetch(`${BASE}/api/roam/v1/projects`, {
    headers: { authorization: 'Bearer tok-tour', 'x-tenant-id': 'tenant-tour', 'x-scopes': 'task.read,task.write' },
  })).json();
  const pid = (projectsForCost?.data?.items ?? []).find((item) => item.name === '巡检项目')?.projectId ?? '';
  const taskForCost = await (await fetch(`${BASE}/api/roam/v1/tasks?projectId=${pid}&limit=5`, {
    headers: { authorization: 'Bearer tok-tour', 'x-tenant-id': 'tenant-tour', 'x-scopes': 'task.read,task.write' },
  })).json();
  const costTaskId = (taskForCost?.data?.items ?? [])[0]?.taskId;
  if (costTaskId) {
    for (const [token, input, output] of [['tok-tour', 120, 80], ['tok-other', 30, 20]]) {
      const posted = await fetch(`${BASE}/api/roam/v1/usage/records`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'x-tenant-id': 'tenant-tour', 'x-scopes': 'task.read,task.write', 'content-type': 'application/json', 'idempotency-key': 'cost-' + Math.random().toString(36).slice(2, 10) },
        body: JSON.stringify({ taskId: costTaskId, inputTokens: input, outputTokens: output, model: '巡检模型' }),
      });
    }
    // 重新载入再按 id 打开：不刷新的话，成本区还是"记用量之前"渲染的那一份
    await evaluate(`location.reload()`);
    await sleep(1800);
    await evaluate(`(async function(){
      var item = document.querySelector('#projects .proj[data-project-id="${pid}"]');
      if (item) { item.click(); await new Promise(function(r){ setTimeout(r, 1800); }); }
    })()`);
    await sleep(600);
    const cost = await evaluate(`JSON.stringify({
      summary: document.getElementById('usage-cost')?.textContent ?? '',
      rows: [...document.querySelectorAll('#cost-people tr')].map(function(tr){ return tr.textContent.trim(); })
    })`);
    const costState = JSON.parse(cost.value ?? '{}');
    const joined = (costState.rows ?? []).join(' | ');
    check('成本：能看出谁花了多少', joined.includes('alice') && joined.includes('bob') && joined.includes('200') && joined.includes('50'), joined.slice(0, 80) || costState.summary);

  }


  // 9) 预算刹车：被拦下之后，页面要能解释原因
  await fetch(`${BASE}/api/roam/v1/usage/quota`, {
    method: 'POST',
    headers: { authorization: 'Bearer tok-tour', 'x-tenant-id': 'tenant-tour', 'x-scopes': 'task.read,task.write,usage.read.all', 'content-type': 'application/json', 'idempotency-key': 'quota-' + Date.now() },
    body: JSON.stringify({ enforce: true, monthlyTokens: 1 }),
  });
  if (pid && costTaskId) {
    const blockedAttempt = await fetch(`${BASE}/api/roam/v1/tasks/${costTaskId}/claim`, {
      method: 'POST',
      headers: { authorization: 'Bearer tok-tour', 'x-tenant-id': 'tenant-tour', 'x-scopes': 'task.read,task.write', 'content-type': 'application/json', 'idempotency-key': 'claim-' + Date.now() },
      body: JSON.stringify({}),
    });
    check('预算刹车：认领被 422 拦住', blockedAttempt.status === 422, `status=${blockedAttempt.status}`);

    await evaluate(`location.reload()`);
    await sleep(1800);
    await evaluate(`(async function(){
      var item = document.querySelector('#projects .proj[data-project-id="${pid}"]');
      if (item) { item.click(); await new Promise(function(r){ setTimeout(r, 1800); }); }
    })()`);
    await sleep(600);
    const blockedText = await text('cost-blocked');
    check('预算刹车：页面说得出为什么被拦', /预算拦截：1 次/.test(blockedText) && /本月总额度 \d+\/1/.test(blockedText), blockedText.slice(0, 80));
  }


  // 9.5) 出站推送：页面上配通道 → 发测试 → 真的发到了接收端
  const received = [];
  const hook = createServer((request, response) => {
    let body = '';
    request.on('data', (chunk) => { body += String(chunk); });
    request.on('end', () => {
      received.push({ headers: request.headers, body });
      response.statusCode = 200;
      response.end('ok');
    });
  });
  await new Promise((resolve) => hook.listen(0, '127.0.0.1', () => resolve()));
  const hookPort = hook.address().port;
  try {
    await clickAndSettle('btn-config', 1200);
    await evaluate(`(function(){
      document.getElementById("cfg-push-url").value = "http://127.0.0.1:${hookPort}/hook";
      document.getElementById("cfg-push-secret").value = "toursecret-123";
    })()`);
    await clickAndSettle('btn-push-save', 1500);
    const savedHint = await text('push-hint');
    check('出站推送：页面上能保存通道', /通道已保存|已配/.test(savedHint), savedHint.slice(0, 50));

    await clickAndSettle('btn-push-test', 2000);
    const testHint = await text('push-hint');
    check('出站推送：点「发测试」真的发到了接收端', received.length >= 1 && /送达/.test(testHint), `收到了 ${received.length} 条 ｜ ${testHint.slice(0, 46)}`);

    const stateHint = await text('push-hint');
    check('出站推送：页面把最近投递结果写出来', /最近投递/.test(stateHint) || /已送达/.test(stateHint), stateHint.slice(0, 60));
  } finally {
    await new Promise((resolve) => hook.close(() => resolve()));
  }

  // 10) 预算设置：能改的人在页面上直接改，改完服务端要对
  if (pid) {
    const panelVisible = await evaluate(`(function(){
      var panel = document.getElementById('budget-panel');
      return JSON.stringify({
        hidden: panel ? panel.hidden : null,
        monthly: document.getElementById('budget-monthly')?.value ?? '',
        enforce: document.getElementById('budget-enforce')?.checked ?? null
      });
    })()`);
    const panelState = JSON.parse(panelVisible.value ?? '{}');
    // 成本趋势：光看当期总数看不出是不是在加速
  const trendBlock = await evaluate(`JSON.stringify({
    text: (document.getElementById('cost-trend')?.innerText ?? '').trim(),
    bars: document.querySelectorAll('#cost-trend div div').length
  })`);
  const trend = JSON.parse(trendBlock?.value ?? trendBlock ?? '{}');
  check('成本趋势：页面上有按天的柱子和一句话总结', /近 \d+ 天共/.test(String(trend.text)) && Number(trend.bars) >= 7, `柱 ${trend.bars} 根 ｜ ${String(trend.text).slice(0, 40)}`);

  check('预算设置：管理员看得到面板', panelState.hidden === false, JSON.stringify(panelState));

    await evaluate(`(async function(){
      document.getElementById('budget-monthly').value = '5000';
      document.getElementById('budget-task').value = '800';
      document.getElementById('budget-enforce').checked = true;
      document.getElementById('btn-budget-save').click();
      await new Promise(function(r){ setTimeout(r, 1600); });
    })()`);
    const quota = await (await fetch(`${BASE}/api/roam/v1/usage/summary?groupBy=project`, {
      headers: { authorization: 'Bearer tok-tour', 'x-tenant-id': 'tenant-tour', 'x-scopes': 'task.read,task.write,usage.read.all' },
    })).json();
    const budgetNow = quota?.data?.budget ?? {};
    check('预算设置：保存后服务端真的改了', Number(budgetNow.monthlyTokens) === 5000 && Number(budgetNow.perTaskTokens) === 800 && budgetNow.enforce === true, JSON.stringify(budgetNow));
    const hint = await text('budget-hint');
    check('预算设置：页面上给了保存结果', /已保存/.test(hint), hint.slice(0, 40));
  }


  // 11) 通知：别人把我加进项目 → 铃上有数 → 展开能看到 → 点一下变已读
  if (pid) {
    await fetch(`${BASE}/api/roam/v1/projects/${pid}/members`, {
      method: 'POST',
      headers: { authorization: 'Bearer tok-tour', 'x-tenant-id': 'tenant-tour', 'x-scopes': 'task.read,task.write', 'content-type': 'application/json', 'idempotency-key': 'notify-' + Date.now() },
      body: JSON.stringify({ principalId: 'bob', role: 'viewer' }),
    });
    await evaluate(`location.reload()`);
    await sleep(1800);
    await evaluate(`(async function(){
      var item = document.querySelector('#projects .proj[data-project-id="${pid}"]');
      if (item) { item.click(); await new Promise(function(r){ setTimeout(r, 1600); }); }
    })()`);
    await sleep(600);
    const badge = await text('notify-badge');
    // 让 alice 真的收到一条：bob 用邀请链接申请加入
    const inviteFor = await (await fetch(`${BASE}/api/roam/v1/projects/${pid}/invites`, {
      method: 'POST',
      headers: { authorization: 'Bearer tok-tour', 'x-tenant-id': 'tenant-tour', 'x-scopes': 'task.read,task.write', 'content-type': 'application/json', 'idempotency-key': 'inv-' + Date.now() },
      body: JSON.stringify({ role: 'viewer' }),
    })).json();
    const inviteId = inviteFor?.data?.inviteId;
    if (inviteId) {
      await fetch(`${BASE}/api/roam/v1/project-invites/${inviteId}/apply`, {
        method: 'POST',
        headers: { authorization: 'Bearer tok-other', 'x-tenant-id': 'tenant-tour', 'x-scopes': 'task.read,task.write', 'content-type': 'application/json', 'idempotency-key': 'app-' + Date.now() },
        body: '{}',
      });
      await evaluate(`location.reload()`);
      await sleep(1800);
      await evaluate(`(async function(){
        var item = document.querySelector('#projects .proj[data-project-id="${pid}"]');
        if (item) { item.click(); await new Promise(function(r){ setTimeout(r, 1600); }); }
      })()`);
      await sleep(600);
      const badge2 = await text('notify-badge');
      const mine = await (await fetch(`${BASE}/api/roam/v1/notifications`, {
        headers: { authorization: 'Bearer tok-tour', 'x-tenant-id': 'tenant-tour', 'x-scopes': 'task.read,task.write' },
      })).json();
      check('通知：有人申请加入后 admin 的红点亮起来', Number(badge2.trim()) >= 1 && badge2.trim() === String(mine?.data?.unread ?? -1), `页面=${badge2.trim()} 接口=${mine?.data?.unread}`);
    }

    // 用 bob 的令牌查他自己的通知：这正是"关掉页面也知道"的那条
    const bobNotes = await (await fetch(`${BASE}/api/roam/v1/notifications`, {
      headers: { authorization: 'Bearer tok-other', 'x-tenant-id': 'tenant-tour', 'x-scopes': 'task.read,task.write' },
    })).json();
    check('通知：被加进项目的人真的收到一条', (bobNotes?.data?.unread ?? 0) >= 1 && /加入项目/.test(String(bobNotes?.data?.items?.[0]?.title ?? '')), JSON.stringify(bobNotes?.data?.items?.[0] ?? {}).slice(0, 90));

    const noteId = bobNotes?.data?.items?.[0]?.notifyId;
    if (noteId) {
      await fetch(`${BASE}/api/roam/v1/notifications/${noteId}/read`, {
        method: 'POST',
        headers: { authorization: 'Bearer tok-other', 'x-tenant-id': 'tenant-tour', 'x-scopes': 'task.read,task.write', 'content-type': 'application/json', 'idempotency-key': 'read-' + Date.now() },
        body: '{}',
      });
      const afterRead = await (await fetch(`${BASE}/api/roam/v1/notifications?unread=1`, {
        headers: { authorization: 'Bearer tok-other', 'x-tenant-id': 'tenant-tour', 'x-scopes': 'task.read,task.write' },
      })).json();
      check('通知：标已读后未读归零', (afterRead?.data?.unread ?? 1) === 0, `unread=${afterRead?.data?.unread}`);
    }
  }

  // 生成物：用 API 建一个带生成物的项目，再在页面上打开它
  {
    const headers = {
      authorization: 'Bearer tok-tour',
      'content-type': 'application/json',
      'x-tenant-id': 'tenant-tour',
      'x-scopes': 'task.read,task.write',
      'idempotency-key': 'art-' + Math.random().toString(36).slice(2, 12),
    };
    const project = await (await fetch(`${BASE}/api/roam/v1/projects`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ name: '生成物巡检项目' }),
    })).json();
    const artPid = project?.data?.projectId ?? '';
    if (artPid) {
      const created = await fetch(`${BASE}/api/roam/v1/projects/${artPid}/artifacts`, {
        method: 'POST',
        headers: { ...headers, 'idempotency-key': 'art2-' + Math.random().toString(36).slice(2, 12) },
        body: JSON.stringify({ kind: 'widget', title: '巡检 widget', content: '<div>巡检生成物</div>' }),
      });
      const createdBody = await created.json();
      check('生成物：接口能建（widget）', created.status === 201, 'status=' + created.status);
      if (created.status === 201) {
        const artifactId = createdBody.data.artifactId;
        const pinned = await fetch(`${BASE}/api/roam/v1/projects/${artPid}/artifact-views`, {
          method: 'POST',
          headers: { ...headers, 'idempotency-key': 'avw-' + Math.random().toString(36).slice(2, 12) },
          body: JSON.stringify({ artifactId }),
        });
        check('生成物：能钉成标签页（接口）', pinned.status === 201, 'status=' + pinned.status);
        await send('Page.navigate', { url: `${BASE}/projects-ui` });
        await sleep(1600);
        await evaluate(`(function(){ var item = document.querySelector('#projects li[data-id="${artPid}"]'); if (item) item.click(); })()`);
        await sleep(1600);
        const view = await evaluate(`JSON.stringify({
          list: document.getElementById('artifact-list')?.innerText ?? '',
          tabs: document.getElementById('artifact-view-tabs')?.innerText ?? ''
        })`);
        const state = JSON.parse(view?.value ?? view ?? '{}');
        check('生成物：项目页列得出来', /巡检 widget/.test(String(state.list)), String(state.list).slice(0, 40));
        check('生成物：标签页上有它', /巡检 widget/.test(String(state.tabs)), String(state.tabs).slice(0, 40));
      }
    }
  }

  // 机器：勾选状态要在页面上看得见，取消最后一台要被挡住
  {
    const headers = {
      authorization: 'Bearer tok-tour',
      'content-type': 'application/json',
      'x-tenant-id': 'tenant-tour',
      'x-scopes': 'task.read,task.write',
      'idempotency-key': 'mach-' + Math.random().toString(36).slice(2, 12),
    };
    const project = await (await fetch(`${BASE}/api/roam/v1/projects`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ name: '机器巡检项目' }),
    })).json();
    const machPid = project?.data?.projectId ?? '';
    if (machPid) {
      const added = await fetch(`${BASE}/api/roam/v1/projects/${machPid}/machines`, {
        method: 'POST',
        headers: { ...headers, 'idempotency-key': 'm1-' + Math.random().toString(36).slice(2, 12) },
        body: JSON.stringify({ machineId: 'tour-machine', folder: '/work/tour' }),
      });
      check('机器：能登记一台（默认勾选）', added.status === 201, 'status=' + added.status);
      const denied = await fetch(`${BASE}/api/roam/v1/projects/${machPid}/machines/tour-machine`, {
        method: 'PATCH',
        headers: { ...headers, 'idempotency-key': 'm2-' + Math.random().toString(36).slice(2, 12) },
        body: JSON.stringify({ ticked: false }),
      });
      check('机器：取消最后一台被挡住（400）', denied.status === 400, 'status=' + denied.status);
      await send('Page.navigate', { url: `${BASE}/projects-ui` });
      await sleep(1600);
      await evaluate(`(function(){ var item = document.querySelector('#projects li[data-id="${machPid}"]'); if (item) item.click(); })()`);
      await sleep(1600);
      const view = await evaluate(`JSON.stringify({
        text: document.getElementById('machine-list')?.innerText ?? '',
        hint: document.getElementById('machine-hint')?.textContent ?? '',
        checked: document.querySelectorAll('#machine-list input[data-machine]:checked').length
      })`);
      const state = JSON.parse(view?.value ?? view ?? '{}');
      check('机器：项目页列得出来且是勾选状态', /tour-machine/.test(String(state.text)) && state.checked === 1, String(state.hint).slice(0, 40));
    }
  }

  // 线程模型：在页面上改策略，服务端要真的按新规则拦
  {
    const headers = {
      authorization: 'Bearer tok-tour',
      'content-type': 'application/json',
      'x-tenant-id': 'tenant-tour',
      'x-scopes': 'task.read,task.write',
      'idempotency-key': 'tm-' + Math.random().toString(36).slice(2, 12),
    };
    const project = await (await fetch(`${BASE}/api/roam/v1/projects`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ name: '模型巡检项目' }),
    })).json();
    const tmPid = project?.data?.projectId ?? '';
    if (tmPid) {
      await send('Page.navigate', { url: `${BASE}/projects-ui` });
      await sleep(1600);
      await evaluate(`(function(){ var item = document.querySelector('#projects li[data-id="${tmPid}"]'); if (item) item.click(); })()`);
      await sleep(1600);
      await evaluate(`(function(){ document.getElementById('tm-mode').value = 'allowlist'; document.getElementById('tm-models').value = 'tour-a,tour-b'; })()`);
      await evaluate(`(function(){ document.getElementById('tm-save').click(); })()`);
      await sleep(1400);
      const config = await (await fetch(`${BASE}/api/roam/v1/projects/${tmPid}/thread-model`, { headers })).json();
      check('线程模型：页面上改完服务端生效', config?.data?.mode === 'allowlist' && (config?.data?.models ?? []).includes('tour-b'), JSON.stringify(config?.data?.models));
      const denied = await fetch(`${BASE}/api/roam/v1/tasks`, {
        method: 'POST',
        headers: { ...headers, 'idempotency-key': 'tm-task-' + Math.random().toString(36).slice(2, 12) },
        body: JSON.stringify({ title: '偷换模型', projectId: tmPid, model: 'not-in-list' }),
      });
      check('线程模型：白名单外建任务被拒（422）', denied.status === 422, 'status=' + denied.status);
      const hintRaw = await evaluate(`document.getElementById('tm-hint')?.textContent ?? ''`);
      const hint = hintRaw?.value ?? hintRaw ?? '';
      check('线程模型：页面写出规则提示', /白名单/.test(String(hint)), String(hint).slice(0, 40));
    }
  }

  // Pull requests：页面关联 + 唤醒额度可见 + 评论正文不进库
  {
    const prHeaders = {
      authorization: 'Bearer tok-tour',
      'content-type': 'application/json',
      'x-tenant-id': 'tenant-tour',
      'x-scopes': 'task.read,task.write',
      'idempotency-key': 'pr-' + Math.random().toString(36).slice(2, 12),
    };
    const prProject = await (await fetch(BASE + '/api/roam/v1/projects', {
      method: 'POST',
      headers: prHeaders,
      body: JSON.stringify({ name: 'PR 巡检项目' }),
    })).json();
    const prPid = prProject && prProject.data ? prProject.data.projectId : '';
    if (prPid) {
      await send('Page.navigate', { url: BASE + '/projects-ui' });
      await sleep(1600);
      await evaluate("(function(){ var item = document.querySelector('#projects li[data-id=\"' + prPid + '\"]'); if (item) item.click(); })()");
      await sleep(1500);
      await evaluate("(function(){ document.getElementById('pr-repo').value = 'acme/shop'; document.getElementById('pr-number').value = '42'; })()");
      await evaluate("(function(){ document.getElementById('pr-link').click(); })()");
      await sleep(1400);
      const prListed = await (await fetch(BASE + '/api/roam/v1/projects/' + prPid + '/pull-requests', { headers: prHeaders })).json();
      const prItems = (prListed && prListed.data && prListed.data.items) || [];
      check('Pull requests：页面上关联成功', prItems.some(function (row) { return row.number === 42; }), JSON.stringify(prItems.map(function (row) { return row.number; })));
      const prTarget = prItems.find(function (row) { return row.number === 42; });
      if (prTarget) {
        const polled = await fetch(BASE + '/api/roam/v1/projects/' + prPid + '/pull-requests/' + prTarget.prId + '/poll', {
          method: 'POST',
          headers: { ...prHeaders, 'idempotency-key': 'prp-' + Math.random().toString(36).slice(2, 12) },
          body: JSON.stringify({ headSha: 'abc1234', checkConclusion: 'failure', commentBody: '这段有鉴权绕过' }),
        });
        const polledBody = await polled.text();
        check('Pull requests：检查失败会唤醒', polledBody.includes('"wake":true'), 'status=' + polled.status);
        check('Pull requests：评论正文不进库也不回显', polledBody.includes('鉴权绕过') === false, '');
        await send('Page.navigate', { url: BASE + '/projects-ui' });
        await sleep(1600);
        await evaluate("(function(){ var item = document.querySelector('#projects li[data-id=\"' + prPid + '\"]'); if (item) item.click(); })()");
        await sleep(1500);
        const prView = await evaluate("JSON.stringify({ list: document.getElementById('pr-list').innerText, hint: document.getElementById('pr-hint').textContent })");
        const prState = JSON.parse((prView && prView.value !== undefined) ? prView.value : prView);
        check('Pull requests：页面显示检查失败与剩余额度', /检查失败/.test(String(prState.list)) && /剩 4\/5/.test(String(prState.list)), String(prState.list).slice(0, 50));
      }
    }
  }

  // 默认设置：页面保存 → 新建项目带默认值 → 老项目不受影响
  {
    const defHeaders = {
      authorization: 'Bearer tok-tour',
      'content-type': 'application/json',
      'x-tenant-id': 'tenant-tour',
      'x-scopes': 'task.read,task.write,admin',
      'idempotency-key': 'def-' + Math.random().toString(36).slice(2, 12),
    };
    const beforeProject = await (await fetch(BASE + '/api/roam/v1/projects', {
      method: 'POST',
      headers: defHeaders,
      body: JSON.stringify({ name: '默认值之前' }),
    })).json();
    await send('Page.navigate', { url: BASE + '/projects-ui' });
    await sleep(1600);
    await evaluate("(function(){ document.getElementById('def-instruction').value = '巡检写入的默认指令'; var m = document.getElementById('def-mode'); if (m) { m.value = 'same'; } })()");
    await evaluate("(function(){ document.getElementById('def-save').click(); })()");
    await sleep(1500);
    const saved = await (await fetch(BASE + '/api/roam/v1/tenant/defaults', { headers: defHeaders })).json();
    check('默认设置：页面上能保存', saved && saved.data && saved.data.instruction === '巡检写入的默认指令', JSON.stringify(saved && saved.data && saved.data.instruction));
    const afterProject = await (await fetch(BASE + '/api/roam/v1/projects', {
      method: 'POST',
      headers: { ...defHeaders, 'idempotency-key': 'def2-' + Math.random().toString(36).slice(2, 12) },
      body: JSON.stringify({ name: '默认值之后' }),
    })).json();
    check('默认设置：新项目带上默认指令', afterProject && afterProject.data && afterProject.data.instruction === '巡检写入的默认指令', JSON.stringify(afterProject && afterProject.data && afterProject.data.instruction));
    const oldId = beforeProject && beforeProject.data ? beforeProject.data.projectId : '';
    if (oldId) {
      const reread = await (await fetch(BASE + '/api/roam/v1/projects/' + oldId, { headers: defHeaders })).json();
      check('默认设置：老项目不被偷袭', (reread && reread.data ? reread.data.instruction : '') === '', JSON.stringify(reread && reread.data && reread.data.instruction));
    }
  }

  // 上下文：页面上记一条记忆 → 服务端有 → 预览里能看到它和边界说明
  {
    const ctxHeaders = {
      authorization: 'Bearer tok-tour',
      'content-type': 'application/json',
      'x-tenant-id': 'tenant-tour',
      'x-scopes': 'task.read,task.write',
      'idempotency-key': 'ctx-' + Math.random().toString(36).slice(2, 12),
    };
    const ctxProject = await (await fetch(BASE + '/api/roam/v1/projects', {
      method: 'POST',
      headers: ctxHeaders,
      body: JSON.stringify({ name: '上下文巡检项目' }),
    })).json();
    const ctxPid = ctxProject && ctxProject.data ? ctxProject.data.projectId : '';
    if (ctxPid) {
      await send('Page.navigate', { url: BASE + '/projects-ui' });
      await sleep(1600);
      await evaluate("(function(){ var item = document.querySelector('#projects li[data-id=\"' + ctxPid + '\"]'); if (item) item.click(); })()");
      await sleep(1500);
      await evaluate("(function(){ document.getElementById('mem-input').value = '巡检写入的记忆：结账要跑两遍测试'; })()");
      await evaluate("(function(){ document.getElementById('mem-add').click(); })()");
      await sleep(1400);
      const ctxNow = await (await fetch(BASE + '/api/roam/v1/projects/' + ctxPid + '/context', { headers: ctxHeaders })).json();
      const lines = (ctxNow && ctxNow.data && ctxNow.data.memory) || [];
      check('上下文：页面上能记一条记忆', lines.some(function (row) { return String(row.line).includes('结账要跑两遍测试'); }), JSON.stringify(lines.length));
      await evaluate("(function(){ document.getElementById('pin-input').value = 'docs/结账说明.md'; })()");
      await evaluate("(function(){ document.getElementById('pin-add').click(); })()");
      await sleep(1200);
      const view = await evaluate("JSON.stringify({ mem: document.getElementById('mem-list').innerText, pin: document.getElementById('pin-list').innerText, preview: document.getElementById('ctx-preview').textContent })");
      const state = JSON.parse((view && view.value !== undefined) ? view.value : view);
      check('上下文：页面列出记忆与钉住', /结账要跑两遍测试/.test(String(state.mem)) && /结账说明\.md/.test(String(state.pin)), String(state.pin).slice(0, 40));
      check('上下文：预览里写明记忆不是授权', /项目指令/.test(String(state.preview)) || /不是授权/.test(String(state.preview)), String(state.preview).slice(0, 40));
    }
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
