#!/usr/bin/env node
/**
 * 把运行中的宿主指向**工作树**，让插件改动直接热生效——不用打包、不用安装、不用重启。
 *
 *   node tools/plugin-dev.mjs                 # 自动找宿主 harness 目录
 *   node tools/plugin-dev.mjs --home <DSH_HOME>
 *   node tools/plugin-dev.mjs --off           # 清掉指针，回到已安装的代际
 *
 * 为什么需要它：桌面版的安装是"代际"模型，装一个新版本必然要求重启
 * （`staged ... on restart`，平台语义，改不了）。开发时每次都装，就是每次都重启。
 * 内核本来就支持从指针目录读 boot/impl（`ROAM_BOOT_DIR` / `<DSH_HOME>/roam-ledger/*-dir.txt`），
 * 指针一写，改文件即生效，重启次数归零。
 *
 * 仍然冻结的只有微内核 `index.js`（它负责 import 自己，宿主不提供重新 import 的 API）。
 * 那一份 44 行、几乎不动；真要动，重启是唯一代价，且有 `tools/restart-gate.mjs` 拦着。
 */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const args = process.argv.slice(2);
const argOf = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : null;
};

const repo = resolve(import.meta.dirname, '..');
const pluginDir = join(repo, 'plugins', 'dsh-roam');
const implDir = join(pluginDir, 'impl');
const bootDir = join(pluginDir, 'boot');

function candidateHomes() {
  const fromArg = argOf('--home');
  if (fromArg) return [resolve(fromArg)];
  const list = [];
  if (process.env.DSH_HOME) list.push(resolve(process.env.DSH_HOME));
  if (process.env.APPDATA) list.push(join(process.env.APPDATA, 'dsh-desktop', 'harness'));
  if (process.env.USERPROFILE) list.push(join(process.env.USERPROFILE, '.dsh'));
  return list;
}

const homes = candidateHomes().filter((home) => existsSync(join(home, 'roam-ledger')) || existsSync(home));
if (homes.length === 0) {
  console.error('找不到宿主 harness 目录，用 --home <DSH_HOME> 指定');
  process.exit(2);
}

const home = homes[0];
const ledgerDir = join(home, 'roam-ledger');
const implPointer = join(ledgerDir, 'impl-dir.txt');
const bootPointer = join(ledgerDir, 'boot-dir.txt');

if (args.includes('--off')) {
  for (const file of [implPointer, bootPointer]) if (existsSync(file)) rmSync(file);
  console.log(`已清除开发指针：${ledgerDir}`);
  console.log('宿主会回到已安装的代际（需要重启才会换回）。');
  process.exit(0);
}

for (const dir of [implDir, bootDir]) {
  if (!existsSync(dir)) {
    console.error(`工作树里没有这个目录：${dir}`);
    process.exit(2);
  }
}

mkdirSync(ledgerDir, { recursive: true });
writeFileSync(implPointer, `${implDir}\n`, 'utf8');
writeFileSync(bootPointer, `${bootDir}\n`, 'utf8');

console.log('宿主已指向工作树（改文件即热生效，不需要安装/重启）：');
console.log(`  impl → ${readFileSync(implPointer, 'utf8').trim()}`);
console.log(`  boot → ${readFileSync(bootPointer, 'utf8').trim()}`);
console.log('');
console.log('仍然冻结的只有微内核 plugins/dsh-roam/index.js（44 行，宿主不提供自重启 API）。');
console.log('要回到已安装的版本：node tools/plugin-dev.mjs --off');
