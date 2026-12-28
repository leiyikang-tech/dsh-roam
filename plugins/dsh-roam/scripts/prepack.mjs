#!/usr/bin/env node
/**
 * 打包前自检（npm prepack 钩子）。
 *
 * 目的：让"打出来的 tgz"本身就是自洽的，而不是打完再人工核对。
 * 检查项按"错了会怎样"排序：
 *   1. 版本一致性 —— 版本门禁（3 个 package.json + 4 处内部常量）
 *   2. 适配范围 —— engines.dsh 与内核 SUPPORTED_DSH 一致，且能被宿主算法读懂的矩阵
 *   3. 安装面 —— 免重启门禁（注册面漂移会要求宿主重启，必须在发布前知道）
 *   4. 文件齐全 —— 清单 files 里列的每个路径都真的存在
 */
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const pluginDir = join(dirname(fileURLToPath(import.meta.url)), '..');
const root = join(pluginDir, '..', '..');
const failures = [];

const run = (label, command, args, cwd = root) => {
  const result = spawnSync(command, args, { cwd, encoding: 'utf8' });
  const ok = result.status === 0;
  const output = `${result.stdout ?? ''}${result.stderr ?? ''}`.trim().split('\n').filter(Boolean);
  console.log(`${ok ? '✔' : '✖'} ${label}`);
  if (!ok) {
    failures.push(label);
    for (const line of output.slice(-8)) console.log(`    ${line}`);
  }
};

run('版本门禁（0.x 阶段、各包一致）', process.execPath, [join(root, 'tools', 'version-gate.mjs')]);
run('适配范围（engines.dsh 与内核一致、宿主算法可读）', process.execPath, [
  '--test',
  join(pluginDir, 'test', 'engines.test.mjs'),
]);
run('免重启门禁（注册面未漂移）', process.execPath, [join(root, 'tools', 'restart-gate.mjs')]);
run('插件自检（宿主加载 + 工具行为）', process.execPath, [join(pluginDir, 'test', 'host-load.mjs')]);

// 文件齐全：files 里写了的必须存在，否则打出来的包会在宿主里 404
const pkg = JSON.parse(await import('node:fs/promises').then((fs) => fs.readFile(join(pluginDir, 'package.json'), 'utf8')));
const missing = [];
for (const entry of pkg.files ?? []) {
  if (entry.includes('*')) continue; // 通配由 npm 自己展开
  if (!existsSync(join(pluginDir, entry))) missing.push(entry);
}
console.log(`${missing.length === 0 ? '✔' : '✖'} 清单里的文件都在`);
if (missing.length > 0) {
  failures.push('清单文件缺失');
  for (const entry of missing) console.log(`    缺失: ${entry}`);
}

// 文件安装契约：DSH Desktop 的"从本地 .tgz 安装"会逐条校验这几项
// （宿主代码 prepareLocalInstall 里的判断），任缺一条就报
// "The archive must declare a named, versioned workbench with bundle and client entries."
const localInstallProblems = [];
if (!/^(@[^/]+\/)?[^/]+$/.test(pkg.name ?? '')) localInstallProblems.push('包名不符合 npm 名称形状');
if (typeof pkg.version !== 'string' || pkg.version.length === 0) localInstallProblems.push('缺 version');
if (typeof pkg.dsh?.bundle?.patch !== 'string' || !pkg.dsh.bundle.patch) localInstallProblems.push('缺 dsh.bundle.patch');
if (pkg.dsh?.client?.platform !== 'web') localInstallProblems.push('dsh.client.platform 必须是 web');
if (!Array.isArray(pkg.dsh?.client?.inject) || !pkg.dsh.client.inject.includes('dsh-desktop-workbenches')) {
  localInstallProblems.push('dsh.client.inject 必须包含 dsh-desktop-workbenches');
}
if (typeof pkg.exports?.['./client'] !== 'string') localInstallProblems.push("缺 exports['./client']");
console.log(`${localInstallProblems.length === 0 ? '✔' : '✖'} Desktop 本地 .tgz 安装契约`);
for (const problem of localInstallProblems) console.log(`    ${problem}`);
if (localInstallProblems.length > 0) failures.push('Desktop 本地安装契约');

if (failures.length > 0) {
  console.error(`\n打包中止：${failures.join('、')}`);
  process.exit(1);
}
console.log(`\n打包前自检通过（@local/dsh-roam ${pkg.version}，适配 DSH ${pkg.engines.dsh}）`);
