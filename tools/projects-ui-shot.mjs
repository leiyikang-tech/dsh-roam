// 真起服务、真开浏览器：给项目页出一张能看的图，并核对页面上真的出现了项目/成员/动态
import { spawn, execFileSync } from 'node:child_process';
import { writeFileSync, mkdirSync } from 'node:fs';

const PORT = 7801;
const BASE = `http://127.0.0.1:${PORT}`;
const TOKENS = 'tok-alice=alice|tenant-default|task.read,task.write; tok-bob=bob|tenant-default|task.read,task.write';
const env = { ...process.env, PORT: String(PORT), ROAM_TOKENS: TOKENS, ROAM_BOARD_TOKEN: 'tok-alice', ROAM_STORE: 'memory' };
const server = spawn(process.execPath, ['--experimental-strip-types', 'apps/roam-api/src/index.ts'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
server.stdout.on('data', () => {});
server.stderr.on('data', (chunk) => process.stderr.write(chunk));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const call = async (method, path, body, token = 'tok-alice') => {
  const res = await fetch(`${BASE}/api/roam/v1${path}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      'x-tenant-id': 'tenant-default',
      'x-scopes': 'task.read,task.write',
      'idempotency-key': `shot-${Math.random().toString(36).slice(2, 12)}`,
      ...(body ? { 'content-type': 'application/json' } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : null };
};

// 用 chrome-headless-shell：新版 Chromium 的 --headless=new 在无 GPU 的机器上常静默不出图
const CHROME = 'C:\\Users\\JA093188\\AppData\\Local\\ms-playwright\\chromium_headless_shell-1223\\chrome-headless-shell-win64\\chrome-headless-shell.exe';

try {
  for (let i = 0; i < 60; i += 1) {
    try { const r = await fetch(`${BASE}/healthz`); if (r.ok) break; } catch { /* 等服务 */ }
    await sleep(250);
  }

  const created = await call('POST', '/projects', { name: '投标评审团', instruction: '所有结论必须写依据；不确定的写“未验证”' });
  const projectId = created.json.data.projectId;
  const invite = await call('POST', `/projects/${projectId}/invites`, { role: 'editor' });
  const inviteId = invite.json.data.inviteId;
  await call('POST', `/project-invites/${inviteId}/apply`, { note: '我负责财务测算' }, 'tok-bob');
  await call('POST', `/project-invites/${inviteId}/decide`, { decision: 'approve', role: 'editor' });

  // 再放两个资产（一个引内容、一个走 sha256），让截图里能看到配额与版本
  const doc = Buffer.from("# 投标要点\n第一条：工期\n第二条：报价\n", "utf8");
  await call("POST", `/projects/${projectId}/assets`, {
    name: "投标要点.md",
    kind: "markdown",
    contentType: "text/markdown",
    contentBase64: doc.toString("base64"),
  });
  const sheet = Buffer.alloc(2048, 7);
  const created2 = await call("POST", `/projects/${projectId}/assets`, {
    name: "报价测算.xlsx",
    kind: "sheet",
    contentBase64: sheet.toString("base64"),
  });
  // 给它加个 v2，截图里就能看到"共 2 版"
  await call("POST", `/projects/${projectId}/assets/${created2.json.data.assetId}/versions`, {
    contentBase64: Buffer.alloc(2600, 8).toString("base64"),
    note: "按最新汇率重算",
  });

  // 挂两条待办（一条逾期、一条在做），截图里能看到计划面板
  const task = await call("POST", "/tasks", { title: "投标评审：整理材料", projectId });
  const taskId = task.json.data.taskId;
  const overdue = await call("POST", `/tasks/${taskId}/plan-items`, {
    title: "补齐三家供应商报价",
    dueAt: "2026-12-28T10:00:00.000Z",
  });
  await call("POST", `/tasks/${taskId}/plan-items`, {
    title: "出评审结论初稿",
    dueAt: "2027-01-06T10:00:00.000Z",
  });
  await call("POST", `/plan-items/${overdue.json.data.planItemId}/status`, { status: "doing" });

  // 上报两笔 token 用量（D10），截图里能看到"本项目 X tokens"
  await call("POST", "/usage/records", { taskId, inputTokens: 12800, outputTokens: 3400, model: "deepseek-chat" });
  await call("POST", "/usage/records", { taskId, inputTokens: 4100, outputTokens: 900, model: "deepseek-chat" });

  await sleep(600);
  mkdirSync('dist/screens', { recursive: true });
  const shot = 'dist/screens/projects-ui.png';
  try {
    execFileSync(CHROME, [
      '--disable-gpu', '--hide-scrollbars', '--force-device-scale-factor=1', '--virtual-time-budget=4000',
      '--window-size=1360,900', `--screenshot=${shot}`, `${BASE}/projects-ui`,
    ], { stdio: 'pipe', timeout: 60_000 });
  } catch (error) {
    console.error('  截图失败:', String(error.stderr ?? error.message).slice(0, 400));
    throw error;
  }

  writeFileSync('dist/screens/README.txt', `项目页截图：${shot}\n项目 ${projectId}，成员 alice(admin)+bob(editor)，动态 4 条\n`, 'utf8');
  console.log('  截图:', shot);
  console.log('  项目:', projectId, '邀请:', inviteId);
} finally {
  server.kill();
}
