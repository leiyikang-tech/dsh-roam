#!/usr/bin/env node
/**
 * 生成"关键代码 → 自动化测试"清单，并验证关键模块确实有测试。
 *
 *   node tools/inventory.mjs            # 打印清单
 *   node tools/inventory.mjs --write    # 同时写 docs/test-inventory.md
 *
 * 判定规则：
 *  - 每个关键模块必须至少有一个测试文件（按路径包含关系匹配），否则退出码 1；
 *  - 每个测试文件单独跑一次，逐个报结果（哪个文件挂了能一眼看出来）；
 *  - 再把全部文件合成一次跑，用它作为"权威总数"（逐文件统计会把子测试算成 1）；
 *  - 插件另有 smoke 与宿主加载两个自检脚本，单独统计。
 */
import { spawn } from 'node:child_process';
import { globSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const write = process.argv.includes('--write');
const nodePath = process.execPath;

const CRITICAL = [
  { name: '平台内核（幂等/游标/仲裁/包络）', paths: ['packages/kernel/test'] },
  { name: '状态机（12 个对象）', paths: ['packages/state-machines/test'] },
  { name: '领域处理器（85 个 REST）', paths: ['packages/domain/test'] },
  { name: 'API 运行时（鉴权/幂等/包络）', paths: ['packages/api-runtime/test'] },
  { name: '存储（内存 + PG 文档存储）', paths: ['packages/store/test', 'db/test'] },
  { name: '审批引擎（多人/四眼/摘要/时效）', paths: ['packages/approval/test'] },
  { name: '通讯层（传输/守卫/隔离等级）', paths: ['packages/comm/test'] },
  { name: 'A2A 互操作（状态映射/Agent Card/contextId）', paths: ['packages/a2a/test'] },
  { name: '控制面 HTTP（契约 91 项 + 行为 + WS）', paths: ['apps/roam-api/test'] },
  { name: '画布（布局 + HTTP）', paths: ['apps/roam-canvas/test'] },
  { name: '契约门禁', paths: ['tools/contract-gate/test'] },
  { name: '插件（smoke + 宿主加载）', paths: ['plugins/dsh-roam/test'], scriptsCover: true },
];

const testFiles = globSync('**/*.test.ts', { cwd: root, exclude: ['node_modules/**'] }).sort();
const rel = (file) => relative(root, file).replaceAll('\\', '/');

function runTap(files) {
  return new Promise((done) => {
    const child = spawn(nodePath, ['--experimental-strip-types', '--test', '--test-reporter=tap', '--test-force-exit', ...files], {
      cwd: root,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    child.stdout.on('data', (chunk) => (out += chunk));
    child.stderr.on('data', (chunk) => (out += chunk));
    child.on('close', (code) => {
      const pick = (label) => {
        const match = out.match(new RegExp('^# ' + label + ' (\\d+)$', 'm'));
        return match ? Number(match[1]) : 0;
      };
      done({ code, tests: pick('tests'), pass: pick('pass'), fail: pick('fail'), out });
    });
  });
}

function runScript(file) {
  return new Promise((done) => {
    const child = spawn(nodePath, [file], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (chunk) => (out += chunk));
    child.stderr.on('data', (chunk) => (out += chunk));
    child.on('close', (code) => done({ file, code, out }));
  });
}

console.log(`共发现 ${testFiles.length} 个测试文件\n`);

const results = [];
for (const file of testFiles) {
  const result = await runTap([file]);
  results.push({ file: rel(file), ...result });
  const mark = result.code === 0 ? '✔' : '✖';
  console.log(`  ${mark} ${rel(file).padEnd(52)} tests=${result.tests} pass=${result.pass} fail=${result.fail}`);
}

const fullRun = await runTap(testFiles);
console.log(`\n全量一次跑完：tests=${fullRun.tests} pass=${fullRun.pass} fail=${fullRun.fail}`);

const scripts = [
  { file: 'plugins/dsh-roam/test/smoke.mjs', label: '插件冒烟（47 项断言）' },
  { file: 'plugins/dsh-roam/test/host-load.mjs', label: '插件宿主加载（8 工具 + 守卫 + 面板路由）' },
  {
    file: 'plugins/dsh-roam/test/engines.test.mjs',
    label: '适配范围（engines.dsh × 宿主算法矩阵）',
    args: ['--test'],
  },
  { file: 'plugins/dsh-roam/test/hot-reload.mjs', label: '插件热升级（换实现免重启）' },
  { file: 'plugins/dsh-roam/test/hot-boot.mjs', label: '引导层热重载（改注册面也不重启）' },
  {
    file: 'plugins/dsh-roam/test/tool-output-schema.test.mjs',
    label: '工具输出 schema（8 个工具的错误分支）',
    args: ['--test'],
  },
  {
    file: 'plugins/dsh-roam/test/boot-tool-reload.test.mjs',
    label: '重挂后旧工具包装执行新实现',
    args: ['--test'],
  },
  {
    file: 'packages/api-runtime/test/identity.test.ts',
    label: '身份验证（令牌绑定，忽略请求头冒充）',
    args: ['--test'],
  },
  {
    file: 'plugins/dsh-roam/test/boot-reregister.test.mjs',
    label: '引导层重挂不重复注册路由',
    args: ['--test'],
  },
  {
    file: 'plugins/dsh-roam/test/shared-board.test.mjs',
    label: '共享任务板（对端合并 + 降级）',
    args: ['--test'],
  },
  {
    file: 'plugins/dsh-roam/test/boot-routes.test.mjs',
    label: '引导层晚就绪路由（冷启动 400 回归）',
    args: ['--test'],
  },
  { file: 'plugins/dsh-roam/test/panel.test.mjs', label: '会话面板渲染与交互（无浏览器）' },
  { file: 'tools/version-gate.mjs', label: '版本门禁（0.x 阶段、各包一致）' },
  { file: 'db/test/integration.test.ts', label: 'PostgreSQL 集成（无库显式跳过）', args: ['--test'] },
  { file: 'db/test/transactions.test.ts', label: '事务与并发护栏（连接复用/回滚/租约/并发仲裁）', args: ['--test'] },
  { file: 'apps/roam-api/test/audit.test.ts', label: '审计链：留痕 / seq / 篡改检测 / 审批入链（4 条）' },
  { file: 'apps/roam-api/test/discussion.test.ts', label: '任务讨论：只追加 / seq / 渠道 / A2A 正文入线（6 条）' },
  { file: 'apps/roam-api/test/agent-card.test.ts', label: 'Agent Card 说真话（默认 bearer / 声明的 URL 必须存活）' },
  { file: 'apps/roam-api/test/governance.test.ts', label: '任务归属 / 跨用户批准 / 上下级（7 条）' },
  { file: 'apps/roam-api/test/healthz.test.ts', label: '就绪探针（存储可用 200 / 不可用 503）' },
  { file: 'apps/roam-api/test/lease.test.ts', label: '认领租约（过期回收/不允许抢占）' },
  { file: 'apps/roam-api/test/claim.test.ts', label: '任务认领（认领/重复/抢占/claim-next）' },
  { file: 'plugins/dsh-roam/test/diagnostics-version.test.mjs', label: '诊断带版本漂移字段' },
  { file: 'plugins/dsh-roam/test/desktop-generations.test.mjs', label: 'Desktop 生成目录布局（profile junction 重指）' },
  { file: 'plugins/dsh-roam/test/kernel-watch.test.mjs', label: '事件优先（软链切换/reload.request 触发重挂）' },
  { file: 'plugins/dsh-roam/test/kernel-upgrade.test.mjs', label: '内核识别包升级（软链切换 + 版本漂移）' },
  { file: 'plugins/dsh-roam/test/board-count.test.mjs', label: '共享看板计数自洽（总数=分状态之和，远端计数不受 limit 影响）' },
  { file: 'plugins/dsh-roam/test/boot-self-dir.test.mjs', label: '引导层按自己所在包找实现（不是 stub 的旧包）' },
  { file: 'plugins/dsh-roam/test/output-json.test.mjs', label: '工具输出必须是 lossless JSON（无 undefined）' },
  { file: 'plugins/dsh-roam/test/chinese-output.test.mjs', label: '输出必须中文（9 工具成功/失败分支）' },
  { file: 'plugins/dsh-roam/test/outbox.test.mjs', label: '离线补推（断网建/改 → 恢复自动上板）' },
  { file: 'plugins/dsh-roam/test/remote-sync.test.mjs', label: '跨机同步（远程优先/拒绝/离线/认领）' },
  { file: 'apps/roam-api/test/board.test.ts', label: '任务板页面与写面（建/推进/灌数据）' },
  { file: 'apps/roam-api/test/multi-node.test.ts', label: '多机协同（两节点共用一个库）', args: ['--test'] },
  { file: 'apps/roam-api/test/reachability.test.ts', label: '91 项操作全量可达（无 500）' },
  { file: 'apps/roam-api/test/lifecycle.test.ts', label: '生命周期链（副作用/策略/订阅/用量）' },
  { file: 'apps/roam-api/test/errors.test.ts', label: '错误路径与边界（拒绝得对）' },
  { file: 'apps/roam-api/test/deep-branches.test.ts', label: '深层分支（交互/媒体/会话/ACL/提醒）' },
  { file: 'apps/roam-api/test/deep-branches-2.test.ts', label: '深层分支（层级/克隆/截止/宿主/回滚）' },
  { file: 'apps/roam-api/test/deep-branches-3.test.ts', label: '深层分支（输入仲裁/回滚边界/用量）' },
  { file: 'tools/dsh-verify/test/verify.test.ts', label: 'G2 核验表（证据/支持度/门禁）' },
  { file: 'tools/restart-gate.mjs', label: '免重启门禁（注册面未漂移）' },
  { file: 'tools/run-smoke.mjs', label: '一键验收（API + 画布 + 插件）' },
];
const scriptResults = [];
console.log('');
for (const { file, label } of scripts) {
  const result = await runScript(file);
  console.log(`  ${result.code === 0 ? '✔' : '✖'} ${label.padEnd(40)} exit=${result.code}`);
  scriptResults.push({ ...result, label });
}

console.log('\n关键模块覆盖：');
const coverage = [];
const gaps = [];
for (const module of CRITICAL) {
  const hits = testFiles.filter((file) => module.paths.some((prefix) => rel(file).startsWith(prefix)));
  const scriptHits = module.scriptsCover ? scriptResults : [];
  const ok = hits.length > 0 || scriptHits.length > 0;
  coverage.push({ name: module.name, count: hits.length + scriptHits.length, ok, note: scriptHits.length > 0 ? `${scriptHits.length} 个自检脚本` : '' });
  console.log(`  ${ok ? '✔' : '✖'} ${module.name.padEnd(46)} ${hits.length} 个测试文件`);
  if (!ok) gaps.push(module.name);
}

const totalTests = fullRun.tests > 0 ? fullRun.tests : results.reduce((sum, item) => sum + item.tests, 0);
const totalFail = fullRun.tests > 0 ? fullRun.fail : results.reduce((sum, item) => sum + item.fail, 0);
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
    '> 由 `node tools/inventory.mjs --write` 生成，勿手改。',
    `> 生成时间：${new Date().toISOString()}`,
    '',
    `合计 **${totalTests}** 项测试，失败 **${totalFail}** 项；测试文件 ${results.length} 个；自检脚本 ${scriptResults.length} 个。`,
    '',
    '## 关键模块覆盖',
    '',
    '| 关键模块 | 测试文件数 | 状态 |',
    '|---|---|---|',
    ...coverage.map((item) => `| ${item.name} | ${item.count} | ${item.ok ? '✅' : '❌'} |`),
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
    '| DSH 真实宿主加载 | 需要重启宿主；用 host-load.mjs 以假 ctx 替代（真实拦截已人工复验一次） |',
    '| 画布浏览器渲染 | 无浏览器驱动；只断言 HTML 结构与 HTTP 行为 |',
    '| A2A 服务端端点 | 端点尚未实现（只有映射层与 Agent Card） |',
    '',
  ];
  writeFileSync(join(root, 'docs', 'test-inventory.md'), lines.join('\n'), 'utf8');
  console.log('\n已写入 docs/test-inventory.md');
}

const failed = totalFail > 0 || failingFiles.length > 0 || failingScripts.length > 0 || gaps.length > 0;
process.exit(failed ? 1 : 0);
