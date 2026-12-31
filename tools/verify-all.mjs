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

import { readdirSync } from 'node:fs';

/** 插件测试文件清单：从目录读，不手写——手写迟早漏掉新加的 */
function pluginTestFiles() {
  return readdirSync('plugins/dsh-roam/test')
    .filter((name) => name.endsWith('.test.mjs') || name === 'smoke.mjs')
    .map((name) => `plugins/dsh-roam/test/${name}`);
}

const args = process.argv.slice(2);
const fast = args.includes('--fast');

const steps = [
  { id: 'typecheck', label: '类型检查', cmd: ['npx', 'tsc', '-p', 'tsconfig.json'], parse: (code) => (code === 0 ? '0 错误' : '有错误') },
  { id: 'contract', label: '契约门禁', cmd: [process.execPath, '--experimental-strip-types', 'tools/contract-gate/src/cli.ts'], parse: (out) => (out.match(/操作统计：([^\n]+)/)?.[1] ?? '') },
  ...(fast ? [] : [{ id: 'core', label: '核心单测', cmd: [process.execPath, '--experimental-strip-types', '--test', '--test-force-exit', '--test-reporter=tap'], parse: (out) => `${out.match(/^# pass (\d+)/m)?.[1] ?? '?'} 通过 / ${out.match(/^# fail (\d+)/m)?.[1] ?? '?'} 失败` }]),
  { id: 'plugin', label: '插件单测', cmd: [process.execPath, '--test', ...pluginTestFiles()], parse: (out) => `${out.match(/^ℹ pass (\d+)/m)?.[1] ?? '?'} 通过 / ${out.match(/^ℹ fail (\d+)/m)?.[1] ?? '?'} 失败` },
  { id: 'static', label: '清单·一致性', cmd: [process.execPath, 'tools/checklist-static.mjs'] },
  { id: 'docs', label: '文档审计', cmd: [process.execPath, 'tools/docs-audit.mjs', '--check'], parse: (out) => (out.match(/文档审计：([^\n]+)/)?.[1] ?? '') },
  { id: 'continuity', label: '演练·断点续跑', cmd: [process.execPath, '--experimental-strip-types', 'tools/continuity-drill.mjs'] },
  { id: 'handoff', label: '演练·接力包', cmd: [process.execPath, '--experimental-strip-types', 'tools/handoff-drill.mjs'] },
  { id: 'relay', label: '演练·多人接力', cmd: [process.execPath, '--experimental-strip-types', 'tools/relay-drill.mjs'] },
  { id: 'unattended', label: '演练·无人值守', cmd: [process.execPath, '--experimental-strip-types', 'tools/unattended-drill.mjs'] },
  { id: 'budget', label: '演练·预算刹车', cmd: [process.execPath, '--experimental-strip-types', 'tools/budget-drill.mjs'] },
  { id: 'dedupe', label: '演练·跨机去重', cmd: [process.execPath, '--experimental-strip-types', 'tools/dedupe-drill.mjs'] },
  { id: 'toollayer', label: '检查·工具渲染', cmd: [process.execPath, '--experimental-strip-types', 'tools/tool-layer-check.mjs'] },
];

function runStep(step) {
  return new Promise((resolveStep) => {
    const started = Date.now();
    // Windows 上 spawn 带参数数组 + shell 会把 --flag 吃掉，所以拼成一条命令交给 shell
    const command = step.cmd.map((part) => (part.includes(' ') ? `"${part}"` : part)).join(' ');
    const child = spawn(command, { shell: true, windowsHide: true });
    let out = '';
    child.stdout.on('data', (chunk) => { out += chunk.toString(); });
    child.stderr.on('data', (chunk) => { out += chunk.toString(); });
    child.on('close', (code) => {
      const detail = step.parse ? step.parse(out) : (out.match(/(\d+)\/(\d+) 项通过/)?.[0] ?? out.match(/合计 \d+ 项[^\n]*/)?.[0] ?? '');
      const status = code === 0 ? (/\bSKIP\b/.test(detail) ? 'PASS' : 'PASS') : 'FAIL';
      resolveStep({ ...step, status, detail: detail || (code === 0 ? 'exit 0' : `exit ${code}`), ms: Date.now() - started });
    });
  });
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
