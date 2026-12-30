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
    const fromApi = await api('/tasks?limit=200');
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
    await page.evaluate(() => localStorage.setItem('roam-ui-run', String(Date.now())));
    await page.click('#new');
    await page.fill('input[name="title"]', runTag + '：对话框中新建');
    await page.fill('textarea[name="goal"]', '从看板对话框创建');
    await page.click('#form button[value="ok"]');
    await page.waitForFunction(
      (title) => [...document.querySelectorAll('#board .card h3')].some((el) => el.textContent.startsWith(title)),
      runTag + '：对话框中新建',
      { timeout: 10000 },
    );
    const titles = await page.locator('#board .card h3').allInnerTexts();
    assert.ok(titles.some((text) => text.startsWith(runTag + '：对话框中新建')), '新任务没出现在看板');
    const all = await api('/tasks?limit=200');
    const created = all.items.find((item) => item.title === runTag + '：对话框中新建');
    assert.ok(created, '接口里找不到刚建的任务');
    return `卡片 ${before} → ${await page.locator('#board .card').count()}（${created.taskId}）`;``.length ? `卡片 ${before} → ${await page.locator('#board .card').count()}（${created.taskId}）` : '';
  });

  await step('点卡片按钮推进状态：待办 → 进行中，列随之变化', async () => {
    const all = await api('/tasks?limit=200');
    const created = all.items.find((item) => item.title === runTag + '：对话框中新建');
    assert.ok(created, '找不到刚建的任务');
    await page.click(`#board .card[data-task-id="${created.taskId}"] button:has-text("开始")`);
    await page.waitForFunction((taskId) => {
      const card = document.querySelector(`#board .card[data-task-id="${taskId}"]`);
      if (!card) return false;
      const col = card.closest('.col');
      return col && col.innerText.includes('进行中');
    }, created.taskId, { timeout: 8000 });
    return '已从待办移到进行中（' + created.taskId + '）';
  });

  await step('打开讨论抽屉：读到已有那条讨论（含作者/设备/渠道）', async () => {
    await page.click('#talk-' + task.taskId);
    await page.waitForSelector('#drawer.open', { timeout: 5000 });
    await page.waitForSelector('#thread > .entry', { timeout: 8000 });
    const entries = await page.locator('#thread > .entry').count();
    assert.ok(entries >= 1, '抽屉里没有历史讨论');
    const firstMeta = await page.locator('#thread > .entry .meta').first().innerText();
    assert.match(firstMeta, /#1/);
    assert.ok(firstMeta.includes('api'), `没标出渠道：${firstMeta}`);
    const body = await page.locator('#thread > .entry .body').first().innerText();
    assert.equal(body, '准备工作：这条讨论在看板里应能读到');
    return `${entries} 条，首条="${firstMeta.replace(/\s+/g, ' ')}"`;
  });

  await step('在抽屉里追加一条：立即出现，归属为 web 渠道', async () => {
    const before = await page.locator('#thread > .entry').count();
    await page.fill('#entry-body', '看板里补一句：这条是从网页写的');
    await page.selectOption('#entry-kind', 'decision');
    await page.click('#entry-send');
    await page.waitForFunction((n) => document.querySelectorAll('#thread > .entry').length > n, before, { timeout: 8000 });
    const last = page.locator('#thread > .entry').last();
    const meta = await last.locator('.meta').innerText();
    const body = await last.locator('.body').innerText();
    assert.equal(body, '看板里补一句：这条是从网页写的');
    assert.ok(meta.includes('web'), `渠道应为 web：${meta}`);
    assert.match(meta, /@web-[a-z0-9]+/, `没记下网页设备标识：${meta}`);
    assert.ok(meta.includes('结论'), `类型应为结论：${meta}`);
    return `#${before + 1} · ${meta.replace(/\s+/g, ' ')}`;
  });

  await step('回复上一条：带上 replyTo，时间线里显示"回应"', async () => {
    const first = page.locator('#thread > .entry').first();
    const firstSeq = await first.getAttribute('data-seq');
    await first.locator('.acts button[data-act="reply"]').first().click();
    await page.waitForSelector('#reply-chip.show', { timeout: 3000 });
    const chip = await page.locator('#reply-text').innerText();
    assert.ok(chip.includes('#' + firstSeq), `回复条没标出目标：#${firstSeq} → ${chip}`);
    await page.fill('#entry-body', '回复：这条我有补充');
    await page.click('#entry-send');
    await page.waitForFunction((n) => document.querySelectorAll('#thread > .entry').length > n,
      Number(await page.locator('#thread > .entry').count()), { timeout: 8000 }).catch(() => {});
    await page.waitForTimeout(600);
    const last = page.locator('#thread > .entry').last();
    const meta = await last.locator('.meta').innerText();
    const body = await last.locator('.body').innerText();
    assert.equal(body, '回复：这条我有补充');
    assert.ok(meta.includes('回应'), `没显示回应关系：${meta}`);
    const chipGone = await page.locator('#reply-chip.show').count();
    assert.equal(chipGone, 0, '发送后回复条没有清掉');
    return `回应 #${firstSeq} ｜ ${meta.replace(/\s+/g, ' ').trim()}`;
  });

  await step('更正：自动切成"更正"类型，并挂到原条目下面', async () => {
    const first = page.locator('#thread > .entry').first();
    const targetSeq = await first.getAttribute('data-seq');
    await first.locator('.acts button[data-act="correct"]').first().click();
    await page.waitForSelector('#reply-chip.show', { timeout: 3000 });
    assert.equal(await page.locator('#entry-kind').inputValue(), 'retract', '更正应自动选中"更正"类型');
    await page.fill('#entry-body', '更正：上面那条结论作废，以这条为准');
    await page.click('#entry-send');
    await page.waitForTimeout(900);

    const toggle = first.locator('.corr-toggle');
    await toggle.waitFor({ timeout: 5000 });
    const toggleText = (await toggle.innerText()).replace(/\s+/g, ' ');
    assert.match(toggleText, /已被 #\d+ 更正/, `没有折叠提示：${toggleText}`);

    const nested = first.locator('.corrections');
    assert.equal(await nested.isVisible(), false, '更正默认应收起');
    await toggle.click();
    await page.waitForTimeout(250);
    const bodies = await nested.locator('.body').allInnerTexts();
    assert.ok(bodies.some((text) => text.includes('以这条为准')), `展开后看不到更正内容：${bodies.join(' | ')}`);
    const chipGone = await page.locator('#reply-chip.show').count();
    assert.equal(chipGone, 0, '发送后回复条没有清掉');
    return `#${targetSeq} → ${toggleText}`;
  });

  await step('并发更正：第二条更正提示"存在多个更正版本"', async () => {
    const first = page.locator('#thread > .entry').first();
    await first.locator('.acts button[data-act="correct"]').first().click();
    await page.waitForSelector('#reply-chip.show', { timeout: 3000 });
    await page.fill('#entry-body', '更正（另一个人）：以我这条为准');
    await page.click('#entry-send');
    await page.waitForTimeout(900);
    const warn = await first.locator('.fixed').allInnerTexts();
    assert.ok(warn.some((text) => text.includes('多个更正版本')), `没提示多个更正版本：${warn.join(' | ')}`);
    const chip = (await first.locator('.corr-toggle').innerText()).replace(/\s+/g, ' ');
    assert.match(chip, /共 2 条/, `折叠提示应显示 2 条更正：${chip}`);
    return chip;
  });

  await step('更正链折叠：展开状态不被 4 秒自动刷新打回折叠', async () => {
    const first = () => page.locator('#thread > .entry').first();
    const nested = () => first().locator('.corrections');
    const inside = await nested().locator('.entry').count();
    assert.equal(inside, 2, `折叠区应有 2 条更正，实际 ${inside}`);

    // 上一步点过"更正"，此时应已是展开态
    await page.waitForTimeout(200);
    assert.equal(await nested().isVisible(), true, '点过展开后应收起前保持展开');
    await page.waitForTimeout(4600); // 等一次自动刷新
    assert.equal(await nested().isVisible(), true, '自动刷新把展开状态打回了折叠');

    await page.click('#toggle-corrections');
    await page.waitForTimeout(400);
    assert.equal(await nested().isVisible(), false, '一键收起后应隐藏');
    await page.waitForTimeout(4600);
    assert.equal(await nested().isVisible(), false, '自动刷新又把收起的更正展开了');
    assert.equal(await page.locator('#toggle-corrections').innerText(), '展开全部更正');
    return `折叠区 ${inside} 条更正，展开/收起都扛住自动刷新`;
  });

  await step('服务端也看得到这三条，且更正指回了被更正的那条', async () => {
    const thread = await api(`/tasks/${task.taskId}/discussion?limit=50`);
    const written = thread.items.find((item) => item.body === '看板里补一句：这条是从网页写的');
    assert.ok(written, '网页写的那条没落库');
    assert.equal(written.source, 'web');
    assert.equal(written.kind, 'decision');

    const reply = thread.items.find((item) => item.body === '回复：这条我有补充');
    assert.ok(reply, '回复没落库');
    assert.ok(reply.replyTo, '回复没带 replyTo');

    const fix = thread.items.find((item) => item.body === '更正：上面那条结论作废，以这条为准');
    assert.ok(fix, '更正没落库');
    assert.equal(fix.kind, 'retract');
    const fixTarget = thread.items.find((item) => item.entryId === fix.replyTo);
    assert.equal(fixTarget?.seq, 1, `更正应指向 #1，实际指向 #${fixTarget?.seq}`);
    return `${thread.items.length} 条；回复→#${thread.items.find((i) => i.entryId === reply.replyTo)?.seq}，更正→#${fixTarget?.seq}`;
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
  await page.waitForTimeout(300);
  // 再截一张"回复态"：点某条的回复，让回复条和原条目标记同时可见
  await page.locator('#thread > .entry').first().locator('.acts button[data-act="reply"]').first().click();
  await page.waitForSelector('#reply-chip.show');
  await page.fill('#entry-body', '回复 #1：补充一条，这条还没提交');
  await page.waitForTimeout(300);
  await page.screenshot({ path: outDir + '/board-reply.png' });
  await page.screenshot({ path: outDir + '/board-corrections.png' });
  await page.click('#reply-cancel');
  await page.waitForTimeout(400);
  await page.screenshot({ path: `${outDir}/board-discussion.png` });

  await browser.close();

  const failed = results.filter((r) => !r.ok);
  writeFileSync(`${outDir}/report.json`, JSON.stringify({ base, results, at: new Date().toISOString() }, null, 2), 'utf8');
  console.log(`\n合计 ${results.length} 项，失败 ${failed.length} 项`);
  if (failed.length > 0) process.exit(1);
};

main().catch((error) => { console.error('测试崩了：', error); process.exit(1); });
