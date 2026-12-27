/**
 * 用 harness.log 里的带 token 的 URL 打开本机 GUI，检查 Roam 面板是否渲染。
 * 用法：node check-panel-live.mjs [port]
 * token 只在内存里用，不打印。
 */
import { readFileSync } from 'node:fs';
import { chromium } from 'playwright';

const port = process.argv[2] ?? '64691';
const logPath = 'C:/Users/JA093188/AppData/Roaming/dsh-desktop/logs/harness.log';
const log = readFileSync(logPath, 'utf8');

const pattern = new RegExp(`http://127\\.0\\.0\\.1:${port}/\\?token=([A-Za-z0-9._~-]+)`, 'g');
const matches = [...log.matchAll(pattern)];
if (matches.length === 0) {
  console.log(`harness.log 里没有端口 ${port} 的带 token URL`);
  process.exit(1);
}
const token = matches[matches.length - 1][1];
const url = `http://127.0.0.1:${port}/?token=${token}`;
console.log('端口:', port, '｜ token 长度:', token.length);

const exe = 'C:\\Users\\JA093188\\AppData\\Local\\ms-playwright\\chromium-1223\\chrome-win64\\chrome.exe';
const browser = await chromium.launch({ headless: true, executablePath: exe });
const page = await browser.newPage({ viewport: { width: 1440, height: 960 } });
const logs = [];
const failures = [];
page.on('console', (msg) => {
  const text = msg.text();
  if (msg.type() === 'error' || /roam|slot/i.test(text)) logs.push(`${msg.type()}: ${text.slice(0, 200)}`);
});
page.on('response', (res) => {
  if (res.status() >= 400) failures.push(`${res.status()} ${res.url().slice(0, 120)}`);
});

await page.goto(url, { waitUntil: 'domcontentloaded' });
await page.waitForTimeout(9000);

const info = await page.evaluate(() => {
  const dock = document.querySelector('[data-testid="roam-dock"]');
  return {
    dockCount: document.querySelectorAll('[data-testid="roam-dock"]').length,
    dockText: dock ? dock.innerText : null,
    box: dock ? dock.getBoundingClientRect().toJSON() : null,
  };
});

console.log('面板数量:', info.dockCount);
if (info.dockText) {
  console.log('面板文本:');
  for (const line of info.dockText.split('\n')) console.log('   ', line);
  console.log('位置:', JSON.stringify(info.box));
}
if (logs.length) {
  console.log('--- 控制台（错误或 roam/slot 相关）');
  for (const line of logs.slice(0, 10)) console.log('   ', line);
}
if (failures.length) {
  console.log('--- 失败请求');
  for (const line of failures.slice(0, 8)) console.log('   ', line);
}

await page.screenshot({ path: 'D:/work/dsh-roam/artifacts/gui-live.png' });
if (info.dockCount > 0) {
  await page.locator('[data-testid="roam-dock"]').first().screenshot({ path: 'D:/work/dsh-roam/artifacts/panel-live.png' });
}
await browser.close();
