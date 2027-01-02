/**
 * 融合后的页面截图：三张图说明"看得见的部分"。
 *
 *   1. 项目页 · 上下文区（记忆、钉住、agent 会读到的那段文字）
 *   2. 项目页 · 生成物与线程模型
 *   3. 看板 · 卡片上的线程进度与「等你判断」
 *
 * 为什么单独一个脚本：演示脚本证明的是接口，巡检证明的是"点了会变"，
 * 而人要判断的是"长这样能不能用"。这件事只能用图回答。
 *
 *   node tools/shots-fusion.mjs
 *
 * 产物：dist/screens/fusion-context.png、fusion-artifacts.png、fusion-board.png
 */

import { spawn } from 'node:child_process';
import { mkdirSync } from 'node:fs';

const PORT = 7863;
const BASE = `http://127.0.0.1:${PORT}`;
const DEBUG_PORT = 9341;
const CHROME = 'C:\\Users\\JA093188\\AppData\\Local\\ms-playwright\\chromium_headless_shell-1223\\chrome-headless-shell-win64\\chrome-headless-shell.exe';
const TOKEN = 'tok-shots';
const TENANT = 'tenant-shots';
const SCOPES = 'task.read,task.write,task.read.all,usage.read.all,admin';

const sleep = (ms) => new Promise((resolvePromise) => setTimeout(resolvePromise, ms));

const headers = (extra = {}) => ({
  authorization: `Bearer ${TOKEN}`,
  'x-tenant-id': TENANT,
  'x-scopes': SCOPES,
  'content-type': 'application/json',
  'idempotency-key': `shot-${Math.random().toString(36).slice(2, 12)}`,
  ...extra,
});

const call = async (method, path, body) => {
  const response = await fetch(`${BASE}/api/roam/v1${path}`, {
    method,
    headers: headers(),
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  return text ? JSON.parse(text) : null;
};

const server = spawn(process.execPath, ['--experimental-strip-types', 'apps/roam-api/src/index.ts'], {
  env: {
    ...process.env,
    PORT: String(PORT),
    ROAM_TOKENS: `${TOKEN}=alice|${TENANT}|${SCOPES}`,
    ROAM_BOARD_TOKEN: TOKEN,
    ROAM_STORE: 'memory',
  },
  stdio: ['ignore', 'ignore', 'pipe'],
});

let chrome = null;
try {
  for (let i = 0; i < 100; i += 1) {
    try {
      if ((await fetch(`${BASE}/healthz`)).ok) break;
    } catch {
      // 等
    }
    await sleep(200);
  }

  // ── 播种：一个像真项目的项目 ─────────────────────────────
  const defaults = await call('PUT', '/tenant/defaults', {
    instruction: '所有结论必须写依据；不确定就写「未验证」',
    budgetMonthlyTokens: 300000,
  });
  if (defaults?.data === undefined && defaults?.error) throw new Error(`默认设置失败：${JSON.stringify(defaults.error)}`);

  const project = await call('POST', '/projects', { name: '结账重构' });
  const projectId = project.data.projectId;
  await call('POST', `/projects/${projectId}/memory`, { line: '结账相关改动要跑两遍测试' });
  await call('POST', `/projects/${projectId}/memory`, { line: '旧口径的坑：跨月退款按原月记账' });
  await call('POST', `/projects/${projectId}/pins`, { kind: 'file', ref: 'docs/结账说明.md' });
  await call('POST', `/projects/${projectId}/pins`, { kind: 'file', ref: 'src/billing/settle.ts' });

  const artifact = await call('POST', `/projects/${projectId}/artifacts`, {
    kind: 'document',
    title: '结账口径对照表',
    content: '# 旧 → 新\n\n- 跨月退款：按原月\n- 手续费：单列\n',
  });
  await call('POST', '/projects/' + projectId + '/artifacts', {
    kind: 'board',
    title: '本周结账进度',
    content: '待办 3 · 进行中 1 · 完成 4',
  });
  await call('POST', `/projects/${projectId}/machines`, { machineId: 'local' });
  await call('POST', `/projects/${projectId}/machines`, { machineId: 'builder-2' });
  await call('PATCH', `/projects/${projectId}/machines/builder-2`, { ticked: true });
  await call('PUT', `/projects/${projectId}/thread-model`, {
    mode: 'allowlist',
    models: ['deepseek-chat', 'deepseek-reasoner'],
    orchestratorModel: 'deepseek-chat',
  });
  const pr = await call('POST', `/projects/${projectId}/pull-requests`, { repo: 'acme/checkout', number: 42 });

  // 看板内容：一条在跑、一条干完没结论
  const running = await call('POST', '/tasks', { title: '改结账口径', goal: '统一到新表', projectId });
  const runningId = running.data.taskId;
  await call('POST', `/tasks/${runningId}/transition`, { to: 'RUNNING' });
  await call('POST', `/tasks/${runningId}/thread`, {
    line: '正在核对跨月退款的记账口径',
    steps: [{ title: '读旧代码', done: true }, { title: '改口径', done: false }, { title: '补测试', done: false }],
  });

  const finished = await call('POST', '/tasks', { title: '补结账回归测试', projectId });
  const finishedId = finished.data.taskId;
  await call('POST', `/tasks/${finishedId}/transition`, { to: 'RUNNING' });
  await call('POST', `/tasks/${finishedId}/transition`, { to: 'COMPLETED' });
  await call('POST', `/tasks/${finishedId}/thread`, { line: '回归测试补完，覆盖 12 个场景' });

  if (pr?.data?.prId) {
    await call('POST', `/projects/${projectId}/pull-requests/${pr.data.prId}/poll`, {
      headSha: 'abc123',
      checkConclusion: 'failure',
      reviewCount: 0,
    });
  }

  // ── 起浏览器 ───────────────────────────────────────────
  mkdirSync('dist/screens', { recursive: true });
  chrome = spawn(CHROME, [
    '--headless', '--disable-gpu', '--no-sandbox', '--hide-scrollbars',
    `--remote-debugging-port=${DEBUG_PORT}`,
    '--window-size=1440,1100',
    `--user-data-dir=${process.env.TEMP}\\roam-shots-${Date.now().toString(36)}`,
    'about:blank',
  ], { stdio: 'ignore' });

  let target = null;
  for (let i = 0; i < 80; i += 1) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/list`)).json();
      target = list.find((item) => item.type === 'page');
      if (target) break;
    } catch {
      // 等
    }
    await sleep(200);
  }
  if (!target) throw new Error('浏览器没起来');

  const socket = new WebSocket(target.webSocketDebuggerUrl);
  let nextId = 1;
  const pending = new Map();
  socket.addEventListener('message', (event) => {
    const message = JSON.parse(String(event.data));
    const resolver = pending.get(message.id);
    if (!resolver) return;
    pending.delete(message.id);
    if (message.error) resolver.reject(new Error(message.error.message));
    else resolver.resolve(message.result);
  });
  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve);
    socket.addEventListener('error', () => reject(new Error('WS 连接失败')));
  });
  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      pending.set(id, { resolve, reject });
      socket.send(JSON.stringify({ id, method, params }));
    });

  await send('Page.enable');
  await send('Runtime.enable');

  const evaluate = async (expression) => {
    const result = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.text);
    return result.result?.value;
  };

  const shot = async (file, fullPage = true) => {
    const params = { format: 'png' };
    if (fullPage) {
      const metrics = await send('Page.getLayoutMetrics');
      const height = Math.ceil(metrics.cssContentSize?.height ?? 900);
      params.clip = { x: 0, y: 0, width: 1440, height: Math.min(height, 2400), scale: 1 };
      params.captureBeyondViewport = true;
    }
    const { data } = await send('Page.captureScreenshot', params);
    const { writeFileSync } = await import('node:fs');
    writeFileSync(file, Buffer.from(data, 'base64'));
    console.log(`  已存 ${file}`);
  };

  // 这些区块在页面很下面：按标题滚过去，别猜像素位置
  const scrollToHeading = (text, offset) =>
    evaluate(
      '(function(){' +
        "  var heads = Array.prototype.slice.call(document.querySelectorAll('h2'));" +
        '  for (var i = 0; i < heads.length; i += 1) {' +
        "    if (heads[i].textContent.trim() === '" + text + "') {" +
        "      heads[i].scrollIntoView({ block: 'start' });" +
        '      window.scrollBy(0, -' + offset + ');' +
        '      return heads[i].textContent.trim();' +
        '    }' +
        '  }' +
        "  return 'not-found';" +
        '})()',
    );

  // 1) 项目页：点开项目 → 滚到上下文区
  await send('Page.navigate', { url: `${BASE}/projects-ui#token=${TOKEN}` });
  await sleep(2200);
  await evaluate(`(function(){
    var item = document.querySelector('#projects li[data-id="${projectId}"]');
    if (item) item.click();
  })()`);
  await sleep(2400);
  console.log(`  定位到：${await scrollToHeading('上下文', 90)}`);
  // 展开"看 agent 会读到的那段文字"：这段是这张图真正要给人看的东西
  await evaluate("(function(){ var pre = document.getElementById('ctx-preview'); var box = pre && pre.closest ? pre.closest('details') : null; if (box) box.open = true; })()");
  await sleep(600);
  await shot('dist/screens/fusion-context.png', false);

  // 2) 生成物与机器
  console.log(`  定位到：${await scrollToHeading('生成物', 90)}`);
  await sleep(900);
  await shot('dist/screens/fusion-artifacts.png', false);

  // 3) 看板：线程进度 + 等你判断
  await send('Page.navigate', { url: `${BASE}/board?token=${TOKEN}` });
  await sleep(2600);
  await shot('dist/screens/fusion-board.png', false);

  const summary = await evaluate(`JSON.stringify({
    contextHint: (document.getElementById('ctx-hint') || {}).textContent || '',
    boardCards: document.querySelectorAll('.card').length
  })`);
  console.log(`  页面自检：${summary}`);
} finally {
  if (chrome) chrome.kill();
  server.kill();
}
