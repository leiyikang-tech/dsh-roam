#!/usr/bin/env node
/**
 * 生成"关键代码 → 自动化测试"清单，并验证关键模块确实有测试。
 *
 *   node tools/test-inventory.mjs            # 打印清单
 *   node tools/test-inventory.mjs --write    # 同时写 docs/test-inventory.md
 *
 * 判定规则：
 *  - 每个关键模块必须至少有一个测试文件（按路径包含关系匹配），否则退出码 1；
 *  - 每个测试文件单独跑一次，统计 tests/pass/fail（避免一个文件挂掉拖垮整轮统计）；
 *  - 插件另有 smoke 与宿主加载两个自检脚本，单独统计。
 */
import { spawn } from 'node:child_process';
import { globSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const write = process.argv.includes('--write');
const nodePath = process.execPath;

/** 关键模块：没测试就算不合格 */
const CRITICAL = [
  { name: '平台内核（幂等/游标/仲裁/包络）', paths: ['packages/kernel/test'] },
  { name: '状态机（12 个对象）', paths: ['packages/state-machines/test'] },
  { name: '领域处理器（85 个 REST）', paths: ['packages/domain'] },
  { name: 'API 运行时（鉴权/幂等/包络）', paths: ['packages/api-runtime'] },
  { name: '存储（内存 + PG 文档存储）', paths: ['packages/store/test', 'db/test'] },
  { name: '审批引擎（多人/四眼/摘要/时效）', paths: ['packages/approval/test'] },
  { name: '通讯层（传输选择/守卫裁决/隔离等级）', paths: ['packages/comm/test'] },
  { name: 'A2A 互操作（状态映射/Agent Card/contextId）', paths: ['packages/a2a/test'] },
  { name: '控制面 HTTP（契约 95 项 + 行为 + WS）', paths: ['apps/roam-api/test'] },
  { name: '画布（布局 + HTTP）', paths: ['apps/roam-canvas/test'] },
  { name: '契约门禁', paths: ['tools/contract-gate'] },
  { name: '插件（smoke + 宿主加载）', paths: ['plugins/dsh-roam/test'] },
];

const testFiles = globSync('**/*.test.ts', { cwd: root, exclude: ['node_modules/**'] }).sort();
const rel = (file) => relative(root, file).replaceAll('\\', '/');

const runFile = (file) =>
  new Promise((done) => {
    const child = spawn(
      nodePath,
      ['--experimental-strip-types', '--test', '--test-reporter=tap', file],
      { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    let out = '';
    child.stdout.on('data', (chunk) => (out += chunk));
    child.stderr.on('data', (chunk) => (out += chunk));
    child.on('close', (code) => {
      const pick = (label) => {
        const match = out.match(new RegExp(`^# ${label} (\\d+)$`, 'm'));
        return match ? Number(match[1]) : 0;
      };
      done({ file: rel(file), tests: pick('tests'), pass: pick('pass'), fail: pick('fail'), code, out });
    });
  });

const runScript = (file) =>
  new Promise((done) => {
    const child = spawn(nodePath, [file], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (chunk) => (out += chunk));
    child.stderr.on('data', (chunk) => (out += chunk));
    child.on('close', (code) => done({ file, code, out }));
  });

console.log(`共发现 ${testFiles.length} 个测试文件\n`);

const results = [];
for (const file of testFiles) {
  const result = await runFile(file);
  results.push(result);
  const mark = result.code === 0 ? '✔' : '✖';
  console.log(`  ${mark} ${result.file.padEnd(52)} tests=${result.tests} pass=${result.pass} fail=${result.fail}`);
}

// 插件的两个自检脚本（不是 .test.ts，但属于关键路径）
const scripts = [
  { file: 'plugins/dsh-roam/test/smoke.mjs', label: '插件冒烟（47 项断言）' },
  { file: 'plugins/dsh-roam/test/host-load.mjs', label: '插件宿主加载（7 工具 + 守卫）' },
  { file: 'tools/run-smoke.mjs', label: '一键验收（API + 画布 + 插件）' },
];
const scriptResults = [];
console.log('');
for (const { file, label } of scripts) {
  const result = await runScript(file);
  const mark = result.code === 0 ? '✔' : '✖';
  console.log(`  ${mark} ${label.padEnd(40)} exit=${result.code}`);
  scriptResults.push({ ...result, label });
}

// 关键模块覆盖检查
console.log('\n关键模块覆盖：');
const gaps = [];
for (const module of CRITICAL) {
  const hits = testFiles.filter((file) => module.paths.some((prefix) => rel(file).startsWith(prefix)));
  const scriptsHit = module.paths.includes('plugins/dsh-roam/test') ? scriptResults.length : 0;
  const ok = hits.length > 0 || scriptsHit > 0;
  console.log(`  ${ok ? '✔' : '✖'} ${module.name.padEnd(46)} ${hits.length} 个测试文件`);
  if (!ok) gaps.push(module.name);
}

const totalTests = results.reduce((sum, item) => sum + item.tests, 0);
const totalFail = results.reduce((sum, item) => sum + item.fail, 0);
const failingFiles = results.filter((item) => item.code !== 0).map((item) => item.file);
const failingScripts = scriptResults.filter((item) => item.code !== 0).map((item) => item.label);

console.log(`\n合计 ${totalTests} 项测试，失败 ${totalFail} 项`);
if (failingFiles.length) console.log(`失败文件：${failingFiles.join(', ')}`);
if (failingScripts.length) console.log(`失败脚本：${failingScripts.join(', ')}`);
if (gaps.length) console.log(`无测试的关键模块：${gaps.join(', ')}`);

if (write) {
  const lines = [
    '# 自动化测试清单（自动生成）',
    '',
    '> 由 `node tools/test-inventory.mjs --write` 生成，勿手改。',
    `> 生成时间：${new Date().toISOString()}`,
    '',
    `合计 **${totalTests}** 项测试，失败 **${totalFail}** 项；测试文件 ${results.length} 个；自检脚本 ${scriptResults.length} 个。`,
    '',
    '## 关键模块覆盖',
    '',
    '| 关键模块 | 测试文件数 | 状态 |',
    '|---|---|---|',
    ...CRITICAL.map((module) => {
      const hits = testFiles.filter((file) => module.paths.some((prefix) => rel(file).startsWith(prefix)));
      const ok = hits.length > 0 || module.paths.includes('plugins/dsh-roam/test');
      return `| ${module.name} | ${hits.length} | ${ok ? '✅' : '❌'} |`;
    }),
    '',
    '## 逐文件明细',
    '',
    '| 测试文件 | tests | pass | fail |',
    '|---|---|---|---|',
    ...results.map((item) => `| \`${item.file}\` | ${item.tests} | ${item.pass} | ${item.fail} |`),
    '',
    '## 自检脚本',
    '',
    '| 脚本 | 内容 | 结果 |',
    '|---|---|---|',
    ...scriptResults.map((item) => `| \`${item.file}\` | ${item.label} | ${item.code === 0 ? '✅' : '❌'} |`),
    '',
    '## 没有自动化测试的部分',
    '',
    '| 项 | 原因 |',
    '|---|---|',
    '| PostgreSQL 集成 | 需要 Docker daemon；当前只有 fake-pool 单测 |',
    '| DSH 真实宿主加载 | 需要重启宿主；用 host-load.mjs 以假 ctx 替代 |',
    '| 画布浏览器渲染 | 无浏览器驱动；只断言 HTML 结构与 HTTP 行为 |',
    '| A2A 服务端端点 | 端点尚未实现（只有映射层） |',
    '',
  ];
  writeFileSync(join(root, 'docs', 'test-inventory.md'), lines.join('\n'), 'utf8');
  console.log('\n已写入 docs/test-inventory.md');
}

const failed = totalFail > 0 || failingFiles.length > 0 || failingScripts.length > 0 || gaps.length > 0;
process.exit(failed ? 1 : 0);
