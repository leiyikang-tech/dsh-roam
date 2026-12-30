import { pathToFileURL } from 'node:url';
const { chromium } = await import(pathToFileURL(process.env.PLAYWRIGHT_MODULE).href);
const base = 'http://127.0.0.1:7788';
const token = 'roam-local';

const list = await (await fetch(`${base}/api/roam/v1/tasks?limit=200`, { headers: { authorization: `Bearer ${token}` } })).json();
const task = list.data.items.find((t) => t.title.startsWith('UI 验收') && t.title.includes('任务板与讨论抽屉'));
if (!task) throw new Error('找不到演示任务');

const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
await page.goto(`${base}/board#token=${token}`, { waitUntil: 'networkidle' });
await page.click('#talk-' + task.taskId);
await page.waitForSelector('#drawer.open');
await page.waitForSelector('#thread > .entry');
await page.locator('#thread > .entry').first().locator('.corr-toggle').click();
await page.waitForTimeout(500);
await page.screenshot({ path: 'dist/ui/board-corrections-open.png' });
const count = await page.locator('#thread > .entry').first().locator('.corrections .entry').count();
console.log(`展开态截图完成，折叠区 ${count} 条更正（任务 ${task.taskId}）`);
await browser.close();
