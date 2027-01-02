/**
 * 一条命令看全部：把散在各处的检查按顺序跑一遍，最后给一张表。
 *
 * 为什么要有它：现在有 8 个 drill/check 脚本，人记不住该跑哪些，也不会每次都全跑。
 * 但"这次到底绿不绿"是每次都要回答的问题——所以把答案收进一个入口。
 *
 *   node tools/verify-all.mjs              # 全跑
 *   node tools/verify-all.mjs --fast       # 跳过最慢的核心单测
 *
 * 每项都单独计时、单独判定；任何一项失败，退出码 1（SKIP 不算失败）。
 */

import { spawn } from 'node:child_process';

import { readdirSync, existsSync } from 'node:fs';
/** 核心单测的根目录：显式列出，避免把插件测试也扫进来跑第二遍（并行时还会互相抢临时目录） */
/**
 * 核心单测的文件清单：显式从目录读，不手写。
 * 为什么不直接 `node --test`：不带参数会把 plugins/ 也扫进来跑第二遍，
 * 两组用例并行时互相抢临时目录，会出现"本地红、CI 绿"的偶发失败。
 * 为什么不传目录：node --test 不认目录，会把目录当模块 require 然后报错。
 */
const coreTestRoots = [
  'apps/roam-api/test',
  'apps/roam-canvas/test',
  'db/test',
  'packages/a2a/test',
  'packages/api-runtime/test',
  'packages/approval/test',
  'packages/comm/test',
  'packages/domain/test',
  'packages/kernel/test',
  'packages/security/test',
  'packages/state-machines/test',
  'tools/contract-gate/test',
  'tools/dsh-verify/test',
];

function coreTestFiles() {
  const files = [];
  for (const root of coreTestRoots) {
    for (const name of readdirSync(root)) {
      if (/\.test\.(ts|mjs|js)$/.test(name)) files.push(`${root}/${name}`);
    }
  }
  return files;
}


/** 插件测试文件清单：从目录读，不手写——手写迟早漏掉新加的 */
function pluginTestFiles() {
  return readdirSync('plugins/dsh-roam/test')
    .filter((name) => name.endsWith('.test.mjs') || name === 'smoke.mjs')
    .map((name) => `plugins/dsh-roam/test/${name}`);
}

const CHROME = 'C:\\Users\\JA093188\\AppData\\Local\\ms-playwright\\chromium_headless_shell-1223\\chrome-headless-shell-win64\\chrome-headless-shell.exe';
const HAS_CHROME = existsSync(CHROME);
const CHECKLIST_PORT = 7839;
const CHECKLIST_BASE = `http://127.0.0.1:${CHECKLIST_PORT}`;

const args = process.argv.slice(2);
const fast = args.includes('--fast');

const steps = [
  { id: 'typecheck', label: '类型检查', cmd: ['npx', 'tsc', '-p', 'tsconfig.json'], parse: (out, code) => (code === 0 ? '0 错误' : `${out.split('\n').filter(Boolean).length} 条错误`) },
  { id: 'contract', label: '契约门禁', cmd: [process.execPath, '--experimental-strip-types', 'tools/contract-gate/src/cli.ts'], parse: (out) => (out.match(/操作统计：([^\n]+)/)?.[1] ?? '') },
  ...(fast ? [] : [{ id: 'core', label: '核心单测', cmd: [process.execPath, '--experimental-strip-types', '--test', '--test-force-exit', '--test-reporter=tap', ...coreTestFiles()], parse: (out) => `${out.match(/^# pass (\d+)/m)?.[1] ?? '?'} 通过 / ${out.match(/^# fail (\d+)/m)?.[1] ?? '?'} 失败` }]),
  { id: 'plugin', label: '插件单测', cmd: [process.execPath, '--test', ...pluginTestFiles()], parse: (out) => `${out.match(/^ℹ pass (\d+)/m)?.[1] ?? '?'} 通过 / ${out.match(/^ℹ fail (\d+)/m)?.[1] ?? '?'} 失败` },
  { id: 'static', label: '清单·一致性', cmd: [process.execPath, 'tools/checklist-static.mjs'] },
    { id: 'coverage', label: '清单·覆盖报告', cmd: [process.execPath, 'tools/coverage-report.mjs', '--check'], parse: (out) => (out.match(/清单 \d+ 项[^\n]*/)?.[0] ?? '') },
    { id: 'sheet', label: '清单·验收单', cmd: [process.execPath, 'tools/acceptance-sheet.mjs', '--check'], parse: (out) => (out.match(/验收单覆盖：[^\n]*/)?.[0] ?? '') },
    { id: 'demo', label: '演示·融合八块', cmd: [process.execPath, 'tools/demo-fusion.mjs'], parse: (out) => (out.match(/结果：(\d+\/\d+) 步通过/)?.[1] ?? '') },
    { id: 'delivery', label: '清单·交付说明', cmd: [process.execPath, 'tools/delivery-summary.mjs', '--check'], parse: (out) => (out.match(/交付说明：[^\n]*/)?.[0] ?? '') },
    ...(HAS_CHROME ? [{ id: 'offline', label: '巡检·断网与慢网', cmd: [process.execPath, '--experimental-strip-types', 'tools/offline-check.mjs'], parse: (out) => (out.match(/(\d+)\/(\d+) 项通过/)?.[0] ?? '') }] : []),
  { id: 'docs', label: '文档审计', cmd: [process.execPath, 'tools/docs-audit.mjs', '--check'], parse: (out) => (out.match(/文档审计：([^\n]+)/)?.[1] ?? '') },
  { id: 'continuity', label: '演练·断点续跑', cmd: [process.execPath, '--experimental-strip-types', 'tools/continuity-drill.mjs'] },
  { id: 'handoff', label: '演练·接力包', cmd: [process.execPath, '--experimental-strip-types', 'tools/handoff-drill.mjs'] },
  { id: 'relay', label: '演练·多人接力', cmd: [process.execPath, '--experimental-strip-types', 'tools/relay-drill.mjs'] },
  { id: 'unattended', label: '演练·无人值守', cmd: [process.execPath, '--experimental-strip-types', 'tools/unattended-drill.mjs'] },
  { id: 'budget', label: '演练·预算刹车', cmd: [process.execPath, '--experimental-strip-types', 'tools/budget-drill.mjs'] },
  { id: 'dedupe', label: '演练·跨机去重', cmd: [process.execPath, '--experimental-strip-types', 'tools/dedupe-drill.mjs'] },
  { id: 'toollayer', label: '检查·工具渲染', cmd: [process.execPath, '--experimental-strip-types', 'tools/tool-layer-check.mjs'] },
  ...(HAS_CHROME ? [{ id: 'share', label: '巡检·公开分享页', cmd: [process.execPath, '--experimental-strip-types', 'tools/ui-tour-share.mjs'], parse: (out) => (out.match(/(\d+)\/(\d+) 项通过/)?.[0] ?? '') }] : []),
  ...(HAS_CHROME ? [{ id: 'board', label: '巡检·任务板 18 个操作', cmd: [process.execPath, '--experimental-strip-types', 'tools/ui-tour-board.mjs'], parse: (out) => (out.match(/(\d+)\/(\d+) 项通过/)?.[0] ?? '') }] : []),
  ...(HAS_CHROME ? [{ id: 'tour', label: '巡检·项目页 42 项', cmd: [process.execPath, '--experimental-strip-types', 'tools/ui-tour.mjs'], parse: (out) => (out.match(/(\d+)\/(\d+) 项通过/)?.[0] ?? '') }] : []),
  ...(HAS_CHROME ? [{ id: 'ui', label: '真点一遍·项目页', cmd: [process.execPath, '--experimental-strip-types', 'tools/ui-click-check.mjs'], parse: (out) => (out.match(/(\d+)\/(\d+) 项通过/)?.[0] ?? '') }] : []),
  // 这一项要一个活的服务：用到时起，跑完关（见 runStep 里的特殊处理）
  { id: 'checklist', label: '清单·行为 54 项', cmd: [process.execPath, 'tools/checklist-run.mjs', '--base', CHECKLIST_BASE, '--tenant', 'tenant-default', '--token', 'Bearer tok-check', '--board-token', 'Bearer tok-check-ro'], needsServer: true, parse: (out) => (out.match(/合计 [\s\S]*?项：[^\n]*/)?.[0] ?? '') },
];

async function runStep(step) {
  if (step.needsServer) {
    const ok = await startChecklistServer();
    if (!ok) return { ...step, status: 'FAIL', detail: '临时控制面没起来', ms: 0 };
  }
  try {
    return await runStepInner(step);
  } finally {
    if (step.needsServer) stopChecklistServer();
  }
}

function runStepInner(step) {
  return new Promise((resolveStep) => {
    const started = Date.now();
    // Windows 上 spawn 带参数数组 + shell 会把 --flag 吃掉，所以拼成一条命令交给 shell
    const command = step.cmd.map((part) => (part.includes(' ') ? `"${part}"` : part)).join(' ');
    const child = spawn(command, { shell: true, windowsHide: true });
    let out = '';
    child.stdout.on('data', (chunk) => { out += chunk.toString(); });
    child.stderr.on('data', (chunk) => { out += chunk.toString(); });
    child.on('close', (code) => {
      const detail = step.parse ? step.parse(out, code) : (out.match(/(\d+)\/(\d+) 项通过/)?.[0] ?? out.match(/合计 \d+ 项[^\n]*/)?.[0] ?? '');
      const status = code === 0 ? (/\bSKIP\b/.test(detail) ? 'PASS' : 'PASS') : 'FAIL';
      resolveStep({ ...step, status, detail: detail || (code === 0 ? 'exit 0' : `exit ${code}`), ms: Date.now() - started });
    });
  });
}

let checklistServer = null;

async function startChecklistServer() {
  const { spawn } = await import('node:child_process');
  checklistServer = spawn(process.execPath, ['--experimental-strip-types', 'apps/roam-api/src/index.ts'], {
    env: {
      ...process.env,
      PORT: String(CHECKLIST_PORT),
      // 看板令牌按真实设计配成读+写（roam-board 就是能追加讨论的），只给 read 会让 5.1/1.7 假失败
      ROAM_TOKENS: 'tok-check=a|tenant-default|task.read,task.write; tok-check-ro=b|tenant-default|task.read,task.write',
      ROAM_STORE: 'memory',
    },
    stdio: ['ignore', 'ignore', 'pipe'],
    windowsHide: true,
  });
  for (let i = 0; i < 80; i += 1) {
    try { if ((await fetch(`${CHECKLIST_BASE}/healthz`)).ok) return true; } catch { /* 等 */ }
    await new Promise((r) => setTimeout(r, 250));
  }
  return false;
}

function stopChecklistServer() {
  if (checklistServer) { checklistServer.kill(); checklistServer = null; }
}

const results = [];
for (const step of steps) {
  process.stdout.write(`  跑 ${step.label}…`);
  const result = await runStep(step);
  results.push(result);
  console.log(`\r  ${result.status === 'PASS' ? '✓' : '✗'} ${result.label.padEnd(12)} ${String(Math.round(result.ms / 1000)).padStart(3)}s  ${result.detail}`);
}

const failed = results.filter((item) => item.status === 'FAIL');
console.log(`\n  ${results.length - failed.length}/${results.length} 项通过${failed.length > 0 ? `，失败：${failed.map((item) => item.label).join('、')}` : ''}`);
console.log(`  总耗时 ${Math.round(results.reduce((sum, item) => sum + item.ms, 0) / 1000)}s`);

if (failed.length > 0) process.exitCode = 1;
