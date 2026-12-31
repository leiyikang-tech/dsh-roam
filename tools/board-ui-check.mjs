/**
 * 看板的真浏览器检查：不再靠"我手工点一下看着对"。
 *
 * 为什么有这个东西：讨论楼中楼、折叠、追加这些是**页面行为**，
 * 而之前的用例只验证了"接口 200"和"模型函数返回对了"，页面渲染错了照样全绿。
 * 实际就这么漏过两次：回复被排到末尾、楼层被渲染成两份。
 *
 * 跑法：
 *   node tools/board-ui-check.mjs
 *   CHROMIUM_PATH=<chrome.exe> node tools/board-ui-check.mjs
 * 没有浏览器时退出码 0 并打印 SKIP（CI 里不该因为它红）。
 *
 * 自己造任务（source=ui-acceptance），失败也留证据：截图落在 dist/ui/。
 */

import { existsSync, mkdirSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';

const repo = new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
const base = process.env.ROAM_BOARD_URL ?? 'http://127.0.0.1:7788/board';
const apiBase = process.env.ROAM_API_URL ?? 'http://127.0.0.1:7788';
const token = process.env.ROAM_BOARD_TOKEN ?? 'roam-board';
const shots = join(repo, 'dist', 'ui');

const chromiumPath =
  process.env.CHROMIUM_PATH ??
  'C:/Users/JA093188/AppData/Local/ms-playwright/chromium-1223/chrome-win64/chrome.exe';

const playwrightPath =
  process.env.PLAYWRIGHT_PATH ??
  'C:/Users/JA093188/AppData/Local/npm-cache/_npx/705bc6b22212b352/node_modules/playwright/index.mjs';

if (!existsSync(playwrightPath)) {
  console.log('SKIP：找不到 playwright，跳过真浏览器检查');
  process.exit(0);
}

const { chromium } = await import(pathToFileURL(playwrightPath).href);
let browser;
try {
  browser = await chromium.launch({
    executablePath: existsSync(chromiumPath) ? chromiumPath : undefined,
    args: ['--no-sandbox'],
  });
} catch (error) {
  console.log(`SKIP：浏览器起不来（${String(error?.message ?? error).slice(0, 80)}）`);
  process.exit(0);
}

const checks = [];
const check = (name, ok, detail = '') => {
  checks.push({ name, ok, detail });
  console.log(`${ok ? 'OK  ' : 'FAIL'} ${name}${detail ? ` ｜ ${detail}` : ''}`);
};

const headers = {
  authorization: `Bearer ${token}`,
  'x-tenant-id': 'tenant-default',
  'content-type': 'application/json',
};

/** 造一个干净的任务给这次检查用 */
async function makeTask(title) {
  const response = await fetch(`${apiBase}/api/roam/v1/tasks`, {
    method: 'POST',
    headers: { ...headers, 'x-channel': 'ui-acceptance', 'idempotency-key': `ui-${Date.now()}-${Math.random().toString(36).slice(2)}` },
    body: JSON.stringify({ title, goal: '看板真浏览器检查' }),
  });
  const payload = await response.json();
  const taskId = payload?.data?.taskId;
  if (!taskId) throw new Error(`建任务失败：${JSON.stringify(payload).slice(0, 200)}`);
  return taskId;
}

mkdirSync(shots, { recursive: true });
const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
const pageErrors = [];
page.on('pageerror', (error) => pageErrors.push(error.message));

try {
  const title = `看板自检 ${new Date().toISOString().slice(11, 19)}`;
  const taskId = await makeTask(title);

  await page.goto(base, { waitUntil: 'networkidle' });
  await page.waitForTimeout(1200);

  // 1) 看板本身要有东西
  const cards = await page.locator('.card').count();
  check('看板列出了任务', cards > 0, `${cards} 张卡`);

  // 2) 打开讨论抽屉
  await page.evaluate((id) => openThread({ taskId: id, title: '看板自检' }), taskId);
  await page.waitForSelector('#drawer.open', { timeout: 5000 });

  // 3) 追一条评论，页面上要出现
  await page.fill('#entry-body', '一楼：自检评论');
  await page.click('#entry-send');
  await page.waitForFunction(() => [...document.querySelectorAll('#thread .body')].some((el) => el.textContent.includes('一楼：自检评论')), { timeout: 8000 });
  check('追加的评论出现在讨论里', true);

  // 4) 对一楼点"回复"，再追一条，必须挂在它下面
  const firstEntry = page.locator('#thread .entry').first();
  const firstSeq = await firstEntry.getAttribute('data-seq');
  await firstEntry.locator('button', { hasText: '回复' }).first().click();
  await page.fill('#entry-body', '二楼：这是回复一楼');
  await page.click('#entry-send');
  await page.waitForFunction(() => [...document.querySelectorAll('#thread .body')].some((el) => el.textContent.includes('这是回复一楼')), { timeout: 8000 });

  const nesting = await page.evaluate((seq) => {
    const parent = document.querySelector(`#thread .entry[data-seq="${seq}"]`);
    if (!parent) return { found: false };
    const entries = [...parent.querySelectorAll('.entry')];
    return {
      found: true,
      childInside: entries.length,
      childSeq: entries[0]?.getAttribute('data-seq') ?? null,
    };
  }, firstSeq);
  check('回复挂在被回复的楼层下面（不是排到末尾）', nesting.found && nesting.childInside >= 1, `父楼层 #${firstSeq}，子楼层 ${nesting.childInside} 条`);

  // 5) 折叠按钮：收起后子楼层不可见
  const fold = page.locator('#thread .foldbar button').first();
  if (await fold.count()) {
    // 注意：不能数 .entry 的个数——收起只是隐藏，DOM 里还在
    const visibleEntries = () => page.evaluate(() => [...document.querySelectorAll('#thread .entry')]
      .filter((el) => el.getClientRects().length > 0 && el.offsetParent !== null).length);
    const before = await visibleEntries();
    await fold.click();
    await page.waitForTimeout(300);
    const after = await visibleEntries();
    check('折叠会收起子楼层', after < before, `可见楼层 ${before} → ${after}`);
    await fold.click();
  } else {
    check('折叠按钮存在', false, '没找到 .foldbar');
  }

  // 6) 页面上不许出现明显坏味道
  const threadText = await page.locator('#thread').innerText();
  const placeholderHits = ['#?', '? ｜', 'undefined', 'NaN'].filter((token) => threadText.includes(token));
  check('讨论里没有占位符', placeholderHits.length === 0, placeholderHits.join('、'));

  await page.screenshot({ path: join(shots, 'board-ui-check.png') });
  check('页面没有 JS 报错', pageErrors.length === 0, pageErrors[0] ?? '');

  // 收尾：把自检任务取消掉，别让它堆在共享板上当噪音（终态才允许规则化清理）
  await fetch(`${apiBase}/api/roam/v1/tasks/${taskId}/transition`, {
    method: 'POST',
    headers: { ...headers, 'idempotency-key': `ui-cancel-${taskId}` },
    body: JSON.stringify({ to: 'CANCELLED', reason: '看板自检收尾' }),
  }).catch(() => {});
} catch (error) {
  check('检查过程本身没崩', false, String(error?.message ?? error).slice(0, 160));
  try {
    await page.screenshot({ path: join(shots, 'board-ui-check-failed.png') });
  } catch {
    // 截图失败就算了，别淹没真正的错
  }
} finally {
  await browser.close();
}

const failed = checks.filter((item) => !item.ok);
console.log(`\n共 ${checks.length} 项，失败 ${failed.length} 项`);
process.exit(failed.length === 0 ? 0 : 1);
