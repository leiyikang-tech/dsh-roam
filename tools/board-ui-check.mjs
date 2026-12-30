/**
 * 任务板 / 讨论抽屉：真浏览器（Chromium）验收，不是抓 HTML 猜。
 *
 * 跑法：node tools/board-ui-test.mjs [baseUrl]
 * 依赖：playwright（已装 chromium）。截图落在 dist/ui/。
 */
// playwright 不一定装在仓库里：优先用本地安装，其次用 PLAYWRIGHT_MODULE 指定（路径或 file:// URL）
import { pathToFileURL } from 'node:url';
import { existsSync } from 'node:fs';
const { chromium } = await (async () => {
  const candidates = ['playwright', process.env.PLAYWRIGHT_MODULE ?? ''].filter(Boolean);
  const errors = [];
  for (const candidate of candidates) {
    const specifier = candidate.startsWith('file:') || /^[a-z]+:\/\//i.test(candidate)
      ? candidate
      : existsSync(candidate)
        ? pathToFileURL(candidate).href
        : candidate;
    try {
      const mod = await import(specifier);
      if (mod?.chromium) return mod;
      errors.push(`${specifier}: 没有导出 chromium`);
    } catch (error) {
      errors.push(`${specifier}: ${error.code ?? error.message}`);
    }
  }
  throw new Error('找不到可用的 playwright —— ' + errors.join(' | '));
})();import { mkdirSync, writeFileSync } from 'node:fs';
import assert from 'node:assert/strict';

const base = (process.argv[2] ?? 'http://127.0.0.1:7788').replace(/\/+$/, '');
const token = process.env.ROAM_BOARD_TOKEN ?? 'roam-local';
const outDir = 'dist/ui';
mkdirSync(outDir, { recursive: true });

const results = [];
const step = async (name, fn) => {
  try {
    const detail = await fn();
    results.push({ name, ok: true, detail });
    console.log(`  ✔ ${name}${detail ? ` — ${detail}` : ''}`);
  } catch (error) {
    results.push({ name, ok: false, detail: error.message });
    console.log(`  ✖ ${name} — ${error.message}`);
  }
};

const api = async (path, init = {}) => {
  const method = (init.method || 'GET').toUpperCase();
  const r = await fetch(base + '/api/roam/v1' + path, {
    ...init,
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${token}`,
      'x-device-id': 'DEV-UI',
      'x-channel': 'api',
      ...(method === 'GET' ? {} : { 'idempotency-key': 'ui-' + Math.random().toString(36).slice(2) + Date.now().toString(36) }),
      ...(init.headers ?? {}),
    },
  });
  const body = await r.json();
  if (!r.ok) throw new Error(`HTTP ${r.status} ${body?.error?.code ?? ''}`);
  return body.data;
};

const main = async () => {
  // 准备：一个待办任务 + 一条已存在的讨论（验证"读历史"而不是只验证"我刚写的"）
  const runTag = 'UI 验收 ' + new Date().toISOString().slice(11, 19);
  const task = await api('/tasks', { method: 'POST', body: JSON.stringify({ title: runTag + '：任务板与讨论抽屉', goal: '看板渲染正确、讨论能追加并显示归属' }) });
  await api(`/tasks/${task.taskId}/discussion`, {
    method: 'POST',
    body: JSON.stringify({ body: '准备工作：这条讨论在看板里应能读到', kind: 'update', source: 'api' }),
  });

  // 机器上已装的 chromium 版本与当前 playwright 期望的版本号可能不同（这里装的 1223，playwright 1.66 要 1259），
  // 允许用环境变量直接指定浏览器可执行文件，避免为了跑一次 UI 测试去下载几百 MB。
  const executablePath = process.env.CHROMIUM_PATH || undefined;
  const browser = await chromium.launch(executablePath ? { executablePath } : {});
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const consoleErrors = [];
  page.on('console', (msg) => { if (msg.type() === 'error') consoleErrors.push(msg.text()); });
  page.on('pageerror', (error) => consoleErrors.push(String(error)));

  await page.goto(`${base}/board#token=${token}`, { waitUntil: 'networkidle' });

  await step('看板加载出 7 个状态列', async () => {
    await page.waitForSelector('#board .col', { timeout: 8000 });
    const count = await page.locator('#board .col').count();
    assert.equal(count, 7);
    const labels = await page.locator('#board .col > h2').allInnerTexts();
    const wanted = ['待办', '进行中', '等待', '暂停', '已完成', '失败', '已取消'];
    for (const label of wanted) assert.ok(labels.some((text) => text.includes(label)), `缺少列：${label}`);
    return labels.map((t) => t.replace(/\s+/g, '')).join(' / ');
  });

  await step('页面上的任务数、列计数与接口一致', async () => {
    const fromApi = await api('/tasks?limit=100');
    const apiTotal = fromApi.items.length;
    const cards = await page.locator('#board .card').count();
    assert.equal(cards, apiTotal, `卡片 ${cards} ≠ 接口 ${apiTotal}`);
    const header = await page.locator('#status').innerText();
    assert.ok(header.includes(`共 ${apiTotal} 个任务`), `页头没报对数：${header}`);
    const queuedLabel = await page.locator('#board .col').first().locator('h2').innerText();
    const queuedCount = fromApi.items.filter((t) => t.state === 'QUEUED').length;
    assert.ok(queuedLabel.includes(`(${queuedCount})`), `待办计数不对：${queuedLabel}`);
    return `${cards} 张卡片 / 页头="${header}"`;
  });

  await step('中文标题没有乱码，也没有 ? 占位', async () => {
    const titles = await page.locator('#board .card h3').allInnerTexts();
    assert.ok(titles.some((t) => t.startsWith(runTag)), `找不到演示任务标题：${titles.slice(0, 3).join(' | ')}`);
    for (const title of titles) {
      assert.ok(!/\?{2,}/.test(title), `标题出现问号串：${title}`);
    }
    return `抽查 ${titles.length} 个标题`;
  });

  await step('界面新建任务：对话框提交后出现在"待办"列', async () => {
    const before = await page.locator('#board .card').count();
    await page.click('#new');
    await page.fill('input[name="title"]', 'UI 新建：点出来的一条');
    await page.fill('textarea[name="goal"]', '从看板对话框创建');
    await page.click('#form button[value="ok"]');
    await page.waitForFunction((n) => document.querySelectorAll('#board .card').length > n, before, { timeout: 8000 });
    const titles = await page.locator('#board .card h3').allInnerTexts();
    assert.ok(titles.includes('UI 新建：点出来的一条'), '新任务没出现在看板');
    return `卡片 ${before} → ${await page.locator('#board .card').count()}`;
  });

  await step('点卡片按钮推进状态：待办 → 进行中，列随之变化', async () => {
    const card = page.locator('#board .card', { hasText: 'UI 新建：点出来的一条' });
    await card.getByRole('button', { name: '开始' }).click();
    await page.waitForFunction(() => {
      const cols = [...document.querySelectorAll('#board .col')];
      const running = cols[1];
      return running && running.innerText.includes('UI 新建：点出来的一条');
    }, { timeout: 8000 });
    return '已从待办移到进行中';
  });

  await step('打开讨论抽屉：读到已有那条讨论（含作者/设备/渠道）', async () => {
    await page.click('#talk-' + task.taskId);
    await page.waitForSelector('#drawer.open', { timeout: 5000 });
    await page.waitForSelector('#thread .entry', { timeout: 8000 });
    const entries = await page.locator('#thread .entry').count();
    assert.ok(entries >= 1, '抽屉里没有历史讨论');
    const firstMeta = await page.locator('#thread .entry .meta').first().innerText();
    assert.match(firstMeta, /#1/);
    assert.ok(firstMeta.includes('api'), `没标出渠道：${firstMeta}`);
    const body = await page.locator('#thread .entry .body').first().innerText();
    assert.equal(body, '准备工作：这条讨论在看板里应能读到');
    return `${entries} 条，首条="${firstMeta.replace(/\s+/g, ' ')}"`;
  });

  await step('在抽屉里追加一条：立即出现，归属为 web 渠道', async () => {
    const before = await page.locator('#thread .entry').count();
    await page.fill('#entry-body', '看板里补一句：这条是从网页写的');
    await page.selectOption('#entry-kind', 'decision');
    await page.click('#entry-send');
    await page.waitForFunction((n) => document.querySelectorAll('#thread .entry').length > n, before, { timeout: 8000 });
    const last = page.locator('#thread .entry').last();
    const meta = await last.locator('.meta').innerText();
    const body = await last.locator('.body').innerText();
    assert.equal(body, '看板里补一句：这条是从网页写的');
    assert.ok(meta.includes('web'), `渠道应为 web：${meta}`);
    assert.match(meta, /@web-[a-z0-9]+/, `没记下网页设备标识：${meta}`);
    assert.ok(meta.includes('结论'), `类型应为结论：${meta}`);
    return `#${before + 1} · ${meta.replace(/\s+/g, ' ')}`;
  });

  await step('服务端也看得到这条（不是只在页面上画了画）', async () => {
    const thread = await api(`/tasks/${task.taskId}/discussion?limit=50`);
    const last = thread.items[thread.items.length - 1];
    assert.equal(last.body, '看板里补一句：这条是从网页写的');
    assert.equal(last.source, 'web');
    assert.equal(last.kind, 'decision');
    return `服务端 ${thread.items.length} 条，末条 source=${last.source}`;
  });

  await step('审计链记录到网页渠道的写入', async () => {
    const audit = await api(`/audit?taskId=${task.taskId}&limit=50`);
    assert.equal(audit.verified, true, '审计链校验失败');
    const webEntries = audit.items.filter((e) => e.source === 'web');
    assert.ok(webEntries.length >= 1, '审计里没有 web 渠道的条目');
    return `审计 ${audit.count} 条，其中 web ${webEntries.length} 条`;
  });

  await step('没有前端报错', async () => {
    const real = consoleErrors.filter((text) => !/favicon/i.test(text));
    assert.deepEqual(real, [], real.join(' | '));
    return 'console 干净';
  });

  await page.screenshot({ path: `${outDir}/board-task.png`, fullPage: true });
  await page.evaluate(() => document.getElementById('drawer')?.classList.remove('open'));
  await page.click('#talk-' + task.taskId);
  await page.waitForSelector('#drawer.open');
  await page.waitForTimeout(400);
  await page.screenshot({ path: `${outDir}/board-discussion.png` });

  await browser.close();

  const failed = results.filter((r) => !r.ok);
  writeFileSync(`${outDir}/report.json`, JSON.stringify({ base, results, at: new Date().toISOString() }, null, 2), 'utf8');
  console.log(`\n合计 ${results.length} 项，失败 ${failed.length} 项`);
  if (failed.length > 0) process.exit(1);
};

main().catch((error) => { console.error('测试崩了：', error); process.exit(1); });
